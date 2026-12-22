import fs from "node:fs";
import { z } from "zod";
import { answerDigest } from "./answer-packet.ts";
import {
  answerPacketSchema,
  type AnswerPacket,
  hashSchema,
  transferSchema,
} from "../shared/contracts.ts";
import { digest, readUtf8, safePath } from "./files.ts";
import type { Vault } from "./vault.ts";

export type Packet = z.infer<typeof transferSchema>;
export type PacketRead = {
  state:
    | "valid"
    | "legacy"
    | "conflict"
    | "missing"
    | "unsupported"
    | "unreadable"
    | "incomplete";
  reason: string;
  packet?: Packet;
  answer?: AnswerPacket;
  image?: Buffer;
  observedHash?: string;
};

export function evidenceMarkdown(source: Packet["source"], asset?: string) {
  return (
    (asset ? "![[" + asset + "]]\n\n" : "") +
    "## 来源\n\n" +
    source.title +
    " · PDF 第 " +
    source.page +
    " 页\n\n" +
    (source.quote ? "> " + source.quote.replaceAll("\n", "\n> ") + "\n\n" : "")
  );
}

export function exportsPath(vault: Vault) {
  const value = vault.db
    .prepare("SELECT value FROM settings WHERE key='paperdesk'")
    .get()?.value;
  return (
    ((value && JSON.parse(String(value)).subdir) || "Paperdesk") + "/Exports"
  );
}

// The v1 checksum covers the normalized export request, not the PDF or
// every manifest field. Keep the full validated packet for later comparisons.
export function requestDigest({ source, comment, image }: Packet) {
  const { documentId, page, rects, quote } = source;
  return digest(
    JSON.stringify({
      documentId,
      page,
      rects,
      quote,
      comment,
      image: image?.sha256 ?? null,
    }),
  );
}
export function fileProblem(error: unknown): PacketRead {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT"
    ? { state: "missing", reason: "原包或附件尚未到达，请检查同步状态" }
    : { state: "unreadable", reason: "无法读取原包或附件，请检查文件和权限" };
}

export function readPacket(vault: Vault, transfer: string): PacketRead {
  try {
    const folder = exportsPath(vault) + "/" + transfer + "/";
    const file = (name: string) => safePath(vault.root, folder + name);
    const text = readUtf8(file("manifest.json"));
    const observedHash = digest(text);
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      return {
        state: "incomplete",
        reason: "清单尚不完整或 JSON 已损坏",
        observedHash,
      };
    }
    if (raw?.schema === "xireader-answer/v1") {
      const parsed = answerPacketSchema.safeParse(raw);
      if (
        !parsed.success ||
        parsed.data.id !== transfer ||
        answerDigest(parsed.data) !== parsed.data.sha256
      )
        return {
          state: "conflict",
          reason: "AI 解读清单、编号或摘要无效，未接收",
          observedHash,
        };
      try {
        const intent = JSON.parse(readUtf8(file(".request.json")));
        if (intent?.sha256 !== parsed.data.sha256)
          return {
            state: "conflict",
            reason: "AI 解读导出记录与清单不一致",
            observedHash,
          };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          return fileProblem(error);
      }
      return {
        state: "valid",
        reason: "AI 解读交换包校验通过，内容待审核",
        answer: parsed.data,
      };
    }
    if (raw?.schema !== "paperdesk-capture/v1")
      return {
        state: "unsupported",
        reason: "无法识别的交换格式",
        observedHash,
      };
    if (
      raw.id !== transfer ||
      (raw.requestHash !== undefined &&
        !hashSchema.safeParse(raw.requestHash).success)
    )
      return {
        state: "conflict",
        reason: "交换编号或校验值格式不一致",
        observedHash,
      };
    const parsed = transferSchema.safeParse(raw);
    if (!parsed.success)
      return { state: "unsupported", reason: "交换清单字段无效", observedHash };
    const packet = parsed.data;
    const { source, requestHash, image } = packet;
    if (
      !source.rects.length ||
      source.rects.some(
        ({ x, y, width, height }, i) =>
          x + width > 1 ||
          y + height > 1 ||
          Object.keys(raw.source.rects[i]).length !== 4,
      ) ||
      (!source.quote.trim() && !image) ||
      (requestHash &&
        (typeof raw.source.quote !== "string" ||
          typeof raw.comment !== "string" ||
          new Date(packet.createdAt).toISOString() !== packet.createdAt))
    )
      return {
        state: "unsupported",
        reason: "选区、时间或摘录格式无效",
        observedHash,
      };
    if (requestHash && requestHash !== requestDigest(packet))
      return {
        state: "conflict",
        reason: "引文、评论或附件摘要与原校验值不符",
        packet,
        observedHash,
      };
    // XiReader also writes a retry receipt before the manifest. A v1 package
    // copied without this optional file is still self-contained.
    try {
      const intent = JSON.parse(readUtf8(file(".request.json")));
      if (intent.requestHash !== (requestHash ?? requestDigest(packet)))
        return {
          state: "conflict",
          reason: "导出请求记录与清单不一致",
          packet,
          observedHash,
        };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        return { ...fileProblem(error), packet };
    }
    let bytes: Buffer | undefined;
    if (image) {
      try {
        const target = file(image.file),
          stat = fs.statSync(target);
        if (!stat.isFile() || stat.size > 20 * 1024 * 1024)
          return { state: "unsupported", reason: "附件类型或大小无效", packet };
        bytes = fs.readFileSync(target);
      } catch (error) {
        return { ...fileProblem(error), packet };
      }
      if (
        bytes.length < 24 ||
        !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
        digest(bytes) !== image.sha256
      )
        return {
          state: "incomplete",
          reason: "附件未同步完整或与摘要不同",
          packet,
          observedHash: digest(bytes),
        };
    }
    return {
      state: requestHash ? "valid" : "legacy",
      reason: requestHash
        ? "交换包校验通过"
        : "旧材料缺少校验值，请按需核对原页",
      packet,
      image: bytes,
    };
  } catch (error) {
    return fileProblem(error);
  }
}
