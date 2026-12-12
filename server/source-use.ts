import { isDeepStrictEqual } from "node:util";
import type {
  BatchSnapshot,
  Capture,
  Note,
  SourceRef,
} from "../shared/contracts.ts";
import { createNoteResolver, localLinkTarget } from "../shared/note-links.ts";
import { markdownLinks, parseMarkdown } from "./markdown.ts";
import { AppError } from "./files.ts";
import { SourceReviews, requireReview, sourceBlock } from "./source-review.ts";

type Inputs = Pick<
  BatchSnapshot,
  "sources" | "references" | "noteRevision" | "sourceChecks"
>;
export function changedPreview(): never {
  throw new AppError(
    "来源或发送内容已变化，请重新预览并确认",
    409,
    "PREVIEW_CHANGED",
  );
}

// One gate per operation, never cached across calls, retries or model dispatches.
export class SourceUse {
  readonly checks: Record<string, string> = {};
  private verified = new Map<string, ReturnType<SourceReviews["inspect"]>>();
  private resolve?: ReturnType<typeof createNoteResolver>;
  constructor(private reviews: SourceReviews) {}
  private get vault() {
    return this.reviews.vault;
  }
  private source(id: string, ref?: SourceRef) {
    if (typeof id !== "string") requireReview();
    if (
      !ref?.paperdesk &&
      ref?.kind !== "paperdesk" &&
      ref?.kind !== "ai-answer" &&
      !ref?.aiAnswer &&
      !ref?.transferId &&
      !this.reviews.bySource(id) &&
      !this.reviews.indexed(id)?.transfer_id
    )
      return;
    let info = this.verified.get(id);
    if (!info) {
      info = this.reviews.inspect(id);
      if (!["valid", "reviewed"].includes(info.status))
        requireReview(info.reason + "。请在收集箱打开材料并核对来源。");
      this.verified.set(id, info);
      this.checks[id] = info.stamp;
    }
    if (ref && !isDeepStrictEqual(ref, info.ref))
      requireReview("引用中的来源信息已变化，请重新核对材料");
    return info;
  }
  private capture(c: Capture) {
    const info = this.source(c.id, c.ref);
    if (info) {
      const note = this.vault.read(info.path);
      if (
        info.hash !== c.version ||
        c.path !== info.path ||
        c.text !== note.body ||
        note.hash !== c.version
      )
        changedPreview();
      this.note(note);
    } else
      this.note({
        path: c.path,
        hash: c.version || "",
        id: c.id,
        body: c.text,
        metadata: { kb_source: c.ref },
      });
  }
  private link(target: string, from: string, style: "wiki" | "markdown") {
    const local = localLinkTarget(target, from, style);
    if (!local) return;
    this.resolve ??= createNoteResolver(
      this.vault
        .list()
        .filter((n) => !n.missing)
        .map((n) => n.path),
    );
    const path = this.resolve(target, from, style) || local;
    for (const { id } of this.reviews.byPath(path)) this.source(id);
    if (/\.png$/i.test(local)) this.image(local);
  }
  image(path: string) {
    // Check the actual resolved image too, including short-name embeds.
    const rows = this.vault.db
      .prepare(
        `SELECT id FROM sources WHERE transfer_id IS NOT NULL AND json_extract(ref,'$.assetPath')=?
      UNION SELECT source_id AS id FROM source_receipts WHERE vault_id=? AND source_id IS NOT NULL
      AND json_extract(baseline,'$.image.sha256')=?`,
      )
      .all(
        path,
        this.reviews.key,
        path
          .split("/")
          .at(-1)!
          .replace(/\.png$/i, ""),
      );
    for (const row of rows) this.source(String(row.id));
  }
  draft(content: string, path: string) {
    const { metadata, body } = parseMarkdown(content, false);
    this.note({
      id: String(metadata.kb_id || ""),
      metadata,
      body,
      path,
      hash: "",
    });
  }
  note(note: Pick<Note, "id" | "path" | "metadata" | "hash" | "body">) {
    const meta = note.metadata;
    const ref = meta.kb_source as SourceRef | undefined;
    const bound = this.source(note.id, ref);
    if (bound && (!ref || bound.path !== note.path || bound.hash !== note.hash))
      requireReview();
    for (const { id } of this.reviews.byPath(note.path)) {
      if (id !== note.id) requireReview();
      this.source(id);
    }
    if (ref && ref.id !== note.id && this.source(ref.id, ref)) requireReview();
    const extraction = meta.kb_extraction as
      | { sourceId?: string; sourceVersion?: string }
      | undefined;
    if (extraction?.sourceId) {
      const info = this.source(extraction.sourceId);
      if (info && extraction.sourceVersion !== info.hash)
        requireReview("识读结果对应的材料版本已变化，请重新整理");
    }
    const proposal = meta.kb_proposal as { sourceIds?: string[] } | undefined;
    if (Array.isArray(proposal?.sourceIds))
      for (const id of proposal.sourceIds) this.source(id);
    if (Array.isArray(meta.kb_source_snapshots))
      for (const frozen of meta.kb_source_snapshots) {
        if (!frozen || typeof frozen !== "object") continue;
        const info = this.source(frozen.id, frozen.ref);
        if (info) {
          const body = this.vault.read(info.path).body ?? "";
          const excerpt =
            body.length > 4000
              ? body.slice(0, 4000) + "\n...[完整正文保留于来源笔记]"
              : body;
          if (
            !frozen.ref ||
            (frozen.text !== excerpt && !this.historicalExcerpt(frozen, body))
          )
            requireReview("引用摘录与已确认来源不一致，请核对原文");
        }
      }
    for (const key of ["source", "kb_source_paths", "derived_from"]) {
      const values = meta[key];
      for (const item of Array.isArray(values) ? values : [values])
        if (typeof item === "string") this.link(item, note.path, "wiki");
    }
    for (const { target, style } of markdownLinks(note.body || "")) {
      if (bound && target === ref?.assetPath) continue;
      this.link(target, note.path, style);
    }
  }
  // A later personal comment edit does not invalidate an authentic, frozen
  // citation. Only an exact excerpt from an existing snapshot qualifies.
  private historicalExcerpt(frozen: Capture, currentBody: string) {
    if (!frozen.version || typeof frozen.text !== "string") return false;
    const rows = this.vault.db
      .prepare(
        `SELECT j.value AS source FROM jobs,json_each(jobs.snapshot,'$.sources') j
      WHERE json_extract(j.value,'$.id')=? AND json_extract(j.value,'$.version')=?`,
      )
      .all(frozen.id, frozen.version);
    return rows.some((row) => {
      const original: Capture = JSON.parse(String(row.source));
      const excerpt =
        original.text.length > 4000
          ? original.text.slice(0, 4000) + "\n...[完整正文保留于来源笔记]"
          : original.text;
      return (
        isDeepStrictEqual(original.ref, frozen.ref) &&
        sourceBlock(original.text) === sourceBlock(currentBody) &&
        excerpt === frozen.text
      );
    });
  }
  batch(input: Inputs, preview = false) {
    for (const c of input.sources) this.capture(c);
    for (const img of input.noteRevision?.images || []) this.image(img.path);
    for (const item of [
      ...input.references,
      ...(input.noteRevision ? [input.noteRevision] : []),
    ]) {
      const frozen = parseMarkdown(item.content, false);
      const count = Object.keys(this.checks).length;
      if (frozen.frontmatter)
        this.note({
          id: String(frozen.metadata.kb_id || ""),
          path: item.path,
          metadata: frozen.metadata,
          hash: item.hash,
          body: frozen.body,
        });
      else
        for (const { target, style } of markdownLinks(frozen.body))
          this.link(target, item.path, style);
      if (
        !preview &&
        !Object.keys(this.checks).length &&
        !input.sourceChecks &&
        !this.reviews.byPath(item.path).length
      ) {
        // Historical ordinary notes can be missing. Inspect a live replacement
        // when available, without invalidating unrelated immutable batches.
        if (
          !this.vault.db
            .prepare("SELECT 1 FROM notes WHERE path=? AND missing=0")
            .get(item.path)
        )
          continue;
      }
      let live: Note;
      try {
        live = this.vault.read(item.path);
      } catch {
        if (
          preview ||
          input.sourceChecks ||
          Object.keys(this.checks).length > count ||
          this.reviews.byPath(item.path).length
        )
          changedPreview();
        continue;
      }
      this.note(live);
      if (
        (preview || Object.keys(this.checks).length) &&
        live.hash !== item.hash
      )
        changedPreview();
    }
    if (
      !preview &&
      input.sourceChecks &&
      !isDeepStrictEqual(input.sourceChecks, this.checks)
    )
      changedPreview();
    if (
      !preview &&
      !input.sourceChecks &&
      [...this.verified.values()].some((info) => info.status !== "valid")
    )
      changedPreview();
    return Object.keys(this.checks).length ? { sourceChecks: this.checks } : {};
  }
  verifyHistory(checks: Record<string, string>) {
    for (const [id, stamp] of Object.entries(checks))
      if (this.source(id)?.stamp !== stamp) changedPreview();
  }
}
