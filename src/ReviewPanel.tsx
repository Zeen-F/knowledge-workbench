import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Check,
  FilePlus2,
  MessageSquare,
  RefreshCw,
  Settings2,
  Sparkles,
  X,
} from "lucide-react";
import { FolderOptions } from "./FolderOptions";
import type { NoteFolders } from "../shared/note-folders";
import { CodexConversation, type ReviewMessage } from "./CodexConversation";
import { ReviewDivider } from "./ReviewDivider";
import { CodexOptionsFields, CodexOptionsSummary } from "./CodexOptions";
import type { CodexOptions } from "../shared/codex-options";
import type {
  ChildNoteDraft,
  CodexReviewAnchor,
  Job,
  LocalAiEngine,
  Proposal,
} from "../shared/contracts";
import { codexRootJob, maxRevisionComments } from "../shared/contracts";
import { researchProfileLabel } from "../shared/research-profiles";
import { api, type ApiError, openExternal, prettyState } from "./client";
import { assetUrl } from "./markdown";
import { Editor, type EditorHandle } from "./Editor";
import { NoteColorMenu } from "./NoteColorMenu";
import {
  type ReviewFeedback,
  emptyReviewFeedback,
  readReviewFeedback,
  writeReviewFeedback,
  enqueueOpinion,
} from "./review-feedback";
import { interactiveAttachmentName } from "../shared/interactive-attachments";
import { noteOutline } from "../shared/note-outline";
import { MaterialContent, SnapshotText } from "./MaterialContent";
import { materialKindLabel, reviewEvidence } from "./materials";
import { primaryModifier } from "./platform";
import {
  recoveryKey,
  readRecovery,
  writeRecovery,
  clearRecovery,
  flushRecovery,
} from "./recovery";
import {
  Diff,
  Modal,
  ResearchHints,
  type PanelCommon as Common,
} from "./PanelPrimitives";
import {
  antigravityCliLabels,
  codexCliLabels,
  executorLabels,
  useAiCliStatus,
} from "./AiCliStatus";

export function Review({
  vaultId,
  capabilities = {},
  proposals,
  jobs,
  folders,
  workspace,
  onOpen,
  saveTarget,
  notify,
  refresh,
}: {
  vaultId: string;
  capabilities?: Record<string, boolean>;
  proposals: Proposal[];
  jobs: Job[];
  folders: NoteFolders;
  workspace: string;
  onOpen: (path: string) => Promise<void>;
  saveTarget: (path: string) => Promise<void>;
} & Common) {
  const [id, setId] = useState(""),
    [text, setText] = useState(""),
    [before, setBefore] = useState(""),
    [targetHash, setTargetHash] = useState(""),
    [diff, setDiff] = useState<"original" | "previous" | null>(null),
    [busy, setBusy] = useState(false);
  const editing = useRef<{
      id: string;
      text: string;
      hash: string;
      dirty: boolean;
    } | null>(null),
    saving = useRef<Promise<void> | null>(null),
    saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const locked = useRef(false);
  const [conversation, setConversation] = useState(false);
  const [showChat, setShowChat] = useState(true);
  const [showSources, setShowSources] = useState(false);
  const [narrowChat, setNarrowChat] = useState(false);
  const reviewChatId = useId();
  const [feedbackByDraft, setFeedbackByDraft] = useState<
    Record<string, ReviewFeedback>
  >({});
  const compareOnOpen = useRef("");
  const [childPreview, setChildPreview] = useState<ChildNoteDraft | null>(null);
  const [pdfPreview, setPdfPreview] = useState<{
    assetPath: string;
    title: string;
  } | null>(null);
  const [destinations, setDestinations] = useState<Record<string, string>>({});
  const reviewEditor = useRef<EditorHandle>(null);
  const reviewOutline = useMemo(
    () => noteOutline(text).filter((heading) => heading.level > 1),
    [text],
  );
  const reviewKey = (id: string) => recoveryKey(vaultId, "review", id);
  const pending = proposals.filter(
      (p) => p.status === "pending" && !p.supersededBy,
    ),
    proposal =
      proposals.find((p) => p.id === id && p.status === "pending") ||
      pending[0],
    job = jobs.find((j) => j.id === proposal?.jobId);
  const destination =
    (proposal && destinations[proposal.id]) || workspace || folders.root;
  const evidence = proposal ? reviewEvidence(proposal, job) : null;
  const revision = job?.snapshot.noteRevision;
  const previous = job?.snapshot.codexFollowUp?.base;
  const hasCodex = Boolean(capabilities.codexCli);
  const hasAntigravity = Boolean(capabilities.antigravityCli);
  const availableEngines: LocalAiEngine[] = [
    ...(hasCodex ? (["codex-cli"] as const) : []),
    ...(hasAntigravity ? (["antigravity-cli"] as const) : []),
  ];
  const defaultEngine: LocalAiEngine =
    job?.executor === "antigravity-cli" && hasAntigravity
      ? "antigravity-cli"
      : hasCodex
        ? "codex-cli"
        : "antigravity-cli";
  const [pickedEngine, setPickedEngine] = useState<LocalAiEngine | null>(null);
  const reviewEngine = pickedEngine ?? defaultEngine;
  const inlineChat = Boolean(proposal && availableEngines.length > 0);
  const expandedChat = inlineChat && showChat;
  const codexCli = useAiCliStatus("codex-cli", expandedChat && hasCodex, true);
  const agyCli = useAiCliStatus(
    "antigravity-cli",
    expandedChat && hasAntigravity,
    true,
  );
  useEffect(() => {
    setPickedEngine(null);
  }, [proposal?.id]);
  useEffect(() => {
    if (pickedEngine || !expandedChat || availableEngines.length < 2) return;
    if (
      defaultEngine === "codex-cli" &&
      codexCli.state !== "checking" &&
      codexCli.state !== "ready" &&
      agyCli.state === "ready"
    ) {
      setPickedEngine("antigravity-cli");
    } else if (
      defaultEngine === "antigravity-cli" &&
      agyCli.state !== "checking" &&
      agyCli.state !== "ready" &&
      codexCli.state === "ready"
    ) {
      setPickedEngine("codex-cli");
    }
  }, [
    pickedEngine,
    expandedChat,
    availableEngines.length,
    defaultEngine,
    codexCli.state,
    agyCli.state,
  ]);
  const cli = reviewEngine === "antigravity-cli" ? agyCli : codexCli;
  const activeCliLabels =
    reviewEngine === "antigravity-cli" ? antigravityCliLabels : codexCliLabels;
  const lockedDraft = Boolean(
    proposal?.unavailable || proposal?.revising || proposal?.supersededBy,
  );
  const canContinue = inlineChat && !lockedDraft;
  const baseChanged = Boolean(
    proposal?.targetPath && targetHash && targetHash !== proposal.baseHash,
  );
  const feedbackKey = proposal
    ? "kwb-codex-feedback:" + vaultId + ":" + proposal.id
    : "";
  const savedFeedback = useMemo(
    () => (feedbackKey ? readReviewFeedback(feedbackKey) : emptyReviewFeedback),
    [feedbackKey],
  );
  const reviewFeedback = feedbackByDraft[feedbackKey] ?? savedFeedback;
  function updateFeedback(value: ReviewFeedback) {
    if (!feedbackKey) return;
    setFeedbackByDraft((previous) => ({ ...previous, [feedbackKey]: value }));
    writeReviewFeedback(feedbackKey, value);
  }
  const optimizationJobs = jobs.filter(
    (item) =>
      item.snapshot.noteRevision &&
      !item.snapshot.codexFollowUp?.mode &&
      ["queued", "running", "paused", "failed"].includes(item.state),
  );
  function describeDraft(draftId: string) {
    const draft = proposals.find(
      (entry) =>
        entry.id === draftId &&
        entry.status === "pending" &&
        !entry.unavailable,
    );
    if (!draft) return;
    let version = 1;
    let ancestor = draft;
    const seen = new Set([draftId]);
    for (;;) {
      const baseId = jobs.find((item) => item.id === ancestor.jobId)?.snapshot
        .codexFollowUp?.proposalId;
      if (!baseId || seen.has(baseId)) break;
      version++;
      const parent = proposals.find((entry) => entry.id === baseId);
      if (!parent) break;
      seen.add(baseId);
      ancestor = parent;
    }
    return draft.title + " · 第 " + version + " 版";
  }
  function openDraft(draftId: string, compare = false) {
    if (locked.current) return;
    void persist()
      .then(() => {
        if (draftId === proposal?.id && compare && previous)
          setDiff("previous");
        else {
          compareOnOpen.current = compare ? draftId : "";
          setId(draftId);
        }
        setNarrowChat(false);
      })
      .catch((e) => notify(e.message, true));
  }
  function quoteDraft(value?: CodexReviewAnchor) {
    if (!proposal || !canContinue || locked.current) return;
    if (!value) {
      notify("请先选中要引用的段落。", true);
      return;
    }
    const current = reviewFeedback.anchor;
    const switching =
      current &&
      (current.offset !== value.offset || current.text !== value.text);
    if (
      switching &&
      reviewFeedback.instruction.trim() &&
      reviewFeedback.editing === undefined
    ) {
      if (reviewFeedback.comments.length >= maxRevisionComments) {
        notify("请先提交已记录的意见，再添加新的引用。", true);
        return;
      }
      updateFeedback({ ...enqueueOpinion(reviewFeedback), anchor: value });
    } else {
      updateFeedback({ ...reviewFeedback, anchor: value });
    }
    setShowChat(true);
    setNarrowChat(true);
  }
  async function openReviewNote(path: string) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    try {
      await persist();
      await onOpen(path);
    } catch (e) {
      notify("草稿尚未保存，请留在审核页重试：" + (e as Error).message, true);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  async function persist() {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (saving.current) return saving.current;
    const work = (async () => {
      const edit = editing.current;
      while (edit?.dirty) {
        const value = edit.text;
        const saved = await api<Proposal>("PUT", `/proposals/${edit.id}`, {
          markdown: value,
          expectedHash: edit.hash,
        });
        edit.hash = saved.draftHash;
        edit.dirty = edit.text !== value;
        if (edit.dirty)
          writeRecovery(reviewKey(edit.id), {
            text: edit.text,
            hash: edit.hash,
          });
        else {
          const stored = readRecovery<{ text: string; hash: string }>(
            reviewKey(edit.id),
          );
          if (stored?.text === value)
            await clearRecovery(reviewKey(edit.id), stored);
        }
      }
    })();
    saving.current = work;
    try {
      await work;
    } finally {
      saving.current = null;
    }
  }
  function changeReview(value: string) {
    if (locked.current) return;
    setText(value);
    if (!editing.current) return;
    editing.current.text = value;
    editing.current.dirty = true;
    const persisted = writeRecovery(reviewKey(editing.current.id), {
      text: value,
      hash: editing.current.hash,
    });
    if (persisted === false)
      notify("审核恢复空间不可用，请保持窗口开启并立即保存。", true);
    if (persisted === "pending")
      void flushRecovery(reviewKey(editing.current.id)).catch((e) =>
        notify("审核恢复草稿未保存，请保留面板：" + e.message, true),
      );
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(
      () => void persist().catch((e) => notify(e.message, true)),
      500,
    );
  }
  useEffect(() => {
    let current = true;
    if (proposal) setId(proposal.id);
    const local =
      proposal &&
      readRecovery<{ text: string; hash: string }>(reviewKey(proposal.id));
    const value = local?.text ?? proposal?.recovery ?? proposal?.markdown ?? "";
    setText(value);
    editing.current = proposal
      ? {
          id: proposal.id,
          text: value,
          hash: local?.hash ?? proposal.draftHash,
          dirty: Boolean(local || proposal.recovery),
        }
      : null;
    setDiff(
      proposal?.id === compareOnOpen.current && previous ? "previous" : null,
    );
    compareOnOpen.current = "";
    setBefore("");
    setTargetHash("");
    if (proposal?.targetPath)
      void api("GET", "/note?path=" + encodeURIComponent(proposal.targetPath))
        .then((n) => {
          if (!current) return;
          setBefore(
            revision
              ? (n.body || "").replace(/\r\n/g, "\n")
              : n.owner === "paperdesk"
                ? n.body
                : n.content,
          );
          setTargetHash(n.hash);
        })
        .catch((e) => {
          if (current) notify(e.message, true);
        });
    return () => {
      current = false;
    };
  }, [proposal?.id]);
  useEffect(() => {
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (editing.current?.dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    const unregister = window.workbench?.onFlush(persist);
    return () => {
      unregister?.();
      window.removeEventListener("beforeunload", beforeUnload);
      void persist().catch((e) =>
        notify("审核编辑已保留为本机草稿：" + e.message, true),
      );
    };
  }, []);
  async function compareOriginal() {
    if (!proposal?.targetPath) return;
    try {
      const target = await api(
        "GET",
        "/note?path=" + encodeURIComponent(proposal.targetPath),
      );
      if (editing.current?.id !== proposal.id) return;
      setBefore(
        revision
          ? (target.body || "").replace(/\r\n/g, "\n")
          : target.owner === "paperdesk"
            ? target.body
            : target.content,
      );
      setTargetHash(target.hash);
      setDiff("original");
      setNarrowChat(false);
    } catch (e) {
      notify((e as Error).message, true);
    }
  }
  const rebase = async () => {
    if (!proposal || locked.current) return;
    locked.current = true;
    setBusy(true);
    try {
      await persist();
      const result = await api<Proposal>(
        "POST",
        `/proposals/${proposal.id}/rebase`,
        { expectedHash: editing.current?.hash, targetHash },
      );
      if (editing.current) editing.current.hash = result.draftHash;
      await refresh();
      notify("已确认原笔记的当前版本。");
    } catch (e) {
      notify((e as Error).message, true);
      if ((e as ApiError).code === "VERSION_CONFLICT") await compareOriginal();
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  const accept = async () => {
    if (!proposal || locked.current) return;
    locked.current = true;
    setBusy(true);
    try {
      await persist();
      if (!proposal.sourceIds.length && proposal.targetPath)
        await saveTarget(proposal.targetPath);
      const saved = await api("POST", `/proposals/${proposal.id}/accept`, {
        markdown: editing.current?.text,
        expectedHash: editing.current?.hash,
        ...(proposal.action === "create" ? { folder: destination } : {}),
      });
      await refresh();
      notify("已确认并保存笔记");
      await onOpen(saved.path);
    } catch (e) {
      notify((e as Error).message, true);
      if (proposal.targetPath && (e as ApiError).code === "VERSION_CONFLICT")
        await compareOriginal();
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  const continueDraft = async (message: ReviewMessage) => {
    if (!proposal || !canContinue || locked.current)
      throw new Error("当前稿件暂时无法交给 AI。");
    locked.current = true;
    setBusy(true);
    try {
      await persist();
      await api<Job>("POST", "/proposals/" + proposal.id + "/continue", {
        ...message,
        expectedHash: editing.current?.hash,
      });
      void refresh().catch(() => {});
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="review-page">
      <div className="page-heading">
        <div>
          <span className="eyebrow">REVIEW WITH THE SOURCE</span>
          <h1>让结论，有据可循。</h1>
          <p>对照原始材料，保留你认可的部分，再放入知识库。</p>
        </div>
        <div className="review-heading-actions">
          {jobs.some(
            (item) =>
              item.executor === "codex-cli" ||
              item.executor === "antigravity-cli",
          ) && (
            <button
              className="secondary"
              disabled={busy}
              onClick={() => setConversation(true)}
            >
              AI 对话记录
            </button>
          )}
          <span className="count-badge">{pending.length} 份待审</span>
        </div>
      </div>
      {optimizationJobs.length > 0 && (
        <section className="optimization-jobs" aria-label="笔记优化任务">
          <div className="section-label">笔记优化任务</div>
          <div className="jobs">
            {optimizationJobs.map((item) => (
              <article key={item.id}>
                <div>
                  <span className={"state state-" + item.state}>
                    {prettyState(item.state)}
                  </span>
                  <strong>{item.snapshot.noteRevision?.title}</strong>
                  {item.snapshot.codexOptions && (
                    <CodexOptionsSummary value={item.snapshot.codexOptions} />
                  )}
                  {item.error && <p className="error-text">{item.error}</p>}
                </div>
                <button
                  className="secondary"
                  onClick={() => {
                    void api(
                      "POST",
                      `/jobs/${item.id}/${item.state === "running" ? "pause" : "run"}`,
                    )
                      .then(refresh)
                      .catch((e) => notify(e.message, true));
                  }}
                >
                  {item.state === "running" ? "暂停" : "继续优化"}
                </button>
              </article>
            ))}
          </div>
        </section>
      )}
      {!proposal ? (
        <div className="empty">
          <Check size={38} strokeWidth={1} />
          <h3>目前没有待审草稿</h3>
          <p>API 或 Codex 的整理结果会出现在这里。</p>
        </div>
      ) : (
        <>
          <div className="proposal-tabs">
            {pending.map((p) => (
              <button
                key={p.id}
                disabled={busy}
                aria-pressed={p.id === proposal.id}
                onClick={() => openDraft(p.id)}
              >
                {p.title}
                <small>{p.action === "amend" ? "修订" : "新建"}</small>
              </button>
            ))}
          </div>
          {proposal.unavailable && (
            <p role="alert" className="error-text">
              {proposal.unavailable}
            </p>
          )}
          {expandedChat && (
            <div className="review-narrow-tabs" aria-label="审稿视图">
              <button
                className="secondary"
                aria-pressed={!narrowChat}
                onClick={() => setNarrowChat(false)}
              >
                稿件
              </button>
              <button
                className="secondary"
                aria-pressed={narrowChat}
                onClick={() => setNarrowChat(true)}
              >
                AI 审稿交互
              </button>
            </div>
          )}
          <div
            className={
              "review-grid" +
              (expandedChat ? " review-grid-chat" : "") +
              (narrowChat ? " review-show-chat" : "")
            }
          >
            <aside className="source-review">
              {expandedChat && (
                <div className="review-sources-bar">
                  <button
                    className="text-button review-sources-toggle"
                    type="button"
                    aria-expanded={showSources}
                    onClick={() => setShowSources((value) => !value)}
                  >
                    {showSources ? "收起审核依据" : "展开审核依据"}
                  </button>
                  {!showSources &&
                    evidence?.sources
                      .filter(
                        (source) =>
                          source.ref.kind === "pdf" && source.ref.assetPath,
                      )
                      .map((source) => (
                        <button
                          key={source.id}
                          type="button"
                          className="text-button review-quick-pdf-btn"
                          onClick={() =>
                            setPdfPreview({
                              assetPath: source.ref.assetPath!,
                              title:
                                source.ref.document?.originalName ||
                                source.ref.title,
                            })
                          }
                        >
                          预览 PDF ·{" "}
                          {source.ref.document?.originalName ||
                            source.ref.title}
                        </button>
                      ))}
                </div>
              )}
              <div hidden={expandedChat && !showSources}>
                <p className="muted">
                  {researchProfileLabel(job?.snapshot.researchProfile)}
                </p>
                <div className="review-evidence-summary">
                  <strong>审核依据</strong>
                  {job?.snapshot.codexOptions && (
                    <CodexOptionsSummary value={job.snapshot.codexOptions} />
                  )}
                  <p>
                    {revision
                      ? "原笔记快照"
                      : `${evidence?.sources.length} 份原始材料`}{" "}
                    · {evidence?.references.length} 篇参考笔记 ·{" "}
                    {proposal.unresolved.length} 项待核对
                  </p>
                  <small>
                    以下正文为整理时的固定快照；打开笔记查看当前版本。图片按原附件路径读取。
                  </small>
                </div>
                {Boolean(evidence?.missing.length) && (
                  <p role="alert" className="error-text">
                    有 {evidence?.missing.length}{" "}
                    份来源快照缺失，请先核对来源再接受草稿。
                  </p>
                )}
                {revision ? (
                  <details className="evidence-item">
                    <summary>原笔记 · {revision.title}</summary>
                    <p className="material-path">{revision.path}</p>
                    <SnapshotText
                      text={revision.content}
                      path={revision.path}
                    />
                    <button
                      className="text-button"
                      disabled={busy}
                      onClick={() => void openReviewNote(revision.path)}
                    >
                      打开当前笔记 <ArrowUpRight size={13} />
                    </button>
                  </details>
                ) : (
                  <h3>原始材料</h3>
                )}
                {evidence?.sources.map((source, index) => (
                  <details
                    className="evidence-item"
                    key={`${proposal.id}:${source.id}`}
                    open={
                      source.ref.kind === "pdf" || source.text.length <= 1400
                    }
                  >
                    <summary>
                      <span>
                        {index + 1}. {source.ref.title}
                      </span>
                      <small>{materialKindLabel(source.ref.kind)}</small>
                    </summary>
                    <MaterialContent
                      capture={source}
                      compact
                      onPreviewPdf={(assetPath, title) =>
                        setPdfPreview({ assetPath, title })
                      }
                    />
                    <button
                      className="text-button"
                      disabled={busy}
                      onClick={() => void openReviewNote(source.path)}
                    >
                      打开当前材料笔记 <ArrowUpRight size={13} />
                    </button>
                  </details>
                ))}
                {Boolean(evidence?.references.length) && (
                  <>
                    <h3>参考笔记快照</h3>
                    {evidence?.references.map((reference) => (
                      <details
                        className="evidence-item"
                        key={`${proposal.id}:${reference.path}`}
                      >
                        <summary>{reference.title}</summary>
                        <p className="material-path">{reference.path}</p>
                        <SnapshotText
                          text={reference.content}
                          path={reference.path}
                        />
                        <button
                          className="text-button"
                          disabled={busy}
                          onClick={() => void openReviewNote(reference.path)}
                        >
                          打开当前参考笔记 <ArrowUpRight size={13} />
                        </button>
                      </details>
                    ))}
                  </>
                )}
                {revision && Boolean(proposal.annotationResponses?.length) && (
                  <details className="evidence-item" open>
                    <summary>
                      批注回应（{proposal.annotationResponses!.length}）
                    </summary>
                    <ol className="annotation-preview">
                      {proposal.annotationResponses!.map((item) => (
                        <li key={item.line}>
                          <small>
                            正文第 {item.line} 行 ·{" "}
                            {item.state === "answered" ? "已回答" : "需补条件"}
                          </small>
                          <p>
                            {
                              revision.annotations?.find(
                                (annotation) => annotation.line === item.line,
                              )?.text
                            }
                          </p>
                          <SnapshotText
                            text={item.response}
                            path={revision.path}
                          />
                        </li>
                      ))}
                    </ol>
                  </details>
                )}
                {Boolean(proposal.childNotes?.length) && (
                  <section
                    className="review-child-notes"
                    aria-label="将创建的子笔记"
                  >
                    <h3>将创建的子笔记</h3>
                    <ul>
                      {proposal.childNotes!.map((child) => (
                        <li key={child.key}>
                          <button
                            className="text-button"
                            onClick={() => setChildPreview(child)}
                          >
                            {child.title} <ArrowUpRight size={13} />
                          </button>
                        </li>
                      ))}
                    </ul>
                    <small>确认保存时生成独立笔记并连接正文。</small>
                  </section>
                )}
                {!diff && reviewOutline.length > 0 && (
                  <details className="evidence-item">
                    <summary>当前稿目录</summary>
                    {reviewOutline.map(({ title, level, offset }) => (
                      <button
                        key={offset}
                        className="outline-link"
                        style={{ paddingLeft: (level - 2) * 10 }}
                        onClick={() => reviewEditor.current?.goTo(offset)}
                      >
                        {title}
                      </button>
                    ))}
                  </details>
                )}
                {proposal.unresolved.length > 0 && (
                  <div className="uncertainties">
                    <strong>待核对</strong>
                    <ul>
                      {proposal.unresolved.map((u, i) => (
                        <li key={i}>{u}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <ResearchHints
                  profile={job?.snapshot.researchProfile}
                  text={text}
                />
              </div>
            </aside>
            <section className="proposal-editor">
              <header>
                <span>{proposal.title}</span>
                <div className="review-draft-controls">
                  {!diff && !busy && !lockedDraft && (
                    <NoteColorMenu
                      onSelect={(color) => {
                        if (!reviewEditor.current?.setTextColor(color))
                          notify("请选中要设置颜色的正文。", true);
                      }}
                    />
                  )}
                  {proposal.supersededBy && (
                    <button
                      className="text-button"
                      onClick={() => openDraft(proposal.supersededBy!, true)}
                    >
                      查看新版
                    </button>
                  )}
                  {inlineChat && !showChat && (
                    <button
                      className="text-button"
                      onClick={() => setShowChat(true)}
                    >
                      <MessageSquare size={14} /> AI 审稿交互
                    </button>
                  )}
                  {canContinue && !diff && (
                    <button
                      className="text-button"
                      disabled={busy}
                      onClick={() =>
                        quoteDraft(reviewEditor.current?.getQuote())
                      }
                    >
                      引用选中段落
                    </button>
                  )}
                  {previous && (
                    <button
                      className="text-button"
                      onClick={() =>
                        setDiff(diff === "previous" ? null : "previous")
                      }
                    >
                      {diff === "previous" ? "返回新版正文" : "对照上一版"}
                    </button>
                  )}
                  {proposal.action === "amend" && (
                    <button
                      className="text-button"
                      onClick={() => {
                        if (diff === "original") setDiff(null);
                        else void compareOriginal();
                      }}
                    >
                      {diff === "original" ? "返回正文" : "对照原笔记"}
                    </button>
                  )}
                </div>
              </header>
              {Boolean(proposal.childNotes?.length) && !diff && (
                <div
                  className="review-subtabs"
                  role="tablist"
                  aria-label="主稿与推导子笔记"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={!childPreview}
                    onClick={() => setChildPreview(null)}
                  >
                    主稿 · {proposal.title}
                  </button>
                  {proposal.childNotes!.map((child) => (
                    <button
                      key={child.key}
                      type="button"
                      role="tab"
                      aria-selected={childPreview?.key === child.key}
                      onClick={() => setChildPreview(child)}
                    >
                      ↳ {child.title}
                    </button>
                  ))}
                </div>
              )}
              {diff ? (
                <>
                  <Diff
                    before={
                      diff === "previous" ? previous?.markdown || "" : before
                    }
                    after={text}
                  />
                  {diff === "original" &&
                    !lockedDraft &&
                    proposal.action === "amend" &&
                    baseChanged && (
                      <div className="review-base-update">
                        <p>
                          请对照原笔记的改动。需要保留的内容可先合入待审稿，再确认更新修订基准。
                        </p>
                        <button
                          className="secondary"
                          disabled={busy}
                          onClick={() => void rebase()}
                        >
                          已核对，更新修订基准
                        </button>
                      </div>
                    )}
                </>
              ) : (
                <Editor
                  ref={reviewEditor}
                  path={proposal.path}
                  content={text}
                  source={false}
                  readOnly={busy || lockedDraft}
                  onQuote={canContinue ? quoteDraft : undefined}
                  onChange={changeReview}
                  onLink={(href) => {
                    if (href.startsWith("child-note:")) {
                      const child = proposal.childNotes?.find(
                        (entry) => "child-note:" + entry.key === href,
                      );
                      if (child) setChildPreview(child);
                    } else if (interactiveAttachmentName(href)) {
                      if (!window.workbench?.openInteractive) {
                        notify("请在桌面版萃思独立窗口打开互动演示", true);
                        return;
                      }
                      void window.workbench
                        .openInteractive(proposal.path, href)
                        .catch((error: Error) => notify(error.message, true));
                    }
                  }}
                />
              )}
              <footer>
                {proposal.action === "create" && !proposal.supersededBy ? (
                  <label className="review-destination">
                    保存到
                    <select
                      value={destination}
                      disabled={busy || lockedDraft}
                      onChange={(event) =>
                        setDestinations((previous) => ({
                          ...previous,
                          [proposal.id]: event.target.value,
                        }))
                      }
                    >
                      <FolderOptions {...folders} />
                    </select>
                  </label>
                ) : (
                  <span>
                    {proposal.supersededBy
                      ? "上一版待审稿"
                      : "可直接编辑后确认"}
                  </span>
                )}
                <button
                  className="secondary"
                  disabled={busy || lockedDraft}
                  onClick={() => {
                    if (locked.current) return;
                    locked.current = true;
                    setBusy(true);
                    void persist()
                      .then(() =>
                        api("POST", `/proposals/${proposal.id}/reject`),
                      )
                      .then(refresh)
                      .catch((e) => notify(e.message, true))
                      .finally(() => {
                        locked.current = false;
                        setBusy(false);
                      });
                  }}
                >
                  退回
                </button>
                <button
                  className="primary"
                  disabled={busy || lockedDraft}
                  onClick={() => void accept()}
                >
                  <Check size={15} />
                  {busy ? "正在保存…" : "确认并保存"}
                </button>
              </footer>
            </section>
            {expandedChat && (
              <ReviewDivider pane="chat" controls={reviewChatId} />
            )}
            {inlineChat && job && (
              <div
                id={reviewChatId}
                className="review-chat-slot"
                hidden={!expandedChat}
              >
                <CodexConversation
                  key={codexRootJob(job)}
                  jobs={jobs}
                  initialJobId={codexRootJob(job)}
                  refresh={refresh}
                  review={{
                    proposalId: proposal.id,
                    feedback: reviewFeedback,
                    onFeedback: updateFeedback,
                    baseChanged,
                    onCompareOriginal: () => void compareOriginal(),
                    describeDraft,
                    onOpenDraft: (draftId) => openDraft(draftId, true),
                    onSend: continueDraft,
                    onClose: () => setShowChat(false),
                    engine: reviewEngine,
                    availableEngines,
                    onEngineChange: (next) => setPickedEngine(next),
                    options:
                      job.executor === reviewEngine && job.snapshot.codexOptions
                        ? job.snapshot.codexOptions
                        : cli.defaults,
                    catalog: cli.catalog,
                    connection: {
                      ready: cli.state === "ready",
                      checking: cli.state === "checking",
                      label: activeCliLabels[cli.state],
                      recheck: cli.recheck,
                    },
                    disabled: !canContinue || busy,
                    path: proposal.targetPath || proposal.path,
                  }}
                />
              </div>
            )}
          </div>
        </>
      )}
      {conversation && (
        <Modal
          title="AI 对话记录"
          wide
          onClose={() => {
            if (!busy) setConversation(false);
          }}
        >
          <CodexConversation jobs={jobs} refresh={refresh} />
        </Modal>
      )}
      {pdfPreview && (
        <Modal
          title={pdfPreview.title}
          wide
          onClose={() => setPdfPreview(null)}
        >
          <iframe
            className="pdf-preview-frame"
            title={pdfPreview.title}
            src={assetUrl(pdfPreview.assetPath)}
          />
          <footer className="modal-footer">
            {window.workbench?.openAsset && (
              <button
                type="button"
                className="secondary"
                onClick={() =>
                  void window.workbench!.openAsset!(pdfPreview.assetPath)
                }
              >
                系统打开
              </button>
            )}
            <button
              type="button"
              className="primary"
              onClick={() => setPdfPreview(null)}
            >
              关闭
            </button>
          </footer>
        </Modal>
      )}
      {childPreview && (
        <Modal
          title={childPreview.title}
          wide
          onClose={() => setChildPreview(null)}
        >
          <SnapshotText
            text={childPreview.markdown}
            path={proposal?.targetPath || proposal?.path || ""}
          />
        </Modal>
      )}
    </div>
  );
}
