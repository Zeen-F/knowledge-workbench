import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { answerBody, answerRef } from "./answer-packet.ts";
import {
  sourceRefSchema,
  type Note,
  type AnswerPacket,
} from "../shared/contracts.ts";
import { AppError, digest, now } from "./files.ts";
import {
  evidenceMarkdown,
  readPacket,
  type Packet,
  type PacketRead,
} from "./source-packet.ts";
import type { Vault } from "./vault.ts";
import type { Paperdesk } from "./paperdesk.ts";

type RecordRow = {
  source_id: string | null;
  transfer_id: string;
  baseline: string | null;
  version: string | null;
  state: string;
  reason: string;
  conflict: number;
  approved: string | null;
  revision: number;
};
type Indexed = { id: string; path: string; transfer_id: string | null };
type Status = PacketRead["state"] | "reviewed";
export function requireReview(
  reason = "来源身份或证据已变化，请打开收集材料核对原页",
): never {
  throw new AppError(reason, 409, "SOURCE_REVIEW_REQUIRED");
}
export function sourceBlock(body: string) {
  const normalized = body.replaceAll("\r\n", "\n");
  // Only content under the dedicated personal heading is editable without
  // changing the reviewed evidence. Preserve the exact quotation, including whitespace.
  const boundary = normalized.search(/^## 我当时的想法[ \t]*$/m);
  return boundary < 0 ? normalized : normalized.slice(0, boundary);
}
function pageIdentity(source: Packet["source"]) {
  const { documentId, pdfSha256, page, rects } = source;
  return { documentId, pdfSha256, page, rects };
}

export class SourceReviews {
  readonly key: string;
  private tickets = new Map<
    string,
    { id: string; stamp: string; expires: number; url: string; profile: string }
  >();
  constructor(readonly vault: Vault) {
    this.key = digest(vault.scope);
  }
  private get db() {
    return this.vault.db;
  }
  receipt(transfer: string) {
    return this.db
      .prepare(
        "SELECT * FROM source_receipts WHERE vault_id=? AND transfer_id=?",
      )
      .get(this.key, transfer) as RecordRow | undefined;
  }
  indexed(id: string) {
    return this.db
      .prepare("SELECT id,path,transfer_id FROM sources WHERE id=?")
      .get(id) as Indexed | undefined;
  }
  bySource(id: string) {
    return this.db
      .prepare("SELECT * FROM source_receipts WHERE vault_id=? AND source_id=?")
      .get(this.key, id) as RecordRow | undefined;
  }
  byPath(path: string) {
    return this.db
      .prepare(
        `SELECT source_id AS id FROM source_receipts WHERE vault_id=? AND original_path=? AND source_id IS NOT NULL
      UNION SELECT id FROM sources WHERE path=? AND transfer_id IS NOT NULL`,
      )
      .all(this.key, path, path) as { id: string }[];
  }
  // Look up by the durable binding first. Deleting an index row must never
  // create a second Markdown file or release a trashed source.
  owner(transfer: string) {
    const row = this.receipt(transfer);
    return (
      row?.source_id ||
      (this.db
        .prepare("SELECT id FROM sources WHERE transfer_id=?")
        .get(transfer)?.id as string | undefined)
    );
  }
  private record(
    transfer: string,
    read: PacketRead,
    observation: {
      id?: string;
      path?: string;
      baseline?: Packet | AnswerPacket;
      evidence?: unknown;
      conflict?: boolean;
      reason?: string;
      canReview?: boolean;
    },
    confirmation?: string,
  ) {
    const confirm = !!confirmation;
    const row = this.receipt(transfer);
    const { id, path, baseline, evidence } = observation;
    const details = JSON.stringify({
      packet: read.packet,
      answer: read.answer,
      observedHash: read.observedHash,
      evidence,
    });
    const version = digest(details);
    const conflict =
      !!row?.conflict || !!observation.conflict || read.state === "conflict";
    const complete = read.state === "valid" || read.state === "legacy";
    if (
      confirm &&
      (!observation.canReview ||
        !complete ||
        !row ||
        row.version !== version ||
        confirmation !== version + "." + row.revision)
    )
      requireReview("来源在核对期间变化，请重新打开原页");
    // An unavailable cloud file blocks use, but says nothing about whether
    // the underlying evidence changed. Keep the last exact approval dormant.
    const dormant =
      (read.state === "missing" || read.state === "unreadable") &&
      !observation.conflict;
    const approved = confirm
      ? version
      : row?.approved === version && complete && observation.canReview
        ? row.approved
        : null;
    const retainedApproval = dormant ? (row?.approved ?? null) : approved;
    const status: Status = !complete
      ? read.state
      : approved
        ? "reviewed"
        : conflict
          ? "conflict"
          : read.state;
    const reason = approved
      ? "已人工核对当前证据"
      : observation.reason ||
        (complete && conflict
          ? "该编号曾出现不一致，请核对原页后确认"
          : read.reason);
    const canReview =
      !!observation.canReview &&
      complete &&
      (status === "legacy" || status === "conflict");
    const changed =
      !row ||
      row.state !== status ||
      row.reason !== reason ||
      row.version !== version ||
      !!(id && !row.source_id) ||
      !!(baseline && !row.baseline) ||
      conflict !== !!row.conflict;
    if (changed) {
      this.db.exec("SAVEPOINT record_evidence");
      try {
        const time = now();
        this.db
          .prepare(
            `INSERT INTO source_receipts(vault_id,transfer_id,source_id,original_path,baseline,state,reason,version,conflict,approved,revision)
          VALUES(?,?,?,?,?,?,?,?,?,?,1) ON CONFLICT(vault_id,transfer_id) DO UPDATE SET
          source_id=COALESCE(source_receipts.source_id,excluded.source_id),
          original_path=COALESCE(source_receipts.original_path,excluded.original_path),
          baseline=COALESCE(source_receipts.baseline,excluded.baseline),
          state=excluded.state,reason=excluded.reason,version=excluded.version,conflict=excluded.conflict,approved=excluded.approved,revision=revision+1`,
          )
          .run(
            this.key,
            transfer,
            id ?? null,
            path ?? null,
            baseline ? JSON.stringify(baseline) : null,
            status,
            reason,
            version,
            Number(conflict),
            retainedApproval,
          );
        this.db
          .prepare("INSERT OR IGNORE INTO source_versions VALUES(?,?,?,?,?)")
          .run(this.key, transfer, version, details, time);
        this.db
          .prepare(
            `INSERT INTO source_review_events(vault_id,transfer_id,source_id,version,state,reason,recorded_at,action) VALUES(?,?,?,?,?,?,?,?)`,
          )
          .run(
            this.key,
            transfer,
            id ?? row?.source_id ?? null,
            version,
            status,
            reason,
            time,
            confirm ? "confirmed" : "observed",
          );
        this.db.exec("RELEASE record_evidence");
      } catch (error) {
        this.db.exec("ROLLBACK TO record_evidence; RELEASE record_evidence");
        throw error;
      }
    }
    return {
      status,
      reason,
      version,
      canReview,
      stamp: version + "." + ((row?.revision || 0) + Number(changed)),
    };
  }
  reserve(packet: Packet | AnswerPacket) {
    // Record the validated original before writing a Markdown file. A crash
    // between the file creation and indexing must not lose that baseline.
    this.db
      .prepare(
        `INSERT INTO source_receipts(vault_id,transfer_id,baseline,state,reason)
      VALUES(?,?,?,'receiving','等待写入材料') ON CONFLICT(vault_id,transfer_id)
      DO UPDATE SET baseline=COALESCE(source_receipts.baseline,excluded.baseline)`,
      )
      .run(this.key, packet.id, JSON.stringify(packet));
  }
  receiveFailure(transfer: string, read: PacketRead) {
    return this.record(transfer, read, {});
  }
  inspect(id: string, read?: PacketRead) {
    return this.check(id, read);
  }
  private check(id: string, read?: PacketRead, confirmation?: string) {
    const row = this.bySource(id),
      indexed = this.indexed(id);
    const transfer = row?.transfer_id || indexed?.transfer_id;
    if (!transfer || !indexed || this.owner(transfer) !== id) {
      if (transfer && read?.state === "conflict")
        this.receiveFailure(transfer, read);
      requireReview("来源记录不完整，请先恢复原包和材料索引");
    }
    read ??= readPacket(this.vault, transfer);
    const packet = read.packet;
    const received: Packet | AnswerPacket | undefined = row?.baseline
      ? JSON.parse(row.baseline)
      : ["valid", "legacy"].includes(read.state)
        ? (packet ?? read.answer)
        : undefined;
    const baseline =
      received?.schema === "paperdesk-capture/v1" ? received : undefined;
    let note: Note | undefined;
    try {
      note = this.vault.read(indexed.path);
    } catch {
      read = {
        ...read,
        state: "unreadable",
        reason: "无法读取来源笔记，请检查路径和权限",
      };
    }
    const parsed = sourceRefSchema.safeParse(note?.metadata.kb_source);
    const ref = parsed.data,
      source = ref?.paperdesk;
    const block = sourceBlock(note?.body ?? "").replace(/^\s*# [^\n]*\n\n/, "");
    let assetHash: string | undefined;
    if (ref?.assetPath) {
      try {
        const target = this.vault.absolute(ref.assetPath);
        if (fs.statSync(target).size > 20 * 1024 * 1024)
          throw new Error("image too large");
        assetHash = digest(fs.readFileSync(target));
      } catch {
        read = {
          ...read,
          state: "unreadable",
          reason: "无法读取已收藏附件，请恢复原文件",
        };
      }
    }
    const complete = read.state === "valid" || read.state === "legacy";
    const duplicate = this.db
      .prepare(
        "SELECT 1 FROM notes WHERE id=? AND path<>? AND missing=0 LIMIT 1",
      )
      .get(id, indexed.path);
    if (
      received?.schema === "xireader-answer/v1" ||
      read.answer ||
      ref?.kind === "ai-answer"
    ) {
      const original =
        received?.schema === "xireader-answer/v1" ? received : undefined;
      const expected = original
        ? { schema: "source-ref/v1", id, ...answerRef(original) }
        : undefined;
      // Compare the whole fixed prefix, even when model text contains personal headings.
      const body = (note?.body ?? "")
        .replace(/^\r?\n/, "")
        .replaceAll("\r\n", "\n");
      const matches = !!(
        original &&
        !duplicate &&
        note?.id === id &&
        indexed.transfer_id === transfer &&
        isDeepStrictEqual(expected, ref) &&
        isDeepStrictEqual(original, read.answer) &&
        body.startsWith(answerBody(original).replaceAll("\r\n", "\n"))
      );
      const result = this.record(
        transfer,
        read,
        {
          id,
          path: indexed.path,
          baseline: received,
          evidence: {
            id: note?.id,
            ref,
            ...(!matches ? { bodyHash: digest(body) } : {}),
          },
          conflict:
            (complete && !matches) ||
            (read.state === "incomplete" && !!row?.baseline),
          reason:
            complete && (!matches || row?.conflict)
              ? "AI 解读与收件记录不一致，请核对原始回答"
              : undefined,
        },
        confirmation,
      );
      return {
        ...result,
        id,
        transfer,
        baseline: undefined,
        packet: undefined,
        ref,
        block: "",
        assetHash: undefined,
        hash: note?.hash,
        path: indexed.path,
      };
    }
    const identity = !!(
      !duplicate &&
      note &&
      source &&
      ref &&
      note.id === id &&
      ref.id === id &&
      ref.kind === "paperdesk" &&
      ref.transferId === transfer &&
      indexed.transfer_id === transfer &&
      baseline &&
      packet &&
      ref.capturedAt === baseline.createdAt &&
      isDeepStrictEqual(pageIdentity(baseline.source), pageIdentity(source)) &&
      isDeepStrictEqual(
        pageIdentity(baseline.source),
        pageIdentity(packet.source),
      )
    );
    const assetMatches =
      assetHash === baseline?.image?.sha256 &&
      assetHash === ref?.sha256 &&
      assetHash === packet?.image?.sha256 &&
      (!assetHash || ref?.mime === "image/png");
    // A partial first attachment is retryable. Once accepted, any observed
    // replacement or downgrade stays on record, even if restored later.
    const packetChanged = !!(
      baseline &&
      packet &&
      !isDeepStrictEqual(baseline, packet)
    );
    const mismatch = !!(
      note &&
      complete &&
      baseline &&
      (!identity ||
        !assetMatches ||
        !isDeepStrictEqual(source, baseline.source) ||
        block !==
          evidenceMarkdown(baseline.source, ref?.assetPath).replaceAll(
            "\r\n",
            "\n",
          ))
    );
    const conflict =
      mismatch ||
      packetChanged ||
      (read.state === "incomplete" && !!row?.baseline);
    const result = this.record(
      transfer,
      read,
      {
        id,
        path: indexed.path,
        baseline,
        evidence: { id: note?.id, ref, block, assetHash },
        conflict,
        reason: !complete
          ? undefined
          : !identity
            ? "文献、页码或材料身份不一致，请先恢复正确来源"
            : !assetMatches
              ? "已收藏图片与原图不一致，请先恢复原图"
              : packetChanged
                ? "同一编号的交换包与接收记录不同，请人工核对"
                : mismatch
                  ? "当前笔记和导入时的原文不一致，请人工核对"
                  : undefined,
        canReview:
          identity &&
          assetMatches &&
          !!note?.body?.match(/^## 我当时的想法[ \t]*\r?$/m),
      },
      confirmation,
    );
    return {
      ...result,
      id,
      transfer,
      baseline,
      packet,
      ref,
      block,
      assetHash,
      hash: note?.hash,
      path: indexed.path,
    };
  }
  details(id: string) {
    const info = this.inspect(id);
    const past = this.db
      .prepare(
        `SELECT v.evidence,e.recorded_at FROM source_review_events e
      JOIN source_versions v USING(vault_id,transfer_id,version)
      WHERE e.vault_id=? AND e.transfer_id=? AND e.state='conflict' AND e.version<>?
      ORDER BY e.sequence DESC LIMIT 1`,
      )
      .get(this.key, info.transfer, info.version);
    const confirmed = this.db
      .prepare(
        "SELECT recorded_at FROM source_review_events WHERE vault_id=? AND transfer_id=? AND action='confirmed' AND version=? ORDER BY sequence DESC LIMIT 1",
      )
      .get(this.key, info.transfer, info.version);
    return {
      ...info,
      previous: past
        ? { ...JSON.parse(String(past.evidence)), time: past.recorded_at }
        : undefined,
      confirmedAt: confirmed?.recorded_at,
    };
  }
  private async original(id: string, paperdesk: Paperdesk) {
    const info = this.inspect(id);
    if (!info.canReview || !info.ref) requireReview(info.reason);
    // A questionable transfer must never supply a highlight or substitute PDF.
    const profile = JSON.stringify(paperdesk.profile());
    const url = await paperdesk.sourceUrl({
      ...info.ref,
      transferId: undefined,
    });
    const current = this.inspect(id);
    if (
      current.stamp !== info.stamp ||
      !current.canReview ||
      JSON.stringify(paperdesk.profile()) !== profile
    )
      requireReview("来源在核对期间变化，请重新打开原页");
    return { info: current, url, profile };
  }
  async begin(id: string, paperdesk: Paperdesk) {
    const { info, url, profile } = await this.original(id, paperdesk);
    const ticket = randomUUID();
    for (const [key, value] of this.tickets)
      if (value.expires < Date.now() || value.id === id)
        this.tickets.delete(key);
    this.tickets.set(ticket, {
      id,
      stamp: info.stamp,
      expires: Date.now() + 10 * 60_000,
      url,
      profile,
    });
    return { ticket, url, info };
  }
  async confirm(id: string, ticket: string, paperdesk: Paperdesk) {
    const pending = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!pending || pending.id !== id || pending.expires < Date.now())
      requireReview("核对已过期，请重新打开原页");
    const { info, url, profile } = await this.original(id, paperdesk);
    if (
      pending.profile !== profile ||
      pending.stamp !== info.stamp ||
      pending.url !== url ||
      pending.expires < Date.now()
    )
      requireReview("来源在核对期间变化，请重新打开原页");
    return this.check(id, undefined, pending.stamp);
  }
}
