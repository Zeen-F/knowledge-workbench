import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  Copy,
  CornerDownLeft,
  Eye,
  FileText,
  ListPlus,
  LoaderCircle,
  Plus,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type { LocalAiEngine, NoteSummary } from "../shared/contracts";
import type { CodexOptions } from "../shared/codex-options";
import {
  MAX_CHAT_SELECTION_CHARS,
  type NoteChatPreview,
  type NoteChatSelection,
  type NoteChatSession,
  type NoteChatSessionSummary,
  type NoteChatSnapshot,
  type NoteChatTurn,
  type NoteChatTurnStatus,
} from "../shared/note-chat";
import { api, type ApiError } from "./client";
import {
  isServerEventsConnected,
  subscribeServerEvent,
  subscribeServerEventsStatus,
} from "./events";
import { antigravityCliLabels, codexCliLabels, useAiCliStatus } from "./Panels";
import { assetUrl, renderMarkdown } from "./markdown";

const ACTIVE_STATES = new Set<NoteChatTurnStatus>([
  "preparing",
  "sending",
  "running",
  "stopping",
]);

const STATUS_LABELS: Record<NoteChatTurnStatus, string> = {
  preparing: "准备连接",
  sending: "正在发送",
  running: "正在回答",
  stopping: "正在停止",
  completed: "已完成",
  interrupted: "已停止",
  failed: "未完成",
  uncertain: "结果待核对",
};

function readStored(key: string) {
  try {
    return sessionStorage.getItem(key) || localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function writeStored(key: string, value: string) {
  try {
    if (value) {
      sessionStorage.setItem(key, value);
      localStorage.setItem(key, value);
    } else {
      sessionStorage.removeItem(key);
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage failures in sandboxed panels.
  }
}

function SnapshotDetails({ snapshot }: { snapshot: NoteChatSnapshot }) {
  if (!snapshot.included) {
    return <p className="note-chat-snapshot-empty">未附带当前笔记上下文。</p>;
  }
  return (
    <div className="note-chat-snapshot-body">
      <p>
        <strong>{snapshot.noteTitle}</strong>
        {typeof snapshot.noteChars === "number"
          ? ` · ${snapshot.noteChars.toLocaleString()} 字符`
          : ""}
        {snapshot.noteTruncated ? " · 已截断" : ""}
      </p>
      {snapshot.selection && (
        <section>
          <strong>
            选中片段
            {snapshot.selection.line
              ? ` · 第 ${snapshot.selection.line} 行`
              : ""}
            {snapshot.selection.truncated ? " · 已截断" : ""}
          </strong>
          <blockquote>{snapshot.selection.text}</blockquote>
        </section>
      )}
      {Boolean(snapshot.images?.length) && (
        <section>
          <strong>随笔记附带图片（{snapshot.images!.length}）</strong>
          <div className="note-chat-snapshot-images">
            {snapshot.images!.map((img, idx) => (
              <figure key={`${img.path}:${img.line}:${idx}`}>
                <img
                  src={assetUrl(img.path)}
                  alt={`正文第 ${img.line} 行的图片`}
                  loading="lazy"
                />
                <figcaption>
                  图 {idx + 1} · 第 {img.line} 行
                </figcaption>
              </figure>
            ))}
          </div>
        </section>
      )}
      {snapshot.references.length > 0 && (
        <section>
          <strong>关联参考笔记（{snapshot.references.length}）</strong>
          <ul>
            {snapshot.references.map((ref) => (
              <li key={ref.path}>
                {ref.title}（{ref.chars.toLocaleString()} 字
                {ref.truncated ? "，已截断" : ""}）
              </li>
            ))}
          </ul>
        </section>
      )}
      {snapshot.noteExcerpt && (
        <section>
          <strong>正文节选</strong>
          <p className="note-chat-excerpt">{snapshot.noteExcerpt}</p>
        </section>
      )}
      {snapshot.limitations.map((line, index) => (
        <small key={index} className="note-chat-limitation">
          {line}
        </small>
      ))}
    </div>
  );
}

function RenderedAnswer({
  text,
  notePath,
}: {
  text: string;
  notePath: string;
}) {
  const html = useMemo(
    () => renderMarkdown(text, notePath, { inertLinks: true }),
    [text, notePath],
  );
  return (
    <div
      className="note-chat-markdown markdown-body"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export function NoteSidebarChat({
  vaultId,
  note,
  selection,
  relatedNotesList,
  enabled,
  canOptimize,
  capabilities = {},
  onBeforeSend,
  onInsertAtCursor,
  onAppendToNote,
  onConvertToOptimize,
  notify,
}: {
  vaultId: string;
  note: NoteSummary;
  selection: NoteChatSelection | null;
  relatedNotesList: { path: string; title: string }[];
  enabled: boolean;
  canOptimize: boolean;
  capabilities?: Record<string, boolean>;
  onBeforeSend: () => Promise<void>;
  onInsertAtCursor: (text: string) => void;
  onAppendToNote: (text: string) => void;
  onConvertToOptimize: (instruction: string) => void;
  notify: (message: string, error?: boolean) => void;
}) {
  const hasCodex = capabilities.codexCli !== false;
  const hasAntigravity = Boolean(capabilities.antigravityCli);
  const [engine, setEngine] = useState<LocalAiEngine>(() => {
    const saved = readStored("kwb-note-chat-engine");
    if (saved === "antigravity-cli" && hasAntigravity) return "antigravity-cli";
    if (saved === "codex-cli" && hasCodex) return "codex-cli";
    return hasCodex ? "codex-cli" : "antigravity-cli";
  });
  const cli = useAiCliStatus(engine, enabled, true);
  const activeLabels =
    engine === "antigravity-cli" ? antigravityCliLabels : codexCliLabels;
  const engineName = engine === "antigravity-cli" ? "Antigravity" : "Codex";
  const [pickedCodex, setPickedCodex] = useState<CodexOptions>();
  const [sessions, setSessions] = useState<NoteChatSessionSummary[]>([]);
  const [current, setCurrent] = useState<NoteChatSession | null>(null);
  const [draft, setDraft] = useState("");
  const [includeNote, setIncludeNote] = useState(true);
  const [includeImages, setIncludeImages] = useState(true);
  const [includeReferences, setIncludeReferences] = useState(false);
  const [includeSelection, setIncludeSelection] = useState(true);
  const [preview, setPreview] = useState<NoteChatPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copiedId, setCopiedId] = useState("");
  const historyRef = useRef<HTMLOListElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const followOutput = useRef(true);
  const alive = useRef(true);
  const lock = useRef(false);
  const currentRef = useRef<NoteChatSession | null>(null);
  currentRef.current = current;

  const sessionPointerKey = `kwb-note-chat-session:${vaultId}:${note.path}`;
  const draftKey = `kwb-note-chat-draft:${vaultId}:${note.path}`;

  // Derive effective model selection from user pick -> last turn -> CLI defaults -> catalog default
  const modelSelection = useMemo<CodexOptions | undefined>(() => {
    const models = cli.catalog?.models || [];
    const wanted =
      pickedCodex ||
      current?.turns.at(-1)?.modelSelection ||
      cli.defaults ||
      cli.catalog?.defaults;
    if (!models.length) return wanted;
    const found =
      models.find((m) => m.id === wanted?.model) ||
      models.find((m) => m.id === cli.catalog?.defaults?.model) ||
      models[0];
    if (!found) return wanted;
    const effort = found.efforts.includes(wanted?.effort as any)
      ? wanted?.effort
      : found.defaultEffort;
    return {
      model: found.id,
      ...(effort ? { effort } : {}),
      fast: Boolean(wanted?.fast && found.supportsFast),
    };
  }, [pickedCodex, current?.turns, cli.defaults, cli.catalog]);

  const activeModelMeta = useMemo(
    () => cli.catalog?.models.find((m) => m.id === modelSelection?.model),
    [cli.catalog, modelSelection?.model],
  );

  // Re-enable selection inclusion whenever the user makes a fresh selection.
  const lastSelText = useRef<string | null>(selection?.text ?? null);
  useEffect(() => {
    const next = selection?.text ?? null;
    if (lastSelText.current !== next) {
      lastSelText.current = next;
      if (next) setIncludeSelection(true);
      setPreview(null);
    }
  }, [selection?.text]);

  useEffect(() => {
    setPreview(null);
  }, [
    includeNote,
    includeImages,
    includeReferences,
    includeSelection,
    note.path,
  ]);

  // Load draft and sessions whenever note changes.
  const loadSessions = useCallback(async () => {
    const res = await api<{ sessions: NoteChatSessionSummary[] }>(
      "GET",
      "/note-chat/sessions?path=" + encodeURIComponent(note.path),
    );
    if (alive.current) setSessions(res.sessions);
    return res.sessions;
  }, [note.path]);

  const openSession = useCallback(
    async (id: string) => {
      if (!id) {
        setCurrent(null);
        writeStored(sessionPointerKey, "");
        return;
      }
      setError("");
      try {
        const res = await api<{ session: NoteChatSession }>(
          "GET",
          "/note-chat/sessions/" + encodeURIComponent(id),
        );
        if (alive.current) {
          setCurrent(res.session);
          writeStored(sessionPointerKey, res.session.id);
        }
      } catch (e) {
        if (alive.current) setError((e as Error).message);
      }
    },
    [sessionPointerKey],
  );

  useEffect(() => {
    alive.current = true;
    setCurrent(null);
    setSessions([]);
    setError("");
    setPreview(null);
    setDraft(readStored(draftKey));
    void loadSessions()
      .then(async (list) => {
        if (!alive.current) return;
        const remembered = readStored(sessionPointerKey);
        const match =
          list.find((s) => s.id === remembered) ||
          (list.length ? list[0] : null);
        if (match) await openSession(match.id);
      })
      .catch((e) => {
        if (alive.current) setError((e as Error).message);
      });
    return () => {
      alive.current = false;
    };
  }, [note.path, draftKey, sessionPointerKey, loadSessions, openSession]);

  const liveTurn = current?.turns.at(-1);
  const active = Boolean(liveTurn && ACTIVE_STATES.has(liveTurn.status));

  // Stream active session updates over local SSE, with adaptive polling fallback.
  useEffect(() => {
    if (!current?.id || !active) return;
    const sessionId = current.id;
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const applySession = (next: NoteChatSession) => {
      if (stopped || !alive.current || currentRef.current?.id !== sessionId)
        return;
      setCurrent(next);
      const stillActive = next.turns.some((t) => ACTIVE_STATES.has(t.status));
      if (!stillActive) void loadSessions().catch(() => {});
    };
    const tick = async () => {
      try {
        const res = await api<{ session: NoteChatSession }>(
          "GET",
          "/note-chat/sessions/" + encodeURIComponent(sessionId),
        );
        applySession(res.session);
      } catch {
        // Retry on next tick.
      }
    };
    const resetFallbackPoll = (sseLive: boolean) => {
      if (timer) clearInterval(timer);
      timer = setInterval(() => void tick(), sseLive ? 2500 : 450);
    };
    const offEvent = subscribeServerEvent<{
      sessionId: string;
      session: NoteChatSession;
    }>("note-chat", (payload) => {
      if (payload?.sessionId === sessionId && payload.session)
        applySession(payload.session);
    });
    const offStatus = subscribeServerEventsStatus(resetFallbackPoll);
    if (!timer) resetFallbackPoll(isServerEventsConnected());
    return () => {
      stopped = true;
      offEvent();
      offStatus();
      if (timer) clearInterval(timer);
    };
  }, [current?.id, active, loadSessions]);

  // Smooth auto-scroll on streaming updates.
  useEffect(() => {
    const list = historyRef.current;
    if (!list || !followOutput.current) return;
    list.scrollTop = list.scrollHeight;
  }, [
    current?.turns.length,
    liveTurn?.status,
    liveTurn?.answer.length,
    liveTurn?.retrying,
  ]);

  const updateDraft = (value: string) => {
    setDraft(value);
    writeStored(draftKey, value);
  };

  const contextPayload = () => ({
    notePath: note.path,
    includeNote,
    includeImages: includeNote && includeImages,
    includeReferences: includeNote && includeReferences,
    referencePaths:
      includeNote && includeReferences
        ? relatedNotesList.slice(0, 5).map((item) => item.path)
        : undefined,
    selection:
      includeNote && includeSelection && selection?.text.trim()
        ? selection
        : null,
  });

  const startNewSession = async () => {
    if (busy || active) return;
    setBusy(true);
    setError("");
    try {
      const res = await api<{ session: NoteChatSession }>(
        "POST",
        "/note-chat/sessions",
        { notePath: note.path },
      );
      if (alive.current) {
        setCurrent(res.session);
        writeStored(sessionPointerKey, res.session.id);
        await loadSessions();
        textareaRef.current?.focus();
      }
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const deleteCurrentSession = async () => {
    if (!current || busy || active) return;
    setBusy(true);
    setError("");
    try {
      await api(
        "DELETE",
        "/note-chat/sessions/" + encodeURIComponent(current.id),
      );
      if (alive.current) {
        setCurrent(null);
        writeStored(sessionPointerKey, "");
        const nextList = await loadSessions();
        if (nextList[0]) await openSession(nextList[0].id);
      }
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const handlePreview = async () => {
    if (lock.current || busy || active) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await onBeforeSend();
      const result = await api<NoteChatPreview>(
        "POST",
        "/note-chat/context",
        contextPayload(),
      );
      if (alive.current) setPreview(result);
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  };

  const cliReady = enabled && cli.state === "ready";
  const canSend = cliReady && !busy && !active && Boolean(draft.trim());

  const handleSend = async () => {
    const question = draft.trim();
    if (lock.current || !question || !cliReady || active) return;
    lock.current = true;
    followOutput.current = true;
    setBusy(true);
    setError("");
    try {
      await onBeforeSend();
      let targetSession = current;
      if (!targetSession) {
        const created = await api<{ session: NoteChatSession }>(
          "POST",
          "/note-chat/sessions",
          { notePath: note.path },
        );
        targetSession = created.session;
        if (alive.current) {
          setCurrent(targetSession);
          writeStored(sessionPointerKey, targetSession.id);
        }
      }
      const ctx = contextPayload();
      const body = {
        requestId: crypto.randomUUID(),
        question,
        includeNote: ctx.includeNote,
        includeImages: ctx.includeImages,
        includeReferences: ctx.includeReferences,
        referencePaths: ctx.referencePaths,
        selection: ctx.selection,
        engine,
        ...(modelSelection ? { codexOptions: modelSelection } : {}),
        ...(preview?.previewId ? { previewId: preview.previewId } : {}),
      };
      const res = await api<{ session: NoteChatSession }>(
        "POST",
        `/note-chat/sessions/${encodeURIComponent(targetSession.id)}/turns`,
        body,
      );
      if (alive.current) {
        setCurrent(res.session);
        updateDraft("");
        setPreview(null);
        void loadSessions().catch(() => {});
      }
    } catch (e) {
      if (alive.current) {
        const apiError = e as ApiError;
        if (apiError.code === "PREVIEW_EXPIRED") setPreview(null);
        setError(apiError.message);
      }
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  };

  const handleStop = async () => {
    if (!current || !active) return;
    setError("");
    try {
      const res = await api<{ session: NoteChatSession }>(
        "POST",
        `/note-chat/sessions/${encodeURIComponent(current.id)}/stop`,
      );
      if (alive.current) setCurrent(res.session);
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    }
  };

  const copyAnswer = async (turn: NoteChatTurn) => {
    try {
      await navigator.clipboard.writeText(turn.answer);
      setCopiedId(turn.requestId);
      setTimeout(() => {
        if (alive.current)
          setCopiedId((prev) => (prev === turn.requestId ? "" : prev));
      }, 1500);
    } catch {
      notify("无法写入剪贴板，请手动复制", true);
    }
  };

  const toOptimizeInstruction = (turn: NoteChatTurn) => {
    const summary = [
      `参考刚才边栏讨论的问题：「${turn.question.slice(0, 260)}」`,
      `请结合以下结论整理并完善本笔记（保持原结构与证据边界）：`,
      turn.answer.slice(0, 1400),
    ].join("\n");
    onConvertToOptimize(summary.slice(0, 1980));
  };

  const listedSessions = useMemo(() => {
    if (current && !sessions.some((s) => s.id === current.id)) {
      return [
        {
          id: current.id,
          notePath: current.notePath,
          noteTitle: current.noteTitle,
          title: current.title,
          createdAt: current.createdAt,
          updatedAt: current.updatedAt,
          turnCount: current.turns.length,
          active,
        },
        ...sessions,
      ];
    }
    return sessions;
  }, [current, sessions, active]);

  const turns = current?.turns || [];

  return (
    <section className="note-chat-panel" aria-label="AI 笔记对话">
      {/* Top session selector bar */}
      <header className="note-chat-bar">
        <select
          aria-label="选择本笔记历史对话"
          value={current?.id || ""}
          disabled={busy || active}
          onChange={(e) => void openSession(e.target.value)}
        >
          <option value="">
            {listedSessions.length ? "选择历史对话…" : "当前为新对话"}
          </option>
          {listedSessions.map((item) => (
            <option key={item.id} value={item.id}>
              {item.title}
              {item.turnCount > 0 ? ` (${item.turnCount})` : ""}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="note-chat-bar-btn"
          title="新建本笔记对话"
          disabled={busy || active}
          onClick={() => void startNewSession()}
        >
          <Plus size={13} />
          <span>新对话</span>
        </button>
        {current && !active && (
          <button
            type="button"
            className="note-chat-bar-icon-btn"
            aria-label="删除当前对话"
            title="删除当前对话记录"
            disabled={busy}
            onClick={() => void deleteCurrentSession()}
          >
            <Trash2 size={13} />
          </button>
        )}
      </header>

      {/* Scrollable conversation history */}
      <div className="note-chat-stream">
        {turns.length > 0 ? (
          <ol
            ref={historyRef}
            className="note-chat-history"
            aria-label="AI 对话记录"
            onScroll={() => {
              const el = historyRef.current;
              if (el) {
                followOutput.current =
                  el.scrollHeight - el.scrollTop - el.clientHeight < 48;
              }
            }}
          >
            {turns.map((turn) => {
              const isTurnActive = ACTIVE_STATES.has(turn.status);
              const hasAnswer = Boolean(turn.answer.trim());
              return (
                <li
                  key={turn.requestId}
                  className="note-chat-turn"
                  data-note-chat-turn={turn.requestId}
                >
                  <div className="note-chat-question">
                    <header className="note-chat-role-heading">
                      <strong>你</strong>
                      <span>
                        {turn.snapshot.included
                          ? [
                              "已附带笔记",
                              turn.snapshot.images?.length
                                ? `含 ${turn.snapshot.images.length} 张图`
                                : "",
                              turn.snapshot.selection ? "含选区" : "",
                              turn.snapshot.references.length
                                ? `含 ${turn.snapshot.references.length} 篇参考`
                                : "",
                            ]
                              .filter(Boolean)
                              .join(" · ")
                          : "未附带笔记"}
                      </span>
                    </header>
                    <p className="note-chat-question-text">{turn.question}</p>
                    <details className="note-chat-frozen-ref">
                      <summary>查看本轮冻结的参考</summary>
                      <SnapshotDetails snapshot={turn.snapshot} />
                    </details>
                  </div>

                  <div className="note-chat-answer">
                    <header className="note-chat-role-heading">
                      <strong>
                        <span
                          aria-hidden="true"
                          className="note-chat-role-mark"
                        >
                          {turn.engine === "antigravity-cli" ? "A" : "C"}
                        </span>{" "}
                        {turn.engine === "antigravity-cli"
                          ? "Antigravity"
                          : "Codex"}
                      </strong>
                      <small
                        className={`note-chat-turn-status status-${turn.status}`}
                        role="status"
                      >
                        {STATUS_LABELS[turn.status]}
                      </small>
                    </header>

                    {hasAnswer && (
                      <RenderedAnswer text={turn.answer} notePath={note.path} />
                    )}

                    {isTurnActive && !hasAnswer && (
                      <p className="note-chat-pending" role="status">
                        {turn.retrying
                          ? `网络或连接短暂波动，${turn.engine === "antigravity-cli" ? "Antigravity" : "Codex"} 正在自动重试…`
                          : `请求已接收，等待 ${turn.engine === "antigravity-cli" ? "Antigravity" : "Codex"} 输出…`}
                      </p>
                    )}

                    {isTurnActive && hasAnswer && turn.retrying && (
                      <p className="note-chat-pending" role="status">
                        网络波动，
                        {turn.engine === "antigravity-cli"
                          ? "Antigravity"
                          : "Codex"}{" "}
                        正在自动重试续传…
                      </p>
                    )}

                    {turn.modelSelection?.model && (
                      <small className="note-chat-model-meta">
                        {turn.modelSelection.model}
                        {turn.modelSelection.effort
                          ? ` · ${turn.modelSelection.effort}`
                          : ""}
                      </small>
                    )}

                    {turn.error && (
                      <p role="alert" className="note-chat-error">
                        {turn.error}
                      </p>
                    )}

                    {!isTurnActive && hasAnswer && (
                      <div className="note-chat-actions">
                        <button
                          type="button"
                          onClick={() => void copyAnswer(turn)}
                          title="复制回答 Markdown"
                        >
                          {copiedId === turn.requestId ? (
                            <Check size={12} />
                          ) : (
                            <Copy size={12} />
                          )}
                          <span>
                            {copiedId === turn.requestId ? "已复制" : "复制"}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onInsertAtCursor(turn.answer)}
                          title="插入到当前编辑器光标或选区之后（不会覆盖选中内容）"
                        >
                          <CornerDownLeft size={12} />
                          <span>插入光标</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onAppendToNote(turn.answer)}
                          title="追加到当前笔记末尾"
                        >
                          <ListPlus size={12} />
                          <span>追加文末</span>
                        </button>
                        {canOptimize && (
                          <button
                            type="button"
                            className="note-chat-action-accent"
                            onClick={() => toOptimizeInstruction(turn)}
                            title="将本轮讨论带入「AI 优化」生成待审稿"
                          >
                            <Sparkles size={12} />
                            <span>转优化</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        ) : (
          <div className="note-chat-empty">
            <div className="note-chat-empty-badge">
              <Sparkles size={15} />
              <span>随时针对本篇笔记提问</span>
            </div>
            <p>
              直接输入问题即可发送，无需先预览。发送时会自动附带当前笔记与编辑器选中片段；只读回答，不会擅自改动原笔记。
            </p>
            <p className="note-chat-empty-tip">
              需要整篇重构、响应批注或拆分推导子笔记时，可点击顶栏「AI
              优化」走待审稿流程。
            </p>
          </div>
        )}
      </div>

      {/* Claudian-style compact direct-send composer */}
      <div className="note-chat-composer">
        {/* Layer 1: Live context tray */}
        <div className="note-chat-context" aria-label="当前笔记上下文">
          <div className="note-chat-doc-pill">
            <small className="note-chat-ctx-caption">
              {includeNote ? "待附带" : "未附带"}
            </small>
            <FileText size={12} />
            <span className="note-chat-doc-title" title={note.title}>
              {note.title}
            </span>
            {includeNote ? (
              <button
                type="button"
                aria-label="取消附带当前笔记"
                title="本轮不附带当前笔记"
                disabled={busy || active}
                onClick={() => setIncludeNote(false)}
              >
                <X size={12} />
              </button>
            ) : (
              <button
                type="button"
                className="note-chat-restore-btn"
                disabled={busy || active}
                onClick={() => setIncludeNote(true)}
              >
                恢复
              </button>
            )}
          </div>

          {includeNote && selection?.text.trim() && includeSelection && (
            <div className="note-chat-selection-chip">
              <details>
                <summary>
                  <span className="note-chat-chip-kind">
                    选区
                    {selection.line ? ` · 第 ${selection.line} 行` : ""} ·{" "}
                    {selection.text.length} 字
                  </span>
                  <span className="note-chat-chip-excerpt">
                    {selection.text.replace(/\s+/g, " ")}
                  </span>
                </summary>
                <blockquote>{selection.text}</blockquote>
                {selection.text.length > MAX_CHAT_SELECTION_CHARS && (
                  <p className="note-chat-limitation">
                    选区超过 {MAX_CHAT_SELECTION_CHARS.toLocaleString()}{" "}
                    字，发送时将自动截取前段。
                  </p>
                )}
              </details>
              <button
                type="button"
                aria-label="移除选区引用"
                title="本轮不附带选中片段"
                disabled={busy || active}
                onClick={() => setIncludeSelection(false)}
              >
                <X size={12} />
              </button>
            </div>
          )}

          {includeNote && selection?.text.trim() && !includeSelection && (
            <button
              type="button"
              className="note-chat-restore-selection"
              disabled={busy || active}
              onClick={() => setIncludeSelection(true)}
            >
              恢复选区引用（{selection.text.length} 字）
            </button>
          )}
        </div>

        {/* Inline context pills */}
        <div className="note-chat-pills">
          <label
            className={`note-chat-pill${includeNote ? " active" : ""}`}
            title="发送时自动附带当前笔记正文与选区"
          >
            <input
              type="checkbox"
              aria-label="附带当前笔记"
              checked={includeNote}
              disabled={busy || active}
              onChange={(e) => setIncludeNote(e.target.checked)}
            />
            <span>附带当前笔记</span>
          </label>
          {includeNote && (
            <label
              className={`note-chat-pill${includeImages ? " active" : ""}`}
              title={`将笔记内引用的本地图片（PNG/JPEG/WebP）一并发送给 ${engineName} 识读`}
            >
              <input
                type="checkbox"
                aria-label="附带笔记图片"
                checked={includeImages}
                disabled={busy || active}
                onChange={(e) => setIncludeImages(e.target.checked)}
              />
              <span>附带图片</span>
            </label>
          )}
          {includeNote && (
            <label
              className={`note-chat-pill${includeReferences ? " active" : ""}`}
              title={
                relatedNotesList.length
                  ? "同时附带双向关联笔记：" +
                    relatedNotesList
                      .slice(0, 5)
                      .map((r) => r.title)
                      .join("、")
                  : "当前笔记暂无已解析的关联双链笔记"
              }
            >
              <input
                type="checkbox"
                aria-label="附带关联笔记"
                checked={includeReferences}
                disabled={busy || active || !relatedNotesList.length}
                onChange={(e) => setIncludeReferences(e.target.checked)}
              />
              <span>
                附带关联笔记
                {relatedNotesList.length
                  ? ` (${Math.min(5, relatedNotesList.length)})`
                  : ""}
              </span>
            </label>
          )}
        </div>

        {/* Optional on-demand snapshot preview */}
        {preview && (
          <details open className="note-chat-preview">
            <summary>
              <span>将发送的参考 · {preview.snapshot.noteTitle}</span>
              <button
                type="button"
                className="note-chat-preview-close"
                aria-label="关闭上下文预览"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setPreview(null);
                }}
              >
                <X size={12} />
              </button>
            </summary>
            <SnapshotDetails snapshot={preview.snapshot} />
          </details>
        )}

        {/* Disconnected / unavailable banner */}
        {(!enabled || cli.state !== "ready") && (
          <div className="note-chat-conn-banner" role="status">
            <div className="note-chat-conn-banner-row">
              <strong>
                <span
                  className={`note-chat-conn-dot state-${enabled ? cli.state : "unavailable"}`}
                  aria-hidden="true"
                />
                {!enabled
                  ? "桌面端可用"
                  : cli.state === "checking"
                    ? `正在检查本机 ${engineName}…`
                    : activeLabels[cli.state]}
              </strong>
              {enabled && (
                <button
                  type="button"
                  disabled={cli.state === "checking" || busy}
                  onClick={cli.recheck}
                >
                  重新检查
                </button>
              )}
            </div>
            {!enabled && <p>请在桌面版「萃思」中使用本机 AI 边栏对话。</p>}
          </div>
        )}

        {/* Layer 2 & 3: Unified Claudian input card + single-row bottom toolbar */}
        <div className="note-chat-input-card">
          <textarea
            ref={textareaRef}
            aria-label="向 AI 提问当前笔记"
            value={draft}
            maxLength={12000}
            disabled={busy}
            placeholder={`向 ${engineName} 提问当前笔记或选中片段…（⌘↵ 发送）`}
            onChange={(e) => updateDraft(e.target.value)}
            onKeyDown={(e) => {
              if (
                (e.metaKey || e.ctrlKey) &&
                e.key === "Enter" &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                if (canSend) void handleSend();
              }
            }}
          />
          <div className="note-chat-toolbar">
            <div className="note-chat-toolbar-left">
              {(hasCodex || hasAntigravity) && (
                <select
                  className="note-chat-engine-select"
                  aria-label="选择 AI 引擎"
                  title="切换侧栏对话 AI 引擎"
                  value={engine}
                  disabled={busy || active}
                  onChange={(e) => {
                    const next = e.target.value as LocalAiEngine;
                    setEngine(next);
                    setPickedCodex(undefined);
                    writeStored("kwb-note-chat-engine", next);
                  }}
                >
                  {hasCodex && <option value="codex-cli">Codex</option>}
                  {hasAntigravity && (
                    <option value="antigravity-cli">Antigravity</option>
                  )}
                </select>
              )}
              {cliReady && (
                <div
                  className="note-chat-inline-conn"
                  aria-label={`${engineName} 连接与模型`}
                >
                  <button
                    type="button"
                    className="note-chat-conn-dot-btn"
                    aria-label={`重新检查 ${engineName} 连接`}
                    title={`${engineName} 已就绪（点击重新检查）`}
                    disabled={busy || active}
                    onClick={cli.recheck}
                  >
                    <span
                      className="note-chat-conn-dot state-ready"
                      aria-hidden="true"
                    />
                  </button>
                  {cli.catalog?.models.length ? (
                    <div className="note-chat-inline-models">
                      <select
                        aria-label={`${engineName} 模型`}
                        title={`选择 ${engineName} 模型`}
                        value={modelSelection?.model || ""}
                        disabled={busy || active}
                        onChange={(e) => {
                          const next = cli.catalog?.models.find(
                            (m) => m.id === e.target.value,
                          );
                          if (!next) return;
                          setPickedCodex({
                            model: next.id,
                            ...(next.defaultEffort
                              ? { effort: next.defaultEffort }
                              : {}),
                            fast: Boolean(
                              modelSelection?.fast && next.supportsFast,
                            ),
                          });
                        }}
                      >
                        {cli.catalog.models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label={`${engineName} 推理强度`}
                        title="选择推理强度"
                        value={modelSelection?.effort || ""}
                        disabled={
                          busy || active || !activeModelMeta?.efforts.length
                        }
                        onChange={(e) =>
                          setPickedCodex({
                            ...modelSelection,
                            fast: Boolean(modelSelection?.fast),
                            effort: (e.target.value || undefined) as any,
                          })
                        }
                      >
                        {!modelSelection?.effort && (
                          <option value="">默认</option>
                        )}
                        {activeModelMeta?.efforts.map((effort) => (
                          <option key={effort} value={effort}>
                            {effort}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <span className="note-chat-ready-text">
                      {engineName} 就绪
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="note-chat-toolbar-right">
              <button
                type="button"
                className={`note-chat-icon-btn${preview ? " active" : ""}`}
                aria-label="预览将发送的上下文"
                title={`预览将发送给 ${engineName} 的上下文（可选）`}
                disabled={busy || active}
                onClick={() => void handlePreview()}
              >
                <Eye size={13} />
              </button>
              {active && (
                <button
                  type="button"
                  className="secondary note-chat-stop-btn"
                  aria-label="停止回答"
                  onClick={() => void handleStop()}
                >
                  <Square size={10} />
                  <span>停止</span>
                </button>
              )}
              <button
                type="button"
                className="primary note-chat-send-btn"
                aria-label={`发送给 ${engineName}`}
                title={
                  cliReady
                    ? `发送给 ${engineName}（⌘↵）`
                    : `本机 ${engineName} 未就绪`
                }
                disabled={!canSend}
                onClick={() => void handleSend()}
              >
                {busy ? (
                  <LoaderCircle size={13} className="spin" />
                ) : (
                  <ArrowUp size={13} />
                )}
                <span>{busy ? "发送中" : "发送"}</span>
              </button>
            </div>
          </div>
        </div>

        {error && (
          <p className="note-chat-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </section>
  );
}
