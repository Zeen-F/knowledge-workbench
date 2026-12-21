import { useMemo, type RefObject } from "react";
import { ArrowLeft, ArrowUpRight, Link2 } from "lucide-react";
import type { Note, NoteSummary } from "../shared/contracts";
import type { NoteChatSelection } from "../shared/note-chat";
import { api, openResolvedExternal } from "./client";
import { NoteSidebarChat } from "./NoteSidebarChat";

export type OutlineItem = { title: string; level: number; offset: number };

export function RightContextRail({
  contextTab,
  onSelectTab,
  vaultId,
  capabilities,
  note,
  notes,
  outline,
  relations,
  editorSelection,
  importingPdfCite,
  pdfCiteInput,
  onGoToOffset,
  onOpenNote,
  onOpenSplitNote,
  onFollowLink,
  onSetAttachment,
  onSetQuery,
  onImportPdfCite,
  onBeforeChatSend,
  onInsertAtCursor,
  onAppendToNote,
  onConvertToOptimize,
  notify,
}: {
  contextTab: "outline" | "links" | "ai";
  onSelectTab: (tab: "outline" | "links" | "ai") => void;
  vaultId: string;
  capabilities: Record<string, boolean>;
  note: Note;
  notes: NoteSummary[];
  outline: OutlineItem[];
  relations: any;
  editorSelection: NoteChatSelection | null;
  importingPdfCite: boolean;
  pdfCiteInput: RefObject<HTMLInputElement | null>;
  onGoToOffset: (offset: number) => void;
  onOpenNote: (path: string) => void;
  onOpenSplitNote: (path: string) => void;
  onFollowLink: (href: string, label: string) => void;
  onSetAttachment: (attachment: any) => void;
  onSetQuery: (query: string) => void;
  onImportPdfCite: (files: File[]) => void;
  onBeforeChatSend: () => Promise<void>;
  onInsertAtCursor: (text: string) => void;
  onAppendToNote: (text: string) => void;
  onConvertToOptimize: (instruction: string) => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const childNotes = useMemo(
    () => notes.filter((n) => n.parentPath === note.path),
    [notes, note.path],
  );
  const relatedNotesList = useMemo(() => {
    const byPath = new Map<string, { path: string; title: string }>();
    for (const link of relations?.outgoing || []) {
      if (link.kind !== "note" || !link.resolved || link.to_ref === note.path)
        continue;
      const matched = notes.find((n) => n.path === link.to_ref);
      byPath.set(link.to_ref, {
        path: link.to_ref,
        title: matched?.title || link.label || link.to_ref,
      });
    }
    for (const link of relations?.incoming || []) {
      if (link.from_path === note.path) continue;
      const matched = notes.find((n) => n.path === link.from_path);
      byPath.set(link.from_path, {
        path: link.from_path,
        title: matched?.title || link.from_path,
      });
    }
    return [...byPath.values()];
  }, [relations, notes, note.path]);

  return (
    <aside className={`context-panel${contextTab === "ai" ? " ai-mode" : ""}`}>
      <div
        className="context-tabs-header"
        role="tablist"
        aria-label="知识上下文视图"
      >
        {(
          [
            ["outline", "脉络"],
            ["links", "连接"],
            ["ai", "AI"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={contextTab === key}
            onClick={() => onSelectTab(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className={`context-body${contextTab === "ai" ? " ai-mode" : ""}`}>
        {contextTab !== "ai" &&
          relations?.outgoing?.some(
            (link: any) => link.kind === "interactive",
          ) && (
            <section className="interactive-companion-section">
              <h3>配套离线互动演示</h3>
              {relations.outgoing
                .filter((link: any) => link.kind === "interactive")
                .map((link: any, i: number) => (
                  <button
                    key={i}
                    className="related-link interactive-companion-btn"
                    onClick={() => onFollowLink(link.to_ref, link.label)}
                  >
                    {link.label || link.to_ref}
                  </button>
                ))}
            </section>
          )}
        {contextTab === "outline" && (
          <>
            <div className="note-properties">
              <span>
                {note.parentPath
                  ? "推导子笔记"
                  : note.owner === "paperdesk"
                    ? "文献阅读笔记"
                    : "知识笔记"}
              </span>
              <span>
                {note.status === "canonical"
                  ? "Canonical"
                  : note.status === "working"
                    ? "持续完善"
                    : note.status}
              </span>
            </div>
            <section>
              <h3>目录</h3>
              {outline.length ? (
                outline.map(({ title, level, offset }) => (
                  <button
                    className="outline-link"
                    key={offset}
                    style={{ paddingLeft: (level - 2) * 10 }}
                    onClick={() => onGoToOffset(offset)}
                  >
                    {title}
                  </button>
                ))
              ) : (
                <p>使用二级、三级标题自动生成目录。</p>
              )}
            </section>
            {childNotes.length > 0 && (
              <section>
                <h3>推导子笔记</h3>
                {childNotes.map((child) => (
                  <div key={child.path} className="note-row-wrap">
                    <button
                      className="related-link"
                      onClick={() => onOpenNote(child.path)}
                    >
                      ↳ {child.title}
                    </button>
                    <button
                      type="button"
                      className="note-split-trigger"
                      style={{ opacity: 1 }}
                      onClick={() => onOpenSplitNote(child.path)}
                    >
                      分屏
                    </button>
                  </div>
                ))}
              </section>
            )}
          </>
        )}
        {contextTab === "links" && (
          <>
            {Boolean(note.metadata.kb_source) && (
              <section>
                <h3>材料来源</h3>
                <p>
                  {(note.metadata.kb_source as any).paperdesk
                    ? `${(note.metadata.kb_source as any).paperdesk.title} · PDF 第 ${(note.metadata.kb_source as any).paperdesk.page} 页`
                    : String((note.metadata.kb_source as any).kind)}
                </p>
                {(note.metadata.kb_source as any).paperdesk && (
                  <button
                    className="secondary"
                    onClick={() => {
                      const source = note.metadata.kb_source as any;
                      void openResolvedExternal(
                        async () =>
                          (
                            await api(
                              "GET",
                              `/paperdesk/source?sourceId=${encodeURIComponent(source.id)}`,
                            )
                          ).url,
                      ).catch((e) => notify(e.message, true));
                    }}
                  >
                    回到纸间原页
                    <ArrowUpRight size={13} />
                  </button>
                )}
                {(note.metadata.kb_source as any).kind === "pdf" &&
                  (note.metadata.kb_source as any).assetPath && (
                    <div className="pdf-source-actions">
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          const source = note.metadata.kb_source as any;
                          onSetAttachment({
                            label:
                              source.document?.originalName ||
                              source.title ||
                              "原始 PDF",
                            assetPath: source.assetPath,
                            isPdf: true,
                          });
                        }}
                      >
                        预览原 PDF
                      </button>
                      {window.workbench?.openAsset && (
                        <button
                          type="button"
                          className="text-button"
                          onClick={() =>
                            void window.workbench!.openAsset!(
                              (note.metadata.kb_source as any).assetPath,
                            )
                          }
                        >
                          系统打开
                        </button>
                      )}
                    </div>
                  )}
              </section>
            )}
            <section>
              <div className="sidebar-section-header">
                <h3>相关笔记与附件</h3>
                {note.owner !== "paperdesk" && (
                  <>
                    <input
                      ref={pdfCiteInput}
                      type="file"
                      multiple
                      accept=".pdf,application/pdf"
                      hidden
                      onChange={(e) => {
                        onImportPdfCite([...(e.target.files || [])]);
                        e.target.value = "";
                      }}
                    />
                    <button
                      type="button"
                      className="text-button"
                      disabled={importingPdfCite}
                      onClick={() => pdfCiteInput.current?.click()}
                    >
                      {importingPdfCite ? "导入中…" : "+ 引用 PDF"}
                    </button>
                  </>
                )}
              </div>
              {relations?.outgoing?.length ? (
                relations.outgoing.slice(0, 12).map((link: any, i: number) => (
                  <button
                    key={i}
                    className="related-link"
                    title={
                      link.sha256 ? `SHA-256: ${link.sha256}` : link.to_ref
                    }
                    onClick={() => {
                      if (link.kind === "asset") onSetAttachment(link);
                      else if (link.kind === "interactive")
                        onFollowLink(link.to_ref, link.label);
                      else if (link.resolved) onOpenNote(link.to_ref);
                      else {
                        onSetQuery(link.to_ref);
                        notify("已按链接内容查找笔记");
                      }
                    }}
                  >
                    <Link2 size={12} />
                    {link.label || link.to_ref}
                  </button>
                ))
              ) : (
                <p>用 [[笔记标题]] 连接已有理解。</p>
              )}
            </section>
            <section>
              <h3>被哪些笔记引用</h3>
              {relations?.incoming?.length ? (
                relations.incoming.map((link: any, i: number) => (
                  <button
                    key={i}
                    className="related-link"
                    onClick={() => onOpenNote(link.from_path)}
                  >
                    <ArrowLeft size={12} />
                    {notes.find((n) => n.path === link.from_path)?.title ||
                      link.from_path}
                  </button>
                ))
              ) : (
                <p>新的反向连接会出现在这里。</p>
              )}
            </section>
          </>
        )}
        {contextTab === "ai" && (
          <NoteSidebarChat
            vaultId={vaultId}
            note={note}
            selection={editorSelection}
            relatedNotesList={relatedNotesList}
            enabled={Boolean(
              capabilities.noteChat ??
                capabilities.codexCli ??
                capabilities.antigravityCli,
            )}
            canOptimize={Boolean(
              capabilities.noteOptimization && note.owner !== "paperdesk",
            )}
            capabilities={capabilities}
            onBeforeSend={onBeforeChatSend}
            onInsertAtCursor={onInsertAtCursor}
            onAppendToNote={onAppendToNote}
            onConvertToOptimize={onConvertToOptimize}
            notify={notify}
          />
        )}
      </div>
    </aside>
  );
}
