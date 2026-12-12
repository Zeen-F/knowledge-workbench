import express from "express";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  API_VERSION,
  batchExecutorSchema,
  childNoteParentSchema,
  codexReviewInputSchema,
  normalizeTheme,
  noteOptimizationInputSchema,
  PRODUCT,
  providerSchema,
  relativePathSchema,
  deletedNoteSchema,
  deletedFolderSchema,
  hashSchema,
  themeInputSchema,
  type AiGuidanceSummary,
} from "../shared/contracts.ts";
import {
  AppError,
  atomicWrite,
  detectImage,
  digest,
  decodeBase64,
  validateSafeSvg,
} from "./files.ts";
import { openDatabase } from "./database.ts";
import { Vault } from "./vault.ts";
import { workspaceChanges } from "./workspace-changes.ts";
import { resolveVaultSelection } from "../desktop/vault-selection.mjs";
import { Captures } from "./capture.ts";
import { Processing } from "./processing.ts";
import { Paperdesk } from "./paperdesk.ts";
import { SourceComparison } from "./source-comparison.ts";
import {
  callProvider,
  sendProviderRequest,
  validateProvider,
} from "./provider.ts";
import {
  callCodexCli,
  callCodexComparison,
  recentDiscovery,
  callCodexNoteChat,
  codexCliCatalog,
  codexCliStatus,
  type NoteChatRunner,
} from "./codex-cli.ts";
import {
  antigravityCliStatusAndCatalog,
  callAntigravityCli,
  callAntigravityNoteChat,
} from "./antigravity-cli.ts";
import { NoteChatService } from "./note-chat.ts";
import {
  noteChatContextRequestSchema,
  noteChatTurnInputSchema,
} from "../shared/note-chat.ts";
import {
  codexOptionsSchema,
  type CodexOptions,
} from "../shared/codex-options.ts";
import { paperdeskBody } from "./markdown.ts";
import {
  INTERACTIVE_EMBED_HEADERS,
  prepareEmbeddedInteractiveHtml,
  readInteractiveAttachment,
} from "./interactive-attachments.ts";
import { relatedNotes } from "./relations.ts";
import { RecoveryStore } from "./recovery.ts";
import {
  GENERAL_PROFILE,
  researchSelectionSchema,
} from "../shared/research-profiles.ts";
import {
  SERVICE_FEATURES,
  recoveryIdentitySchema,
  recoveryRecordSchema,
} from "../shared/recovery.ts";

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
  const codexDefaultsPath = path.join(
    options.dataDir,
    "codex-cli-defaults.json",
  );
  const antigravityDefaultsPath = path.join(
    options.dataDir,
    "antigravity-cli-defaults.json",
  );
  const readCliDefaults = (filePath: string): CodexOptions | undefined => {
    if (!options.desktop) return;
    try {
      return codexOptionsSchema.parse(
        JSON.parse(fs.readFileSync(filePath, "utf8")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  };
  const readCodexDefaults = () => readCliDefaults(codexDefaultsPath);
  const readAntigravityDefaults = () =>
    readCliDefaults(antigravityDefaultsPath);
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
  const cliStatus = recentDiscovery(codexCliStatus, (v) => v === "ready");
  const cliCatalog = recentDiscovery(
    codexCliCatalog,
    (v) => !!v?.models.length,
  );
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
          const configured = readCodexDefaults();
          const model =
            configured?.model || (await cliCatalog())?.defaults.model;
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
                    JSON.stringify(readCodexDefaults())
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
          options.desktop ? callCodexCli : undefined,
          readCodexDefaults,
          options.desktop ? callAntigravityCli : undefined,
          readAntigravityDefaults,
        )
      : null;
  const noteChat = vault
    ? new NoteChatService(
        vault,
        path.join(dataDir, "note-chat"),
        options.noteChatRunner ??
          (options.desktop
            ? {
                "codex-cli": callCodexNoteChat,
                "antigravity-cli": callAntigravityNoteChat,
              }
            : undefined),
      )
    : null;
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
  app.use("/api", (_req, _res, next) => {
    if (!vault) throw new AppError("请先打开知识库", 409, "NO_VAULT");
    next();
  });
  app.get("/api/recovery", (_req, res) =>
    res.json({ records: recovery!.list() }),
  );
  app.put("/api/recovery", (req, res) => {
    const b = z
      .object({
        record: recoveryRecordSchema,
        expectedHash: hashSchema.nullable(),
      })
      .parse(req.body);
    res.json(recovery!.save(b.record, b.expectedHash));
  });
  app.delete("/api/recovery", (req, res) => {
    const b = z
      .object({
        identity: recoveryIdentitySchema,
        expectedHash: hashSchema.nullable(),
      })
      .parse(req.body);
    recovery!.clear(b.identity, b.expectedHash);
    res.json({ ok: true });
  });
  const route = z.object({ path: relativePathSchema }),
    save = z.object({
      path: relativePathSchema,
      content: z.string().max(8 * 1024 * 1024),
      expectedHash: hashSchema,
    });
  const saveNote = async (relative: string, content: string, hash: string) =>
    vault!.read(relative).owner === "paperdesk"
      ? paperdesk!.save(relative, content, hash)
      : vault!.save(relative, content, hash);
  app.get("/api/notes", (req, res) => {
    const { q, scope, folder } = z
      .object({
        q: z.string().default(""),
        scope: z.enum(["workbench", "vault"]).default("vault"),
        folder: relativePathSchema.optional(),
      })
      .parse(req.query);
    res.json(vault!.search(q, scope, folder));
  });
  app.get("/api/folders", (_req, res) => res.json(vault!.noteFolders()));
  const folderName = z.string().trim().min(1).max(60);
  app.post("/api/folders", (req, res) => {
    const { name, parent } = z
      .object({
        name: folderName,
        parent: relativePathSchema.optional(),
      })
      .parse(req.body);
    res.status(201).json(vault!.createNoteFolder(name, parent));
  });
  app.post("/api/folders/rename", (req, res) => {
    const { path, name } = route.extend({ name: folderName }).parse(req.body);
    res.json(vault!.renameNoteFolder(path, name));
  });
  app.get("/api/folders/trash", (req, res) => {
    res.json(vault!.previewFolderTrash(route.parse(req.query).path));
  });
  app.post("/api/folders/trash", (req, res) => {
    const { path, expectedHash } = route
      .extend({ expectedHash: hashSchema })
      .parse(req.body);
    res.json(vault!.trashFolder(path, expectedHash));
  });
  app.post("/api/folders/restore", (req, res) => {
    res.json(vault!.restoreFolder(deletedFolderSchema.parse(req.body)));
  });
  app.post("/api/refresh", (req, res) => {
    if (req.body?.incremental === true) {
      scanBackground();
      return res.json({ ok: true });
    }
    const scan = vault!.scan(),
      imports = captures!.importPaperdesk();
    processing!.rebuildProposals();
    res.json({ notes: scan.notes, warnings: scan.warnings, imports });
  });
  app.get("/api/note", (req, res) =>
    res.json(vault!.read(route.parse(req.query).path)),
  );
  app.post("/api/notes", (req, res) => {
    const b = z
      .object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .regex(/^[^\r\n]+$/),
        noteType: z.enum(["note", "concept", "learning-log"]).default("note"),
        folder: relativePathSchema.optional(),
        parent: childNoteParentSchema.optional(),
      })
      .parse(req.body);
    if (b.parent) {
      res.status(201).json(vault!.createChild(b.title, b.noteType, b.parent));
      return;
    }
    res
      .status(201)
      .json(vault!.create(b.title, b.noteType, undefined, b.folder));
  });
  app.post("/api/notes/import", (req, res) => {
    const b = z
      .object({
        filename: z.string().trim().min(1).max(260),
        content: z.string().max(8 * 1024 * 1024),
        title: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .regex(/^[^\r\n]+$/)
          .optional(),
        folder: relativePathSchema.optional(),
        noteType: z.enum(["note", "concept", "learning-log"]).default("note"),
      })
      .parse(req.body);
    let preparedContent = b.content;
    if (preparedContent.includes("data:image/")) {
      preparedContent = preparedContent.replace(
        /!\[([^\]]*)\]\((data:image\/[^\s)]+)\)|(data:image\/[^\s<>)]+)/gi,
        (all, _alt = "", imgUri?: string, bareUri?: string) => {
          const uri = imgUri || bareUri || "";
          const comma = uri.indexOf(",");
          if (comma < 0) return all;
          const header = uri.slice(0, comma).toLowerCase();
          const payload = uri.slice(comma + 1);
          if (header.startsWith("data:image/svg+xml")) {
            try {
              const decoded = header.includes(";base64")
                ? Buffer.from(decodeURIComponent(payload), "base64")
                : Buffer.from(decodeURIComponent(payload), "utf-8");
              validateSafeSvg(decoded);
              const saved = captures!.svgAsset(decoded);
              return `![[${saved.assetPath}]]`;
            } catch {
              return all;
            }
          }
          if (
            header.includes(";base64") &&
            /^data:image\/(png|jpeg|webp)/i.test(header)
          ) {
            try {
              const decoded = Buffer.from(payload, "base64");
              const saved = captures!.asset(decoded);
              return `![[${saved.assetPath}]]`;
            } catch {
              return all;
            }
          }
          return all;
        },
      );
    }
    res.status(201).json(
      vault!.importMarkdown({
        ...b,
        content: preparedContent,
      }),
    );
  });
  app.put("/api/note", async (req, res) => {
    const b = save.parse(req.body);
    res.json(await saveNote(b.path, b.content, b.expectedHash));
  });
  app.post("/api/note/title", (req, res) => {
    const b = z
      .object({
        path: relativePathSchema,
        title: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .regex(/^[^\r\n]+$/, "标题需要写在一行内"),
        expectedHash: hashSchema,
      })
      .parse(req.body);
    res.json(vault!.setTitle(b.path, b.title, b.expectedHash));
  });
  app.post("/api/note/trash", (req, res) => {
    const b = route.extend({ expectedHash: hashSchema }).parse(req.body);
    res.json(vault!.trashNote(b.path, b.expectedHash));
  });
  app.post("/api/note/restore", (req, res) => {
    res.json(vault!.restoreDeletedNote(deletedNoteSchema.parse(req.body)));
  });
  app.put("/api/draft", (req, res) => {
    const b = save.parse(req.body);
    vault!.keepDraft(b.path, b.content, b.expectedHash);
    res.json({ saved: true });
  });
  app.delete("/api/draft", (req, res) => {
    const b = z
      .object({ path: relativePathSchema, content: z.string() })
      .parse(req.body);
    vault!.clearDraft(b.path, b.content);
    res.json({ ok: true });
  });
  app.post("/api/note/move", (req, res) => {
    const b = z
      .object({
        from: relativePathSchema,
        to: relativePathSchema,
        expectedHash: hashSchema,
        apply: z.boolean().default(false),
      })
      .parse(req.body);
    res.json(vault!.move(b.from, b.to, b.expectedHash, b.apply));
  });
  app.get("/api/history", (req, res) =>
    res.json(vault!.history(route.parse(req.query).path)),
  );
  app.post("/api/history/restore", async (req, res) => {
    const b = z
      .object({
        path: relativePathSchema,
        id: z.string().uuid(),
        expectedHash: hashSchema,
      })
      .parse(req.body);
    const h = vault!.history(b.path).find((h) => h.id === b.id);
    if (!h) throw new AppError("历史副本不存在", 404);
    res.json(
      await saveNote(
        b.path,
        vault!.read(b.path).owner === "paperdesk"
          ? parseHistoryBody(h.content)
          : h.content,
        b.expectedHash,
      ),
    );
  });
  app.get("/api/relations", (req, res) => {
    const p = route.parse(req.query).path;
    res.json(relatedNotes(vault!, p));
  });
  app.get("/api/resolve-link", (req, res) => {
    const input = z
      .object({
        path: relativePathSchema,
        target: z.string().max(8192),
        style: z.enum(["wiki", "markdown"]),
      })
      .parse(req.query);
    const resolved = vault!.resolveLink(input.target, input.path, input.style);
    const outside = Boolean(
      resolved &&
        vault!.scopePath &&
        !resolved.startsWith(vault!.scopePath + "/"),
    );
    res.json({ path: outside ? null : resolved, outside });
  });
  app.post("/api/assets", (req, res) => {
    const b = z
      .object({ data: z.string().max(28 * 1024 * 1024) })
      .parse(req.body);
    res.status(201).json(captures!.asset(decodeBase64(b.data)));
  });
  app.get("/api/assets", (req, res) => {
    const p = route.parse(req.query).path;
    if (!/\.(png|jpe?g|webp|svg|pdf)$/i.test(p))
      throw new AppError("不支持此附件类型");
    const bytes = fs.readFileSync(vault!.absolute(p));
    if (/\.pdf$/i.test(p)) {
      if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-")))
        throw new AppError("无效的 PDF 文件");
      res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Disposition", "inline");
      res.type("application/pdf").send(bytes);
      return;
    }
    if (/\.svg$/i.test(p)) {
      validateSafeSvg(bytes);
      res.setHeader(
        "Content-Security-Policy",
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      );
      res.type("image/svg+xml; charset=utf-8").send(bytes);
      return;
    }
    const { mime } = detectImage(bytes);
    res.type(mime).send(bytes);
  });
  app.get("/api/assets/local-path", (req, res) => {
    if (
      !options.desktop ||
      !authorized(req.get("Authorization")?.replace(/^Bearer /, ""))
    )
      throw new AppError("请在桌面工作台打开本地附件", 403);
    const p = route.parse(req.query).path;
    if (!/\.pdf$/i.test(p)) throw new AppError("仅支持打开 PDF 附件");
    const filePath = vault!.absolute(p);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile())
      throw new AppError("找不到本地 PDF 文件", 404);
    res.json({ filePath });
  });
  app.get("/api/assets/interactive-embed", (req, res) => {
    const input = z
      .object({
        path: relativePathSchema,
        target: z.string().max(8192),
        frame: z.string().max(64).default(""),
      })
      .parse(req.query);
    try {
      const html = readInteractiveAttachment(vault!, input.path, input.target);
      for (const [k, v] of Object.entries(INTERACTIVE_EMBED_HEADERS))
        res.setHeader(k, v);
      res.send(prepareEmbeddedInteractiveHtml(html, input.frame));
    } catch (error) {
      const status = error instanceof AppError ? error.status : 400;
      const message =
        error instanceof Error ? error.message : "无法加载互动演示";
      for (const [k, v] of Object.entries(INTERACTIVE_EMBED_HEADERS))
        res.setHeader(k, v);
      const safeMsg = message
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;");
      res
        .status(status)
        .send(
          prepareEmbeddedInteractiveHtml(
            `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>body{margin:0;padding:12px 14px;font:13px/1.5 system-ui,sans-serif;color:#6c5740;background:#faf7f0;}</style><body>${safeMsg}</body></html>`,
            input.frame,
          ),
        );
    }
  });
  app.get("/api/assets/interactive", (req, res) => {
    if (
      !options.desktop ||
      !authorized(req.get("Authorization")?.replace(/^Bearer /, ""))
    )
      throw new AppError("请从桌面工作台打开互动演示", 403);
    const input = z
      .object({ path: relativePathSchema, target: z.string().max(8192) })
      .strict()
      .parse(req.query);
    res.json({
      html: readInteractiveAttachment(vault!, input.path, input.target),
    });
  });
  const taskIdSchema = z.union([z.literal("history"), z.string().uuid()]);
  app.get("/api/collection-tasks", (_req, res) => res.json(captures!.tasks()));
  app.post("/api/collection-tasks", (req, res) => {
    const b = z
      .object({ name: z.string().trim().min(1).max(100) })
      .strict()
      .parse(req.body);
    res.status(201).json(captures!.createTask(b.name));
  });
  app.post("/api/collection-tasks/state", (req, res) => {
    const b = z
      .object({ taskId: taskIdSchema, ended: z.boolean() })
      .strict()
      .parse(req.body);
    res.json(captures!.setTaskEnded(b.taskId, b.ended));
  });
  app.get("/api/captures", (req, res) => {
    const query = z
      .object({
        deleted: z.enum(["true", "false"]).optional(),
        taskId: taskIdSchema.optional(),
      })
      .parse(req.query);
    res.json(captures!.list(query.deleted === "true", query.taskId));
  });
  for (const action of ["trash", "restore"] as const) {
    app.post(`/api/captures/${action}`, (req, res) => {
      const { ids, taskId } = z
        .object({
          ids: z.array(z.string().uuid()).min(1).max(100),
          taskId: taskIdSchema.default("history"),
        })
        .strict()
        .parse(req.body);
      res.json(captures!.setDeleted(ids, action === "trash", taskId));
    });
  }
  app.post("/api/captures", (req, res) => {
    const b = z
      .object({
        title: z.string().min(1).max(200),
        text: z.string().max(500000).default(""),
        requestId: z.string().uuid().optional(),
        taskId: taskIdSchema.default("history"),
        image: z
          .string()
          .max(28 * 1024 * 1024)
          .optional(),
      })
      .parse(req.body);
    res.status(201).json(captures!.add(b));
  });
  app.post("/api/captures/document", (req, res) => {
    const b = z
      .object({
        title: z.string().max(200).optional(),
        filename: z.string().min(1).max(500),
        data: z
          .string()
          .min(1)
          .max(70 * 1024 * 1024),
        note: z.string().max(50000).default(""),
        requestId: z.string().uuid().optional(),
        taskId: taskIdSchema.default("history"),
      })
      .parse(req.body);
    res.status(201).json(captures!.addDocument(b));
  });
  app.get("/api/jobs", (_req, res) => res.json(processing!.list()));
  const batchInputSchema = z.object({
    taskId: taskIdSchema.default("history"),
    sourceIds: z.array(z.string().uuid()),
    referencePaths: z.array(relativePathSchema).default([]),
    executor: batchExecutorSchema,
    codexOptions: codexOptionsSchema.optional(),
    instruction: z.string().max(10000).default(""),
    researchSelection: researchSelectionSchema.optional(),
    expectedPreviewHash: hashSchema.optional(),
  });
  app.post("/api/jobs/preview", (req, res) => {
    const b = batchInputSchema.parse(req.body);
    res.json(
      processing!.preview(
        b.sourceIds,
        b.referencePaths,
        b.executor,
        b.instruction,
        b.researchSelection,
        b.taskId,
        b.codexOptions,
      ),
    );
  });
  app.post("/api/note/optimize/preview", (req, res) => {
    const input = noteOptimizationInputSchema.parse(req.body);
    res.json(processing!.previewNoteOptimization(input));
  });
  app.post("/api/note/optimize", async (req, res) => {
    const { expectedPreviewHash, requestId, ...input } =
      noteOptimizationInputSchema
        .extend({
          expectedPreviewHash: hashSchema,
          requestId: z.string().uuid(),
        })
        .parse(req.body);
    const job = processing!.createNoteOptimization(
      input,
      expectedPreviewHash,
      requestId,
    );
    res.status(202).json(await processing!.run(job.id));
  });
  app.post("/api/jobs", (req, res) => {
    const b = batchInputSchema.parse(req.body);
    res
      .status(201)
      .json(
        processing!.create(
          b.sourceIds,
          b.referencePaths,
          b.executor,
          b.instruction,
          b.researchSelection,
          b.expectedPreviewHash,
          b.taskId,
          b.codexOptions,
        ),
      );
  });
  app.post("/api/jobs/:id/run", async (req, res) =>
    res.json(await processing!.run(String(req.params.id))),
  );
  app.post("/api/jobs/:id/pause", (req, res) =>
    res.json(processing!.cancel(String(req.params.id))),
  );
  app.post("/api/jobs/:id/share", (req, res) => {
    const j = processing!.get(String(req.params.id));
    if (j.executor !== "codex") throw new AppError("此任务使用 API");
    processing!.assertSources(j.snapshot);
    db!
      .prepare("UPDATE jobs SET state='shared',error=NULL WHERE id=?")
      .run(j.id);
    res.json(processing!.get(j.id));
  });
  app.get("/api/proposals", (_req, res) => res.json(processing!.proposals()));
  app.get("/api/codex/conversation", (req, res) => {
    const { jobId, brief } = z
      .object({ jobId: z.string().uuid(), brief: z.literal("1").optional() })
      .parse(req.query);
    res.json(processing!.conversation(jobId, brief !== "1"));
  });
  app.post("/api/note-chat/context", (req, res) => {
    const input = noteChatContextRequestSchema.parse(req.body);
    res.json(noteChat!.previewContext(input));
  });
  app.get("/api/note-chat/sessions", (req, res) => {
    const { path: notePath } = route.parse(req.query);
    res.json({ sessions: noteChat!.listSessions(notePath) });
  });
  app.post("/api/note-chat/sessions", (req, res) => {
    const body = z
      .object({
        notePath: relativePathSchema,
        title: z.string().max(80).optional(),
      })
      .parse(req.body);
    res
      .status(201)
      .json({ session: noteChat!.createSession(body.notePath, body.title) });
  });
  app.get("/api/note-chat/sessions/:id", (req, res) => {
    res.json({ session: noteChat!.getSession(String(req.params.id)) });
  });
  app.delete("/api/note-chat/sessions/:id", (req, res) => {
    noteChat!.deleteSession(String(req.params.id));
    res.json({ ok: true });
  });
  app.post("/api/note-chat/sessions/:id/turns", (req, res) => {
    const input = noteChatTurnInputSchema.parse(req.body);
    res
      .status(202)
      .json({ session: noteChat!.sendTurn(String(req.params.id), input) });
  });
  app.post("/api/note-chat/sessions/:id/stop", (req, res) => {
    res.json({ session: noteChat!.stopTurn(String(req.params.id)) });
  });
  app.post("/api/proposals/:id/continue", async (req, res) => {
    const { feedback, expectedHash, requestId, review } = z
      .object({
        feedback: z.string().trim().min(1).max(10000),
        expectedHash: hashSchema,
        requestId: z.string().uuid(),
        review: codexReviewInputSchema.optional(),
      })
      .parse(req.body);
    const job = processing!.continueWithCodex(
      z.string().uuid().parse(req.params.id),
      feedback,
      expectedHash,
      requestId,
      review,
    );
    res
      .status(202)
      .json(
        review && job.state !== "queued" ? job : await processing!.run(job.id),
      );
  });
  app.put("/api/proposals/:id", (req, res) => {
    const b = z
      .object({ markdown: z.string().max(500000), expectedHash: hashSchema })
      .parse(req.body);
    res.json(
      processing!.edit(String(req.params.id), b.markdown, b.expectedHash),
    );
  });
  app.post("/api/proposals/:id/accept", async (req, res) => {
    const b = z
      .object({
        markdown: z.string().max(500000),
        expectedHash: hashSchema,
        folder: relativePathSchema.optional(),
      })
      .parse(req.body);
    res.json(
      await processing!.accept(
        String(req.params.id),
        b.markdown,
        saveNote,
        b.expectedHash,
        b.folder,
      ),
    );
  });
  app.post("/api/proposals/:id/rebase", (req, res) => {
    const b = z
      .object({ expectedHash: hashSchema, targetHash: hashSchema })
      .parse(req.body);
    res.json(
      processing!.rebase(String(req.params.id), b.expectedHash, b.targetHash),
    );
  });
  app.post("/api/proposals/:id/reject", (req, res) =>
    res.json(processing!.reject(String(req.params.id))),
  );
  app.get("/api/settings", (_req, res) => {
    const row = db!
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
          const row = db!
            .prepare("SELECT value FROM settings WHERE key='research-profile'")
            .get() as any;
          return researchSelectionSchema.parse(
            row ? JSON.parse(row.value) : GENERAL_PROFILE,
          );
        } catch {
          return GENERAL_PROFILE;
        }
      })(),
      paperdesk: paperdesk!.profile(),
      encrypted: Boolean(options.encrypt),
    });
  });
  app.get("/api/settings/codex-cli", async (req, res) => {
    const refresh = req.query.refresh === "1";
    const status = options.desktop ? await cliStatus(refresh) : "unavailable";
    const catalog =
      status === "ready" && req.query.catalog === "1"
        ? await cliCatalog(refresh)
        : undefined;
    res.json({ status, catalog, defaults: readCodexDefaults() });
  });
  app.put("/api/settings/codex-cli", (req, res) => {
    if (!options.desktop)
      throw new AppError("请在桌面工作台保存 Codex CLI 默认配置", 409);
    const defaults = codexOptionsSchema.parse(req.body);
    atomicWrite(codexDefaultsPath, JSON.stringify(defaults));
    res.json(defaults);
  });
  app.get("/api/settings/antigravity-cli", async (req, res) => {
    if (!options.desktop) {
      res.json({ status: "unavailable", defaults: readAntigravityDefaults() });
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
      defaults: readAntigravityDefaults(),
    });
  });
  app.put("/api/settings/antigravity-cli", (req, res) => {
    if (!options.desktop)
      throw new AppError("请在桌面工作台保存 Antigravity CLI 默认配置", 409);
    const defaults = codexOptionsSchema.parse(req.body);
    atomicWrite(antigravityDefaultsPath, JSON.stringify(defaults));
    res.json(defaults);
  });
  app.put("/api/settings/provider", async (req, res) => {
    const config = validateProvider(providerSchema.parse(req.body));
    if (!options.encrypt || options.secureStorage === false)
      throw new AppError("请在桌面应用中保存密钥；浏览器开发入口不保存凭据");
    const previous = db!
      .prepare("SELECT value FROM settings WHERE key='provider'")
      .get() as any;
    const secret = config.apiKey
      ? await options.encrypt(config.apiKey)
      : previous
        ? JSON.parse(previous.value).secret
        : null;
    if (!secret) throw new AppError("请输入 API 密钥");
    const { apiKey, ...publicConfig } = config;
    db!
      .prepare(
        "INSERT INTO settings VALUES('provider',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify({ ...publicConfig, secret }));
    res.json({ saved: true });
  });
  app.put("/api/settings/appearance", (req, res) => {
    const b = z.object({ theme: themeInputSchema }).parse(req.body);
    const theme = normalizeTheme(b.theme);
    db!
      .prepare(
        "INSERT INTO settings VALUES('theme',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify(theme));
    res.json({ theme });
  });
  app.get("/api/ai/guidance", (_req, res) => {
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
  app.post("/api/settings/provider/test", async (req, res) => {
    const config = validateProvider(providerSchema.parse(req.body));
    if (!config.apiKey) config.apiKey = (await getProvider()).apiKey;
    const start = Date.now();
    const output = await callProvider(config, "只回复：连接正常");
    res.json({ output, elapsedMs: Date.now() - start });
  });
  app.put("/api/settings/paperdesk", async (req, res) =>
    res.json(
      await paperdesk!.bind(
        z.object({ baseUrl: z.string().url() }).parse(req.body).baseUrl,
      ),
    ),
  );
  app.get("/api/paperdesk/issues", (_req, res) =>
    res.json(
      captures!.issues.filter((item) => !captures!.reviews.owner(item.id)),
    ),
  );
  const reviewRequest = z.object({ sourceId: z.string().uuid() });
  app.get("/api/paperdesk/review", (req, res) => {
    res.json({
      ...captures!.reviews.details(reviewRequest.parse(req.query).sourceId),
      canCompare: !!comparison,
    });
  });
  const compareRequest = reviewRequest.extend({
    engine: z.enum(["codex-cli", "api"]),
  });
  app.post("/api/paperdesk/review/preview", async (req, res) => {
    if (!comparison) throw new AppError("当前未启用独立 AI 核对", 409);
    const { sourceId, engine } = compareRequest.strict().parse(req.body);
    res.json(await comparison.preview(sourceId, engine));
  });
  app.post("/api/paperdesk/review/compare", async (req, res) => {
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
  app.post("/api/paperdesk/review/cancel", (req, res) => {
    const { sourceId, ticket } = reviewRequest
      .extend({ ticket: z.string().uuid() })
      .strict()
      .parse(req.body);
    comparison?.cancel(sourceId, ticket);
    res.json({ ok: true });
  });
  app.post("/api/paperdesk/review/open", async (req, res) => {
    res.json(
      await captures!.reviews.begin(
        reviewRequest.parse(req.body).sourceId,
        paperdesk!,
      ),
    );
  });
  app.post("/api/paperdesk/review/confirm", async (req, res) => {
    const { sourceId, ticket } = reviewRequest
      .extend({ ticket: z.string().uuid(), confirmed: z.literal(true) })
      .strict()
      .parse(req.body);
    res.json(await captures!.reviews.confirm(sourceId, ticket, paperdesk!));
  });
  app.get("/api/paperdesk/source", async (req, res) => {
    const b = z
      .object({
        sourceId: z.string().uuid(),
      })
      .parse(req.query);
    const source = captures!.snapshot(b.sourceId);
    if (source.ref.transferId || captures!.reviews.bySource(source.id)) {
      const info = captures!.reviews.inspect(source.id);
      if (!["valid", "reviewed"].includes(info.status))
        throw new AppError(info.reason, 409, "SOURCE_REVIEW_REQUIRED");
    }
    res.json({
      url: await paperdesk!.sourceUrl(source.ref),
    });
  });
  app.get("/api/mcp/batches", (_req, res) =>
    res.json(
      processing!
        .list()
        .filter(
          (j) =>
            j.executor === "codex" && ["shared", "review"].includes(j.state),
        )
        .filter((j) => {
          try {
            processing!.assertSources(j.snapshot);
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
    ),
  );
  const shared = (id: string) => {
    const job = processing!.get(id);
    if (job.executor !== "codex" || !["shared", "review"].includes(job.state))
      throw new AppError("这批材料尚未共享或已撤回", 403);
    processing!.assertSources(job.snapshot);
    return job;
  };
  app.get("/api/mcp/batches/:id", (req, res) =>
    res.json(shared(String(req.params.id)).snapshot),
  );
  app.get("/api/mcp/batches/:id/images/:sourceId", (req, res) => {
    const j = shared(String(req.params.id)),
      item = j.snapshot.sources.find((s) => s.id === req.params.sourceId);
    if (!item) throw new AppError("材料不在共享批次中", 403);
    const bytes = captures!.image(item.ref);
    res.json({ mimeType: item.ref.mime, data: bytes.toString("base64") });
  });
  app.get("/api/mcp/batches/:id/sources/:sourceId/figures", (req, res) => {
    const j = shared(String(req.params.id)),
      item = j.snapshot.sources.find((s) => s.id === req.params.sourceId);
    if (!item) throw new AppError("材料不在共享批次中", 403);
    res.json({ figures: captures!.sourceFigures(item.id) });
  });
  app.post("/api/mcp/batches/:id/proposals", (req, res) => {
    const j = shared(String(req.params.id));
    const b = z
      .object({
        requestId: z.string().min(1).max(200),
        inputHash: hashSchema,
        proposal: z.unknown(),
      })
      .parse(req.body);
    res.json(processing!.submit(j.id, b.requestId, b.proposal, b.inputHash));
  });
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
function parseHistoryBody(content: string) {
  return paperdeskBody(content);
}
