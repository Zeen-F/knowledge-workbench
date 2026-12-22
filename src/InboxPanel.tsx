import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Clipboard,
  FilePlus2,
  ImagePlus,
  Layers3,
  Play,
  ScanLine,
  Sparkles,
  Square,
} from "lucide-react";
import { CaptureTrash } from "./CaptureTrash";
import { AiGuidanceCard } from "./AiGuidanceCard";
import { CodexOptionsFields, CodexOptionsSummary } from "./CodexOptions";
import type { CodexOptions } from "../shared/codex-options";
import type {
  BatchExecutor,
  BatchPreview,
  Capture,
  Job,
  LocalAiEngine,
  NoteSummary,
} from "../shared/contracts";
import {
  GENERAL_PROFILE,
  RESEARCH_FOCUS,
  researchSelectionSchema,
  researchProfileLabel,
  snapshotResearchProfile,
  type ResearchSelection,
} from "../shared/research-profiles";
import {
  api,
  fileData,
  openExternal,
  prettyState,
  shortDate,
  nativeAction,
} from "./client";
import { assetUrl } from "./markdown";
import { MaterialContent } from "./MaterialContent";
import {
  filterMaterials,
  isImageAsset,
  materialKindLabel,
  type MaterialKind,
} from "./materials";
import { primaryModifier } from "./platform";
import { useCaptureShortcut } from "./CaptureShortcut";
import {
  recoveryKey,
  readRecovery,
  writeRecovery,
  clearRecovery,
  flushRecovery,
} from "./recovery";
import {
  Modal,
  ResearchHints,
  type PanelCommon as Common,
} from "./PanelPrimitives";
import {
  antigravityCliLabels,
  codexCliLabels,
  executorLabels,
  useAiCliStatus,
  useCodexCliStatus,
} from "./AiCliStatus";

export function Inbox({
  taskId,
  trashRevision,
  registerGuard,
  vaultId,
  capabilities,
  captures,
  notes,
  jobs,
  onOpen,
  notify,
  refresh,
}: {
  taskId: string;
  trashRevision: number;
  registerGuard: (guard: () => Promise<boolean>) => void;
  vaultId: string;
  capabilities: Record<string, boolean>;
  captures: Capture[];
  notes: NoteSummary[];
  jobs: Job[];
  onOpen: (path: string) => void;
} & Common) {
  const captureShortcut = useCaptureShortcut();
  type Input = { title: string; thought: string; requestId: string };
  const key = recoveryKey(vaultId, "inbox", taskId === "history" ? "" : taskId);
  const initial = readRecovery<Input>(key);
  const [selected, setSelected] = useState<string[]>([]),
    [thought, setThought] = useState(initial?.thought || ""),
    [title, setTitle] = useState(initial?.title || ""),
    [inputState, setInputState] = useState(
      initial ? "已恢复本机草稿，尚未写入知识库" : "原始想法会随材料保留。",
    ),
    [batch, setBatch] = useState(false),
    [executor, setExecutor] = useState<BatchExecutor>(
      capabilities.codexCli ? "codex-cli" : "codex",
    ),
    [researchSelection, setResearchSelection] =
      useState<ResearchSelection>(GENERAL_PROFILE),
    [preview, setPreview] = useState<BatchPreview | null>(null),
    [instruction, setInstruction] = useState(""),
    [references, setReferences] = useState<string[]>([]),
    [busy, setBusy] = useState(false);
  const [deleteTargets, setDeleteTargets] = useState<Capture[]>([]);
  const isLocalCli = executor === "codex-cli" || executor === "antigravity-cli";
  const localEngine: LocalAiEngine =
    executor === "antigravity-cli" ? "antigravity-cli" : "codex-cli";
  const cli = useAiCliStatus(localEngine, batch && isLocalCli, true);
  const [pickedCodex, setPickedCodex] = useState<CodexOptions>();
  const codexOptions = pickedCodex ?? cli.defaults;
  useEffect(() => {
    const ids = new Set(captures.map((c) => c.id));
    setSelected((previous) => previous.filter((id) => ids.has(id)));
  }, [captures]);
  const materialSearch = useRef<HTMLInputElement>(null);
  const [materialQuery, setMaterialQuery] = useState("");
  const [materialKind, setMaterialKind] = useState<MaterialKind>("all");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const visibleMaterials = filterMaterials(
    captures,
    materialQuery,
    materialKind,
    selectedOnly,
    selected,
  );
  const previewMaterial = captures.find((capture) => capture.id === previewId);
  const [deliveries, setDeliveries] = useState<Record<string, string>>({});
  const sending = useRef(new Set<string>());
  const batchBusy = useRef(false);
  const selectionTouched = useRef(false);
  const previewKey = JSON.stringify({
    selected,
    references,
    executor,
    codexOptions: isLocalCli ? codexOptions : undefined,
    instruction,
    researchSelection,
  });
  const currentPreviewKey = useRef(previewKey);
  currentPreviewKey.current = previewKey;
  useEffect(() => {
    setPreview(null);
  }, [previewKey]);
  useEffect(() => {
    void api("GET", "/settings")
      .then((settings) => {
        if (selectionTouched.current) return;
        const selection = researchSelectionSchema.safeParse(
          settings.researchSelection,
        );
        setResearchSelection(
          selection.success ? selection.data : GENERAL_PROFILE,
        );
      })
      .catch(() => {});
  }, []);
  function selectResearch(selection: ResearchSelection) {
    selectionTouched.current = true;
    setResearchSelection(selection);
  }
  const batchPrompt = (id: string) =>
    `请使用萃思插件处理共享批次 ${id}。先读取批次；若含 researchProfile，按该批固定版本和 focus 整理，不改用其他配置。读取指定批次和其中图片，保持材料顺序；保留来源、适用条件、原始想法和待核对项。通过提交草稿工具返回结果，正式笔记由我在软件中审核。`;
  async function sendBatch(id: string) {
    if (sending.current.has(id) || !window.workbench?.sendToCodex) return;
    sending.current.add(id);
    setDeliveries((s) => ({ ...s, [id]: "发送中…" }));
    try {
      await window.workbench.sendToCodex(batchPrompt(id));
      setDeliveries((s) => ({ ...s, [id]: "已发送" }));
      notify("整理请求已发送到当前对话，结果将返回待审稿");
    } catch (e) {
      setDeliveries((s) => ({ ...s, [id]: "请核对对话" }));
      notify(
        (e as Error).message + " 请先核对对话是否收到；未收到时可复制指令。",
        true,
      );
    }
  }
  const fileInput = useRef<HTMLInputElement>(null);
  const docInput = useRef<HTMLInputElement>(null);
  const input = useRef<Input>(
    initial || { title: "", thought: "", requestId: crypto.randomUUID() },
  );
  const inputBusy = useRef(false);
  function changeInput(field: "title" | "thought", value: string) {
    input.current = {
      ...input.current,
      [field]: value,
      requestId: crypto.randomUUID(),
    };
    setTitle(input.current.title);
    setThought(input.current.thought);
    saveInputRecovery();
  }
  function saveInputRecovery() {
    const durable = writeRecovery(key, input.current);
    setInputState(
      durable === "pending"
        ? "正在保存本机恢复草稿…"
        : durable
          ? "已保留本机恢复草稿，尚未写入知识库"
          : "恢复空间不可用，请保存后再关闭窗口",
    );
    if (durable === "pending") {
      const requestId = input.current.requestId;
      void flushRecovery(key)
        .then(() => {
          if (input.current.requestId === requestId)
            setInputState("已保留本机恢复草稿，尚未写入知识库");
        })
        .catch((e) => {
          if (input.current.requestId === requestId)
            setInputState("恢复草稿未保存，请保留面板并重试：" + e.message);
        });
    }
  }
  useEffect(() => {
    const protect = (event: BeforeUnloadEvent) => {
      if (input.current.title || input.current.thought) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, []);
  const importFiles = async (files: File[]) => {
    if (!files.length) return;
    setBusy(true);
    try {
      for (const f of files) {
        await api("POST", "/captures", {
          taskId,
          title: f.name.replace(/\.[^.]+$/, ""),
          image: await fileData(f),
          text: "",
        });
      }
      await refresh();
      notify(`已收集 ${files.length} 张图片`);
    } catch (e) {
      notify((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const isDocFile = (file: File) =>
    /\.(md|markdown|txt|pdf)$/i.test(file.name) ||
    file.type === "application/pdf" ||
    file.type === "text/markdown" ||
    file.type === "text/plain";
  const importDocuments = async (files: File[]) => {
    if (!files.length) return;
    setBusy(true);
    try {
      for (const f of files) {
        await api("POST", "/captures/document", {
          taskId,
          title: f.name.replace(/\.[^.]+$/, ""),
          filename: f.name,
          data: await fileData(f),
          note: "",
        });
      }
      await refresh();
      notify(`已导入 ${files.length} 份文档`);
    } catch (e) {
      notify((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const createThought = async () => {
    if (!input.current.thought.trim() || inputBusy.current) return;
    inputBusy.current = true;
    const sent = { ...input.current };
    setBusy(true);
    setInputState("正在保存到知识库…");
    try {
      await api("POST", "/captures", {
        taskId,
        title:
          sent.title.trim() || sent.thought.trim().split("\n")[0].slice(0, 35),
        text: sent.thought,
        requestId: sent.requestId,
      });
      if (
        input.current.requestId === sent.requestId &&
        (!readRecovery(key) || (await clearRecovery(key, sent)))
      ) {
        input.current = {
          title: "",
          thought: "",
          requestId: crypto.randomUUID(),
        };
        setThought("");
        setTitle("");
        setInputState("想法已写入知识库");
      } else setInputState("上次输入已保存，新增输入保留为本机草稿");
      await refresh();
      notify("想法已保存");
      return !input.current.thought && !input.current.title;
    } catch (e) {
      setInputState("保存失败，输入已保留；可重试");
      notify((e as Error).message, true);
    } finally {
      inputBusy.current = false;
      setBusy(false);
    }
  };
  const [leavePrompt, setLeavePrompt] = useState(false);
  const leaveResolve = useRef<((value: boolean) => void) | null>(null);
  const [leaveError, setLeaveError] = useState("");
  registerGuard(async () => {
    if (inputBusy.current || batchBusy.current || busy) {
      notify("请等待当前操作完成", true);
      return false;
    }
    if (!input.current.title && !input.current.thought) return true;
    if (leaveResolve.current) return false;
    setLeavePrompt(true);
    setLeaveError("");
    return new Promise<boolean>((resolve) => {
      leaveResolve.current = resolve;
    });
  });
  function resolveLeave(value: boolean) {
    setLeavePrompt(false);
    const resolve = leaveResolve.current;
    leaveResolve.current = null;
    resolve?.(value);
  }
  async function retainAndLeave() {
    try {
      const durable = writeRecovery(key, input.current);
      if (durable === false) throw new Error("本机恢复空间不可用");
      await flushRecovery(key);
      resolveLeave(true);
    } catch (e) {
      setLeaveError("草稿未保存，请留在当前任务：" + (e as Error).message);
    }
  }
  const toggle = (id: string) =>
    setSelected((s) =>
      s.includes(id) ? s.filter((i) => i !== id) : [...s, id],
    );
  const reorder = (id: string, offset: number) =>
    setSelected((s) => {
      const next = [...s],
        from = next.indexOf(id),
        to = from + offset;
      if (to < 0 || to >= next.length) return s;
      [next[from], next[to]] = [next[to], next[from]];
      return next;
    });
  const preparePreview = async () => {
    if (batchBusy.current) return;
    batchBusy.current = true;
    const requestKey = previewKey;
    setBusy(true);
    try {
      const result = await api<BatchPreview>("POST", "/jobs/preview", {
        taskId,
        sourceIds: selected,
        referencePaths: references,
        executor,
        codexOptions: isLocalCli ? codexOptions : undefined,
        instruction,
        researchSelection,
      });
      if (currentPreviewKey.current === requestKey) setPreview(result);
    } catch (e) {
      notify((e as Error).message, true);
    } finally {
      batchBusy.current = false;
      setBusy(false);
    }
  };
  const start = async () => {
    if (!preview || batchBusy.current) return;
    batchBusy.current = true;
    setBusy(true);
    try {
      const job = await api<Job>("POST", "/jobs", {
        taskId,
        sourceIds: selected,
        referencePaths: references,
        executor,
        codexOptions: isLocalCli ? codexOptions : undefined,
        instruction,
        researchSelection,
        expectedPreviewHash: preview.previewHash,
      });
      if (executor !== "codex") await api("POST", `/jobs/${job.id}/run`);
      setBatch(false);
      setSelected([]);
      await refresh();
      notify(
        executor === "codex"
          ? "批次已共享，请到 Codex 发起整理"
          : `已通过${executorLabels[executor]}启动整理`,
      );
    } catch (e) {
      setPreview(null);
      notify((e as Error).message, true);
    } finally {
      batchBusy.current = false;
      setBusy(false);
    }
  };
  return (
    <div
      className="collection-page"
      onDragOver={(e) => {
        e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        const dropped = [...e.dataTransfer.files];
        const images = dropped.filter((f) => f.type.startsWith("image/"));
        const docs = dropped.filter(
          (f) => !f.type.startsWith("image/") && isDocFile(f),
        );
        if (images.length) void importFiles(images);
        if (docs.length) void importDocuments(docs);
      }}
      onPaste={(e) => {
        const files = [...e.clipboardData.files].filter((f) =>
          f.type.startsWith("image/"),
        );
        if (files.length) {
          e.preventDefault();
          void importFiles(files);
        }
      }}
    >
      <div className="page-heading">
        <div>
          <span className="eyebrow">COLLECT FIRST, CONNECT LATER</span>
          <h1>先留下，再慢慢理解。</h1>
          <p>截图、疑问和一闪而过的想法，都可以从这里开始。</p>
        </div>
        <button
          className="primary"
          onClick={() => {
            setExecutor(capabilities.codexCli ? "codex-cli" : "codex");
            setPickedCodex(undefined);
            setBatch(true);
          }}
          disabled={!selected.length}
        >
          <Sparkles size={16} />
          整理所选 {selected.length || ""}
        </button>
      </div>
      <div className="capture-actions">
        <button
          disabled={!capabilities.capture}
          title={
            capabilities.capture
              ? "框选测试或学习内容"
              : "当前浏览器服务不支持系统截图，请在桌面应用截图或导入图片"
          }
          onClick={() => {
            if (window.workbench)
              void window.workbench
                .capture(taskId)
                .catch((e) => notify(e.message, true));
            else
              void nativeAction("capture", taskId).catch((e) =>
                notify(e.message, true),
              );
          }}
        >
          <ScanLine size={21} />
          <span>
            框选截图
            <small>
              {capabilities.capture
                ? captureShortcut
                  ? `${captureShortcut.label}${captureShortcut.registered ? "" : " · 未注册"}`
                  : "可在桌面设置快捷键"
                : "需要桌面服务 · 可导入图片"}
            </small>
          </span>
        </button>
        <button onClick={() => fileInput.current?.click()} disabled={busy}>
          <ImagePlus size={21} />
          <span>
            导入图片<small>支持多选 · 也可以直接粘贴</small>
          </span>
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          accept="image/png,image/jpeg,image/webp"
          hidden
          onChange={(e) => {
            void importFiles([...(e.target.files || [])]);
            e.target.value = "";
          }}
        />
        <button onClick={() => docInput.current?.click()} disabled={busy}>
          <FilePlus2 size={21} />
          <span>
            导入文档<small>支持 .md / .pdf · 自动剥离内嵌图</small>
          </span>
        </button>
        <input
          ref={docInput}
          type="file"
          multiple
          accept=".md,.markdown,.txt,.pdf,text/markdown,text/plain,application/pdf"
          hidden
          onChange={(e) => {
            void importDocuments([...(e.target.files || [])]);
            e.target.value = "";
          }}
        />
      </div>
      <section className="quick-thought">
        <input
          aria-label="想法标题"
          placeholder="给这次想法起个标题（可选）"
          value={title}
          onChange={(e) => changeInput("title", e.target.value)}
        />
        <textarea
          aria-label="快速记录想法"
          placeholder="刚才看到什么？有什么不确定，或者想试着推导一下？"
          value={thought}
          onChange={(e) => changeInput("thought", e.target.value)}
        />
        <footer>
          <span role="status">{inputState}</span>
          {inputState.startsWith("恢复草稿未保存") && (
            <button className="secondary" onClick={saveInputRecovery}>
              重试恢复草稿
            </button>
          )}
          <button
            className="secondary"
            disabled={busy || !thought.trim()}
            onClick={() => void createThought()}
          >
            保存想法
          </button>
        </footer>
      </section>
      <div className="section-label">
        <span>材料收集箱</span>
        <span>{captures.length} 份材料</span>
        <button
          className="capture-delete"
          disabled={
            !capabilities.captureTrash ||
            busy ||
            !selected.length ||
            selected.length > 100
          }
          title={selected.length > 100 ? "每次最多删除 100 份材料" : undefined}
          onClick={() =>
            setDeleteTargets(
              selected
                .map((id) => captures.find((c) => c.id === id))
                .filter((c): c is Capture => Boolean(c)),
            )
          }
        >
          删除所选 {selected.length} 份
        </button>
      </div>
      {leavePrompt && (
        <Modal title="保留当前任务的草稿" onClose={() => resolveLeave(false)}>
          <p>切换或离开前，选择保存到当前任务，或保留仅本机可恢复的草稿。</p>
          {leaveError && <p role="alert">{leaveError}</p>}
          <button onClick={() => resolveLeave(false)}>留在当前任务</button>
          <button onClick={() => void retainAndLeave()}>保留草稿并离开</button>
          <button
            disabled={busy || !thought.trim()}
            onClick={() =>
              void createThought().then((saved) => {
                if (saved) resolveLeave(true);
              })
            }
          >
            保存想法并离开
          </button>
        </Modal>
      )}
      <CaptureTrash
        revision={trashRevision}
        taskId={taskId}
        enabled={Boolean(capabilities.captureTrash)}
        targets={deleteTargets}
        visibleIds={visibleMaterials.map((c) => c.id)}
        onClose={() => setDeleteTargets([])}
        onDeleted={(ids) => {
          setSelected((previous) => previous.filter((id) => !ids.includes(id)));
          if (previewId && ids.includes(previewId)) setPreviewId(null);
        }}
        refresh={refresh}
      />
      <div className="material-tools" role="search" aria-label="筛选材料">
        <input
          type="search"
          ref={materialSearch}
          aria-label="搜索材料"
          placeholder="搜索标题、正文或来源…"
          value={materialQuery}
          onChange={(e) => setMaterialQuery(e.target.value)}
        />
        <select
          aria-label="材料类型"
          value={materialKind}
          onChange={(e) => setMaterialKind(e.target.value as MaterialKind)}
        >
          <option value="all">全部类型</option>
          <option value="paperdesk">来自纸间</option>
          <option value="ai-answer">AI 解读 · 待审核</option>
          <option value="image">截图与图片</option>
          <option value="markdown">Markdown 文档</option>
          <option value="pdf">PDF 文档</option>
          <option value="text">手写想法</option>
        </select>
        <button
          className="secondary"
          aria-pressed={selectedOnly}
          onClick={() => setSelectedOnly((value) => !value)}
        >
          只看已选 {selected.length}
        </button>
      </div>
      <p className="material-results" role="status">
        显示 {visibleMaterials.length} / {captures.length} 份 · 已选{" "}
        {selected.length} 份，筛选不会改变整理顺序
      </p>
      {!captures.length ? (
        <div className="empty">
          <Layers3 size={38} strokeWidth={1} />
          <h3>把值得回看的内容放进来</h3>
          <p>无需先分类，也不用立即调用 AI。</p>
        </div>
      ) : (
        <div className="capture-grid">
          {visibleMaterials.map((c) => (
            <article
              key={c.id}
              className={`capture-card ${selected.includes(c.id) ? "selected" : ""}`}
            >
              <label className="capture-select">
                <input
                  type="checkbox"
                  aria-label={`选择 ${c.ref.title}`}
                  checked={selected.includes(c.id)}
                  onChange={() => toggle(c.id)}
                />
                {selected.includes(c.id) && <b>{selected.indexOf(c.id) + 1}</b>}
              </label>
              <button
                className="capture-preview"
                aria-label={`预览 ${c.ref.title}`}
                onClick={() => setPreviewId(c.id)}
              >
                {isImageAsset(c.ref) ? (
                  <img src={assetUrl(c.ref.assetPath!)} alt={c.ref.title} />
                ) : c.ref.aiAnswer ? (
                  <div className="text-preview">
                    {c.text
                      .replace(/^\s*# AI 解读 · 待审核\s*/, "")
                      .split("\n\n## 本轮参考\n")[0]
                      .slice(0, 120)}
                  </div>
                ) : c.ref.document ? (
                  <div className="text-preview">
                    <strong>{materialKindLabel(c.ref.kind)}</strong>
                    {" · "}
                    {c.ref.document.originalName}
                    {c.ref.document.turns
                      ? ` · ${c.ref.document.turns} 轮`
                      : ""}
                    {c.ref.document.embeddedFigures
                      ? ` · ${c.ref.document.embeddedFigures} 图`
                      : ""}
                    {c.ref.document.pageCount
                      ? ` · 约 ${c.ref.document.pageCount} 页`
                      : ""}
                  </div>
                ) : (
                  <div className="text-preview">
                    {c.text.split("## 我当时的想法").at(-1)?.slice(0, 120)}
                  </div>
                )}
              </button>
              <div className="capture-info">
                <button
                  className="capture-delete capture-delete-single"
                  disabled={!capabilities.captureTrash || busy}
                  aria-label={`删除 ${c.ref.title}`}
                  onClick={() => setDeleteTargets([c])}
                >
                  删除
                </button>
                <small>
                  {materialKindLabel(c.ref.kind)} ·{" "}
                  {shortDate(c.ref.capturedAt)}
                </small>
                <h3>
                  <button onClick={() => onOpen(c.path)}>
                    {c.ref.aiAnswer?.documentTitle || c.ref.title}
                  </button>
                </h3>
                {c.ref.aiAnswer && (
                  <span>
                    {c.ref.aiAnswer.page
                      ? "PDF 第 " + c.ref.aiAnswer.page + " 页"
                      : "本轮未附带阅读上下文"}
                    {c.reviewState &&
                      c.reviewState !== "valid" &&
                      " · 来源待核对"}
                  </span>
                )}
                {c.ref.paperdesk && (
                  <span>
                    PDF 第 {c.ref.paperdesk.page} 页
                    {c.reviewState &&
                      !["valid", "reviewed"].includes(c.reviewState) &&
                      " · 待核对"}
                  </span>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
      {captures.length > 0 && visibleMaterials.length === 0 && (
        <div className="empty material-empty">
          <h3>没有符合条件的材料</h3>
          <p>已选材料仍保留，可以清除筛选后继续查看。</p>
          <button
            className="secondary"
            onClick={() => {
              setMaterialQuery("");
              setMaterialKind("all");
              setSelectedOnly(false);
            }}
          >
            清除筛选
          </button>
        </div>
      )}
      {previewMaterial && (
        <Modal
          title={previewMaterial.ref.title}
          fallbackFocus={() => materialSearch.current?.focus()}
          onClose={() => setPreviewId(null)}
          wide
        >
          <div className="material-reader">
            <MaterialContent capture={previewMaterial} />
          </div>
          <footer className="modal-footer">
            <span className="muted">
              只读预览 · 打开笔记后可编辑或回查纸间来源
            </span>
            <button
              className="secondary"
              aria-pressed={selected.includes(previewMaterial.id)}
              onClick={() => toggle(previewMaterial.id)}
            >
              {selected.includes(previewMaterial.id) ? "取消选择" : "加入所选"}
            </button>
            <button
              className="primary"
              onClick={() => {
                setPreviewId(null);
                onOpen(previewMaterial.path);
              }}
            >
              打开材料笔记
            </button>
          </footer>
        </Modal>
      )}
      {jobs.length > 0 && (
        <>
          <div className="section-label">
            <span>整理任务</span>
            <span>完成的分项可继续使用</span>
          </div>
          <div className="jobs">
            {jobs.map((j) => (
              <article key={j.id}>
                <div>
                  <span className={"state state-" + j.state}>
                    {prettyState(j.state)}
                  </span>
                  <strong>
                    {j.snapshot.sources.length} 份材料 ·{" "}
                    {executorLabels[j.executor]}
                  </strong>
                  <small>
                    {shortDate(j.createdAt)} ·{" "}
                    {j.items.filter((i) => i.state === "done").length}/
                    {j.items.length} 已提取
                  </small>
                  <small>
                    {researchProfileLabel(j.snapshot.researchProfile)}
                  </small>
                  {j.error && <p className="error-text">{j.error}</p>}
                </div>
                <div className="job-actions">
                  {window.workbench?.sendToCodex &&
                    j.executor === "codex" &&
                    ["shared", "review"].includes(j.state) && (
                      <button
                        className="text-button"
                        disabled={Boolean(deliveries[j.id])}
                        onClick={() => void sendBatch(j.id)}
                      >
                        <Sparkles size={15} />
                        {deliveries[j.id] || "交给当前 Codex 对话"}
                      </button>
                    )}
                  {j.executor === "codex" &&
                    ["shared", "review"].includes(j.state) && (
                      <button
                        className="text-button"
                        onClick={() =>
                          void navigator.clipboard
                            .writeText(batchPrompt(j.id))
                            .then(() => notify("Codex 指令已复制"))
                            .catch((e) =>
                              notify("复制失败：" + e.message, true),
                            )
                        }
                      >
                        <Clipboard size={15} />
                        复制指令
                      </button>
                    )}
                  {["running", "shared"].includes(j.state) && (
                    <button
                      className="icon"
                      title="暂停或撤回共享"
                      onClick={() =>
                        void api("POST", `/jobs/${j.id}/pause`)
                          .then(refresh)
                          .catch((e) => notify(e.message, true))
                      }
                    >
                      <Square size={15} />
                    </button>
                  )}
                  {["queued", "failed", "paused"].includes(j.state) && (
                    <button
                      className="secondary"
                      onClick={() =>
                        void api(
                          "POST",
                          `/jobs/${j.id}/${j.executor === "codex" ? "share" : "run"}`,
                        )
                          .then(refresh)
                          .catch((e) => notify(e.message, true))
                      }
                    >
                      <Play size={15} />
                      继续
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        </>
      )}
      {batch && (
        <Modal title="整理这一批材料" onClose={() => !busy && setBatch(false)}>
          <p className="muted">
            只有下列材料和你选择的参考笔记会交给模型。调整顺序后再开始。
          </p>
          <div className="ordered-list">
            {selected.map((id, i) => (
              <div key={id}>
                <span>{i + 1}</span>
                <strong>{captures.find((c) => c.id === id)?.ref.title}</strong>
                <button
                  className="icon"
                  aria-label="上移材料"
                  onClick={() => reorder(id, -1)}
                  disabled={busy || !i}
                >
                  <ArrowUp size={14} />
                </button>
                <button
                  className="icon"
                  aria-label="下移材料"
                  onClick={() => reorder(id, 1)}
                  disabled={busy || i === selected.length - 1}
                >
                  <ArrowDown size={14} />
                </button>
              </div>
            ))}
          </div>
          <label>
            执行方式
            <select
              value={executor}
              disabled={busy}
              onChange={(e) => {
                setPickedCodex(undefined);
                setExecutor(e.target.value as BatchExecutor);
              }}
            >
              {capabilities.codexCli && (
                <option value="codex-cli">本机 Codex CLI（首选）</option>
              )}
              {capabilities.antigravityCli && (
                <option value="antigravity-cli">本机 Antigravity CLI</option>
              )}
              <option value="api">模型 API（备用）</option>
              <option value="codex">在 Codex 对话中发起</option>
            </select>
          </label>
          {isLocalCli && (
            <>
              <CodexOptionsFields
                title={
                  localEngine === "antigravity-cli"
                    ? "Antigravity CLI 运行设置"
                    : "Codex CLI 运行设置"
                }
                catalog={cli.catalog}
                value={codexOptions}
                disabled={busy || cli.state === "checking"}
                onChange={setPickedCodex}
              />
              <div className="executor-status">
                <span role="status">
                  {
                    (localEngine === "antigravity-cli"
                      ? antigravityCliLabels
                      : codexCliLabels)[cli.state]
                  }
                </span>
                {cli.state !== "checking" && cli.state !== "ready" && (
                  <button className="secondary" onClick={cli.recheck}>
                    重新检查
                  </button>
                )}
              </div>
            </>
          )}
          <label>
            整理配置
            <select
              value={researchSelection.id}
              disabled={busy}
              onChange={(e) =>
                selectResearch({
                  id: e.target.value as ResearchSelection["id"],
                  focus: researchSelection.focus,
                })
              }
            >
              <option value="general">通用整理（默认）</option>
              <option value="analog-ic-research">模拟 IC 科研</option>
            </select>
          </label>
          {researchSelection.id === "analog-ic-research" && (
            <>
              <label>
                科研重点
                <select
                  value={researchSelection.focus}
                  disabled={busy}
                  onChange={(e) =>
                    selectResearch({
                      ...researchSelection,
                      focus: e.target.value as ResearchSelection["focus"],
                    })
                  }
                >
                  {Object.entries(RESEARCH_FOCUS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="muted">
                保留原文、用户假设、AI
                推断、单位与实验条件。配置随本批固定；短笔记不强制填满栏目。上次交付的选择会在本库沿用。
              </p>
            </>
          )}
          <AiGuidanceCard
            profile={snapshotResearchProfile(researchSelection)}
            executorLabel={executorLabels[executor]}
          />
          <label>
            参考笔记（按 {primaryModifier} 多选，可不选）
            <select
              multiple
              disabled={busy}
              size={4}
              value={references}
              onChange={(e) =>
                setReferences([...e.target.selectedOptions].map((o) => o.value))
              }
            >
              {notes
                .filter(
                  (n) =>
                    !n.path.includes("/Drafts/") &&
                    !n.path.includes("/Inbox/") &&
                    !n.missing,
                )
                .map((n) => (
                  <option key={n.path} value={n.path}>
                    {n.title}
                  </option>
                ))}
            </select>
          </label>
          <label>
            这次重点关注什么？
            <textarea
              value={instruction}
              disabled={busy}
              onChange={(e) => setInstruction(e.target.value)}
              placeholder="例如：比较这些推导的适用条件，保留我还不确定的地方。"
            />
          </label>
          {preview && (
            <section className="batch-preview" aria-label="交付预览">
              <h3>核对后再交付</h3>
              <p>
                {researchProfileLabel(preview.researchProfile)} ·{" "}
                {preview.sources.length} 份材料 · {preview.references.length}{" "}
                篇参考笔记
              </p>
              {preview.codexOptions && (
                <CodexOptionsSummary
                  value={preview.codexOptions}
                  catalog={cli.catalog}
                />
              )}
              <p className="muted">
                只交付下方快照和所列图片。预览不会发送给模型；结果仍需你审核。任何输入变化都需重新预览。
              </p>
              {preview.sources
                .filter((source) => isImageAsset(source.ref))
                .map((source) => (
                  <figure key={source.id}>
                    <img
                      src={assetUrl(source.ref.assetPath!)}
                      alt={source.ref.title}
                    />
                    <figcaption>{source.ref.title}</figcaption>
                  </figure>
                ))}
              <ResearchHints
                profile={preview.researchProfile}
                text={
                  preview.sources.map((source) => source.text).join("\n") +
                  "\n" +
                  preview.references.map((note) => note.content).join("\n")
                }
              />
              <details open>
                <summary>完整交付快照（含科研指令、正文、来源与版本）</summary>
                <pre>{JSON.stringify(preview, null, 2)}</pre>
              </details>
            </section>
          )}
          <footer className="modal-footer">
            <button
              className="secondary"
              onClick={() => setBatch(false)}
              disabled={busy}
            >
              返回
            </button>
            <button
              className="primary"
              onClick={() => void (preview ? start() : preparePreview())}
              disabled={busy || (isLocalCli && cli.state !== "ready")}
            >
              {busy
                ? "正在准备…"
                : !preview
                  ? "预览交付内容"
                  : executor === "codex"
                    ? "确认共享给 Codex"
                    : executor === "codex-cli"
                      ? "交给本机 Codex 整理"
                      : executor === "antigravity-cli"
                        ? "交给本机 Antigravity 整理"
                        : "确认发送并生成草稿"}
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
