import { useState } from "react";
import YAML from "yaml";
import type { Capture } from "../shared/contracts";
import { assetUrl, renderMarkdown } from "./markdown";
import { isImageAsset, materialKindLabel } from "./materials";
import { shortDate } from "./client";

/** A read-only snapshot: links are shown as text, never navigate the editor. */
export function SnapshotText({ text, path }: { text: string; path: string }) {
  const match = text.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  let metadata: string | undefined;
  if (match) {
    try {
      const value: unknown = YAML.parse(match[1], { maxAliasCount: 50 });
      if (
        value === null ||
        (typeof value === "object" && !Array.isArray(value))
      )
        metadata = match[0];
    } catch {
      /* Invalid properties remain visible in the source body. */
    }
  }
  const body = metadata ? text.slice(metadata.length) : text;
  return (
    <>
      {metadata && (
        <details className="snapshot-metadata">
          <summary>笔记属性（原始快照）</summary>
          <pre>{metadata}</pre>
        </details>
      )}
      <div
        className="markdown-preview material-body"
        dangerouslySetInnerHTML={{
          __html: renderMarkdown(body, path, { inertLinks: true }),
        }}
      />
    </>
  );
}

export function MaterialContent({
  capture,
  compact = false,
  onPreviewPdf,
}: {
  capture: Capture;
  compact?: boolean;
  onPreviewPdf?: (assetPath: string, title: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const isPdf = capture.ref.kind === "pdf" && Boolean(capture.ref.assetPath);
  const thoughtMatch = isPdf
    ? capture.text.match(/## 我当时的想法\s*\n+([\s\S]*?)(?:\n## |$)/)
    : null;
  const pdfNote = thoughtMatch?.[1]?.trim() || "";
  const isLongText = !isPdf && compact && capture.text.length > 1400;
  const shownText =
    isLongText && !expanded
      ? capture.text.slice(0, 600) + "\n\n…"
      : capture.text;

  return (
    <>
      <p className="material-meta">
        {materialKindLabel(capture.ref.kind)} ·{" "}
        {shortDate(capture.ref.capturedAt)}
      </p>
      {capture.ref.aiAnswer &&
        capture.reviewState &&
        capture.reviewState !== "valid" && (
          <p role="alert">
            交换包、收件记录或笔记无法核对。请保留原文，核对 XiReader
            的原回答和同步状态。
          </p>
        )}
      {capture.ref.aiAnswer && (
        <p className="material-provenance">
          {capture.ref.aiAnswer.page
            ? capture.ref.aiAnswer.documentTitle +
              " · PDF 第 " +
              capture.ref.aiAnswer.page +
              " 页"
            : "本轮未附带阅读上下文"}
        </p>
      )}
      {capture.ref.paperdesk && (
        <p className="material-provenance">
          {capture.ref.paperdesk.title} · PDF 第 {capture.ref.paperdesk.page} 页
        </p>
      )}
      {capture.ref.document && (
        <p className="material-provenance">
          {capture.ref.document.originalName} ·{" "}
          {(capture.ref.document.byteLength / 1024).toFixed(1)} KiB
          {capture.ref.document.turns
            ? ` · ${capture.ref.document.turns} 轮对话`
            : ""}
          {capture.ref.document.embeddedFigures
            ? ` · ${capture.ref.document.embeddedFigures} 张内嵌图`
            : ""}
          {capture.ref.document.pageCount
            ? ` · 约 ${capture.ref.document.pageCount} 页`
            : ""}
        </p>
      )}
      {isImageAsset(capture.ref) && (
        <img
          className="material-image"
          src={assetUrl(capture.ref.assetPath!)}
          alt={capture.ref.title}
        />
      )}
      {isPdf ? (
        <div className="pdf-source-card">
          <div className="pdf-source-actions">
            {onPreviewPdf && (
              <button
                type="button"
                className="secondary"
                onClick={() =>
                  onPreviewPdf(
                    capture.ref.assetPath!,
                    capture.ref.document?.originalName || capture.ref.title,
                  )
                }
              >
                预览 PDF
              </button>
            )}
            {window.workbench?.openAsset && (
              <button
                type="button"
                className="text-button"
                onClick={() =>
                  void window.workbench!.openAsset!(capture.ref.assetPath!)
                }
              >
                系统打开
              </button>
            )}
          </div>
          {pdfNote && <SnapshotText text={pdfNote} path={capture.path} />}
        </div>
      ) : (
        <>
          <SnapshotText text={shownText} path={capture.path} />
          {isLongText && (
            <button
              type="button"
              className="text-button material-truncated-toggle"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded
                ? "收起材料正文"
                : `展开完整材料（约 ${capture.text.length.toLocaleString()} 字）`}
            </button>
          )}
        </>
      )}
    </>
  );
}
