import fs from "node:fs";
import path from "node:path";
import type { BatchSnapshot, Job, Proposal } from "../shared/contracts.ts";
import type { Captures } from "./capture.ts";
import { addNoteDirectory, prepareChildNotes } from "./child-note-drafts.ts";
import { AppError, atomicWrite, now, readUtf8 } from "./files.ts";
import {
  createLinkRewriter,
  formatMarkdown,
  parseMarkdown,
} from "./markdown.ts";
import { SourceUse } from "./source-use.ts";
import type { Vault } from "./vault.ts";

export type NoteLike = { path: string; hash?: string };

export type SaveManagedNote = (
  path: string,
  text: string,
  hash: string,
) => Promise<NoteLike>;

export async function acceptReservedProposal(
  deps: {
    vault: Vault;
    captures: Captures;
    getJob: (id: string) => Job;
    getProposal: (id: string) => Proposal;
    assertSources: (snapshot: BatchSnapshot) => void;
  },
  id: string,
  markdown: string,
  saveManaged: SaveManagedNote,
  expectedDraftHash?: string,
  folder?: string,
) {
  const { vault, captures } = deps;
  const p = deps.getProposal(id);
  if (p.status === "accepted") return { path: p.acceptedPath };
  if (p.status !== "pending") throw new AppError("草稿已经退回", 409);
  if (!markdown.trim() || markdown.length > 500000)
    throw new AppError("草稿正文为空或过长");
  const draft = vault.read(p.path),
    parsed = parseMarkdown(draft.content);
  if (expectedDraftHash && draft.hash !== expectedDraftHash)
    throw new AppError(
      "草稿在其他窗口中发生修改，请重新打开并核对。",
      409,
      "VERSION_CONFLICT",
    );
  let edited = parseMarkdown(markdown);
  const batch = deps.getJob(p.jobId).snapshot;
  deps.assertSources(batch);
  new SourceUse(captures.reviews).draft(markdown, p.targetPath || p.path);
  const revision = batch.noteRevision;
  if (
    revision &&
    (p.action !== "amend" ||
      p.targetPath !== revision.path ||
      p.sourceIds.length)
  )
    throw new AppError("优化草稿与确认的目标笔记不一致", 409);
  const snapshots = batch.sources.filter((s) => p.sourceIds.includes(s.id));
  if (snapshots.length !== new Set(p.sourceIds).size)
    throw new AppError("来源不在原始批次内", 409, "SOURCE_UNAVAILABLE");
  let sources: string[] = [];
  if (!revision) {
    if (!snapshots.length)
      throw new AppError("缺少原始材料快照", 409, "SOURCE_UNAVAILABLE");
    vault.scan();
    if (vault.warnings.length)
      throw new AppError(
        "来源索引尚未完整读取，请等待文件可用后重试",
        409,
        "SOURCE_UNAVAILABLE",
      );
    const candidates = vault
      .list()
      .filter((n) => !n.missing)
      .map((n) => vault.read(n.path));
    sources = snapshots.map((s) => {
      const matches = candidates.filter(
        (n) => (n.metadata.kb_source as any)?.id === s.id,
      );
      if (matches.length !== 1)
        throw new AppError(
          `来源 ${s.ref.title} ${matches.length ? "身份存在歧义" : "暂不可用"}；请修复后重试`,
          409,
          "SOURCE_UNAVAILABLE",
        );
      return matches[0].path;
    });
  }
  const receipt = path.join(vault.dataDir, "acceptances", p.id + ".json");
  let intent: any = fs.existsSync(receipt)
    ? JSON.parse(readUtf8(receipt))
    : null;
  const target =
    p.action === "amend"
      ? p.targetPath!
      : (intent?.target ?? vault.newNotePath(p.title, p.id, folder));
  const current = fs.existsSync(vault.absolute(target))
    ? vault.read(target)
    : null;
  const currentText =
    current?.owner === "paperdesk" ? current.body : current?.content;
  if (revision && current?.owner === "paperdesk")
    throw new AppError("请在纸间管理文献笔记", 409, "PAPERDESK_REQUIRED");
  // Do not record an acceptance intent before the target passes its version check.
  if (
    p.action === "amend" &&
    current?.hash !== p.baseHash &&
    !(intent && currentText === intent.final)
  )
    throw new AppError(
      "目标笔记已有新版本，请对照差异后重新确认修订基准。",
      409,
      "VERSION_CONFLICT",
    );
  if (
    intent &&
    intent.markdown !== markdown &&
    !intent.children?.some((child: { path: string }) =>
      fs.existsSync(vault.absolute(child.path)),
    ) &&
    ((!current && p.action === "create") || current?.hash === p.baseHash)
  ) {
    atomicWrite(
      receipt + ".superseded-" + Date.now() + ".json",
      JSON.stringify(intent),
    );
    intent = null;
  }
  const recovering = Boolean(intent);
  if (intent && intent.markdown !== markdown)
    throw new AppError(
      "上次保存已开始，请先用上次审核内容完成恢复，再编辑正式笔记。",
      409,
      "ACCEPT_IN_PROGRESS",
    );
  const relocate =
    !intent && p.action === "create"
      ? createLinkRewriter(p.path, target, vault.linkPaths({ fresh: true }))
      : undefined;
  const children = !intent
    ? prepareChildNotes(
        vault,
        p.id,
        target,
        relocate ? relocate(markdown, p.path) : markdown,
        relocate
          ? p.childNotes?.map((child) => ({
              ...child,
              markdown: relocate(child.markdown, p.path),
            }))
          : p.childNotes,
        p.legacyChildren,
      )
    : undefined;
  const effectiveMarkdown = children
    ? revision
      ? addNoteDirectory(children.markdown)
      : children.markdown
    : markdown;
  if (effectiveMarkdown !== markdown) edited = parseMarkdown(effectiveMarkdown);
  let final = effectiveMarkdown;
  if (p.action === "create") {
    const doc = edited;
    final = formatMarkdown(
      {
        ...doc.metadata,
        title: p.title,
        note_type: p.noteType,
        domain: doc.metadata.domain || "shared",
        status: "working",
        source: sources.map((s) => `[[${s}]]`),
        tags: doc.metadata.tags || [],
        kb_id: p.id,
        kb_reviewed_at: now(),
        kb_proposal_id: p.id,
        kb_unresolved: p.unresolved,
        kb_source_snapshots: snapshots.map(
          ({ id, path, version, ref, text }) => ({
            id,
            path,
            version,
            ref,
            text:
              text.length > 4000
                ? text.slice(0, 4000) + "\n...[完整正文保留于来源笔记]"
                : text,
          }),
        ),
      },
      doc.body +
        `\n\n## 材料来源\n\n${sources.map((s) => `- [[${s}]]`).join("\n")}\n`,
    );
  }
  if (revision) {
    if (!edited.body.trim()) throw new AppError("优化草稿缺少正文");
    const original = current!.content;
    const { frontmatter } = parseMarkdown(original);
    const newline = original.includes("\r\n") ? "\r\n" : "\n";
    const header =
      frontmatter || (original.startsWith("\uFEFF") ? "\uFEFF" : "");
    const separator = frontmatter && !frontmatter.endsWith("\n") ? newline : "";
    final =
      header +
      separator +
      edited.body.replace(/^\uFEFF/, "").replace(/\r?\n/g, newline);
    if (
      current?.draft &&
      current.draft.content !== original &&
      current.draft.content !== intent?.final
    )
      throw new AppError("请先处理目标笔记的未保存草稿", 409);
  } else if (p.action === "amend" && current?.owner !== "paperdesk") {
    const doc = edited,
      original = current!.metadata;
    const values = (v: unknown): unknown[] =>
      v === undefined ? [] : Array.isArray(v) ? v : [v];
    final = formatMarkdown(
      {
        ...doc.metadata,
        ...original,
        kb_id: current!.id,
        status: "working",
        source: [
          ...new Set([
            ...values(original.source),
            ...sources.map((s) => `[[${s}]]`),
          ]),
        ],
        kb_unresolved: [
          ...new Set([...values(original.kb_unresolved), ...p.unresolved]),
        ],
        kb_source_snapshots: [
          ...values(original.kb_source_snapshots),
          ...snapshots.map(({ id, path, version, ref, text }) => ({
            id,
            path,
            version,
            ref,
            text:
              text.length > 4000
                ? text.slice(0, 4000) + "\n...[完整正文保留于来源笔记]"
                : text,
          })),
        ],
        kb_proposal_id: p.id,
        kb_reviewed_at: now(),
      },
      doc.body,
    );
  }
  if (!intent) {
    intent = {
      target,
      markdown,
      final,
      children: children?.children,
      baseHash: p.baseHash,
      createdAt: now(),
    };
    atomicWrite(receipt, JSON.stringify(intent));
  }
  const childFiles: { path: string; content: string }[] = intent.children || [];
  for (const child of childFiles) {
    const file = vault.absolute(child.path);
    if (fs.existsSync(file) && readUtf8(file) !== child.content)
      throw new AppError("子笔记位置已被占用，请保留恢复记录并核对。", 409);
  }
  const created: typeof childFiles = [];
  let note: NoteLike;
  try {
    for (const child of childFiles) {
      const file = vault.absolute(child.path);
      if (fs.existsSync(file)) continue;
      atomicWrite(file, child.content, true);
      created.push(child);
    }
    if (p.interactiveAttachments?.length) {
      const targetDir = path.posix.dirname(target);
      for (const attachment of p.interactiveAttachments) {
        const destRel =
          targetDir && targetDir !== "."
            ? `${targetDir}/${attachment.filename}`
            : attachment.filename;
        atomicWrite(
          vault.absolute(destRel),
          Buffer.from(attachment.html, "utf-8"),
        );
      }
    }
    if (fs.existsSync(vault.absolute(target))) {
      const currentTarget = vault.read(target),
        currentTargetText =
          currentTarget.owner === "paperdesk"
            ? currentTarget.body
            : currentTarget.content;
      if (recovering && currentTargetText === intent.final)
        note = currentTarget;
      else if (p.action === "amend")
        note = await saveManaged(target, intent.final, p.baseHash!);
      else
        throw new AppError(
          "目标位置已有不同内容，请核对恢复记录",
          409,
          "VERSION_CONFLICT",
        );
    } else if (p.action === "create") {
      atomicWrite(vault.absolute(target), intent.final, true);
      note = vault.index(target);
    } else throw new AppError("目标笔记暂不可读，草稿已保留", 409);
  } catch (error) {
    // Clean up only this attempt's unchanged outputs if the parent did not
    // commit. A durable receipt keeps all other partial cases recoverable.
    try {
      const file = vault.absolute(target);
      const parentUnchanged = current
        ? vault.read(target).hash === current.hash &&
          currentText !== intent.final
        : !fs.existsSync(file);
      if (parentUnchanged)
        for (const child of created) {
          const childFile = vault.absolute(child.path);
          if (readUtf8(childFile) === child.content) fs.unlinkSync(childFile);
        }
    } catch {
      /* Do not remove files whose version or ownership cannot be verified. */
    }
    throw error;
  }
  for (const child of childFiles) vault.index(child.path);
  vault.save(
    p.path,
    formatMarkdown(
      {
        ...parsed.metadata,
        kb_review_state: "accepted",
        kb_accepted_path: note.path,
      },
      markdown,
    ),
    draft.hash,
  );
  vault.db
    .prepare(
      "UPDATE proposals SET status='accepted',accepted_path=? WHERE id=?",
    )
    .run(note.path, id);
  atomicWrite(
    receipt,
    JSON.stringify({ ...intent, state: "completed", completedAt: now() }),
  );
  if (
    !vault.db
      .prepare("SELECT id FROM proposals WHERE job_id=? AND status='pending'")
      .get(p.jobId)
  )
    // A failed or paused batch can still have unpublished drafts in its
    // checkpoint. Accepting the visible subset must leave recovery available.
    vault.db
      .prepare(
        "UPDATE jobs SET state='completed' WHERE id=? AND state='review'",
      )
      .run(p.jobId);
  return note;
}
