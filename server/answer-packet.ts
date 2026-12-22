import type { AnswerPacket, SourceRef } from "../shared/contracts.ts";
import { digest } from "./files.ts";

// Recursively sort object keys (not arrays), compact JSON, SHA-256 of UTF-8.
// The digest detects exchange drift. It cannot certify an answer or verify a PDF.
export function answerDigest({ sha256: _, ...payload }: AnswerPacket) {
  return digest(
    JSON.stringify(payload, (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((k) => [k, value[k]]),
          )
        : value,
    ),
  );
}
export const answerTitle = "AI 解读 · 待审核";
export function answerRef(p: AnswerPacket): Partial<SourceRef> {
  return {
    kind: "ai-answer",
    title: answerTitle,
    capturedAt: p.createdAt,
    transferId: p.id,
    aiAnswer: {
      engine: p.engine,
      model: p.model,
      sha256: p.sha256,
      ...(p.evidence
        ? { documentTitle: p.evidence.title, page: p.evidence.page }
        : {}),
    },
  };
}
export function answerBody(p: AnswerPacket) {
  const evidence = p.evidence;
  const lines = [
    "# " + answerTitle,
    p.answer,
    "## 本轮参考",
    (p.engine === "codex-cli" ? "Codex" : "Antigravity") +
      (p.model ? " · " + p.model : ""),
  ];
  const mark = (cut: boolean) => (cut ? "（已截断）" : "");
  if (!evidence) lines.push("本轮未附带阅读上下文。");
  else {
    const {
      title,
      page,
      selection,
      annotation,
      pages,
      limitations,
      supplements,
    } = evidence;
    lines.push(title + " · PDF 第 " + page + " 页");
    if (selection)
      lines.push(
        selection.kind === "text"
          ? "选文 · 第 " +
              selection.page +
              " 页" +
              mark(selection.truncated) +
              "\n\n" +
              selection.quote
          : "区域 · 第 " + selection.page + " 页（未传图，未做 OCR）",
      );
    if (annotation)
      lines.push(
        "批注 · 第 " +
          annotation.page +
          " 页" +
          mark(annotation.truncated) +
          "\n\n" +
          annotation.quote +
          "\n\n" +
          annotation.comment,
      );
    const pageText = (list: typeof pages, label: string) => {
      for (const item of list)
        lines.push(
          label +
            " · 第 " +
            item.page +
            " 页" +
            mark(item.truncated) +
            "\n\n" +
            (item.text || "无可用文字"),
        );
    };
    pageText(pages, "页面文字");
    lines.push(...limitations);
    for (const read of supplements) {
      pageText(read.pages, "补读");
      lines.push(...read.limitations);
    }
  }
  lines.push(
    "校验仅覆盖交换清单中的回答、附言、参考和元数据。未验证原始 PDF 或回答正确性。",
    "## 我当时的想法",
  );
  return lines.join("\n\n") + "\n\n";
}
