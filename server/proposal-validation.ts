import {
  draftProposalSchema,
  noteRevisionDraftSchema,
  type CodexRevisionComment,
  type Job,
} from "../shared/contracts.ts";
import { validateChildNotes } from "./child-note-drafts.ts";
import { AppError } from "./files.ts";
import { parseMarkdown } from "./markdown.ts";

export function resolveRevisionComments(
  markdown: string,
  comments?: CodexRevisionComment[],
) {
  const body = markdown.replace(/\r\n/g, "\n");
  return comments?.map((comment, index) => {
    const anchor = comment.anchor;
    if (!anchor) return comment;
    const text = anchor.text.replace(/\r\n/g, "\n");
    let offset = anchor.offset;
    if (!body.startsWith(text, offset)) {
      offset = body.indexOf(text);
      if (offset < 0 || body.indexOf(text, offset + 1) >= 0)
        throw new AppError(
          "第 " +
            (index + 1) +
            " 条意见的引用已变化，请编辑该条意见并重新引用。",
          409,
          "REVIEW_QUOTE_CHANGED",
        );
    }
    const before = body.slice(0, offset);
    const line = before.split("\n").length;
    const column = offset - before.lastIndexOf("\n");
    return { ...comment, anchor: { text, offset, line, column } };
  });
}

export function validateProposalDraft(job: Job, input: unknown) {
  const revision = job.snapshot.noteRevision;
  if (revision) {
    const proposal = noteRevisionDraftSchema.parse(input);
    if (
      proposal.targetPath !== revision.path ||
      proposal.baseHash !==
        (job.snapshot.codexFollowUp?.base.baseHash || revision.hash)
    )
      throw new AppError("优化草稿与确认的目标笔记版本不一致", 409);
    if (!parseMarkdown(proposal.markdown).body.trim())
      throw new AppError("优化草稿缺少正文", 502);
    validateChildNotes(proposal.markdown, proposal.childNotes);
    if (revision.annotations?.length) {
      const required = new Set(revision.annotations.map((item) => item.line));
      const results = proposal.annotationResponses || [];
      if (
        results.length !== required.size ||
        results.some((item) => !required.delete(item.line))
      )
        throw new AppError(
          "Codex 的结果漏掉了部分批注回应。原始结果已保留，可重试。",
          502,
          "ANNOTATIONS_INCOMPLETE",
        );
    }
    return proposal;
  }
  const proposal = draftProposalSchema.parse(input);
  parseMarkdown(proposal.markdown);
  validateChildNotes(proposal.markdown, proposal.childNotes);
  if (
    proposal.sourceIds.some(
      (id) => !job.snapshot.sources.some((s) => s.id === id),
    )
  )
    throw new AppError("草稿包含本批之外的来源");
  if (proposal.action === "amend") {
    const base = job.snapshot.codexFollowUp?.base;
    const targets =
      base?.action === "amend"
        ? [{ path: base.targetPath, hash: base.baseHash }]
        : job.snapshot.references;
    if (
      !targets.some(
        (note) =>
          note.path === proposal.targetPath && note.hash === proposal.baseHash,
      )
    )
      throw new AppError("修改目标或原版本不在已确认的交接范围内");
  }
  return proposal;
}
