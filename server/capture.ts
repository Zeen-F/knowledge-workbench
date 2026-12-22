import fs from "node:fs";
import path from "node:path";
import { answerBody, answerRef, answerTitle } from "./answer-packet.ts";
import type { AnswerPacket } from "../shared/contracts.ts";
import { randomUUID } from "node:crypto";
import {
  sourceRefSchema,
  type Capture,
  type CollectionTask,
  type SourceRef,
} from "../shared/contracts.ts";
import {
  AppError,
  atomicWrite,
  decodeBase64,
  detectDocument,
  detectImage,
  digest,
  now,
  readUtf8,
  safePath,
  slug,
  validateSafeSvg,
} from "./files.ts";
import { formatMarkdown } from "./markdown.ts";
import type { Vault } from "./vault.ts";

import { SourceReviews } from "./source-review.ts";
import {
  evidenceMarkdown,
  exportsPath,
  readPacket,
  fileProblem,
} from "./source-packet.ts";

// Legacy sources with no task remain in history, even when new tasks exist.
const sourceTask =
  "COALESCE(NULLIF(json_extract(s.ref, '$.taskId'), ''), 'history')";

type TransferBinding = {
  transfer_id: string;
  owner: string;
  path: string | null;
  asset: string | null;
  revision: number | null;
};
export class Captures {
  readonly reviews: SourceReviews;
  constructor(public vault: Vault) {
    this.reviews = new SourceReviews(vault);
  }
  task(id: string) {
    if (id === "history")
      return { id, name: "未分类 / 历史收集", ended: false };
    const row = this.vault.db
      .prepare("SELECT * FROM collection_tasks WHERE id=?")
      .get(id) as any;
    if (!row) throw new AppError("收集任务不存在", 404);
    return {
      id: row.id,
      name: row.name,
      ended: Boolean(row.ended),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  tasks(): CollectionTask[] {
    if (process.env.KWB_LEGACY_TASK_COUNTS === "1") {
      const rows = this.vault.db
        .prepare(
          "SELECT id FROM collection_tasks ORDER BY updated_at DESC,rowid DESC",
        )
        .all();
      return rows.map(({ id }) => {
        const task = this.task(String(id));
        return {
          ...task,
          count: this.list().filter(
            (item) => (item.ref.taskId || "history") === id,
          ).length,
        } as CollectionTask;
      });
    }
    const rows = this.vault.db
      .prepare(
        `
      WITH counts AS (
        SELECT ${sourceTask} AS task_id, count(*) AS total
        FROM sources s
        WHERE NOT EXISTS (SELECT 1 FROM capture_trash WHERE source_id = s.id)
        GROUP BY task_id
      )
      SELECT t.id, t.name, t.ended, t.created_at AS createdAt, t.updated_at AS updatedAt,
             COALESCE(c.total, 0) AS count
      FROM collection_tasks t LEFT JOIN counts c ON c.task_id = t.id
      ORDER BY t.updated_at DESC, t.rowid DESC`,
      )
      .all();
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      ended: Boolean(row.ended),
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt),
      count: Number(row.count),
    }));
  }
  createTask(name: string) {
    name = name.trim();
    if (!name || name.length > 100)
      throw new AppError("请输入 1 至 100 字的任务名称");
    const id = randomUUID(),
      time = now();
    this.vault.db
      .prepare("INSERT INTO collection_tasks VALUES(?,?,?,?,0)")
      .run(id, name, time, time);
    return this.task(id);
  }
  setTaskEnded(id: string, ended: boolean) {
    this.task(id);
    if (id === "history") return this.task(id);
    this.vault.db
      .prepare("UPDATE collection_tasks SET ended=?,updated_at=? WHERE id=?")
      .run(ended ? 1 : 0, now(), id);
    return this.task(id);
  }
  assertScope(ids: string[], taskId = "history") {
    this.task(taskId);
    for (const id of ids)
      if ((this.get(id).ref.taskId || "history") !== taskId)
        throw new AppError("材料不属于当前收集任务，请重新选择", 409);
  }

  asset(bytes: Buffer) {
    const { mime, ext } = detectImage(bytes),
      hash = digest(bytes),
      relative = `${this.vault.managed}/Assets/${hash}.${ext}`,
      file = this.vault.absolute(relative);
    if (fs.existsSync(file)) {
      if (digest(fs.readFileSync(file)) !== hash)
        throw new AppError("已有附件与校验值不一致，请核对文件", 409);
    } else atomicWrite(file, bytes, true);
    this.vault.db
      .prepare("INSERT OR IGNORE INTO assets VALUES(?,?,?,?)")
      .run(hash, relative, mime, bytes.length);
    return { assetPath: relative, sha256: hash, mime };
  }
  svgAsset(bytes: Buffer, filename?: string) {
    validateSafeSvg(bytes);
    const hash = digest(bytes);
    const relative = filename
      ? `${this.vault.managed}/Assets/${filename}`
      : `${this.vault.managed}/Assets/${hash}.svg`;
    const file = this.vault.absolute(relative);
    if (fs.existsSync(file)) {
      if (digest(fs.readFileSync(file)) !== hash) {
        if (!filename)
          throw new AppError("已有附件与校验值不一致，请核对文件", 409);
        atomicWrite(file, bytes, false);
      }
    } else atomicWrite(file, bytes, true);
    this.vault.db
      .prepare("INSERT OR IGNORE INTO assets VALUES(?,?,?,?)")
      .run(hash, relative, "image/svg+xml", bytes.length);
    return {
      assetPath: relative,
      sha256: hash,
      mime: "image/svg+xml" as const,
    };
  }
  documentAsset(bytes: Buffer, ext: string, mime: string) {
    const hash = digest(bytes),
      relative = `${this.vault.managed}/Assets/${hash}.${ext}`,
      file = this.vault.absolute(relative);
    if (fs.existsSync(file)) {
      if (digest(fs.readFileSync(file)) !== hash)
        throw new AppError("已有附件与校验值不一致，请核对文件", 409);
    } else atomicWrite(file, bytes, true);
    this.vault.db
      .prepare("INSERT OR IGNORE INTO assets VALUES(?,?,?,?)")
      .run(hash, relative, mime, bytes.length);
    return { assetPath: relative, sha256: hash, mime };
  }
  sourceFigures(id: string) {
    const file = path.join(this.vault.dataDir, "source-figures", id + ".json");
    if (!fs.existsSync(file)) return [];
    return JSON.parse(readUtf8(file));
  }
  addDocument({
    title,
    filename,
    data,
    note = "",
    requestId,
    taskId = "history",
  }: {
    title?: string;
    filename: string;
    data: string;
    note?: string;
    requestId?: string;
    taskId?: string;
  }) {
    if (this.task(taskId).ended) throw new AppError("请先继续该收集任务", 409);
    const baseName = path.basename(filename).trim();
    if (!baseName) throw new AppError("请提供有效的文件名");
    const encoded = data.replace(/^data:[^;]+;base64,/, "");
    const bytes = Buffer.from(encoded, "base64");
    const detected = detectDocument(bytes, baseName);
    const docTitle =
      (title || "").trim() || baseName.replace(/\.[^.]+$/, "") || "导入文档";
    const id = requestId || randomUUID();
    const requestHash = digest(
      JSON.stringify({
        docTitle,
        baseName,
        sha256: digest(bytes),
        note,
        ...(taskId !== "history" ? { taskId } : {}),
      }),
    );
    const requestFile = path.join(
      this.vault.dataDir,
      "capture-requests",
      id + ".json",
    );
    let capturedAt = now();
    if (requestId && fs.existsSync(requestFile)) {
      const receipt = JSON.parse(readUtf8(requestFile));
      if (receipt.hash !== requestHash)
        throw new AppError("文档导入标识已用于其他内容", 409);
      capturedAt = receipt.capturedAt;
    } else if (requestId) {
      atomicWrite(
        requestFile,
        JSON.stringify({ hash: requestHash, capturedAt }),
      );
    }
    const stored = this.documentAsset(bytes, detected.ext, detected.mime);
    let bodyText = "";
    let embeddedFigures = 0;
    let strippedInlineData = false;
    let pageCount: number | undefined;
    let turns: number | undefined;
    const figureManifest: Array<{
      id: string;
      line: number;
      kind: string;
      assetPath?: string;
      sha256?: string;
      alt: string;
      labels?: string[];
    }> = [];

    if (detected.kind === "markdown") {
      const rawText = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
      const lines = rawText.replace(/\r\n/g, "\n").split("\n");
      let qCount = 0;
      let aCount = 0;
      const cleanedLines = lines.map((line, idx) => {
        const lineNo = idx + 1;
        const trimmed = line.trim();
        if (/^(?:\*\*)?Q\s*[:：](?:\*\*)?$/.test(trimmed)) qCount++;
        else if (/^(?:\*\*)?A\s*[:：](?:\*\*)?$/.test(trimmed)) aCount++;
        if (!line.includes("data:image/")) return line;
        return line.replace(
          /!\[([^\]]*)\]\((data:image\/[^\s)]+)\)|(data:image\/[^\s<>)]+)/gi,
          (_all, alt = "", imgUri?: string, bareUri?: string) => {
            const uri = imgUri || bareUri || "";
            strippedInlineData = true;
            embeddedFigures++;
            const figId = `F${String(embeddedFigures).padStart(3, "0")}`;
            const comma = uri.indexOf(",");
            const header = comma >= 0 ? uri.slice(0, comma).toLowerCase() : "";
            const payload = comma >= 0 ? uri.slice(comma + 1) : "";
            if (header.startsWith("data:image/svg+xml")) {
              try {
                const decoded = header.includes(";base64")
                  ? Buffer.from(decodeURIComponent(payload), "base64")
                  : Buffer.from(decodeURIComponent(payload), "utf-8");
                const svgText = validateSafeSvg(decoded);
                const saved = this.svgAsset(decoded);
                const labels = [
                  ...svgText.matchAll(
                    /<(?:text|tspan|title|desc)\b[^>]*>([\s\S]*?)<\/(?:text|tspan|title|desc)>/gi,
                  ),
                ]
                  .map((m) =>
                    m[1]
                      .replace(/<[^>]+>/g, "")
                      .replace(/\s+/g, " ")
                      .trim(),
                  )
                  .filter(Boolean)
                  .slice(0, 40);
                figureManifest.push({
                  id: figId,
                  line: lineNo,
                  kind: "svg",
                  assetPath: saved.assetPath,
                  sha256: saved.sha256,
                  alt,
                  labels,
                });
                return `[内嵌图 ${figId} · svg · ${saved.assetPath}${alt ? ` · ${alt}` : ""}]`;
              } catch {
                figureManifest.push({
                  id: figId,
                  line: lineNo,
                  kind: "svg-unverified",
                  alt,
                });
                return `[内嵌图 ${figId} · svg（未通过静态校验）]`;
              }
            }
            if (
              header.includes(";base64") &&
              /^data:image\/(png|jpeg|webp)/i.test(header)
            ) {
              try {
                const decoded = Buffer.from(payload, "base64");
                const saved = this.asset(decoded);
                figureManifest.push({
                  id: figId,
                  line: lineNo,
                  kind: "image",
                  assetPath: saved.assetPath,
                  sha256: saved.sha256,
                  alt,
                });
                return `[内嵌图 ${figId} · image · ${saved.assetPath}${alt ? ` · ${alt}` : ""}]`;
              } catch {
                figureManifest.push({
                  id: figId,
                  line: lineNo,
                  kind: "image-invalid",
                  alt,
                });
                return `[内嵌图 ${figId} · image（解码失败）]`;
              }
            }
            figureManifest.push({
              id: figId,
              line: lineNo,
              kind: "embedded",
              alt,
            });
            return `[内嵌图 ${figId}]`;
          },
        );
      });
      if (qCount > 0 && qCount === aCount) turns = qCount;
      bodyText = cleanedLines.join("\n");
      if (bodyText.length > 1_500_000)
        throw new AppError("去内嵌图后正文仍超过 150 万字符，请分段导入", 413);
      if (figureManifest.length) {
        atomicWrite(
          path.join(this.vault.dataDir, "source-figures", id + ".json"),
          JSON.stringify(figureManifest, null, 2),
        );
      }
    } else {
      const latin = bytes.toString("latin1");
      const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
      if (pageMatches?.length) pageCount = pageMatches.length;
      else {
        const counts = [...latin.matchAll(/\/Count\s+(\d+)/g)].map((m) =>
          Number(m[1]),
        );
        if (counts.length) pageCount = Math.max(...counts);
      }
      bodyText = [
        `原文件：[[${stored.assetPath}|${baseName}]]`,
        `大小：${(bytes.length / (1024 * 1024)).toFixed(2)} MiB${pageCount ? ` · 约 ${pageCount} 页` : ""}`,
        "说明：PDF 原件已归档至知识库 Assets，需要逐页阅读与批注请在 Paperdesk 打开。",
      ].join("\n\n");
    }

    const ref = sourceRefSchema.parse({
      schema: "source-ref/v1",
      id,
      kind: detected.kind,
      capturedAt,
      title: docTitle,
      assetPath: stored.assetPath,
      sha256: stored.sha256,
      mime: detected.mime,
      document: {
        originalName: baseName,
        byteLength: bytes.length,
        ...(detected.kind === "markdown"
          ? {
              textChars: bodyText.length,
              embeddedFigures,
              strippedInlineData,
              ...(turns !== undefined ? { turns } : {}),
            }
          : { ...(pageCount ? { pageCount } : {}) }),
      },
      ...(taskId !== "history" ? { taskId } : {}),
    });
    const relative = `${this.vault.managed}/Inbox/${ref.capturedAt.slice(0, 10)}--${slug(docTitle)}--${id.slice(0, 8)}.md`;
    if (requestId && fs.existsSync(this.vault.absolute(relative))) {
      const existing = this.vault.read(relative);
      if (existing.metadata.kb_capture_request !== requestHash)
        throw new AppError("已有材料与导入请求不同，请核对", 409);
      this.vault.index(relative);
      return this.get(id);
    }
    const headerLines = [
      `# ${docTitle}`,
      "",
      `> 导入文档：[[${stored.assetPath}|${baseName}]]（${(bytes.length / 1024).toFixed(1)} KiB${turns ? ` · ${turns} 轮对话` : ""}${embeddedFigures ? ` · 已剥离 ${embeddedFigures} 张内嵌图至 Assets` : ""}${pageCount ? ` · 约 ${pageCount} 页` : ""}）`,
      "",
    ];
    if (note.trim()) {
      headerLines.push("## 我当时的想法", "", note.trim(), "");
    }
    headerLines.push("## 文档正文", "", bodyText, "");
    atomicWrite(
      this.vault.absolute(relative),
      formatMarkdown(
        {
          title: docTitle,
          note_type: "source-note",
          domain: "shared",
          status: "working",
          source: [],
          tags: [],
          kb_id: id,
          kb_source: ref,
          ...(requestId ? { kb_capture_request: requestHash } : {}),
        },
        headerLines.join("\n"),
      ),
      true,
    );
    this.vault.index(relative);
    return this.get(id);
  }
  add({
    title,
    text = "",
    image,
    ref: supplied,
    answer,
    requestId,
    taskId = "history",
  }: {
    title: string;
    text?: string;
    image?: string;
    ref?: Partial<SourceRef>;
    answer?: AnswerPacket;
    requestId?: string;
    taskId?: string;
  }) {
    if (this.task(taskId).ended) throw new AppError("请先继续该收集任务", 409);
    const id = requestId || supplied?.id || randomUUID();
    const requestHash = digest(
      JSON.stringify({
        title,
        text,
        image,
        ...(taskId !== "history" ? { taskId } : {}),
      }),
    );
    const requestFile = path.join(
      this.vault.dataDir,
      "capture-requests",
      id + ".json",
    );
    let capturedAt = now();
    if (requestId && fs.existsSync(requestFile)) {
      const receipt = JSON.parse(readUtf8(requestFile));
      if (receipt.hash !== requestHash)
        throw new AppError("想法保存标识已用于其他内容", 409);
      capturedAt = receipt.capturedAt;
    } else if (requestId)
      atomicWrite(
        requestFile,
        JSON.stringify({ hash: requestHash, capturedAt }),
      );
    if (supplied?.transferId) {
      const existing = this.vault.db
        .prepare("SELECT * FROM sources WHERE transfer_id=?")
        .get(supplied.transferId) as any;
      if (existing) return this.get(existing.id);
    }
    const asset = image ? this.asset(decodeBase64(image)) : {};
    const ref = sourceRefSchema.parse({
      schema: "source-ref/v1",
      id,
      kind: image ? "image" : "text",
      capturedAt,
      title,
      ...supplied,
      ...asset,
      ...(taskId !== "history" ? { taskId } : {}),
    });
    const relative = `${this.vault.managed}/Inbox/${ref.capturedAt.slice(0, 10)}--${slug(title)}--${id.slice(0, 8)}.md`;
    if (requestId && fs.existsSync(this.vault.absolute(relative))) {
      const existing = this.vault.read(relative);
      if (existing.metadata.kb_capture_request !== requestHash)
        throw new AppError("已有材料与保存请求不同，请核对", 409);
      this.vault.index(relative);
      return this.get(id);
    }
    const evidence = ref.paperdesk
      ? evidenceMarkdown(ref.paperdesk, ref.assetPath)
      : ref.assetPath
        ? "![[" + ref.assetPath + "]]\n\n"
        : "";
    const body = answer
      ? answerBody(answer) + answer.comment + "\n"
      : `# ${title}\n\n${evidence}## 我当时的想法\n\n${text}\n`;
    atomicWrite(
      this.vault.absolute(relative),
      formatMarkdown(
        {
          title,
          note_type: "source-note",
          domain: "shared",
          status: "working",
          source: [],
          tags: [],
          kb_id: id,
          kb_source: ref,
          ...(requestId ? { kb_capture_request: requestHash } : {}),
        },
        body,
      ),
      true,
    );
    this.vault.index(relative);
    return this.get(id);
  }
  get(id: string): Capture {
    const row = this.vault.db
      .prepare("SELECT * FROM sources WHERE id=?")
      .get(id) as any;
    if (!row) throw new AppError("材料不存在", 404);
    return {
      id: row.id,
      path: row.path,
      ref: JSON.parse(row.ref),
      text: row.text,
    };
  }
  isDeleted(id: string) {
    return Boolean(
      this.vault.db
        .prepare("SELECT 1 FROM capture_trash WHERE source_id=?")
        .get(id),
    );
  }
  setDeleted(ids: string[], deleted: boolean, taskId = "history") {
    const unique = [...new Set(ids)];
    if (!unique.length || unique.length > 100)
      throw new AppError("每次请选择 1 至 100 份材料");
    // A local inbox tombstone never removes source Markdown, shared assets,
    // or snapshots already referenced by jobs and generated notes.
    this.vault.db.exec("BEGIN IMMEDIATE");
    try {
      this.assertScope(unique, taskId);
      const statement = this.vault.db.prepare(
        deleted
          ? "INSERT OR IGNORE INTO capture_trash(source_id,deleted_at) VALUES(?,?)"
          : "DELETE FROM capture_trash WHERE source_id=?",
      );
      for (const id of unique)
        deleted ? statement.run(id, now()) : statement.run(id);
      this.vault.db.exec("COMMIT");
    } catch (error) {
      this.vault.db.exec("ROLLBACK");
      throw error;
    }
    return { ids: unique, deleted };
  }
  list(deleted = false, taskId?: string): Capture[] {
    if (taskId) this.task(taskId);
    const rows = this.vault.db
      .prepare(
        `
      SELECT s.id, s.path, s.ref, s.text, r.state AS reviewState
      FROM sources s
      LEFT JOIN source_receipts r ON r.vault_id = ? AND r.source_id = s.id
      WHERE ${deleted ? "" : "NOT "}EXISTS (SELECT 1 FROM capture_trash WHERE source_id = s.id)
      ${taskId ? "AND " + sourceTask + " = ?" : ""}
      ORDER BY s.rowid DESC`,
      )
      .all(this.reviews.key, ...(taskId ? [taskId] : []));
    return rows.map((row) => ({
      id: String(row.id),
      path: String(row.path),
      ref: JSON.parse(String(row.ref)),
      text: String(row.text),
      ...(row.reviewState != null
        ? { reviewState: String(row.reviewState) }
        : {}),
    }));
  }
  snapshot(id: string) {
    const before = this.get(id),
      note = this.vault.index(before.path),
      current = this.get(id);
    if ((note.metadata.kb_source as any)?.id !== id) {
      if (before.ref.transferId || this.reviews.bySource(id))
        this.reviews.inspect(id);
      throw new AppError("材料身份已变化，请重新选择", 409);
    }
    return { ...current, version: note.hash };
  }
  image(ref: SourceRef) {
    if (!ref.assetPath || !ref.sha256)
      throw new AppError("这份材料没有图片", 404);
    const bytes = fs.readFileSync(this.vault.absolute(ref.assetPath));
    if (digest(bytes) !== ref.sha256)
      throw new AppError(
        "原图已发生变化，请重新选择材料",
        409,
        "SOURCE_CHANGED",
      );
    return bytes;
  }
  private signatures = new Map<string, string>();
  private packetSignature(
    id: string,
    directory: string,
    binding: TransferBinding,
  ) {
    // Only incremental scans may skip unchanged files. Explicit refresh,
    // review and every AI handoff always read the bytes again.
    try {
      if (!binding.path) return undefined;
      const base = directory + "/" + id + "/";
      const files = ["manifest.json", ".request.json", "selection.png"].map(
        (name) => safePath(this.vault.root, base + name),
      );
      files.push(this.vault.absolute(binding.path));
      if (binding.asset) files.push(this.vault.absolute(binding.asset));
      return (
        binding.owner +
        ":" +
        binding.revision +
        ":" +
        files
          .map((file) => {
            const stat = fs.statSync(file, {
              bigint: true,
              throwIfNoEntry: false,
            });
            return stat
              ? [
                  file,
                  stat.dev,
                  stat.ino,
                  stat.size,
                  stat.mtimeNs,
                  stat.ctimeNs,
                  stat.mode,
                ].join(":")
              : "-";
          })
          .join("|")
      );
    } catch {
      return undefined;
    }
  }
  issueRevision = 0;
  issues: { id: string; state: string; reason: string }[] = [];
  importPaperdesk(background = false) {
    let imported = 0;
    const pending: string[] = [],
      issues: { id: string; state: string; reason: string }[] = [];
    const addIssue = (id: string, state: string, reason: string) => {
      pending.push(id);
      issues.push({ id, state, reason });
    };
    const transfers = new Set<string>();
    let directory: string | undefined;
    try {
      directory = exportsPath(this.vault);
      const root = safePath(this.vault.root, directory);
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (
          entry.isDirectory() &&
          !entry.isSymbolicLink() &&
          !entry.name.startsWith(".")
        )
          transfers.add(entry.name);
      }
    } catch (error) {
      const problem = fileProblem(error);
      if (problem.state !== "missing")
        addIssue("Exports", problem.state, problem.reason);
    }
    // Resolve all owner paths together. A durable receipt wins even if its
    // source row disappeared. No source Markdown or review baseline is loaded.
    const known = this.vault.db
      .prepare(
        `
      WITH transfers AS (
        SELECT transfer_id FROM sources WHERE transfer_id IS NOT NULL
        UNION SELECT transfer_id FROM source_receipts WHERE vault_id=? AND source_id IS NOT NULL
      )
      SELECT t.transfer_id, COALESCE(r.source_id, linked.id) AS owner, s.path,
             CASE WHEN json_valid(s.ref) THEN json_extract(s.ref, '$.assetPath') END AS asset, r.revision
      FROM transfers t
      LEFT JOIN source_receipts r ON r.vault_id=? AND r.transfer_id=t.transfer_id
      LEFT JOIN sources linked ON linked.transfer_id=t.transfer_id
      LEFT JOIN sources s ON s.id=COALESCE(r.source_id, linked.id)`,
      )
      .all(this.reviews.key, this.reviews.key) as TransferBinding[];
    const bindings = new Map(known.map((row) => [row.transfer_id, row]));
    for (const id of bindings.keys()) transfers.add(id);
    for (const id of this.signatures.keys())
      if (!bindings.has(id)) this.signatures.delete(id);
    for (const id of transfers) {
      const binding = bindings.get(id);
      const signature =
        binding && directory && this.packetSignature(id, directory, binding);
      // Only fully observed packets receive a signature. Missing assets,
      // partial manifests and uncertain reads stay eligible on every scan.
      if (background && signature && this.signatures.get(id) === signature)
        continue;
      this.signatures.delete(id);
      const read = readPacket(this.vault, id);
      try {
        const existing = this.reviews.owner(id);
        const packet = read.packet;
        if (existing) {
          const info = this.reviews.inspect(existing, read);
          if (!["valid", "reviewed", "legacy"].includes(info.status))
            addIssue(id, info.status, info.reason);
          else if (signature) this.signatures.set(id, signature);
          continue;
        }
        if (read.answer && read.state === "valid") {
          if (process.env.KWB_DISABLE_ANSWER_IMPORT === "1") {
            addIssue(id, "unsupported", "独立 AI 解读接收已暂停，原包仍保留");
            continue;
          }
          const answer = read.answer;
          this.reviews.reserve(answer);
          const capture = this.add({
            title: answerTitle,
            answer,
            ref: answerRef(answer),
          });
          const info = this.reviews.inspect(capture.id, read);
          if (info.status !== "valid") addIssue(id, info.status, info.reason);
          imported++;
          continue;
        }
        if (!packet || (read.state !== "valid" && read.state !== "legacy")) {
          this.reviews.receiveFailure(id, read);
          addIssue(id, read.state, read.reason);
          continue;
        }
        this.reviews.reserve(packet);
        const capture = this.add({
          title: packet.source.title + " · 第 " + packet.source.page + " 页",
          text: packet.comment,
          image: read.image?.toString("base64"),
          ref: {
            kind: "paperdesk",
            capturedAt: packet.createdAt,
            paperdesk: packet.source,
            transferId: id,
          },
        });
        const info = this.reviews.inspect(capture.id, read);
        if (info.status === "conflict") addIssue(id, info.status, info.reason);
        imported++;
      } catch (error) {
        addIssue(
          id,
          "unreadable",
          error instanceof AppError
            ? error.message
            : "材料读取或接收失败，请检查原包和笔记",
        );
      }
    }
    if (JSON.stringify(issues) !== JSON.stringify(this.issues))
      this.issueRevision++;
    this.issues = issues;
    return { imported, pending, issues };
  }
}
