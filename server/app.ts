import express from "express";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  API_VERSION,
  normalizeTheme,
  PRODUCT,
  providerSchema,
} from "../shared/contracts.ts";
import { AppError, digest } from "./files.ts";
import { openDatabase } from "./database.ts";
import { Vault } from "./vault.ts";
import { workspaceChanges } from "./workspace-changes.ts";
import { resolveVaultSelection } from "../desktop/vault-selection.mjs";
import { Captures } from "./capture.ts";
import { Processing } from "./processing.ts";
import { Paperdesk } from "./paperdesk.ts";
import { SourceComparison } from "./source-comparison.ts";
import { sendProviderRequest, validateProvider } from "./provider.ts";
import { callCodexComparison, type NoteChatRunner } from "./codex-cli.ts";
import { createLocalAiRegistry } from "./ai-engines.ts";
import { WorkspaceEventBus } from "./events.ts";
import { NoteChatService } from "./note-chat.ts";
import { RecoveryStore } from "./recovery.ts";
import { SERVICE_FEATURES } from "../shared/recovery.ts";
import type { ApiContext } from "./routes/context.ts";
import { createNotesRouter } from "./routes/notes.ts";
import { createProcessingRouter } from "./routes/processing.ts";
import { createIntegrationsRouter } from "./routes/integrations.ts";

export type ServiceOptions = {
  vaultDir?: string;
  dataDir: string;
  distDir?: string;
  port?: number;
  token?: string;
  dev?: boolean;
  secureStorage?: boolean;
  encrypt?: (value: string) => Promise<string>;
  decrypt?: (value: string) => Promise<string>;
  desktop?: (action: string, taskId?: string) => Promise<any>;
  noteChatRunner?: NoteChatRunner;
};

export async function startService(options: ServiceOptions) {
  // Reject invalid selections before opening a database or starting a service.
  if (options.vaultDir) resolveVaultSelection(options.vaultDir);
  const token = options.token || randomBytes(32).toString("hex"),
    vaultId = options.vaultDir
      ? digest(fs.realpathSync(options.vaultDir))
      : null;
  const dataDir = path.join(options.dataDir, "vaults", vaultId || "unbound");
  const aiEngines = createLocalAiRegistry({
    dataDir: options.dataDir,
    desktop: Boolean(options.desktop),
  });
  const codexEngine = aiEngines["codex-cli"];
  const agyEngine = aiEngines["antigravity-cli"];
  const db = options.vaultDir ? openDatabase(dataDir) : null;
  const vault =
    options.vaultDir && db ? new Vault(options.vaultDir, dataDir, db) : null;
  const captures = vault ? new Captures(vault) : null,
    paperdesk = vault ? new Paperdesk(vault) : null;
  const recovery = vault
    ? new RecoveryStore(path.join(dataDir, "ui-recovery"))
    : null;
  const getProvider = async () => {
    const row = db
      ?.prepare("SELECT value FROM settings WHERE key='provider'")
      .get() as any;
    if (!row)
      throw new AppError(
        "请先在设置中配置模型接口",
        400,
        "PROVIDER_NOT_CONFIGURED",
      );
    const config = JSON.parse(row.value);
    if (!options.decrypt)
      throw new AppError("此运行方式不能解密密钥，请使用桌面应用");
    return { ...config, apiKey: await options.decrypt(config.secret) };
  };
  const comparison =
    captures &&
    options.desktop &&
    process.env.KWB_DISABLE_SOURCE_COMPARISON !== "1"
      ? new SourceComparison(captures, async (engine) => {
          if (engine === "api") {
            const p = validateProvider(
              providerSchema.parse(await getProvider()),
            );
            if (!p.apiKey) throw new AppError("请先配置模型接口", 409);
            return {
              destination: p.baseUrl + " / " + p.protocol,
              model: p.model,
              binding: digest(JSON.stringify(p)),
              send: (instructions, prompt, images, signal, check) => {
                check();
                return sendProviderRequest(
                  p,
                  instructions,
                  prompt,
                  images,
                  signal,
                );
              },
            };
          }
          const configured = codexEngine.readDefaults();
          const model =
            configured?.model ||
            (await codexEngine.getStatusAndCatalog({ catalog: true })).catalog
              ?.defaults.model;
          if (!model)
            throw new AppError("请在设置中选择 Codex 默认模型后再核对", 409);
          const config = { ...configured, model, fast: false };
          return {
            destination: "本机 Codex CLI → 当前登录的模型服务（临时只读会话）",
            model,
            binding: JSON.stringify([configured, config]),
            send: (instructions, prompt, images, signal, check) =>
              callCodexComparison(
                config,
                instructions,
                prompt,
                images,
                signal,
                () => {
                  if (
                    JSON.stringify(configured) !==
                    JSON.stringify(codexEngine.readDefaults())
                  )
                    throw new AppError("模型设置已变化，请重新预览", 409);
                  check();
                },
              ),
          };
        })
      : null;
  const processing =
    vault && captures
      ? new Processing(
          vault,
          captures,
          getProvider,
          codexEngine.runBatch,
          codexEngine.readDefaults,
          agyEngine.runBatch,
          agyEngine.readDefaults,
        )
      : null;
  const noteChat = vault
    ? new NoteChatService(
        vault,
        path.join(dataDir, "note-chat"),
        options.noteChatRunner ??
          (options.desktop
            ? {
                "codex-cli": codexEngine.runNoteChat,
                "antigravity-cli": agyEngine.runNoteChat,
              }
            : undefined),
      )
    : null;
  const events = new WorkspaceEventBus();
  const stopNoteChatEvents = noteChat?.onChange((session) => {
    events.emit("note-chat", { sessionId: session.id, session });
  });
  const recoveryIssues = vault?.recoverMoves() || [];
  if (vault) {
    vault.scan();
    captures!.importPaperdesk();
    processing!.rebuildProposals();
  }
  const revisions =
    captures && process.env.KWB_FULL_LIST_REFRESH !== "1"
      ? workspaceChanges(captures)
      : null;
  let lastBroadcastRevision = "";
  function broadcastWorkspaceIfChanged() {
    if (!revisions || !events.clientCount) return;
    const current = revisions();
    const key = `${current.instance}:${current.sequence}`;
    if (key === lastBroadcastRevision) return;
    lastBroadcastRevision = key;
    events.emit("workspace", { revisions: current });
  }
  function scanBackground() {
    if (!vault || !captures || !processing) return;
    try {
      const scan = vault.scan({
        background: true,
        auditLimit: revisions ? undefined : 128,
      });
      if (scan.changedDrafts.length)
        processing.rebuildProposals(scan.changedDrafts);
    } catch {
      vault.warnings.push("本轮笔记索引未完成，已保留上次记录。");
    }
    // A failed note walk must not prevent an arriving XiReader packet from
    // being considered, even with no renderer or collection window open.
    try {
      captures.importPaperdesk(true);
    } catch {
      vault.warnings.push("本轮交换包检查未完成，将自动重试。");
    }
    broadcastWorkspaceIfChanged();
  }
  const app = express();
  app.disable("x-powered-by");
  const authorized = (candidate: string | undefined) => {
    if (!candidate) return false;
    const a = Buffer.from(candidate),
      b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  app.use((req, res, next) => {
    if (
      !/^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(
        req.headers.host || "",
      )
    )
      return res.status(403).json({ error: "仅允许本机访问" });
    const origin = req.headers.origin;
    if (
      origin &&
      origin !== `http://${req.headers.host}` &&
      !(options.dev && origin === "http://127.0.0.1:5186")
    )
      return res.status(403).json({ error: "请求来源不匹配" });
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (!options.dev)
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-src 'self'; base-uri 'none'",
      );
    next();
  });
  app.get("/api/session", (_req, res) => {
    res.cookie("kwb_session", token, {
      httpOnly: true,
      sameSite: "strict",
      path: "/",
    });
    res.json({ ok: true });
  });
  app.use("/api", (req, res, next) => {
    const bearer = req.headers.authorization?.replace(/^Bearer /, "");
    const cookie = req.headers.cookie
      ?.split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith("kwb_session="))
      ?.slice(12);
    if (!authorized(bearer) && !authorized(cookie))
      return res
        .status(401)
        .json({ error: "应用连接已失效，请重新打开", code: "SESSION_EXPIRED" });
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(express.json({ limit: "70mb" }));
  app.get("/api/status", (_req, res) =>
    res.json({
      service: PRODUCT,
      apiVersion: API_VERSION,
      ...(revisions ? { revisions: revisions() } : {}),
      features: SERVICE_FEATURES,
      desktop: Boolean(options.desktop),
      capabilities: {
        capture: Boolean(options.desktop),
        captureTrash: true,
        chooseVault: Boolean(options.desktop),
        plugin: Boolean(options.desktop),
        codexCli: Boolean(options.desktop),
        antigravityCli: Boolean(options.desktop),
        noteOptimization: Boolean(options.desktop),
        noteChat: Boolean(options.desktop || options.noteChatRunner),
        secureCredentials:
          options.secureStorage !== false &&
          Boolean(options.encrypt && options.decrypt),
      },
      theme: normalizeTheme(
        JSON.parse(
          String(
            (
              db
                ?.prepare("SELECT value FROM settings WHERE key='theme'")
                .get() as any
            )?.value || '"paper"',
          ),
        ),
      ),
      vault: vault
        ? {
            name: path.basename(vault.scope),
            root: vault.root,
            scope: vault.scope,
            scopePath: vault.scopePath,
            managed: vault.managed,
            id: vaultId,
          }
        : null,
      warnings: [
        ...(vault?.warnings || []),
        ...recoveryIssues.map(
          (p) => "移动恢复需要核对，本机历史副本已保留：" + p,
        ),
      ],
    }),
  );
  app.post("/api/desktop/action", async (req, res) => {
    if (!options.desktop) throw new AppError("此入口需要已启动的桌面服务");
    const body = z
      .object({
        action: z.enum(["choose-vault", "capture", "plugin"]),
        taskId: z.union([z.literal("history"), z.string().uuid()]).optional(),
      })
      .strict()
      .parse(req.body);
    if (body.action === "capture") {
      if (!body.taskId) throw new AppError("请先选择本次收集任务", 409);
      if (!captures || captures.task(body.taskId).ended)
        throw new AppError("请先继续收集任务", 409);
    }
    res.json(await options.desktop(body.action, body.taskId));
  });
  app.use("/api", (req, res, next) => {
    if (!vault) throw new AppError("请先打开知识库", 409, "NO_VAULT");
    if (["POST", "PUT", "DELETE"].includes(req.method)) {
      res.on("finish", () => {
        if (res.statusCode < 400) broadcastWorkspaceIfChanged();
      });
    }
    next();
  });
  app.get("/api/events", (_req, res) => {
    if (revisions && !lastBroadcastRevision) {
      const initial = revisions();
      lastBroadcastRevision = `${initial.instance}:${initial.sequence}`;
    }
    events.subscribe(res);
  });

  const apiContext: ApiContext | null =
    vault && db && captures && paperdesk && processing && noteChat && recovery
      ? {
          db,
          vault,
          captures,
          paperdesk,
          processing,
          noteChat,
          recovery,
          comparison,
          desktop: Boolean(options.desktop),
          secureStorage: options.secureStorage,
          encrypt: options.encrypt,
          authorized,
          scanBackground,
          getProvider,
          aiEngines,
        }
      : null;
  const getCtx = (): ApiContext => {
    if (!apiContext) throw new AppError("请先打开知识库", 409, "NO_VAULT");
    return apiContext;
  };
  app.use("/api", createNotesRouter(getCtx));
  app.use("/api", createProcessingRouter(getCtx));
  app.use("/api", createIntegrationsRouter(getCtx));

  app.use("/api", (_req, res) => res.status(404).json({ error: "接口不存在" }));
  if (options.distDir) {
    app.use(express.static(options.distDir, { index: false }));
    app.get("/", (_req, res) => {
      res.cookie("kwb_session", token, {
        httpOnly: true,
        sameSite: "strict",
        path: "/",
      });
      // A user profile may contain a dot-prefixed directory. Constrain the
      // lookup to the public root so Express does not classify its ancestors
      // as hidden web files (e.g. ~/.knowledge-workbench/runtime).
      res.sendFile("index.html", { root: options.distDir! });
    });
  }
  app.use(
    (
      error: any,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      if (error instanceof z.ZodError)
        return res.status(400).json({
          error: error.issues.map((i) => i.message).join("；"),
          code: "INVALID",
        });
      const status =
        error instanceof AppError
          ? error.status
          : error.type === "entity.too.large"
            ? 413
            : 500;
      res.status(status).json({
        error:
          error instanceof AppError
            ? error.message
            : status === 413
              ? "数据超出大小限制"
              : "文件或服务操作未完成，请保留输入并检查文件可用性。",
        code: error instanceof AppError ? error.code : "IO_ERROR",
        details: error instanceof AppError ? error.details : undefined,
      });
    },
  );
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port || 0, "127.0.0.1", resolve);
  });
  const port = (server.address() as any).port,
    baseUrl = `http://127.0.0.1:${port}`;
  const timer = vault ? setInterval(scanBackground, 5000) : null;
  timer?.unref();
  return {
    app,
    server,
    baseUrl,
    token,
    vault,
    db,
    captures,
    processing,
    noteChat,
    paperdesk,
    vaultId,
    async close() {
      if (timer) clearInterval(timer);
      stopNoteChatEvents?.();
      events.close();
      comparison?.close();
      await noteChat?.close();
      for (const controller of processing?.running.values() || [])
        controller.abort();
      while (processing?.running.size)
        await new Promise((r) => setTimeout(r, 30));
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      db?.close();
    },
  };
}
