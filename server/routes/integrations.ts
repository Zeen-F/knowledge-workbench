import { Router } from "express";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { codexOptionsSchema } from "../../shared/codex-options.ts";
import {
  hashSchema,
  normalizeTheme,
  providerSchema,
  themeInputSchema,
  type AiGuidanceSummary,
} from "../../shared/contracts.ts";
import {
  GENERAL_PROFILE,
  researchSelectionSchema,
} from "../../shared/research-profiles.ts";
import { antigravityCliStatusAndCatalog } from "../antigravity-cli.ts";
import { AppError, atomicWrite } from "../files.ts";
import { callProvider, validateProvider } from "../provider.ts";
import type { ApiContext } from "./context.ts";

export function createIntegrationsRouter(getCtx: () => ApiContext) {
  const router = Router();

  router.get("/settings", (_req, res) => {
    const ctx = getCtx();
    const row = ctx.db
      .prepare("SELECT value FROM settings WHERE key='provider'")
      .get() as any;
    const config = row ? JSON.parse(row.value) : null;
    if (config) {
      config.hasKey = Boolean(config.secret);
      delete config.secret;
    }
    res.json({
      provider: config,
      researchSelection: (() => {
        try {
          const selectionRow = ctx.db
            .prepare("SELECT value FROM settings WHERE key='research-profile'")
            .get() as any;
          return researchSelectionSchema.parse(
            selectionRow ? JSON.parse(selectionRow.value) : GENERAL_PROFILE,
          );
        } catch {
          return GENERAL_PROFILE;
        }
      })(),
      paperdesk: ctx.paperdesk.profile(),
      encrypted: Boolean(ctx.encrypt),
    });
  });

  router.get("/settings/codex-cli", async (req, res) => {
    const ctx = getCtx();
    const refresh = req.query.refresh === "1";
    const status = ctx.desktop ? await ctx.cliStatus(refresh) : "unavailable";
    const catalog =
      status === "ready" && req.query.catalog === "1"
        ? await ctx.cliCatalog(refresh)
        : undefined;
    res.json({ status, catalog, defaults: ctx.readCodexDefaults() });
  });
  router.put("/settings/codex-cli", (req, res) => {
    const ctx = getCtx();
    if (!ctx.desktop)
      throw new AppError("请在桌面工作台保存 Codex CLI 默认配置", 409);
    const defaults = codexOptionsSchema.parse(req.body);
    atomicWrite(ctx.codexDefaultsPath, JSON.stringify(defaults));
    res.json(defaults);
  });
  router.get("/settings/antigravity-cli", async (req, res) => {
    const ctx = getCtx();
    if (!ctx.desktop) {
      res.json({
        status: "unavailable",
        defaults: ctx.readAntigravityDefaults(),
      });
      return;
    }
    const result = await antigravityCliStatusAndCatalog(
      req.query.refresh === "1",
    );
    res.json({
      status: result.status,
      catalog:
        result.status === "ready" && req.query.catalog === "1"
          ? result.catalog
          : undefined,
      defaults: ctx.readAntigravityDefaults(),
    });
  });
  router.put("/settings/antigravity-cli", (req, res) => {
    const ctx = getCtx();
    if (!ctx.desktop)
      throw new AppError("请在桌面工作台保存 Antigravity CLI 默认配置", 409);
    const defaults = codexOptionsSchema.parse(req.body);
    atomicWrite(ctx.antigravityDefaultsPath, JSON.stringify(defaults));
    res.json(defaults);
  });

  router.put("/settings/provider", async (req, res) => {
    const ctx = getCtx();
    const config = validateProvider(providerSchema.parse(req.body));
    if (!ctx.encrypt || ctx.secureStorage === false)
      throw new AppError("请在桌面应用中保存密钥；浏览器开发入口不保存凭据");
    const previous = ctx.db
      .prepare("SELECT value FROM settings WHERE key='provider'")
      .get() as any;
    const secret = config.apiKey
      ? await ctx.encrypt(config.apiKey)
      : previous
        ? JSON.parse(previous.value).secret
        : null;
    if (!secret) throw new AppError("请输入 API 密钥");
    const { apiKey, ...publicConfig } = config;
    ctx.db
      .prepare(
        "INSERT INTO settings VALUES('provider',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify({ ...publicConfig, secret }));
    res.json({ saved: true });
  });
  router.put("/settings/appearance", (req, res) => {
    const b = z.object({ theme: themeInputSchema }).parse(req.body);
    const theme = normalizeTheme(b.theme);
    getCtx()
      .db.prepare(
        "INSERT INTO settings VALUES('theme',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify(theme));
    res.json({ theme });
  });
  router.get("/ai/guidance", (_req, res) => {
    const runtimeDir =
      typeof __dirname === "string"
        ? __dirname
        : path.join(process.cwd(), "server");
    const guideFile = path.join(
      runtimeDir,
      "../desktop/codex-workspace/AGENTS.md",
    );
    let agentsGuide = "";
    try {
      agentsGuide = fs.readFileSync(guideFile, "utf8");
    } catch {
      agentsGuide = "未能读取运行时 AGENTS 指导文件。";
    }
    const payload: AiGuidanceSummary = {
      guidePath: "desktop/codex-workspace/AGENTS.md",
      agentsGuide,
      isolation:
        "本机 CLI 默认以只读沙箱运行（--ignore-user-config --ignore-rules --sandbox read-only --disable shell_tool --disable apps），不会自动读取未授权的外部全局 Skills 或知识库外文件；所有产出先进入「待审稿」，由人工核对后入库。",
      bundledSkills: [
        {
          name: "organize",
          scope: "MCP 插件对话整理",
          description:
            "按共享批次读取材料与原图，区分原文/想法/推断/待核对，并提交待审草稿。",
        },
        {
          name: "analog-ic-research",
          scope: "选择「模拟 IC 科研」方案时冻结加载",
          description:
            "保留公式、量纲、工艺角/PVT/负载条件与纸间页码；按需附加论文提炼或电路实验参考。",
        },
      ],
    };
    res.json(payload);
  });
  router.post("/settings/provider/test", async (req, res) => {
    const ctx = getCtx();
    const config = validateProvider(providerSchema.parse(req.body));
    if (!config.apiKey) config.apiKey = (await ctx.getProvider()).apiKey;
    const start = Date.now();
    const output = await callProvider(config, "只回复：连接正常");
    res.json({ output, elapsedMs: Date.now() - start });
  });
  router.put("/settings/paperdesk", async (req, res) =>
    res.json(
      await getCtx().paperdesk.bind(
        z.object({ baseUrl: z.string().url() }).parse(req.body).baseUrl,
      ),
    ),
  );

  router.get("/paperdesk/issues", (_req, res) => {
    const captures = getCtx().captures;
    res.json(
      captures.issues.filter((item) => !captures.reviews.owner(item.id)),
    );
  });
  const reviewRequest = z.object({ sourceId: z.string().uuid() });
  router.get("/paperdesk/review", (req, res) => {
    const ctx = getCtx();
    res.json({
      ...ctx.captures.reviews.details(reviewRequest.parse(req.query).sourceId),
      canCompare: !!ctx.comparison,
    });
  });
  const compareRequest = reviewRequest.extend({
    engine: z.enum(["codex-cli", "api"]),
  });
  router.post("/paperdesk/review/preview", async (req, res) => {
    const comparison = getCtx().comparison;
    if (!comparison) throw new AppError("当前未启用独立 AI 核对", 409);
    const { sourceId, engine } = compareRequest.strict().parse(req.body);
    res.json(await comparison.preview(sourceId, engine));
  });
  router.post("/paperdesk/review/compare", async (req, res) => {
    const comparison = getCtx().comparison;
    if (!comparison) throw new AppError("当前未启用独立 AI 核对", 409);
    const { sourceId, engine, ticket } = compareRequest
      .extend({ ticket: z.string().uuid(), confirmed: z.literal(true) })
      .strict()
      .parse(req.body);
    res.once("close", () => {
      if (!res.writableEnded) comparison.cancel(sourceId, ticket);
    });
    res.json(await comparison.run(sourceId, engine, ticket));
  });
  router.post("/paperdesk/review/cancel", (req, res) => {
    const { sourceId, ticket } = reviewRequest
      .extend({ ticket: z.string().uuid() })
      .strict()
      .parse(req.body);
    getCtx().comparison?.cancel(sourceId, ticket);
    res.json({ ok: true });
  });
  router.post("/paperdesk/review/open", async (req, res) => {
    const ctx = getCtx();
    res.json(
      await ctx.captures.reviews.begin(
        reviewRequest.parse(req.body).sourceId,
        ctx.paperdesk,
      ),
    );
  });
  router.post("/paperdesk/review/confirm", async (req, res) => {
    const ctx = getCtx();
    const { sourceId, ticket } = reviewRequest
      .extend({ ticket: z.string().uuid(), confirmed: z.literal(true) })
      .strict()
      .parse(req.body);
    res.json(
      await ctx.captures.reviews.confirm(sourceId, ticket, ctx.paperdesk),
    );
  });
  router.get("/paperdesk/source", async (req, res) => {
    const ctx = getCtx();
    const b = z
      .object({
        sourceId: z.string().uuid(),
      })
      .parse(req.query);
    const source = ctx.captures.snapshot(b.sourceId);
    if (source.ref.transferId || ctx.captures.reviews.bySource(source.id)) {
      const info = ctx.captures.reviews.inspect(source.id);
      if (!["valid", "reviewed"].includes(info.status))
        throw new AppError(info.reason, 409, "SOURCE_REVIEW_REQUIRED");
    }
    res.json({
      url: await ctx.paperdesk.sourceUrl(source.ref),
    });
  });

  const shared = (id: string) => {
    const processing = getCtx().processing;
    const job = processing.get(id);
    if (job.executor !== "codex" || !["shared", "review"].includes(job.state))
      throw new AppError("这批材料尚未共享或已撤回", 403);
    processing.assertSources(job.snapshot);
    return job;
  };
  router.get("/mcp/batches", (_req, res) => {
    const processing = getCtx().processing;
    res.json(
      processing
        .list()
        .filter(
          (j) =>
            j.executor === "codex" && ["shared", "review"].includes(j.state),
        )
        .filter((j) => {
          try {
            processing.assertSources(j.snapshot);
            return true;
          } catch {
            return false;
          }
        })
        .map((j) => ({
          id: j.id,
          createdAt: j.createdAt,
          state: j.state,
          count: j.snapshot.sources.length,
          instruction: j.snapshot.instruction,
        })),
    );
  });
  router.get("/mcp/batches/:id", (req, res) =>
    res.json(shared(String(req.params.id)).snapshot),
  );
  router.get("/mcp/batches/:id/images/:sourceId", (req, res) => {
    const j = shared(String(req.params.id)),
      item = j.snapshot.sources.find((s) => s.id === req.params.sourceId);
    if (!item) throw new AppError("材料不在共享批次中", 403);
    const bytes = getCtx().captures.image(item.ref);
    res.json({ mimeType: item.ref.mime, data: bytes.toString("base64") });
  });
  router.get("/mcp/batches/:id/sources/:sourceId/figures", (req, res) => {
    const j = shared(String(req.params.id)),
      item = j.snapshot.sources.find((s) => s.id === req.params.sourceId);
    if (!item) throw new AppError("材料不在共享批次中", 403);
    res.json({ figures: getCtx().captures.sourceFigures(item.id) });
  });
  router.post("/mcp/batches/:id/proposals", (req, res) => {
    const j = shared(String(req.params.id));
    const b = z
      .object({
        requestId: z.string().min(1).max(200),
        inputHash: hashSchema,
        proposal: z.unknown(),
      })
      .parse(req.body);
    res.json(
      getCtx().processing.submit(j.id, b.requestId, b.proposal, b.inputHash),
    );
  });

  return router;
}
