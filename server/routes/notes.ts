import { Router } from "express";
import fs from "node:fs";
import { z } from "zod";
import {
  childNoteParentSchema,
  deletedFolderSchema,
  deletedNoteSchema,
  hashSchema,
  relativePathSchema,
} from "../../shared/contracts.ts";
import {
  recoveryIdentitySchema,
  recoveryRecordSchema,
} from "../../shared/recovery.ts";
import {
  AppError,
  decodeBase64,
  detectImage,
  validateSafeSvg,
} from "../files.ts";
import {
  INTERACTIVE_EMBED_HEADERS,
  prepareEmbeddedInteractiveHtml,
  readInteractiveAttachment,
} from "../interactive-attachments.ts";
import { relatedNotes } from "../relations.ts";
import {
  expandInlineDataImages,
  parseHistoryBody,
  routePathSchema,
  saveNote,
  saveNoteSchema,
  type ApiContext,
} from "./context.ts";

export function createNotesRouter(getCtx: () => ApiContext) {
  const router = Router();
  const folderName = z.string().trim().min(1).max(60);

  router.get("/recovery", (_req, res) =>
    res.json({ records: getCtx().recovery.list() }),
  );
  router.put("/recovery", (req, res) => {
    const b = z
      .object({
        record: recoveryRecordSchema,
        expectedHash: hashSchema.nullable(),
      })
      .parse(req.body);
    res.json(getCtx().recovery.save(b.record, b.expectedHash));
  });
  router.delete("/recovery", (req, res) => {
    const b = z
      .object({
        identity: recoveryIdentitySchema,
        expectedHash: hashSchema.nullable(),
      })
      .parse(req.body);
    getCtx().recovery.clear(b.identity, b.expectedHash);
    res.json({ ok: true });
  });

  router.get("/notes", (req, res) => {
    const { q, scope, folder } = z
      .object({
        q: z.string().default(""),
        scope: z.enum(["workbench", "vault"]).default("vault"),
        folder: relativePathSchema.optional(),
      })
      .parse(req.query);
    res.json(getCtx().vault.search(q, scope, folder));
  });
  router.get("/folders", (_req, res) => res.json(getCtx().vault.noteFolders()));
  router.post("/folders", (req, res) => {
    const { name, parent } = z
      .object({
        name: folderName,
        parent: relativePathSchema.optional(),
      })
      .parse(req.body);
    res.status(201).json(getCtx().vault.createNoteFolder(name, parent));
  });
  router.post("/folders/rename", (req, res) => {
    const { path, name } = routePathSchema
      .extend({ name: folderName })
      .parse(req.body);
    res.json(getCtx().vault.renameNoteFolder(path, name));
  });
  router.get("/folders/trash", (req, res) => {
    res.json(
      getCtx().vault.previewFolderTrash(routePathSchema.parse(req.query).path),
    );
  });
  router.post("/folders/trash", (req, res) => {
    const { path, expectedHash } = routePathSchema
      .extend({ expectedHash: hashSchema })
      .parse(req.body);
    res.json(getCtx().vault.trashFolder(path, expectedHash));
  });
  router.post("/folders/restore", (req, res) => {
    res.json(getCtx().vault.restoreFolder(deletedFolderSchema.parse(req.body)));
  });

  router.post("/refresh", (req, res) => {
    const ctx = getCtx();
    if (req.body?.incremental === true) {
      ctx.scanBackground();
      return res.json({ ok: true });
    }
    const scan = ctx.vault.scan(),
      imports = ctx.captures.importPaperdesk();
    ctx.processing.rebuildProposals();
    res.json({ notes: scan.notes, warnings: scan.warnings, imports });
  });

  router.get("/note", (req, res) =>
    res.json(getCtx().vault.read(routePathSchema.parse(req.query).path)),
  );
  router.post("/notes", (req, res) => {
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
      res
        .status(201)
        .json(getCtx().vault.createChild(b.title, b.noteType, b.parent));
      return;
    }
    res
      .status(201)
      .json(getCtx().vault.create(b.title, b.noteType, undefined, b.folder));
  });
  router.post("/notes/import", (req, res) => {
    const ctx = getCtx();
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
    const preparedContent = expandInlineDataImages(ctx.captures, b.content);
    res.status(201).json(
      ctx.vault.importMarkdown({
        ...b,
        content: preparedContent,
      }),
    );
  });
  router.put("/note", async (req, res) => {
    const b = saveNoteSchema.parse(req.body);
    res.json(await saveNote(getCtx(), b.path, b.content, b.expectedHash));
  });
  router.post("/note/title", (req, res) => {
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
    res.json(getCtx().vault.setTitle(b.path, b.title, b.expectedHash));
  });
  router.post("/note/trash", (req, res) => {
    const b = routePathSchema
      .extend({ expectedHash: hashSchema })
      .parse(req.body);
    res.json(getCtx().vault.trashNote(b.path, b.expectedHash));
  });
  router.post("/note/restore", (req, res) => {
    res.json(
      getCtx().vault.restoreDeletedNote(deletedNoteSchema.parse(req.body)),
    );
  });
  router.put("/draft", (req, res) => {
    const b = saveNoteSchema.parse(req.body);
    getCtx().vault.keepDraft(b.path, b.content, b.expectedHash);
    res.json({ saved: true });
  });
  router.delete("/draft", (req, res) => {
    const b = z
      .object({ path: relativePathSchema, content: z.string() })
      .parse(req.body);
    getCtx().vault.clearDraft(b.path, b.content);
    res.json({ ok: true });
  });
  router.post("/note/move", (req, res) => {
    const b = z
      .object({
        from: relativePathSchema,
        to: relativePathSchema,
        expectedHash: hashSchema,
        apply: z.boolean().default(false),
      })
      .parse(req.body);
    res.json(getCtx().vault.move(b.from, b.to, b.expectedHash, b.apply));
  });
  router.get("/history", (req, res) =>
    res.json(getCtx().vault.history(routePathSchema.parse(req.query).path)),
  );
  router.post("/history/restore", async (req, res) => {
    const ctx = getCtx();
    const b = z
      .object({
        path: relativePathSchema,
        id: z.string().uuid(),
        expectedHash: hashSchema,
      })
      .parse(req.body);
    const h = ctx.vault.history(b.path).find((entry) => entry.id === b.id);
    if (!h) throw new AppError("历史副本不存在", 404);
    res.json(
      await saveNote(
        ctx,
        b.path,
        ctx.vault.read(b.path).owner === "paperdesk"
          ? parseHistoryBody(h.content)
          : h.content,
        b.expectedHash,
      ),
    );
  });
  router.get("/relations", (req, res) => {
    const p = routePathSchema.parse(req.query).path;
    res.json(relatedNotes(getCtx().vault, p));
  });
  router.get("/resolve-link", (req, res) => {
    const ctx = getCtx();
    const input = z
      .object({
        path: relativePathSchema,
        target: z.string().max(8192),
        style: z.enum(["wiki", "markdown"]),
      })
      .parse(req.query);
    const resolved = ctx.vault.resolveLink(
      input.target,
      input.path,
      input.style,
    );
    const outside = Boolean(
      resolved &&
        ctx.vault.scopePath &&
        !resolved.startsWith(ctx.vault.scopePath + "/"),
    );
    res.json({ path: outside ? null : resolved, outside });
  });

  router.post("/assets", (req, res) => {
    const b = z
      .object({ data: z.string().max(28 * 1024 * 1024) })
      .parse(req.body);
    res.status(201).json(getCtx().captures.asset(decodeBase64(b.data)));
  });
  router.get("/assets", (req, res) => {
    const p = routePathSchema.parse(req.query).path;
    if (!/\.(png|jpe?g|webp|svg|pdf)$/i.test(p))
      throw new AppError("不支持此附件类型");
    const bytes = fs.readFileSync(getCtx().vault.absolute(p));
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
  router.get("/assets/local-path", (req, res) => {
    const ctx = getCtx();
    if (
      !ctx.desktop ||
      !ctx.authorized(req.get("Authorization")?.replace(/^Bearer /, ""))
    )
      throw new AppError("请在桌面工作台打开本地附件", 403);
    const p = routePathSchema.parse(req.query).path;
    if (!/\.pdf$/i.test(p)) throw new AppError("仅支持打开 PDF 附件");
    const filePath = ctx.vault.absolute(p);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile())
      throw new AppError("找不到本地 PDF 文件", 404);
    res.json({ filePath });
  });
  router.get("/assets/interactive-embed", (req, res) => {
    const input = z
      .object({
        path: relativePathSchema,
        target: z.string().max(8192),
        frame: z.string().max(64).default(""),
      })
      .parse(req.query);
    try {
      const html = readInteractiveAttachment(
        getCtx().vault,
        input.path,
        input.target,
      );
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
  router.get("/assets/interactive", (req, res) => {
    const ctx = getCtx();
    if (
      !ctx.desktop ||
      !ctx.authorized(req.get("Authorization")?.replace(/^Bearer /, ""))
    )
      throw new AppError("请从桌面工作台打开互动演示", 403);
    const input = z
      .object({ path: relativePathSchema, target: z.string().max(8192) })
      .strict()
      .parse(req.query);
    res.json({
      html: readInteractiveAttachment(ctx.vault, input.path, input.target),
    });
  });

  return router;
}
