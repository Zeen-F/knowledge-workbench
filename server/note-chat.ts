import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { SourceReviews } from "./source-review.ts";
import { SourceUse, changedPreview } from "./source-use.ts";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { LocalAiEngine } from "../shared/contracts.ts";
import {
  MAX_CHAT_REFERENCES,
  MAX_CHAT_SELECTION_CHARS,
  MAX_CHAT_TURNS,
  type NoteChatContextRequest,
  type NoteChatPreview,
  type NoteChatSession,
  type NoteChatSessionSummary,
  type NoteChatSnapshot,
  type NoteChatSnapshotImage,
  type NoteChatSnapshotReference,
  type NoteChatTurn,
  type NoteChatTurnInput,
  type NoteChatTurnStatus,
} from "../shared/note-chat.ts";
import { markdownLinks } from "../shared/markdown-links.ts";
import { localLinkTarget, normalizeNotePath } from "../shared/note-links.ts";
import {
  AppError,
  atomicWrite,
  detectImage,
  digest,
  readUtf8,
} from "./files.ts";
import type { ModelImages } from "./provider.ts";
import { relatedNotes } from "./relations.ts";
import type { NoteChatRunner } from "./codex-cli.ts";
import type { Vault } from "./vault.ts";

const ACTIVE_STATUSES = new Set<NoteChatTurnStatus>([
  "preparing",
  "sending",
  "running",
  "stopping",
]);

const MAX_NOTE_CHARS = 24_000;
const MAX_REF_CHARS = 6_000;
const MAX_TOTAL_REF_CHARS = 20_000;
const MAX_CHAT_IMAGES = 16;
const MAX_SINGLE_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 32 * 1024 * 1024;
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_PREVIEWS = 60;
const PROGRESS_FLUSH_MS = 600;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type BuiltContext = {
  snapshot: NoteChatSnapshot;
  noteBody: string;
  images: ModelImages;
  referenceBodies: { path: string; title: string; content: string }[];
};

type StoredPreview = {
  id: string;
  createdAt: number;
  built: BuiltContext;
};

function isAbortError(error: unknown) {
  return (
    error instanceof Error &&
    (error.name === "AbortError" ||
      (error as NodeJS.ErrnoException).code === "ABORT_ERR")
  );
}

function noteText(vault: Vault, relativePath: string) {
  const note = vault.read(relativePath);
  const body =
    note.owner === "paperdesk" ? note.body || "" : note.content || "";
  return { note, body };
}

function trimWithFlag(text: string, limit: number) {
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}

function findVaultFileByBasename(vault: Vault, basename: string) {
  const lower = basename.toLocaleLowerCase();
  const stack = [""];
  let visited = 0;
  const maxEntries = 4000;
  while (stack.length && visited < maxEntries) {
    const relDir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      const absDir = relDir ? vault.absolute(relDir) : vault.root;
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++visited > maxEntries) break;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        stack.push(rel);
      } else if (entry.isFile() && entry.name.toLocaleLowerCase() === lower) {
        return normalizeNotePath(rel);
      }
    }
  }
  return "";
}

function collectNoteImages(vault: Vault, notePath: string, body: string) {
  const images: NoteChatSnapshotImage[] = [];
  const payloads: ModelImages = [];
  const issues: string[] = [];
  const seenKey = new Set<string>();
  const indexedAssets = vault.db.prepare("SELECT path FROM assets").all() as {
    path: string;
  }[];
  let totalBytes = 0;

  for (const link of markdownLinks(body)) {
    if (link.imageAt === undefined) continue;
    const rawTarget = localLinkTarget(link.target, notePath, link.style);
    if (
      link.style === "wiki" &&
      !/\.(png|jpe?g|webp|gif|svg|avif|heic)$/i.test(link.target)
    )
      continue;
    const line = body.slice(0, link.imageAt).split(/\r?\n/).length;
    if (!rawTarget || !IMAGE_EXT.test(rawTarget)) {
      issues.push(
        `正文第 ${line} 行的图片不是 PNG、JPEG 或 WebP 本地图片，未附带。`,
      );
      continue;
    }

    const candidates: (string | undefined)[] = [];
    if (link.style === "wiki") {
      candidates.push(
        normalizeNotePath(rawTarget),
        normalizeNotePath(path.posix.dirname(notePath) + "/" + rawTarget),
      );
      if (!rawTarget.includes("/")) {
        candidates.push(
          normalizeNotePath(vault.managed + "/Assets/" + rawTarget),
          normalizeNotePath("Assets/" + rawTarget),
          normalizeNotePath("Attachments/" + rawTarget),
        );
        const lower = rawTarget.toLocaleLowerCase();
        for (const row of indexedAssets) {
          if (path.posix.basename(row.path).toLocaleLowerCase() === lower) {
            candidates.push(row.path);
          }
        }
      }
    } else {
      candidates.push(rawTarget);
    }

    let loaded:
      | {
          relative: string;
          bytes: Buffer;
          mime: "image/png" | "image/jpeg" | "image/webp";
        }
      | undefined;
    for (const candidate of new Set(
      candidates.filter((c): c is string => Boolean(c)),
    )) {
      try {
        const abs = vault.absolute(candidate);
        const stat = fs.statSync(abs);
        if (!stat.isFile() || stat.size > MAX_SINGLE_IMAGE_BYTES) continue;
        const bytes = fs.readFileSync(abs);
        const { mime } = detectImage(bytes);
        loaded = { relative: candidate, bytes, mime };
        break;
      } catch {
        // Try next candidate path.
      }
    }

    if (!loaded && link.style === "wiki" && !rawTarget.includes("/")) {
      const found = findVaultFileByBasename(vault, rawTarget);
      if (found) {
        try {
          const abs = vault.absolute(found);
          const stat = fs.statSync(abs);
          if (stat.isFile() && stat.size <= MAX_SINGLE_IMAGE_BYTES) {
            const bytes = fs.readFileSync(abs);
            const { mime } = detectImage(bytes);
            loaded = { relative: found, bytes, mime };
          }
        } catch {
          // Fall through to issue notice below.
        }
      }
    }

    if (!loaded) {
      issues.push(
        `正文第 ${line} 行的图片（${rawTarget}）无法读取或超过 20 MiB，未附带。`,
      );
      continue;
    }

    const dedupeKey = `${loaded.relative}:${line}`;
    if (seenKey.has(dedupeKey)) continue;
    seenKey.add(dedupeKey);

    if (
      images.length >= MAX_CHAT_IMAGES ||
      totalBytes + loaded.bytes.length > MAX_TOTAL_IMAGE_BYTES
    ) {
      issues.push(
        `正文第 ${line} 行的图片超过单轮最多 ${MAX_CHAT_IMAGES} 张或总大小上限，未附带。`,
      );
      continue;
    }
    totalBytes += loaded.bytes.length;
    images.push({
      path: loaded.relative,
      line,
      mime: loaded.mime,
      hash: digest(loaded.bytes),
    });
    payloads.push({
      mime: loaded.mime,
      data: loaded.bytes.toString("base64"),
    });
  }

  return { images, payloads, issues };
}

function formatChatPrompt(
  question: string,
  built: BuiltContext,
  isFirstTurn: boolean,
) {
  const { snapshot, noteBody, referenceBodies } = built;
  const parts: string[] = [];
  if (!snapshot.included) {
    parts.push(
      "【上下文】本轮未附带当前笔记内容，请仅基于问题与前序对话回答。",
    );
  } else {
    parts.push(
      `【当前笔记】${snapshot.noteTitle}（路径：${snapshot.notePath}）`,
    );
    if (snapshot.selection) {
      const location = snapshot.selection.line
        ? `（第 ${snapshot.selection.line} 行${snapshot.selection.column ? `第 ${snapshot.selection.column} 列` : ""}）`
        : "";
      parts.push(
        `【当前编辑器选中片段${location}${snapshot.selection.truncated ? " · 已截断" : ""}】\n<<<\n${snapshot.selection.text}\n>>>`,
      );
    }
    if (noteBody) {
      parts.push(
        `【当前笔记正文${snapshot.noteTruncated ? " · 已按字符上限截断" : ""}${isFirstTurn ? "" : " · 本轮最新快照"}】\n\`\`\`markdown\n${noteBody}\n\`\`\``,
      );
    } else {
      parts.push("【当前笔记正文】（空白笔记）");
    }
    if (snapshot.images?.length) {
      parts.push(
        `【随当前笔记附带的本地图片（共 ${snapshot.images.length} 张，按顺序与本轮附带图片一一对应）】\n` +
          snapshot.images
            .map(
              (img, idx) =>
                `- 图 ${idx + 1}：正文第 ${img.line} 行（${img.path}）`,
            )
            .join("\n"),
      );
    }
    if (referenceBodies.length) {
      parts.push(
        "【关联参考笔记】\n" +
          referenceBodies
            .map(
              (ref, index) =>
                `--- 参考 ${index + 1}：${ref.title}（${ref.path}）---\n${ref.content}`,
            )
            .join("\n\n"),
      );
    }
    if (snapshot.limitations.length) {
      parts.push(
        "【上下文说明】\n" +
          snapshot.limitations.map((line) => `- ${line}`).join("\n"),
      );
    }
  }
  parts.push(`【用户问题】\n${question}`);
  return parts.join("\n\n");
}

export type NoteChatRunners = Partial<Record<LocalAiEngine, NoteChatRunner>>;

export class NoteChatService {
  private sessionsDir: string;
  private workspacesDir: string;
  private previews = new Map<string, StoredPreview>();
  private running = new Map<string, AbortController>();
  private sessionCache = new Map<string, NoteChatSession>();
  private summaryIndex = new Map<
    string,
    { sig: string | null; summary: NoteChatSessionSummary }
  >();
  private pendingFlushes = new Map<string, ReturnType<typeof setTimeout>>();
  private lastFlushedAt = new Map<string, number>();
  private listeners = new Set<(session: NoteChatSession) => void>();
  private closing = false;
  private runners: NoteChatRunners;

  constructor(
    private vault: Vault,
    private dataDir: string,
    runner?: NoteChatRunner | NoteChatRunners,
  ) {
    this.runners =
      typeof runner === "function" ? { "codex-cli": runner } : runner || {};
    this.sessionsDir = path.join(dataDir, "sessions");
    this.workspacesDir = path.join(dataDir, "workspaces");
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    fs.mkdirSync(this.workspacesDir, { recursive: true });
  }
  private resolveRunner(engine: LocalAiEngine): NoteChatRunner | undefined {
    return this.runners[engine];
  }
  hasAnyRunner() {
    return Boolean(
      this.runners["codex-cli"] || this.runners["antigravity-cli"],
    );
  }
  onChange(listener: (session: NoteChatSession) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private notifyChange(session: NoteChatSession) {
    if (!this.listeners.size) return;
    const snapshot = structuredClone(session);
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors from turn persistence.
      }
    }
  }

  private sessionFile(id: string) {
    if (!UUID_PATTERN.test(id)) throw new AppError("无效的对话标识", 400);
    return path.join(this.sessionsDir, `${id}.json`);
  }

  private fileSig(file: string): string | null {
    try {
      const stat = fs.statSync(file);
      return `${stat.size}:${stat.mtimeMs}`;
    } catch {
      return null;
    }
  }

  private summarize(session: NoteChatSession): NoteChatSessionSummary {
    const last = session.turns.at(-1);
    return {
      id: session.id,
      notePath: session.notePath,
      noteTitle: session.noteTitle,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      turnCount: session.turns.length,
      active: Boolean(last && ACTIVE_STATUSES.has(last.status)),
    };
  }

  private readSessionFile(file: string): NoteChatSession | null {
    try {
      const parsed = JSON.parse(readUtf8(file)) as NoteChatSession;
      if (!parsed?.id || !parsed.notePath || !Array.isArray(parsed.turns))
        return null;
      // Recover any stale in-flight turn from an unexpected process crash.
      let changed = false;
      if (!this.running.has(parsed.id)) {
        for (const turn of parsed.turns) {
          if (ACTIVE_STATUSES.has(turn.status)) {
            turn.status = "uncertain";
            turn.retrying = false;
            turn.error =
              turn.error || "上次服务已退出，该轮结果未确认；原消息已保留。";
            changed = true;
          }
        }
      }
      if (changed) {
        this.saveSession(parsed);
      } else {
        this.sessionCache.set(parsed.id, parsed);
        this.summaryIndex.set(parsed.id, {
          sig: this.fileSig(file),
          summary: this.summarize(parsed),
        });
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private clearPendingFlush(id: string) {
    const timer = this.pendingFlushes.get(id);
    if (timer) {
      clearTimeout(timer);
      this.pendingFlushes.delete(id);
    }
  }

  private flushSessionToDisk(session: NoteChatSession) {
    this.clearPendingFlush(session.id);
    const file = this.sessionFile(session.id);
    atomicWrite(file, JSON.stringify(session, null, 2));
    this.lastFlushedAt.set(session.id, Date.now());
    this.sessionCache.set(session.id, session);
    this.summaryIndex.set(session.id, {
      sig: this.fileSig(file),
      summary: this.summarize(session),
    });
  }

  private saveSession(session: NoteChatSession, immediate = true) {
    session.updatedAt = new Date().toISOString();
    this.sessionCache.set(session.id, session);
    const prevSig = this.summaryIndex.get(session.id)?.sig ?? null;
    this.summaryIndex.set(session.id, {
      sig: prevSig,
      summary: this.summarize(session),
    });
    if (immediate) {
      this.flushSessionToDisk(session);
      this.notifyChange(session);
      return;
    }
    const elapsed = Date.now() - (this.lastFlushedAt.get(session.id) || 0);
    if (elapsed >= PROGRESS_FLUSH_MS) {
      this.flushSessionToDisk(session);
      this.notifyChange(session);
      return;
    }
    this.notifyChange(session);
    if (!this.pendingFlushes.has(session.id)) {
      const timer = setTimeout(() => {
        this.pendingFlushes.delete(session.id);
        const latest = this.sessionCache.get(session.id);
        if (latest) {
          try {
            this.flushSessionToDisk(latest);
          } catch {
            // Ignore persistence errors if session was removed during shutdown.
          }
        }
      }, PROGRESS_FLUSH_MS - elapsed);
      timer.unref?.();
      this.pendingFlushes.set(session.id, timer);
    }
  }

  private prunePreviews() {
    const now = Date.now();
    for (const [id, entry] of this.previews) {
      if (now - entry.createdAt > PREVIEW_TTL_MS) this.previews.delete(id);
    }
    while (this.previews.size > MAX_PREVIEWS) {
      const oldest = this.previews.keys().next().value;
      if (!oldest) break;
      this.previews.delete(oldest);
    }
  }

  private buildContext(input: NoteChatContextRequest): BuiltContext {
    const { note, body } = noteText(this.vault, input.notePath);
    const limitations: string[] = [];
    if (!input.includeNote) {
      return {
        snapshot: {
          included: false,
          notePath: note.path,
          noteTitle: note.title,
          noteHash: note.hash,
          includeImages: false,
          images: [],
          includeReferences: false,
          references: [],
          limitations: [],
        },
        noteBody: "",
        images: [],
        referenceBodies: [],
      };
    }

    const checks = new SourceUse(new SourceReviews(this.vault));
    checks.note(note);
    const trimmedNote = trimWithFlag(body, MAX_NOTE_CHARS);
    if (trimmedNote.truncated) {
      limitations.push(
        `当前笔记正文超过 ${MAX_NOTE_CHARS.toLocaleString()} 字符，已截取前 ${MAX_NOTE_CHARS.toLocaleString()} 字符。`,
      );
    }

    let selection: NoteChatSnapshot["selection"];
    if (input.selection?.text?.trim()) {
      const trimmedSel = trimWithFlag(
        input.selection.text.trim(),
        MAX_CHAT_SELECTION_CHARS,
      );
      if (trimmedSel.truncated) {
        limitations.push(
          `当前选区超过 ${MAX_CHAT_SELECTION_CHARS.toLocaleString()} 字符，已截取前 ${MAX_CHAT_SELECTION_CHARS.toLocaleString()} 字符。`,
        );
      }
      selection = {
        text: trimmedSel.text,
        ...(input.selection.line ? { line: input.selection.line } : {}),
        ...(input.selection.column ? { column: input.selection.column } : {}),
        ...(trimmedSel.truncated ? { truncated: true } : {}),
      };
    }

    const references: NoteChatSnapshotReference[] = [];
    const referenceBodies: { path: string; title: string; content: string }[] =
      [];
    if (input.includeReferences) {
      let candidatePaths: string[] = [];
      if (input.referencePaths?.length) {
        candidatePaths = input.referencePaths;
      } else {
        const rel = relatedNotes(this.vault, note.path);
        const outgoing = rel.outgoing
          .filter((link) => link.kind === "note" && link.resolved)
          .map((link) => link.to_ref);
        const incoming = rel.incoming.map((link) => link.from_path);
        candidatePaths = [...new Set([...outgoing, ...incoming])];
      }
      const uniquePaths = [...new Set(candidatePaths)]
        .filter((p) => p !== note.path)
        .slice(0, MAX_CHAT_REFERENCES);
      let remainingBudget = MAX_TOTAL_REF_CHARS;
      for (const refPath of uniquePaths) {
        if (remainingBudget <= 200) {
          limitations.push("关联参考笔记已达总字符上限，其余关联笔记未附带。");
          break;
        }
        try {
          const { note: refNote, body: refBody } = noteText(
            this.vault,
            refPath,
          );
          checks.note(refNote);
          const cap = Math.min(MAX_REF_CHARS, remainingBudget);
          const trimmedRef = trimWithFlag(refBody, cap);
          remainingBudget -= trimmedRef.text.length;
          references.push({
            path: refNote.path,
            hash: refNote.hash,
            title: refNote.title,
            chars: trimmedRef.text.length,
            ...(trimmedRef.truncated ? { truncated: true } : {}),
          });
          referenceBodies.push({
            path: refNote.path,
            title: refNote.title,
            content: trimmedRef.text,
          });
        } catch (error) {
          if (
            error instanceof AppError &&
            ["SOURCE_REVIEW_REQUIRED", "PREVIEW_CHANGED"].includes(error.code)
          )
            throw error;
          limitations.push(`参考笔记 ${refPath} 当前无法读取，已跳过。`);
        }
      }
    }

    const includeImages = input.includeImages !== false;
    const collectedImages = includeImages
      ? collectNoteImages(this.vault, note.path, body)
      : { images: [], payloads: [], issues: [] };
    for (const image of collectedImages.images)
      if (
        image.path !==
        (note.metadata.kb_source as { assetPath?: string } | undefined)
          ?.assetPath
      )
        checks.image(image.path);
    limitations.push(...collectedImages.issues);

    return {
      snapshot: {
        included: true,
        sourceChecks: checks.checks,
        notePath: note.path,
        noteTitle: note.title,
        noteHash: note.hash,
        noteExcerpt: trimmedNote.text.slice(0, 600),
        noteChars: body.length,
        ...(trimmedNote.truncated ? { noteTruncated: true } : {}),
        ...(selection ? { selection } : {}),
        includeImages,
        images: collectedImages.images,
        includeReferences: Boolean(input.includeReferences),
        references,
        limitations,
      },
      noteBody: trimmedNote.text,
      images: collectedImages.payloads,
      referenceBodies,
    };
  }

  previewContext(input: NoteChatContextRequest): NoteChatPreview {
    this.prunePreviews();
    const built = this.buildContext(input);
    const previewId = randomUUID();
    this.previews.set(previewId, {
      id: previewId,
      createdAt: Date.now(),
      built,
    });
    return { previewId, snapshot: structuredClone(built.snapshot) };
  }

  listSessions(notePath: string): NoteChatSessionSummary[] {
    if (!fs.existsSync(this.sessionsDir)) return [];
    const results: NoteChatSessionSummary[] = [];
    const seenIds = new Set<string>();
    for (const file of fs.readdirSync(this.sessionsDir)) {
      if (!file.endsWith(".json")) continue;
      const id = file.slice(0, -5);
      seenIds.add(id);
      const indexed = this.summaryIndex.get(id);
      if (indexed && (this.running.has(id) || this.pendingFlushes.has(id))) {
        if (indexed.summary.notePath === notePath)
          results.push({ ...indexed.summary });
        continue;
      }
      const fullPath = path.join(this.sessionsDir, file);
      const sig = this.fileSig(fullPath);
      if (indexed && sig && indexed.sig === sig) {
        if (indexed.summary.notePath === notePath)
          results.push({ ...indexed.summary });
        continue;
      }
      const session = this.readSessionFile(fullPath);
      if (!session || session.notePath !== notePath) continue;
      results.push(this.summarize(session));
    }
    for (const id of [...this.summaryIndex.keys()]) {
      if (!seenIds.has(id) && !this.running.has(id)) {
        this.summaryIndex.delete(id);
        this.sessionCache.delete(id);
        this.lastFlushedAt.delete(id);
      }
    }
    return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getSession(id: string): NoteChatSession {
    const file = this.sessionFile(id);
    const cached = this.sessionCache.get(id);
    if (cached && (this.running.has(id) || this.pendingFlushes.has(id))) {
      return structuredClone(cached);
    }
    const sig = this.fileSig(file);
    if (!sig) {
      this.sessionCache.delete(id);
      this.summaryIndex.delete(id);
      this.lastFlushedAt.delete(id);
      throw new AppError("未找到该对话会话", 404);
    }
    if (cached && this.summaryIndex.get(id)?.sig === sig) {
      return structuredClone(cached);
    }
    const session = this.readSessionFile(file);
    if (!session) throw new AppError("对话记录损坏或无法读取", 500);
    return structuredClone(session);
  }

  createSession(notePath: string, title?: string): NoteChatSession {
    const note = this.vault.read(notePath);
    const existing = this.listSessions(note.path);
    const now = new Date().toISOString();
    const session: NoteChatSession = {
      id: randomUUID(),
      notePath: note.path,
      noteTitle: note.title,
      title: title?.trim().slice(0, 80) || `笔记对话 ${existing.length + 1}`,
      createdAt: now,
      updatedAt: now,
      turns: [],
    };
    this.saveSession(session);
    return structuredClone(session);
  }

  deleteSession(id: string) {
    if (this.running.has(id))
      throw new AppError("当前对话正在回答，请先停止后再删除。", 409);
    this.clearPendingFlush(id);
    this.sessionCache.delete(id);
    this.summaryIndex.delete(id);
    this.lastFlushedAt.delete(id);
    const file = this.sessionFile(id);
    if (fs.existsSync(file)) fs.rmSync(file, { force: true });
    const ws = path.join(this.workspacesDir, id);
    if (fs.existsSync(ws)) fs.rmSync(ws, { recursive: true, force: true });
  }

  sendTurn(sessionId: string, input: NoteChatTurnInput): NoteChatSession {
    const session = this.getSession(sessionId);
    const engine: LocalAiEngine = input.engine ?? session.engine ?? "codex-cli";
    const runner = this.resolveRunner(engine);
    if (!runner) {
      throw new AppError(
        engine === "antigravity-cli"
          ? "本机 Antigravity 边栏对话仅在桌面端可用。"
          : "本机 Codex 边栏对话仅在桌面端可用。",
        409,
      );
    }
    const existing = session.turns.find((t) => t.requestId === input.requestId);
    if (existing) {
      if (existing.question !== input.question)
        throw new AppError("同一请求标识不能携带不同问题。", 409);
      return structuredClone(session);
    }
    if (
      this.running.has(sessionId) ||
      session.turns.some((t) => ACTIVE_STATUSES.has(t.status))
    ) {
      throw new AppError("上一轮尚未结束，请先等待或停止当前回答。", 409);
    }
    if (session.turns.length >= MAX_CHAT_TURNS) {
      throw new AppError(
        `本会话已达 ${MAX_CHAT_TURNS} 轮，请点击「新对话」继续；历史记录会保留。`,
        409,
      );
    }

    let previous: BuiltContext | undefined;
    if (input.previewId) {
      this.prunePreviews();
      previous = this.previews.get(input.previewId)?.built;
      this.previews.delete(input.previewId);
      if (!previous || previous.snapshot.notePath !== session.notePath)
        throw new AppError(
          "上下文预览已过期或笔记已切换，请重新预览。",
          409,
          "PREVIEW_EXPIRED",
        );
    }
    const built = this.buildContext({
      notePath: session.notePath,
      includeNote: input.includeNote,
      includeImages: input.includeImages,
      includeReferences: input.includeReferences,
      referencePaths: input.referencePaths,
      selection: input.selection,
    });
    if (previous && !isDeepStrictEqual(previous, built)) changedPreview();
    if (!previous && Object.keys(built.snapshot.sourceChecks || {}).length)
      throw new AppError(
        "此对话包含 XiReader 材料，请先预览上下文再发送",
        409,
        "PREVIEW_REQUIRED",
      );
    // A continued model thread can reuse context even if this turn omits the note.
    const reviews = new SourceReviews(this.vault);
    const history = new SourceUse(reviews);
    for (const prior of session.turns) {
      const snapshot = prior.snapshot;
      if (!snapshot.included) continue;
      if (snapshot.sourceChecks) history.verifyHistory(snapshot.sourceChecks);
      else {
        const legacy = new SourceUse(reviews);
        for (const file of [
          snapshot.notePath,
          ...snapshot.references.map((ref) => ref.path),
        ])
          legacy.note(this.vault.read(file));
        if (Object.keys(legacy.checks).length)
          throw new AppError(
            "旧对话包含未记录版本的来源，请核对后新建对话",
            409,
            "PREVIEW_CHANGED",
          );
      }
    }

    const now = new Date().toISOString();
    const turn: NoteChatTurn = {
      requestId: input.requestId,
      question: input.question,
      snapshot: structuredClone(built.snapshot),
      engine,
      ...(input.codexOptions ? { modelSelection: input.codexOptions } : {}),
      status: "preparing",
      answer: "",
      createdAt: now,
      updatedAt: now,
    };
    const priorCompleted = session.turns.filter(
      (t) => t.status === "completed" && t.answer.trim(),
    );
    const threadId =
      session.threadIds?.[engine] ??
      (engine === "codex-cli" ? session.threadId : undefined);
    session.engine = engine;
    session.noteTitle = built.snapshot.noteTitle;
    if (session.turns.length === 0 && /^笔记对话 \d+$/.test(session.title)) {
      const compact = input.question.replace(/\s+/g, " ").trim();
      if (compact)
        session.title =
          compact.length > 26 ? compact.slice(0, 26) + "…" : compact;
    }
    session.turns.push(turn);
    this.saveSession(session);

    const controller = new AbortController();
    this.running.set(sessionId, controller);
    const isFirstTurn = session.turns.length === 1;
    let prompt = formatChatPrompt(input.question, built, isFirstTurn);
    if (!threadId && priorCompleted.length > 0) {
      const historyLines: string[] = [];
      let totalChars = 0;
      for (const prev of priorCompleted.slice(-6)) {
        const chunk = `问：${prev.question.slice(0, 500)}\n答：${prev.answer.slice(0, 1400)}`;
        if (totalChars + chunk.length > 8000) break;
        historyLines.push(chunk);
        totalChars += chunk.length;
      }
      if (historyLines.length) {
        prompt = `【前序对话摘录】\n${historyLines.join("\n\n")}\n\n${prompt}`;
      }
    }
    const workspace = path.join(this.workspacesDir, session.id);

    const mutateTurn = (
      fn: (current: NoteChatSession, currentTurn: NoteChatTurn) => void,
      immediate = true,
    ) => {
      try {
        const latest =
          this.sessionCache.get(sessionId) ?? this.getSession(sessionId);
        const target = latest.turns.find(
          (t) => t.requestId === input.requestId,
        );
        if (!target) return;
        fn(latest, target);
        target.updatedAt = new Date().toISOString();
        this.saveSession(latest, immediate);
      } catch {
        // Ignore persistence errors if session was removed during shutdown.
      }
    };

    void (async () => {
      try {
        const answer = await runner({
          workspace,
          threadId,
          onThread: (nextThreadId) => {
            mutateTurn((current) => {
              current.threadIds = {
                ...current.threadIds,
                [engine]: nextThreadId,
              };
              if (engine === "codex-cli") current.threadId = nextThreadId;
            });
          },
          requestId: input.requestId,
          prompt,
          images: built.images,
          options: input.codexOptions,
          signal: controller.signal,
          onDispatch: () => {
            mutateTurn((_current, currentTurn) => {
              if (currentTurn.status === "preparing")
                currentTurn.status = "sending";
            });
          },
          onProgress: ({ turnId, text }) => {
            mutateTurn((_current, currentTurn) => {
              if (turnId) currentTurn.turnId = turnId;
              if (text) currentTurn.answer = text;
              currentTurn.retrying = false;
              if (
                currentTurn.status === "preparing" ||
                currentTurn.status === "sending"
              ) {
                currentTurn.status = "running";
              }
            }, false);
          },
          onRetry: (retrying) => {
            mutateTurn((_current, currentTurn) => {
              if (ACTIVE_STATUSES.has(currentTurn.status)) {
                currentTurn.retrying = retrying;
              }
            });
          },
        });
        mutateTurn((_current, currentTurn) => {
          currentTurn.answer = answer;
          currentTurn.status = "completed";
          currentTurn.retrying = false;
          delete currentTurn.error;
        });
      } catch (error) {
        mutateTurn((_current, currentTurn) => {
          currentTurn.retrying = false;
          if (controller.signal.aborted || isAbortError(error)) {
            currentTurn.status = "interrupted";
            delete currentTurn.error;
          } else {
            currentTurn.status = "failed";
            currentTurn.error =
              error instanceof Error && error.message
                ? error.message
                : "Codex 未完成本轮回复，请稍后重试。";
          }
        });
      } finally {
        if (this.running.get(sessionId) === controller) {
          this.running.delete(sessionId);
        }
      }
    })();

    return structuredClone(session);
  }

  stopTurn(sessionId: string): NoteChatSession {
    const session = this.getSession(sessionId);
    const active = session.turns.findLast((t) => ACTIVE_STATUSES.has(t.status));
    const controller = this.running.get(sessionId);
    if (active) {
      active.status = controller ? "stopping" : "interrupted";
      active.retrying = false;
      active.updatedAt = new Date().toISOString();
      this.saveSession(session);
    }
    if (controller) controller.abort();
    return structuredClone(session);
  }

  async close() {
    this.closing = true;
    for (const controller of this.running.values()) controller.abort();
    const deadline = Date.now() + 3000;
    while (this.running.size && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    for (const id of [...this.pendingFlushes.keys()]) {
      const latest = this.sessionCache.get(id);
      this.clearPendingFlush(id);
      if (latest) {
        try {
          this.flushSessionToDisk(latest);
        } catch {
          // Ignore persistence errors if session was removed during shutdown.
        }
      }
    }
    void this.closing;
  }
}
