import {
  createNoteResolver,
  localLinkTarget,
  PARENT_NOTE_LABEL,
  type LinkStyle,
} from "../shared/note-links";
import { noteBodyLinks } from "../shared/markdown-links";
import { interactiveAttachmentName } from "../shared/interactive-attachments";
import { noteOutline } from "../shared/note-outline";
import { NoteTree } from "./NoteTree";
import { NoteOptimization } from "./NoteOptimization";
import { NoteSidebarChat } from "./NoteSidebarChat";
import type { NoteChatSelection } from "../shared/note-chat";
import { NoteColorMenu } from "./NoteColorMenu";
import { NewNoteDialog, type NewNoteInput } from "./NewNoteDialog";
import { ImportNoteDialog, type ImportNoteItem } from "./ImportNoteDialog";
import { NewFolderDialog } from "./NewFolderDialog";
import { FolderOptions } from "./FolderOptions";
import {
  inFolder,
  noteFolder,
  renamedFolderPath,
  workspaceLabel,
  type NoteFolders,
} from "../shared/note-folders";
import { isFormalNote, notesInFolder } from "./note-navigation";
import { RecentNotes } from "./RecentNotes";
import { useSidebarLayout } from "./SidebarLayout";
import { CommandPalette } from "./CommandPalette";
import { primaryModifier } from "./platform";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Bold,
  Check,
  ChevronDown,
  Code2,
  Columns2,
  Ellipsis,
  FilePenLine,
  FileText,
  FileUp,
  FolderOpen,
  FolderPlus,
  History,
  ImagePlus,
  Inbox as InboxIcon,
  Italic,
  Link2,
  ListTree,
  LoaderCircle,
  Moon,
  MoveRight,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Sigma,
  Sparkles,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import type {
  Capture,
  ChildNoteResult,
  DeletedFolder,
  DeletedNote,
  FolderTrashPreview,
  Job,
  Note,
  NoteSummary,
  Proposal,
} from "../shared/contracts";
import { MANAGED, normalizeTheme } from "../shared/contracts";
import {
  api,
  fileData,
  openExternal,
  openResolvedExternal,
  shortDate,
  sessionGeneration,
  nativeAction,
} from "./client";
import { Editor, type ChildNoteAnchor, type EditorHandle } from "./Editor";
import { SourceReview } from "./SourceReview";
import {
  readWorkspace,
  type WorkspaceStatus,
} from "../shared/workspace-refresh";
import { CollectionInbox } from "./CollectionInbox";
import { Diff, Modal, Review, Settings } from "./Panels";
import { assetUrl, resolvePath } from "./markdown";

type Tab = {
  note: Note;
  content: string;
  hash: string;
  dirty: boolean;
  generation: number;
  status: "saved" | "saving" | "draft" | "error" | "conflict";
  error?: string;
  latest?: Note;
};
type MovePreview = {
  changes: { path: string; before: string; after: string }[];
};
type NoteCreation = {
  parent?: ChildNoteAnchor & { path: string; requestId: string };
};
type ResolvedLink = { path?: string | null; outside?: boolean };
type View = "all" | "inbox" | "review";
const workspaceKey = (id: string) => "kwb-folder-workspace:" + id;

function editorLink(href: string): { target: string; style: LinkStyle } {
  if (href.startsWith("kb:")) {
    try {
      return { target: decodeURIComponent(href.slice(3)), style: "wiki" };
    } catch {
      return { target: href, style: "wiki" };
    }
  }
  return { target: href, style: "markdown" };
}

export default function App() {
  const [session, setSession] = useState(0);
  return (
    <Workspace
      key={session}
      onVaultChanged={() => setSession((value) => value + 1)}
    />
  );
}

function Workspace({ onVaultChanged }: { onVaultChanged: () => void }) {
  const sidebar = useSidebarLayout();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [splitPath, setSplitPath] = useState("");
  const [contextTab, setContextTab] = useState<"outline" | "links" | "ai">(
    "outline",
  );
  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "k" &&
        !document.querySelector('dialog[open], [aria-modal="true"]')
      ) {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);
  const [status, setStatus] = useState<any>(null),
    [notes, setNotes] = useState<NoteSummary[]>([]),
    [captures, setCaptures] = useState<Capture[]>([]),
    [jobs, setJobs] = useState<Job[]>([]),
    [proposals, setProposals] = useState<Proposal[]>([]);
  const [view, setView] = useState<View>("all"),
    [scope, setScope] = useState<"workbench" | "vault">("workbench"),
    [active, setActive] = useState(""),
    [tabOrder, setTabOrder] = useState<string[]>([]),
    [query, setQuery] = useState(""),
    [results, setResults] = useState<NoteSummary[] | null>(null),
    [source, setSource] = useState(false),
    [right, setRight] = useState(true),
    [settings, setSettings] = useState(false),
    [creation, setCreation] = useState<NoteCreation | null>(null);
  const [importingNotesFolder, setImportingNotesFolder] = useState<
    string | null
  >(null);
  const [folders, setFolders] = useState<NoteFolders>({
    root: MANAGED,
    folders: [],
  });
  const [folderCreating, setFolderCreating] = useState(false);
  const [folderRenaming, setFolderRenaming] = useState("");
  const [folderDeleting, setFolderDeleting] =
    useState<FolderTrashPreview | null>(null);
  const [folderActionPending, setFolderActionPending] = useState(false);
  const folderMenu = useRef<HTMLDivElement>(null);
  const folderMenuPath = useRef("");
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
  const toolsMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      const menu = folderMenu.current;
      if (
        menu?.matches(":popover-open") &&
        !event.composedPath().includes(menu)
      )
        menu.hidePopover();
      if (
        toolsMenuRef.current &&
        !event.composedPath().includes(toolsMenuRef.current)
      )
        setToolsMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setToolsMenuOpen(false);
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", onKey);
    };
  }, []);
  const [workspace, setWorkspace] = useState("");
  const workspaceLibrary = useRef("");
  const activeWorkspace = folders.folders.includes(workspace) ? workspace : "";
  const resolveIndexedLink = useMemo(
    () =>
      createNoteResolver(
        notes.filter((note) => !note.missing).map((note) => note.path),
      ),
    [notes],
  );
  const [toast, setToast] = useState<{
      text: string;
      error: boolean;
      undo?: () => Promise<void>;
    } | null>(null),
    [history, setHistory] = useState<any[] | null>(null),
    [historyItem, setHistoryItem] = useState<any>(null),
    [conflict, setConflict] = useState(false),
    [moving, setMoving] = useState<NoteSummary | null>(null),
    [movePath, setMovePath] = useState(""),
    [movePreview, setMovePreview] = useState<
      (MovePreview & { hash: string }) | null
    >(null),
    [relations, setRelations] = useState<any>(null);
  const [titleEdit, setTitleEdit] = useState<{
    note: NoteSummary;
    value: string;
  } | null>(null);
  const [noteActionPending, setNoteActionPending] = useState(false);
  const [deleting, setDeleting] = useState<NoteSummary | null>(null);
  const [optimizing, setOptimizing] = useState<NoteSummary | null>(null);
  const [optimizeInstruction, setOptimizeInstruction] = useState("");
  const [editorSelection, setEditorSelection] =
    useState<NoteChatSelection | null>(null);
  const [manualLink, setManualLink] = useState("");
  const [attachment, setAttachment] = useState<any>(null);
  const [importingPdfCite, setImportingPdfCite] = useState(false);
  const [, draw] = useState(0),
    tabs = useRef<Record<string, Tab>>({}),
    saves = useRef<Partial<Record<string, Promise<void>>>>({}),
    draftWrites = useRef<Partial<Record<string, Promise<void>>>>({}),
    timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({}),
    editor = useRef<EditorHandle>(null),
    imageInput = useRef<HTMLInputElement>(null),
    pdfCiteInput = useRef<HTMLInputElement>(null),
    activeRef = useRef(active),
    statusRef = useRef(status),
    toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openGeneration = useRef(0),
    refreshGeneration = useRef(0);
  const applied = useRef<WorkspaceStatus | null>(null);
  const appliedSession = useRef(0);
  const loadingLists = useRef(0);
  const pendingTabReads = useRef(new Map<string, NoteSummary>());
  const [inboxChanges, setInboxChanges] = useState({
    tasks: 0,
    issues: 0,
    captures: 0,
  });
  const [referenceJump, setReferenceJump] = useState<{
    path: string;
    offset: number;
  } | null>(null);
  useEffect(() => {
    setEditorSelection(null);
  }, [active]);
  useEffect(() => {
    if (referenceJump?.path !== active || !editor.current) return;
    editor.current.goTo(referenceJump.offset, true);
    setReferenceJump(null);
  }, [referenceJump, active]);
  const [collectionEntry, setCollectionEntry] = useState(0);
  const inboxLeave = useRef<(() => Promise<boolean>) | null>(null);
  async function navigate(next: View) {
    if (inboxLeave.current && !(await inboxLeave.current())) return false;
    openGeneration.current++;
    if (next === "inbox") setCollectionEntry((n) => n + 1);
    setView(next);
    return true;
  }
  useEffect(
    () =>
      window.workbench?.onCollectionRequested?.(() => {
        setView("inbox");
      }),
    [],
  );
  activeRef.current = active;
  statusRef.current = status;
  const render = () => draw((n) => n + 1);
  const notify = (text: string, error = false, undo?: () => Promise<void>) => {
    setToast({ text, error, undo });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(
      () => setToast(null),
      undo ? 15000 : error ? 10000 : 4500,
    );
  };
  const localKey = (p: string) =>
    `kwb-draft:${statusRef.current?.vault?.id}:${p}`;
  const recordDraft = (p: string, t: Tab) => {
    if (window.workbench?.panel) {
      // Opaque MCP sandboxes may not provide localStorage. Persist recovery
      // drafts through the local service, in order, before the final save.
      const body = { path: p, content: t.content, expectedHash: t.hash };
      const pending = (draftWrites.current[p] || Promise.resolve())
        .catch(() => {})
        .then(() => api("PUT", "/draft", body))
        .then(() => {});
      draftWrites.current[p] = pending;
      void pending.catch((e) =>
        notify("本机草稿保存失败，请保留此面板：" + e.message, true),
      );
      return;
    }
    try {
      localStorage.setItem(
        localKey(p),
        JSON.stringify({
          content: t.content,
          baseHash: t.hash,
          savedAt: new Date().toISOString(),
        }),
      );
    } catch {
      notify("浏览器草稿空间不可用，请立即保存并保留当前窗口。", true);
    }
  };
  function refresh() {
    return refreshLists(false);
  }
  async function refreshLists(force: boolean): Promise<void> {
    const generation = ++refreshGeneration.current;
    loadingLists.current = generation;
    if (force) applied.current = null;
    try {
      const next = await api("GET", "/status");
      if (generation !== refreshGeneration.current) return;
      const old = statusRef.current;
      if (
        old &&
        (old.vault?.id !== next.vault?.id ||
          old.vault?.scope !== next.vault?.scope)
      ) {
        // Drop vault-specific editors, pending requests and recovery keys together.
        onVaultChanged();
        return;
      }
      const session = sessionGeneration();
      const { updates, changed } = await readWorkspace(
        session === appliedSession.current ? applied.current : null,
        next,
        <T,>(route: string) => api<T>("GET", route),
      );
      if (generation !== refreshGeneration.current) return;
      if (sessionGeneration() !== session) {
        // Avoid a retry loop if the service keeps replacing its session.
        if (force) throw new Error("知识库连接不稳定，将在下次刷新时重试。");
        return refreshLists(true);
      }
      if (JSON.stringify(old) !== JSON.stringify(next)) {
        setStatus(next);
        statusRef.current = next;
        document.documentElement.dataset.theme = normalizeTheme(next.theme);
      }
      if (!next.vault) return;
      applied.current = next;
      appliedSession.current = session;
      const {
        notes: n,
        captures: c,
        jobs: j,
        proposals: p,
        folders: f,
      } = updates;
      if (n) {
        setNotes((previous) =>
          JSON.stringify(previous) === JSON.stringify(n) ? previous : n,
        );
        // A note open can still be in flight when this list arrives.
        pendingTabReads.current = new Map(n.map((note) => [note.path, note]));
      }
      if (c) setCaptures(c);
      if (j) setJobs(j);
      if (p) setProposals(p);
      if (f) {
        setFolders((previous) =>
          previous.root === f.root &&
          previous.folders.join("\n") === f.folders.join("\n")
            ? previous
            : f,
        );
        if (workspaceLibrary.current !== next.vault.id) {
          workspaceLibrary.current = next.vault.id;
          let saved = "";
          try {
            saved = localStorage.getItem(workspaceKey(next.vault.id)) || "";
          } catch {}
          setWorkspace(f.folders.includes(saved) ? saved : "");
        }
      }
      if (changed.has("tasks") || changed.has("issues") || c)
        setInboxChanges((prev) => ({
          tasks: prev.tasks + Number(changed.has("tasks")),
          issues: prev.issues + Number(changed.has("issues")),
          captures: prev.captures + Number(!!c),
        }));
      await reconcileEditors(generation);
    } catch (error) {
      if (generation !== refreshGeneration.current) return;
      applied.current = null;
      throw error;
    } finally {
      if (loadingLists.current === generation) loadingLists.current = 0;
    }
  }
  async function reconcileEditors(generation: number) {
    for (const path of Object.keys(tabs.current)) {
      if (generation !== refreshGeneration.current) return;
      const tab = tabs.current[path];
      const latest = pendingTabReads.current.get(path);
      if (!latest || latest.missing || !tab) continue;
      if (
        latest.hash === tab.hash ||
        (tab.status === "conflict" && latest.hash === tab.latest?.hash)
      ) {
        pendingTabReads.current.delete(path);
        continue;
      }
      if (saves.current[path]) continue;
      try {
        const version = tab.generation,
          hash = tab.hash;
        const remote = await api<Note>(
          "GET",
          "/note?path=" + encodeURIComponent(path),
        );
        if (
          generation !== refreshGeneration.current ||
          tabs.current[path] !== tab ||
          tab.generation !== version ||
          tab.hash !== hash ||
          saves.current[path]
        )
          continue;
        pendingTabReads.current.delete(path);
        if (remote.hash === tab.hash) continue;
        if (!tab.dirty) {
          tab.note = remote;
          tab.content =
            remote.owner === "paperdesk" ? remote.body || "" : remote.content;
          tab.hash = remote.hash;
          tab.status = "saved";
        } else {
          tab.latest = remote;
          tab.status = "conflict";
          tab.error = "检测到外部修改，请核对后继续。";
        }
        render();
      } catch {
        /* A temporarily unavailable cloud file is not treated as deleted. */
      }
    }
  }
  async function loadTabIfNeeded(path: string, generation?: number) {
    if (tabs.current[path]) return true;
    const note = await api<Note>(
        "GET",
        "/note?path=" + encodeURIComponent(path),
      ),
      original = note.owner === "paperdesk" ? note.body || "" : note.content;
    if (generation !== undefined && generation !== openGeneration.current)
      return false;
    let draft = note.draft;
    try {
      const stored = localStorage.getItem(localKey(path));
      if (stored) {
        const candidate = JSON.parse(stored);
        if (!draft || candidate.savedAt > draft.savedAt) draft = candidate;
      }
    } catch {}
    const recovered = draft && draft.content !== original;
    tabs.current[path] = {
      note,
      content: recovered ? draft!.content : original,
      hash: recovered ? draft!.baseHash : note.hash,
      dirty: Boolean(recovered),
      generation: 0,
      status: recovered
        ? draft!.baseHash === note.hash
          ? "draft"
          : "conflict"
        : "saved",
      ...(recovered && draft!.baseHash !== note.hash
        ? {
            latest: note,
            error: "恢复的草稿与当前文件版本不同，请核对差异。",
          }
        : {}),
    };
    setTabOrder((prev) => (prev.includes(path) ? prev : [...prev, path]));
    if (recovered) notify("已恢复未提交草稿，请核对后保存。");
    return true;
  }
  async function openSplitNote(path: string) {
    if (inboxLeave.current && !(await inboxLeave.current())) return;
    try {
      await loadTabIfNeeded(path);
      setSplitPath(path);
      setRight(false);
      setView("all");
      render();
    } catch (e) {
      notify((e as Error).message, true);
    }
  }
  function toggleQuickTheme() {
    const current = normalizeTheme(
      statusRef.current?.theme || document.documentElement.dataset.theme,
    );
    const next = current === "ink" ? "paper" : "ink";
    document.documentElement.dataset.theme = next;
    void api("PUT", "/settings/appearance", { theme: next })
      .then(() => refresh())
      .catch((e) => notify(e.message, true));
  }
  async function openNote(path: string, childPath?: string) {
    if (inboxLeave.current && !(await inboxLeave.current())) return;
    const generation = ++openGeneration.current;
    try {
      if (!(await loadTabIfNeeded(path, generation))) return;
      if (childPath) {
        const references = noteBodyLinks(tabs.current[path].content).filter(
          ({ target, style }) =>
            localLinkTarget(target, path, style) === childPath ||
            resolveIndexedLink(target, path, style) === childPath,
        );
        const reference =
          references.find(({ style }) => style === "markdown") || references[0];
        if (reference) setReferenceJump({ path, offset: reference.from });
        else notify("已打开父笔记，正文里暂时找不到这条子笔记链接。");
      }
      setActive(path);
      if (!path.startsWith(`${statusRef.current?.vault?.managed || MANAGED}/`))
        setScope("vault");
      setView("all");
      setQuery("");
      setResults(null);
      render();
    } catch (e) {
      if (generation === openGeneration.current)
        notify((e as Error).message, true);
    }
  }
  function change(path: string, content: string) {
    const t = tabs.current[path];
    if (!t || t.content === content) return;
    t.content = content;
    t.dirty = true;
    t.generation++;
    if (t.status !== "conflict") t.status = "draft";
    recordDraft(path, t);
    render();
    clearTimeout(timers.current[path]);
    timers.current[path] = setTimeout(
      () => void flushPath(path).catch(() => {}),
      900,
    );
  }
  async function flushPath(path: string): Promise<void> {
    clearTimeout(timers.current[path]);
    if (saves.current[path]) return saves.current[path];
    const work = (async () => {
      const t = tabs.current[path];
      while (t?.dirty) {
        if (t.status === "conflict") throw new Error("请先处理笔记修改冲突");
        const generation = t.generation,
          content = t.content,
          hash = t.hash;
        t.status = "saving";
        render();
        try {
          await draftWrites.current[path]?.catch(() => {});
          await api("PUT", "/draft", { path, content, expectedHash: hash });
          const saved = await api<Note>("PUT", "/note", {
            path,
            content,
            expectedHash: hash,
          });
          t.note = saved;
          t.hash = saved.hash;
          t.error = undefined;
          if (t.generation === generation) {
            t.dirty = false;
            t.status = "saved";
            try {
              const local = localStorage.getItem(localKey(path));
              if (local && JSON.parse(local).content === content)
                localStorage.removeItem(localKey(path));
            } catch {}
          } else {
            t.status = "draft";
            recordDraft(path, t);
          }
          render();
        } catch (error) {
          const e = error as any;
          t.status = e.code === "VERSION_CONFLICT" ? "conflict" : "error";
          t.error = e.message;
          if (t.status === "conflict")
            try {
              t.latest = await api<Note>(
                "GET",
                "/note?path=" + encodeURIComponent(path),
              );
            } catch {}
          recordDraft(path, t);
          render();
          throw e;
        }
      }
    })();
    saves.current[path] = work;
    try {
      await work;
    } finally {
      delete saves.current[path];
    }
  }
  async function flushAll() {
    const outcomes = await Promise.allSettled(
      Object.keys(tabs.current).map(flushPath),
    );
    const fail = outcomes.find((o) => o.status === "rejected") as
      | PromiseRejectedResult
      | undefined;
    if (fail) throw fail.reason;
  }
  useEffect(() => {
    void refresh().catch((e) => notify(e.message, true));
    const timer = setInterval(() => {
      if (!loadingLists.current) void refresh().catch(() => {});
    }, 5000);
    const reconnect = () =>
      void refreshLists(true).catch((e) => notify(e.message, true));
    window.addEventListener("online", reconnect);
    const unregister = window.workbench?.onFlush(flushAll);
    const captureOff = window.workbench?.onCapture(() => {
      void refresh();
      notify("截图已进入收集箱");
    });
    const before = (e: BeforeUnloadEvent) => {
      if (Object.values(tabs.current).some((t) => t.dirty)) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void flushAll()
          .then(() => notify("已保存"))
          .catch((error) => notify(error.message, true));
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        if (!document.querySelector('[aria-modal="true"]')) startCreate();
      }
    };
    let resuming = false;
    const resume = () => {
      if (
        resuming ||
        document.visibilityState === "hidden" ||
        !statusRef.current?.vault
      )
        return;
      resuming = true;
      void api("POST", "/refresh", { incremental: true })
        .then(() => refresh())
        .catch((error) => notify(error.message, true))
        .finally(() => {
          resuming = false;
        });
    };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("beforeunload", before);
    window.addEventListener("keydown", key);
    return () => {
      clearInterval(timer);
      refreshGeneration.current++;
      openGeneration.current++;
      window.removeEventListener("online", reconnect);
      unregister?.();
      captureOff?.();
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("beforeunload", before);
      window.removeEventListener("keydown", key);
      for (const timer of Object.values(timers.current)) clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    let current = true;
    setResults(null);
    const timer = setTimeout(() => {
      if (query.trim())
        void api<NoteSummary[]>(
          "GET",
          "/notes?q=" +
            encodeURIComponent(query) +
            "&scope=" +
            (status?.vault?.scopePath ? "vault" : scope) +
            (activeWorkspace
              ? "&folder=" + encodeURIComponent(activeWorkspace)
              : ""),
        )
          .then((r) => {
            if (current) setResults(r);
          })
          .catch((e) => {
            if (current) notify(e.message, true);
          });
      else setResults(null);
    }, 200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, scope, status?.vault?.scopePath, notes, activeWorkspace]);
  useEffect(() => {
    let current = true;
    setRelations(null);
    if (active)
      void api("GET", "/relations?path=" + encodeURIComponent(active))
        .then((r) => {
          if (current) setRelations(r);
        })
        .catch(() => {
          if (current) setRelations(null);
        });
    return () => {
      current = false;
    };
  }, [active, notes]);
  function selectWorkspace(folder: string) {
    setWorkspace(folder);
    try {
      localStorage.setItem(workspaceKey(statusRef.current?.vault?.id), folder);
    } catch {}
  }
  async function switchWorkspace(folder: string) {
    try {
      await flushAll();
      if (!(await navigate("all"))) return;
      selectWorkspace(folder);
      if (folder) setScope("workbench");
      setQuery("");
      setResults(null);
      setActive("");
    } catch (e) {
      notify((e as Error).message, true);
    }
  }
  async function addFolder(name: string, parent: string) {
    const { path } = await api<{ path: string }>("POST", "/folders", {
      name,
      parent,
    });
    refreshGeneration.current++;
    setFolders((current) =>
      current.folders.includes(path)
        ? current
        : {
            ...current,
            folders: [...current.folders, path].sort((a, b) =>
              a.localeCompare(b, "zh"),
            ),
          },
    );
    setFolderCreating(false);
    await switchWorkspace(path);
  }
  function openFolderMenu(path: string, x: number, y: number) {
    const menu = folderMenu.current;
    if (!menu || !folders.folders.includes(path)) return false;
    folderMenuPath.current = path;
    if (!menu.matches(":popover-open")) menu.showPopover();
    menu.style.left =
      Math.max(6, Math.min(x, window.innerWidth - menu.offsetWidth - 6)) + "px";
    menu.style.top =
      Math.max(6, Math.min(y, window.innerHeight - menu.offsetHeight - 6)) +
      "px";
    menu.querySelector("button")?.focus({ preventScroll: true });
    return true;
  }
  async function chooseFolderAction(action: "import" | "rename" | "trash") {
    folderMenu.current?.hidePopover();
    const path = folderMenuPath.current;
    if (action === "import") {
      startImport(path);
      return;
    }
    if (action === "rename") {
      setFolderRenaming(path);
      return;
    }
    try {
      await flushAll();
      setFolderDeleting(
        await api<FolderTrashPreview>(
          "GET",
          "/folders/trash?path=" + encodeURIComponent(path),
        ),
      );
    } catch (e) {
      notify((e as Error).message, true);
    }
  }
  async function renameFolder(name: string) {
    const from = folderRenaming;
    await flushAll();
    const { path: to } = await api<{ path: string }>(
      "POST",
      "/folders/rename",
      { path: from, name },
    );
    refreshGeneration.current++;
    openGeneration.current++;
    const move = (value: string) => renamedFolderPath(value, from, to);
    selectWorkspace(move(workspace));
    setFolders((prior) => ({
      ...prior,
      folders: prior.folders.map(move).sort((a, b) => a.localeCompare(b, "zh")),
    }));
    const previousActive = activeRef.current;
    const keys = Object.keys(tabs.current).filter((key) => inFolder(key, from));
    const results = await Promise.allSettled(
      keys.map(async (key) => {
        const path = move(key);
        const note = await api<Note>(
          "GET",
          "/note?path=" + encodeURIComponent(path),
        );
        return { key, path, note };
      }),
    );
    for (const key of keys) delete tabs.current[key];
    for (const result of results) {
      if (result.status !== "fulfilled") continue;
      const { path, note } = result.value;
      tabs.current[path] = {
        note,
        content: note.content,
        hash: note.hash,
        generation: 0,
        dirty: false,
        status: "saved",
      };
    }
    setTabOrder((order) =>
      order.map(move).filter((path) => Boolean(tabs.current[path])),
    );
    if (inFolder(previousActive, from))
      setActive(tabs.current[move(previousActive)] ? move(previousActive) : "");
    setReferenceJump(null);
    setResults(null);
    setFolderRenaming("");
    notify(
      results.some((result) => result.status === "rejected")
        ? "文件夹已改名，部分标签页需要从侧栏重新打开。"
        : "文件夹已改名",
    );
    void refresh().catch((error) => notify(error.message, true));
  }
  async function trashFolder() {
    if (!folderDeleting || folderActionPending) return;
    const { path, hash } = folderDeleting;
    setFolderActionPending(true);
    try {
      await flushAll();
      const receipt = await api<DeletedFolder>("POST", "/folders/trash", {
        path,
        expectedHash: hash,
      });
      refreshGeneration.current++;
      openGeneration.current++;
      for (const key of Object.keys(tabs.current)) {
        if (inFolder(key, path)) removeTab(key);
      }
      if (inFolder(workspace, path)) selectWorkspace("");
      setFolders((prior) => ({
        ...prior,
        folders: prior.folders.filter((folder) => !inFolder(folder, path)),
      }));
      setNotes((prior) => prior.filter((note) => !inFolder(note.path, path)));
      setResults(null);
      setFolderDeleting(null);
      notify("文件夹已移到知识库回收站", false, async () => {
        setFolderActionPending(true);
        try {
          await api("POST", "/folders/restore", receipt);
          await refresh();
          selectWorkspace(receipt.path);
          notify("文件夹已恢复");
        } catch (e) {
          notify((e as Error).message, true);
        } finally {
          setFolderActionPending(false);
        }
      });
      void refresh().catch(() => {});
    } catch (e) {
      notify((e as Error).message, true);
      void api<FolderTrashPreview>(
        "GET",
        "/folders/trash?path=" + encodeURIComponent(path),
      )
        .then((preview) =>
          setFolderDeleting((current) =>
            current?.path === path ? preview : current,
          ),
        )
        .catch(() => {});
    } finally {
      setFolderActionPending(false);
    }
  }
  function startCreate() {
    if (!statusRef.current?.vault) return;
    setCreation({});
  }
  function startImport(folder?: string) {
    if (!statusRef.current?.vault) return;
    setImportingNotesFolder(folder || activeWorkspace || folders.root);
  }
  async function importMarkdownNotes(
    items: ImportNoteItem[],
    targetFolder: string,
  ) {
    if (!items.length) return;
    const imported: Note[] = [];
    for (const item of items) {
      const created = await api<Note>("POST", "/notes/import", {
        ...item,
        folder: targetFolder,
      });
      imported.push(created);
    }
    setImportingNotesFolder(null);
    setScope("workbench");
    selectWorkspace(
      targetFolder && targetFolder !== folders.root ? targetFolder : "",
    );
    void refresh().catch((e) => notify(e.message, true));
    await openNote(imported[0].path);
    notify(
      imported.length === 1
        ? `已导入「${imported[0].title}」`
        : `已导入 ${imported.length} 篇 Markdown 笔记`,
    );
  }
  function startCreateChild(path: string, anchor: ChildNoteAnchor) {
    const tab = tabs.current[path];
    if (!tab || tab.note.owner === "paperdesk") return;
    setCreation({
      parent: { ...anchor, path, requestId: crypto.randomUUID() },
    });
  }
  async function addNote(input: NewNoteInput) {
    const parent = creation?.parent;
    let note: Note;
    if (parent) {
      const { path, content, offset, placement, requestId } = parent;
      const tab = tabs.current[path];
      const checkPosition = () => {
        if (!tab || tabs.current[path] !== tab || tab.content !== content)
          throw new Error("父笔记已修改，请重新在正文选择插入位置。");
      };
      checkPosition();
      await flushPath(path);
      checkPosition();
      const result = await api<ChildNoteResult>("POST", "/notes", {
        ...input,
        parent: { path, offset, placement, requestId, expectedHash: tab.hash },
      });
      note = result.child;
      if (tabs.current[path] === tab && tab.content === content) {
        if (activeRef.current === path && result.insertion)
          editor.current?.applySavedInsertion(content, result.insertion);
        tab.note = result.parent;
        tab.hash = result.parent.hash;
        tab.content = result.parent.content;
        tab.status = "saved";
        tab.generation++;
      }
    } else {
      note = await api<Note>("POST", "/notes", input);
      setScope("workbench");
      selectWorkspace(
        input.folder && input.folder !== folders.root ? input.folder : "",
      );
    }
    setCreation(null);
    void refresh().catch((e) => notify(e.message, true));
    await openNote(note.path);
  }
  function removeTab(path: string) {
    delete tabs.current[path];
    setTabOrder((prev) => {
      const next = prev.filter((p) => p !== path);
      if (activeRef.current === path) setActive(next.at(-1) || "");
      return next;
    });
  }
  async function closeTab(path: string) {
    try {
      await flushPath(path);
      removeTab(path);
    } catch (e) {
      notify("笔记尚未保存，标签页已保留：" + (e as Error).message, true);
    }
  }
  async function importAndCitePdf(files: File[]) {
    if (!files.length || !active || importingPdfCite) return;
    const targetPath = active;
    setImportingPdfCite(true);
    try {
      const citations: string[] = [];
      for (const file of files) {
        const captured = await api<Capture>("POST", "/captures/document", {
          title: file.name.replace(/\.[^.]+$/, ""),
          filename: file.name,
          data: await fileData(file),
          note: "",
        });
        if (captured.ref.assetPath) {
          const display = captured.ref.document?.originalName || file.name;
          citations.push(`[[${captured.ref.assetPath}|${display}]]`);
        }
      }
      if (citations.length) {
        const snippet = citations.join("\n");
        if (activeRef.current === targetPath && editor.current) {
          editor.current.insertAtCursor(snippet);
        } else {
          const tab = tabs.current[targetPath];
          if (tab) change(targetPath, tab.content + "\n\n" + snippet + "\n");
        }
        await flushPath(targetPath);
        await refresh();
        notify(`已导入并引用 ${citations.length} 份 PDF`);
      }
    } catch (e) {
      notify((e as Error).message, true);
    } finally {
      setImportingPdfCite(false);
    }
  }
  async function insertImages(files: File[]) {
    try {
      const snippets: string[] = [];
      for (const f of files) {
        const asset = await api("POST", "/assets", { data: await fileData(f) });
        snippets.push(`![[${asset.assetPath}]]`);
      }
      return snippets.join("\n\n");
    } catch (e) {
      notify((e as Error).message, true);
      throw e;
    }
  }
  async function resolveEditorLink(
    target: string,
    style: LinkStyle,
    from: string,
  ): Promise<ResolvedLink> {
    if (!localLinkTarget(target, from, style)) return {};
    if (statusRef.current?.vault?.scopePath)
      return api<ResolvedLink>(
        "GET",
        "/resolve-link?" + new URLSearchParams({ path: from, target, style }),
      );
    return { path: resolveIndexedLink(target, from, style) };
  }
  async function loadLinkPreview(href: string) {
    const { target, style } = editorLink(href);
    if (style === "markdown" && interactiveAttachmentName(target)) return;
    const from = active;
    const { path } = await resolveEditorLink(target, style, from);
    if (path && activeRef.current === from)
      return api<Note>("GET", "/note?path=" + encodeURIComponent(path));
  }
  async function followLink(href: string, label: string) {
    const { target, style } = editorLink(href);
    if (style === "markdown" && interactiveAttachmentName(target)) {
      try {
        if (!window.workbench?.openInteractive)
          throw new Error("请在桌面版萃思打开互动演示");
        await window.workbench.openInteractive(active, target);
      } catch (error) {
        notify((error as Error).message, true);
      }
      return;
    }
    if (/^https?:/.test(target)) {
      void openExternal(target);
      return;
    }
    const [rawRef, fragment] = target.split("#");
    if (/\.pdf$/i.test(rawRef)) {
      const assetPath =
        localLinkTarget(rawRef, active, style) || resolvePath(rawRef, active);
      const pageMatch = fragment?.match(/(?:^|&)page=(\d+)/i);
      const page = pageMatch ? Number(pageMatch[1]) : undefined;
      if (assetPath) {
        setAttachment({
          label:
            label || assetPath.slice(assetPath.lastIndexOf("/") + 1) || "PDF",
          assetPath,
          isPdf: true,
          ...(page ? { page } : {}),
        });
        return;
      }
    }
    const from = active;
    const generation = ++openGeneration.current;
    try {
      const result = await resolveEditorLink(target, style, from);
      if (activeRef.current !== from || openGeneration.current !== generation)
        return;
      if (result.outside)
        notify("此链接指向其他目录，请打开整个知识库后查看。");
      else if (result.path)
        await openNote(
          result.path,
          label === PARENT_NOTE_LABEL ? from : undefined,
        );
      else {
        setQuery(target.split("#")[0]);
        notify("未找到唯一匹配的笔记，已按链接内容查找。");
      }
    } catch (error) {
      notify((error as Error).message, true);
    }
  }
  async function showHistory() {
    if (!active) return;
    try {
      await flushPath(active);
      const list = await api<any[]>(
        "GET",
        "/history?path=" + encodeURIComponent(active),
      );
      setHistory(list);
      setHistoryItem(list[0] || null);
    } catch (e) {
      notify((e as Error).message, true);
    }
  }
  async function restoreHistory() {
    if (!historyItem || !active) return;
    try {
      const t = tabs.current[active],
        saved = await api<Note>("POST", "/history/restore", {
          path: active,
          id: historyItem.id,
          expectedHash: t.hash,
        });
      t.note = saved;
      t.hash = saved.hash;
      t.content =
        saved.owner === "paperdesk" ? saved.body || "" : saved.content;
      t.dirty = false;
      t.status = "saved";
      render();
      setHistory(null);
      await refresh();
      notify("已恢复历史版本，恢复前的内容也已保留。");
    } catch (e) {
      notify((e as Error).message, true);
    }
  }
  async function flushNoteAction(path: string) {
    if (!tabs.current[path]) {
      let draft: string | null = null;
      try {
        draft = localStorage.getItem(localKey(path));
      } catch {
        // The embedded panel uses the recovery draft checked by the service.
      }
      if (draft) throw new Error("请先打开这篇笔记，处理未保存的草稿。");
    }
    await flushPath(path);
  }
  async function copyNoteLink(note: NoteSummary) {
    const stem = note.path.replace(/\.md$/i, "");
    const link = /[#\[\]]/.test(stem)
      ? `[笔记](/${note.path.split("/").map(encodeURIComponent).join("/")})`
      : `[[${stem}]]`;
    try {
      await navigator.clipboard.writeText(link);
      notify("笔记链接已复制");
    } catch {
      setManualLink(link);
    }
  }
  async function trashNote() {
    if (!deleting || noteActionPending) return;
    const { path, hash } = deleting;
    const dirty = tabs.current[path]?.dirty;
    setNoteActionPending(true);
    try {
      await flushNoteAction(path);
      const receipt = await api<DeletedNote>("POST", "/note/trash", {
        path,
        expectedHash: dirty ? (tabs.current[path]?.hash ?? hash) : hash,
      });
      openGeneration.current++;
      removeTab(path);
      setNotes((prev) => prev.filter((note) => note.path !== path));
      setResults((prev) => prev?.filter((note) => note.path !== path) ?? null);
      setDeleting(null);
      notify("笔记已移到知识库回收站", false, () => restoreNote(receipt));
      void refresh().catch(() => {});
    } catch (error) {
      notify((error as Error).message, true);
    } finally {
      setNoteActionPending(false);
    }
  }
  async function restoreNote(receipt: DeletedNote) {
    if (noteActionPending) return;
    setNoteActionPending(true);
    try {
      await api<Note>("POST", "/note/restore", receipt);
      notify("笔记已恢复到原位置");
      void refresh().catch((e) => notify(e.message, true));
    } catch (error) {
      notify((error as Error).message, true, () => restoreNote(receipt));
    } finally {
      setNoteActionPending(false);
    }
  }
  async function saveTitle() {
    if (!titleEdit || noteActionPending) return;
    const { note, value } = titleEdit;
    const { path } = note;
    const title = value.trim();
    if (!title || title === note.title) return;
    setNoteActionPending(true);
    try {
      await flushNoteAction(path);
      const tab = tabs.current[path];
      if (tab && tab.note.title !== note.title)
        throw new Error("笔记标题已有变化，请重新打开标题窗口后再试。");
      const saved = await api<Note>("POST", "/note/title", {
        path,
        title,
        expectedHash: tab?.hash ?? note.hash,
      });
      if (tab) {
        tab.note = saved;
        tab.content = saved.content;
        tab.hash = saved.hash;
      }
      setTitleEdit(null);
      notify("标题已保存");
      void refresh().catch((e) => notify(e.message, true));
    } catch (e) {
      notify((e as Error).message, true);
    } finally {
      setNoteActionPending(false);
    }
  }

  function startMove(note: NoteSummary) {
    setMoving(note);
    setMovePath(note.path);
    setMovePreview(null);
  }

  async function move(apply: boolean) {
    if (!moving || noteActionPending) return;
    const from = moving.path;
    const to = movePath;
    setNoteActionPending(true);
    try {
      await flushNoteAction(from);
      const tab = tabs.current[from];
      const hash = tab?.hash ?? moving.hash;
      if (!apply) {
        const preview = await api<MovePreview>("POST", "/note/move", {
          from,
          to,
          expectedHash: hash,
          apply: false,
        });
        setMovePreview({ ...preview, hash });
        return;
      }
      if (movePreview?.hash !== hash) {
        setMovePreview(null);
        throw new Error("笔记版本已有变化，请重新预览链接更新。");
      }
      const { note } = await api<{ note: Note }>("POST", "/note/move", {
        from,
        to,
        expectedHash: hash,
        apply: true,
      });
      if (tab) {
        delete tabs.current[from];
        tabs.current[note.path] = {
          note,
          content: note.content,
          hash: note.hash,
          dirty: false,
          generation: 0,
          status: "saved",
        };
        setTabOrder((order) => order.map((p) => (p === from ? note.path : p)));
      }
      if (activeRef.current === from) {
        setActive(note.path);
        if (!note.path.startsWith(`${folders.root}/`)) setScope("vault");
      }
      setMoving(null);
      notify("笔记已移动，引用链接已更新。");
      void refresh().catch((e) => notify(e.message, true));
    } catch (e) {
      notify((e as Error).message, true);
    } finally {
      setNoteActionPending(false);
    }
  }
  const t = tabs.current[active],
    pending = proposals.filter(
      (p) => p.status === "pending" && !p.supersededBy,
    ).length;
  const outline = useMemo(
    () => noteOutline(t?.content || "").filter((item) => item.level > 1),
    [t?.content],
  );
  const effectiveScope = status?.vault?.scopePath ? "vault" : scope;
  const scopedNotes = useMemo(
    () =>
      notes.filter(
        (n) =>
          effectiveScope === "vault" || n.path.startsWith(`${folders.root}/`),
      ),
    [notes, effectiveScope, folders.root],
  );
  const workspaceNotes = useMemo(
    () => notesInFolder(scopedNotes, activeWorkspace),
    [scopedNotes, activeWorkspace],
  );
  const visible = useMemo(
    () => (results ? results.filter(isFormalNote) : workspaceNotes),
    [results, workspaceNotes],
  );
  const sections = [
    {
      key: "all",
      label: "全部笔记",
      count: workspaceNotes.length,
    },
    { key: "inbox", label: "收集箱", count: captures.length },
    { key: "review", label: "待审稿", count: pending },
  ];
  const visibleTabs = tabOrder.filter(
    (p) => effectiveScope === "vault" || p.startsWith(`${folders.root}/`),
  );
  function handleQuickSplit() {
    if (splitPath) {
      setSplitPath("");
      return;
    }
    if (!t) return;
    const firstChild = notes.find((n) => n.parentPath === t.note.path);
    if (firstChild) {
      void openSplitNote(firstChild.path);
      return;
    }
    const otherTab = visibleTabs.find((p) => p !== active);
    if (otherTab) {
      void openSplitNote(otherTab);
      return;
    }
    setPaletteOpen(true);
    notify("在速查面板按 ⌘+Enter 可在右侧分屏打开任意笔记");
  }
  return (
    <div
      className={`app-shell${sidebar.collapsed ? " sidebar-collapsed" : ""}${sidebar.dragging ? " sidebar-dragging" : ""}`}
    >
      <aside
        id="navigation-sidebar"
        className="sidebar"
        style={{ width: sidebar.width }}
      >
        <div className="sidebar-topbar">
          <button
            className="vault-switch"
            disabled={!status?.capabilities?.chooseVault}
            title={
              status?.capabilities?.chooseVault
                ? `选择知识库或子文件夹${status?.vault ? `\n所属知识库：${status.vault.root}\n当前目录：${status.vault.scope || status.vault.root}` : ""}`
                : "此浏览器服务已固定知识库，请在桌面应用选库"
            }
            onClick={() => {
              if (window.workbench)
                void flushAll()
                  .then(() => window.workbench!.chooseVault())
                  .catch((e) => notify(e.message, true));
              else notify("切换知识库请使用桌面应用。");
            }}
          >
            <span className="brand-z-badge" aria-hidden="true">
              萃
            </span>
            <span>{status?.vault?.name || "选择知识库"}</span>
            <ChevronDown size={12} />
          </button>
          <div className="sidebar-topbar-actions">
            <button
              type="button"
              className="icon small"
              aria-label="全局检索与命令"
              title={`快速搜索知识点或命令 (${primaryModifier} K)`}
              onClick={() => setPaletteOpen(true)}
              disabled={!status?.vault}
            >
              <Search size={14} />
            </button>
            <button
              type="button"
              className="icon small"
              aria-label="导入 Markdown 文件"
              title="导入本地 Markdown 文件到专题文件夹"
              onClick={() => startImport()}
              disabled={!status?.vault}
            >
              <FileUp size={14} />
            </button>
            <button
              type="button"
              className="icon small sidebar-new-btn"
              aria-label="写一篇笔记"
              title={`写一篇笔记 (${primaryModifier} N)`}
              onClick={() => startCreate()}
              disabled={!status?.vault}
            >
              <Plus size={15} />
            </button>
          </div>
        </div>
        <div className="sidebar-nav-wrap">
          <nav aria-label="工作台导航" className="sidebar-seg-nav">
            {sections.map((s) => (
              <button
                key={s.key}
                className={view === s.key ? "active" : ""}
                onClick={async () => {
                  if (await navigate(s.key as View)) setQuery("");
                }}
              >
                <span>{s.label}</span>
                {s.count > 0 && <small>{s.count}</small>}
              </button>
            ))}
          </nav>
        </div>
        <div className="sidebar-controls">
          {status?.vault?.scopePath && (
            <p className="vault-scope" title={status.vault.scope}>
              子目录 · {status.vault.scopePath}
            </p>
          )}
          {status?.vault && (
            <div
              className="folder-workspace"
              onContextMenu={(event) => {
                if (
                  openFolderMenu(activeWorkspace, event.clientX, event.clientY)
                )
                  event.preventDefault();
              }}
            >
              {!status.vault.scopePath && (
                <select
                  className="sidebar-select"
                  aria-label="笔记范围"
                  title={`专属位置：${status.vault.root}/${MANAGED}`}
                  value={scope}
                  onChange={(event) => {
                    const next = event.target.value as "workbench" | "vault";
                    void flushAll()
                      .then(async () => {
                        if (!(await navigate("all"))) return;
                        setActive("");
                        setQuery("");
                        setResults(null);
                        setScope(next);
                        selectWorkspace("");
                      })
                      .catch((error) => notify(error.message, true));
                  }}
                >
                  <option value="workbench">我的知识库</option>
                  <option value="vault">整个仓库</option>
                </select>
              )}
              <select
                className="sidebar-select"
                aria-label="文件夹工作区"
                title="切换专题文件夹工作区"
                value={activeWorkspace}
                onChange={(event) => void switchWorkspace(event.target.value)}
              >
                <option value="">全部文件夹</option>
                {folders.folders.map((folder) => (
                  <option key={folder} value={folder}>
                    {workspaceLabel(folder, folders.root)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="icon small"
                aria-label="新建文件夹"
                title="新建专题文件夹"
                onClick={() => setFolderCreating(true)}
              >
                <FolderPlus size={14} />
              </button>
              {activeWorkspace && (
                <button
                  type="button"
                  className="icon small"
                  aria-label="文件夹操作"
                  aria-haspopup="menu"
                  title="重命名或删除当前文件夹"
                  onClick={(event) => {
                    const bound = event.currentTarget.getBoundingClientRect();
                    openFolderMenu(activeWorkspace, bound.left, bound.bottom);
                  }}
                >
                  <Ellipsis size={14} />
                </button>
              )}
            </div>
          )}
          <label className="search-box">
            <Search size={13} />
            <input
              aria-label="搜索知识库"
              placeholder={
                activeWorkspace
                  ? "筛选当前文件夹…"
                  : status?.vault?.scopePath
                    ? "筛选当前子目录…"
                    : scope === "workbench"
                      ? "筛选我的知识库…"
                      : "筛选整个仓库…"
              }
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                openGeneration.current++;
                if (["inbox", "review"].includes(view)) navigate("all");
              }}
            />
            <kbd>{primaryModifier}K</kbd>
          </label>
        </div>
        <div className="notes-heading">
          <span>{query ? "搜索结果" : "专题文件夹与推导树"}</span>
          <button
            className="icon small"
            aria-label="刷新知识库"
            title="刷新知识库"
            onClick={() =>
              void api("POST", "/refresh")
                .then(async (result) => {
                  await refreshLists(true);
                  const pending = result.imports?.pending?.length || 0;
                  notify(
                    pending
                      ? `${pending} 份 XiReader 材料需要处理，${result.imports.issues?.[0]?.reason || "请核对原包和附件"}`
                      : "已重新读取知识库",
                    pending > 0,
                  );
                })
                .catch((e) => notify(e.message, true))
            }
          >
            <RefreshCw size={12} />
          </button>
        </div>
        <div className="note-list">
          <NoteTree
            notes={visible}
            basePath={
              activeWorkspace ||
              status?.vault?.scopePath ||
              (scope === "workbench" ? folders.root : "")
            }
            managedRoot={folders.root}
            folders={query ? [] : folders.folders}
            active={["inbox", "review"].includes(view) ? "" : active}
            dirty={(p) => Boolean(tabs.current[p]?.dirty)}
            canOptimize={Boolean(status?.capabilities?.noteOptimization)}
            onOpen={(p) => void openNote(p)}
            onOpenSplit={(p) => void openSplitNote(p)}
            onFolderMenu={openFolderMenu}
            onAction={(action, note) => {
              if (action === "title") setTitleEdit({ note, value: note.title });
              else if (action === "move") startMove(note);
              else if (action === "copy-link") void copyNoteLink(note);
              else if (action === "optimize")
                setOptimizing(tabs.current[note.path]?.note ?? note);
              else setDeleting(tabs.current[note.path]?.note ?? note);
            }}
          />
          {!visible.length && (
            <p className="sidebar-empty">
              {query ? "没有找到匹配笔记" : "从第一篇笔记开始"}
            </p>
          )}
        </div>
        <footer className="sidebar-footer">
          <div>
            <i className={status?.vault ? "connected" : ""} />
            <span>
              {status?.vault ? "Obsidian 同步就绪" : "尚未打开知识库"}
            </span>
          </div>
          <div className="sidebar-footer-actions">
            {status?.vault && (
              <button
                type="button"
                className="sidebar-theme-btn"
                aria-label="切换日夜主题"
                title="切换日间「素纸」/ 夜间「墨夜」主题"
                onClick={toggleQuickTheme}
              >
                {normalizeTheme(status?.theme) === "ink" ? (
                  <>
                    <Sun size={12} /> 素纸
                  </>
                ) : (
                  <>
                    <Moon size={12} /> 墨夜
                  </>
                )}
              </button>
            )}
            <button
              className="icon small"
              aria-label="设置"
              title="设置"
              onClick={() => setSettings(true)}
              disabled={!status?.vault}
            >
              <Settings2 size={15} />
            </button>
          </div>
        </footer>
        {sidebar.separator}
      </aside>
      <main className="main-workspace">
        <header className="app-header unified-topbar">
          <div className="topbar-left">
            <button
              className="icon small sidebar-toggle"
              aria-label={sidebar.collapsed ? "展开导航侧栏" : "收起导航侧栏"}
              title={sidebar.collapsed ? "展开导航侧栏" : "收起导航侧栏"}
              aria-expanded={!sidebar.collapsed}
              aria-controls="navigation-sidebar"
              onClick={sidebar.toggle}
            >
              {sidebar.collapsed ? (
                <PanelLeftOpen size={16} />
              ) : (
                <PanelLeftClose size={16} />
              )}
            </button>
            {status?.vault && !["inbox", "review"].includes(view) ? (
              <div className="tab-strip">
                {visibleTabs.map((p) => (
                  <div key={p} className={active === p ? "active" : ""}>
                    <button
                      onClick={() => {
                        openGeneration.current++;
                        setActive(p);
                      }}
                    >
                      <FileText size={12} />
                      <span>{tabs.current[p]?.note.title}</span>
                      {tabs.current[p]?.dirty && <b>•</b>}
                    </button>
                    <button
                      className="tab-close"
                      aria-label={`关闭 ${tabs.current[p]?.note.title}`}
                      onClick={() => void closeTab(p)}
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
                <button
                  className="icon small"
                  aria-label="新建笔记"
                  title="新建笔记"
                  onClick={() => startCreate()}
                >
                  <Plus size={14} />
                </button>
              </div>
            ) : (
              <div className="breadcrumbs">
                <span>萃思</span>
                <span>/</span>
                <strong>
                  {view === "inbox"
                    ? "收集箱"
                    : view === "review"
                      ? "草稿审核"
                      : "欢迎使用"}
                </strong>
              </div>
            )}
          </div>
          <div className="topbar-actions">
            {status?.vault && (
              <button
                type="button"
                className="topbar-btn outline"
                onClick={() => setPaletteOpen(true)}
                title={`全局知识检索与命令 (${primaryModifier} K)`}
              >
                <Search size={13} />
                <span>速查</span>
                <kbd>{primaryModifier}K</kbd>
              </button>
            )}
            {t && !["inbox", "review"].includes(view) && (
              <>
                <button
                  type="button"
                  className={`topbar-btn${splitPath ? " active" : ""}`}
                  title={
                    splitPath
                      ? "关闭右侧分屏对照"
                      : "并排对照推导子笔记或关联笔记"
                  }
                  onClick={handleQuickSplit}
                >
                  <Columns2 size={13} />
                  <span>分屏</span>
                </button>
                <button
                  type="button"
                  className={`topbar-btn${source ? " active" : ""}`}
                  onClick={() => setSource((s) => !s)}
                  aria-pressed={source}
                  title="切换即时渲染 / Markdown 源码"
                >
                  <Code2 size={13} />
                  <span>{source ? "源码" : "即时渲染"}</span>
                </button>
                {status?.capabilities?.noteOptimization &&
                  t.note.owner !== "paperdesk" && (
                    <button
                      type="button"
                      className="topbar-btn ai-accent"
                      title="交给 AI 结合关联笔记优化当前笔记（自动识别正文批注与推导请求）"
                      onClick={() => setOptimizing(t.note)}
                    >
                      <Sparkles size={13} />
                      <span>AI 优化</span>
                    </button>
                  )}
                <div className="topbar-tools-wrap" ref={toolsMenuRef}>
                  <button
                    type="button"
                    className={`icon small${toolsMenuOpen ? " active" : ""}`}
                    aria-label="插入与笔记工具"
                    aria-expanded={toolsMenuOpen}
                    aria-haspopup="menu"
                    title="插入公式、图片、目录、格式、历史版本与移动"
                    onClick={() => setToolsMenuOpen((v) => !v)}
                  >
                    <Ellipsis size={15} />
                  </button>
                  <input
                    ref={imageInput}
                    type="file"
                    multiple
                    accept="image/png,image/jpeg,image/webp"
                    hidden
                    onChange={(e) => {
                      const files = [...(e.target.files || [])],
                        destination = active;
                      void insertImages(files)
                        .then((text) => {
                          if (activeRef.current === destination)
                            editor.current?.insert("\n" + text + "\n");
                          else {
                            const tab = tabs.current[destination];
                            if (tab)
                              change(
                                destination,
                                tab.content + "\n" + text + "\n",
                              );
                          }
                        })
                        .catch(() => {});
                      e.target.value = "";
                    }}
                  />
                  {toolsMenuOpen && (
                    <div
                      className="topbar-tools-menu"
                      role="menu"
                      aria-label="插入与笔记工具"
                    >
                      <div className="topbar-tools-inline">
                        <button
                          type="button"
                          title="加粗"
                          onClick={() => {
                            editor.current?.wrap("**", "**");
                            setToolsMenuOpen(false);
                          }}
                        >
                          <Bold size={14} />
                        </button>
                        <button
                          type="button"
                          title="斜体"
                          onClick={() => {
                            editor.current?.wrap("*", "*");
                            setToolsMenuOpen(false);
                          }}
                        >
                          <Italic size={14} />
                        </button>
                        <NoteColorMenu
                          onSelect={(color) => {
                            if (!editor.current?.setTextColor(color))
                              notify("请选中要设置颜色的正文。", true);
                            setToolsMenuOpen(false);
                          }}
                        />
                        <button
                          type="button"
                          title="插入笔记双链"
                          onClick={() => {
                            editor.current?.wrap("[[", "]]");
                            setToolsMenuOpen(false);
                          }}
                        >
                          <Link2 size={14} />
                        </button>
                      </div>
                      <hr />
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          editor.current?.insert(
                            "\n$$\n\\frac{g_m}{I_D}\n$$\n",
                          );
                          setToolsMenuOpen(false);
                        }}
                      >
                        <Sigma size={14} />
                        <span>插入块级公式 ($$)</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setToolsMenuOpen(false);
                          imageInput.current?.click();
                        }}
                      >
                        <ImagePlus size={14} />
                        <span>插入本地图片</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const existing = t.content.match(
                            /^[ \t]*\[TOC\][ \t]*$/m,
                          );
                          if (existing?.index !== undefined)
                            editor.current?.goTo(existing.index);
                          else editor.current?.wrap("\n\n[TOC]\n\n", "");
                          setToolsMenuOpen(false);
                        }}
                      >
                        <ListTree size={14} />
                        <span>插入笔记目录 ([TOC])</span>
                      </button>
                      <hr />
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setToolsMenuOpen(false);
                          void showHistory();
                        }}
                      >
                        <History size={14} />
                        <span>历史版本快照</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        disabled={t.note.owner === "paperdesk"}
                        onClick={() => {
                          setToolsMenuOpen(false);
                          startMove(t.note);
                        }}
                      >
                        <MoveRight size={14} />
                        <span>重命名或移动笔记</span>
                      </button>
                    </div>
                  )}
                </div>
                <button
                  className={`icon small${right && !splitPath ? " active" : ""}`}
                  aria-label="切换信息侧栏"
                  title="切换右侧知识脉络面板"
                  onClick={() => {
                    setRight((v) => {
                      const next = !v;
                      if (next) setSplitPath("");
                      return next;
                    });
                  }}
                >
                  <PanelRightClose size={16} />
                </button>
              </>
            )}
          </div>
        </header>
        {!status ? (
          <div className="empty full">
            <LoaderCircle className="spin" size={28} />
            <h3>正在打开工作台</h3>
          </div>
        ) : !status.vault ? (
          <div className="welcome">
            <div className="welcome-rule" />
            <span className="eyebrow">A PLACE FOR YOUR THINKING</span>
            <h1>
              让每一次理解，
              <br />
              都留得下来。
            </h1>
            <p>
              在这里写作、收集材料、修订想法。
              <br />
              你的笔记依然是知识库中的普通 Markdown 文件。
            </p>
            <button
              className="primary"
              onClick={() =>
                void (
                  window.workbench
                    ? window.workbench.chooseVault()
                    : nativeAction("choose-vault")
                ).catch((e) => notify(e.message, true))
              }
            >
              <FolderOpen size={17} />
              打开 Obsidian 知识库
            </button>
            <small>
              可以选择整个 Obsidian 知识库，也可以只打开其中的资料子文件夹。
            </small>
          </div>
        ) : view === "inbox" ? (
          <CollectionInbox
            changes={inboxChanges}
            registerLeave={(guard) => {
              inboxLeave.current = guard;
            }}
            onCancel={() => {
              setView("all");
            }}
            key={status.vault.id + ":" + collectionEntry}
            vaultId={status.vault.id}
            capabilities={status.capabilities || {}}
            captures={captures}
            notes={notes}
            jobs={jobs}
            onOpen={(p) => void openNote(p)}
            refresh={refresh}
            notify={notify}
          />
        ) : view === "review" ? (
          <Review
            key={status.vault.id}
            vaultId={status.vault.id}
            capabilities={status.capabilities || {}}
            proposals={proposals}
            jobs={jobs}
            folders={folders}
            workspace={activeWorkspace}
            onOpen={openNote}
            saveTarget={flushNoteAction}
            refresh={refresh}
            notify={notify}
          />
        ) : (
          <>
            {!t ? (
              <div className="start-page">
                <span className="eyebrow">YOUR THINKING, IN PROGRESS</span>
                <h1>今天，想弄清什么？</h1>
                <p>
                  {activeWorkspace
                    ? `正在浏览 ${workspaceLabel(activeWorkspace, folders.root)}。`
                    : status?.vault?.scopePath
                      ? `正在浏览 ${status.vault.scopePath}，新记录保存在当前子目录内。`
                      : scope === "workbench"
                        ? `这里是你的专属学习空间，笔记保存在 Obsidian 的 ${MANAGED} 文件夹。`
                        : "正在浏览整个 Obsidian 仓库，也可以切回“我的知识库”专注记录。"}
                </p>
                <div className="start-actions">
                  <button onClick={() => startCreate()}>
                    <FilePenLine size={25} strokeWidth={1.4} />
                    <strong>写一篇知识笔记</strong>
                    <span>把理解和条件写清楚</span>
                    <ArrowUpRight size={17} />
                  </button>
                  <button onClick={() => navigate("inbox")}>
                    <InboxIcon size={25} strokeWidth={1.4} />
                    <strong>整理手边的材料</strong>
                    <span>先收集，再连接</span>
                    <ArrowUpRight size={17} />
                  </button>
                </div>
                <RecentNotes
                  notes={visible}
                  onOpen={(path) => void openNote(path)}
                />
              </div>
            ) : (
              <div className="writing-layout">
                <section className="writing-main">
                  <div className="note-meta-ribbon" aria-label="知识身份信息">
                    <span className="meta-pill">
                      {workspaceLabel(noteFolder(t.note.path), folders.root) ||
                        folders.root}
                    </span>
                    <span
                      className={`meta-pill ${t.note.status === "canonical" ? "status-canonical" : "status-working"}`}
                    >
                      {t.note.status === "canonical"
                        ? "已验证 canonical"
                        : t.note.status === "working"
                          ? "整理中 working"
                          : t.note.status}
                    </span>
                    {t.note.parentPath && (
                      <button
                        type="button"
                        className="meta-pill meta-link"
                        onClick={() => void openNote(t.note.parentPath!)}
                      >
                        ↑ 父笔记：
                        {notes.find((n) => n.path === t.note.parentPath)
                          ?.title || t.note.parentPath}
                      </button>
                    )}
                    {t.note.tags.slice(0, 4).map((tag) => (
                      <span key={tag} className="meta-pill">
                        #{tag}
                      </span>
                    ))}
                    {Boolean((t.note.metadata.kb_source as any)?.paperdesk) && (
                      <button
                        type="button"
                        className="meta-pill meta-link"
                        onClick={() => {
                          const src = t.note.metadata.kb_source as any;
                          void openResolvedExternal(
                            async () =>
                              (
                                await api(
                                  "GET",
                                  `/paperdesk/source?sourceId=${encodeURIComponent(src.id)}`,
                                )
                              ).url,
                          ).catch((e) => notify(e.message, true));
                        }}
                      >
                        纸间 PDF 第{" "}
                        {(t.note.metadata.kb_source as any).paperdesk.page} 页
                        ↗
                      </button>
                    )}
                    {Boolean((t.note.metadata.kb_source as any)?.aiAnswer) && (
                      <SourceReview
                        key={t.note.id}
                        answer
                        id={t.note.id}
                        hash={t.hash}
                        dirty={t.dirty}
                      />
                    )}
                    {Boolean((t.note.metadata.kb_source as any)?.paperdesk) && (
                      <SourceReview
                        key={t.note.id}
                        id={t.note.id}
                        hash={t.hash}
                        dirty={t.dirty}
                      />
                    )}
                  </div>
                  {t.status === "conflict" && (
                    <div className="conflict-banner">
                      <span>
                        {t.error || "文件已有新修改，自动保存已暂停。"}
                      </span>
                      <button onClick={() => setConflict(true)}>
                        核对差异
                      </button>
                    </div>
                  )}
                  {t.status === "error" && (
                    <div className="conflict-banner">
                      <span>{t.error}</span>
                      <button
                        onClick={() =>
                          void flushPath(active).catch((e) =>
                            notify(e.message, true),
                          )
                        }
                      >
                        重试保存
                      </button>
                    </div>
                  )}
                  {t.note.owner === "paperdesk" && (
                    <div className="managed-banner">
                      纸间文献笔记 · 这里只编辑正文，批注与书签在纸间维护
                    </div>
                  )}
                  <Editor
                    ref={editor}
                    key={active}
                    path={active}
                    content={t.content}
                    source={source}
                    onChange={(content) => change(active, content)}
                    onSelectionChange={setEditorSelection}
                    onImages={insertImages}
                    onLink={followLink}
                    loadLinkPreview={loadLinkPreview}
                    onCreateChild={
                      t.note.owner === "paperdesk"
                        ? undefined
                        : (anchor) => startCreateChild(active, anchor)
                    }
                  />
                  <footer className="editor-status">
                    <span>
                      {t.status === "saving" ? (
                        <LoaderCircle size={13} className="spin" />
                      ) : t.status === "saved" ? (
                        <Check size={13} />
                      ) : (
                        <span className="dirty-dot" />
                      )}
                      {
                        {
                          saved: "已保存到知识库",
                          saving: "正在保存…",
                          draft: "本机草稿",
                          conflict: "冲突待核对",
                          error: "保存未完成",
                        }[t.status]
                      }
                    </span>
                    <span>
                      {t.content.replace(/\s/g, "").length.toLocaleString()}{" "}
                      字符<span className="status-divider">·</span>Markdown
                      <span className="status-divider">·</span>
                      <button
                        onClick={() =>
                          void flushPath(active)
                            .then(() => notify("已保存"))
                            .catch((e) => notify(e.message, true))
                        }
                      >
                        {primaryModifier} S
                      </button>
                    </span>
                  </footer>
                </section>
                {splitPath && tabs.current[splitPath] && (
                  <section
                    className="split-derivation-pane"
                    aria-label="分屏对照笔记"
                  >
                    <header className="split-pane-header">
                      <div className="split-pane-title">
                        <Columns2 size={14} />
                        <strong>{tabs.current[splitPath].note.title}</strong>
                      </div>
                      <div className="split-pane-actions">
                        <button
                          type="button"
                          className="secondary"
                          style={{ padding: "3px 8px", fontSize: "11.5px" }}
                          onClick={() => {
                            const target = splitPath;
                            setSplitPath("");
                            void openNote(target);
                          }}
                        >
                          在主区打开
                        </button>
                        <button
                          type="button"
                          className="icon"
                          aria-label="关闭分屏对照"
                          onClick={() => setSplitPath("")}
                        >
                          <X size={14} />
                        </button>
                      </div>
                    </header>
                    <Editor
                      key={"split:" + splitPath}
                      path={splitPath}
                      content={tabs.current[splitPath].content}
                      source={false}
                      onChange={(content) => change(splitPath, content)}
                      onImages={insertImages}
                      onLink={followLink}
                      loadLinkPreview={loadLinkPreview}
                    />
                  </section>
                )}
                {right && !splitPath && (
                  <aside
                    className={`context-panel${contextTab === "ai" ? " ai-mode" : ""}`}
                  >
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
                          onClick={() => setContextTab(key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <div
                      className={`context-body${contextTab === "ai" ? " ai-mode" : ""}`}
                    >
                      {contextTab !== "ai" &&
                        relations?.outgoing?.some(
                          (link: any) => link.kind === "interactive",
                        ) && (
                          <section className="interactive-companion-section">
                            <h3>配套离线互动演示</h3>
                            {relations.outgoing
                              .filter(
                                (link: any) => link.kind === "interactive",
                              )
                              .map((link: any, i: number) => (
                                <button
                                  key={i}
                                  className="related-link interactive-companion-btn"
                                  onClick={() =>
                                    void followLink(link.to_ref, link.label)
                                  }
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
                              {t.note.parentPath
                                ? "推导子笔记"
                                : t.note.owner === "paperdesk"
                                  ? "文献阅读笔记"
                                  : "知识笔记"}
                            </span>
                            <span>
                              {t.note.status === "canonical"
                                ? "Canonical"
                                : t.note.status === "working"
                                  ? "持续完善"
                                  : t.note.status}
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
                                  onClick={() => {
                                    editor.current?.goTo(offset);
                                  }}
                                >
                                  {title}
                                </button>
                              ))
                            ) : (
                              <p>使用二级、三级标题自动生成目录。</p>
                            )}
                          </section>
                          {notes.some((n) => n.parentPath === t.note.path) && (
                            <section>
                              <h3>推导子笔记</h3>
                              {notes
                                .filter((n) => n.parentPath === t.note.path)
                                .map((child) => (
                                  <div
                                    key={child.path}
                                    className="note-row-wrap"
                                  >
                                    <button
                                      className="related-link"
                                      onClick={() => void openNote(child.path)}
                                    >
                                      ↳ {child.title}
                                    </button>
                                    <button
                                      type="button"
                                      className="note-split-trigger"
                                      style={{ opacity: 1 }}
                                      onClick={() =>
                                        void openSplitNote(child.path)
                                      }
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
                          {Boolean(t.note.metadata.kb_source) && (
                            <section>
                              <h3>材料来源</h3>
                              <p>
                                {(t.note.metadata.kb_source as any).paperdesk
                                  ? `${(t.note.metadata.kb_source as any).paperdesk.title} · PDF 第 ${(t.note.metadata.kb_source as any).paperdesk.page} 页`
                                  : String(
                                      (t.note.metadata.kb_source as any).kind,
                                    )}
                              </p>
                              {(t.note.metadata.kb_source as any).paperdesk && (
                                <button
                                  className="secondary"
                                  onClick={() => {
                                    const source = t.note.metadata
                                      .kb_source as any;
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
                              {(t.note.metadata.kb_source as any).kind ===
                                "pdf" &&
                                (t.note.metadata.kb_source as any)
                                  .assetPath && (
                                  <div className="pdf-source-actions">
                                    <button
                                      type="button"
                                      className="secondary"
                                      onClick={() => {
                                        const source = t.note.metadata
                                          .kb_source as any;
                                        setAttachment({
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
                                            (t.note.metadata.kb_source as any)
                                              .assetPath,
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
                              {t.note.owner !== "paperdesk" && (
                                <>
                                  <input
                                    ref={pdfCiteInput}
                                    type="file"
                                    multiple
                                    accept=".pdf,application/pdf"
                                    hidden
                                    onChange={(e) => {
                                      void importAndCitePdf([
                                        ...(e.target.files || []),
                                      ]);
                                      e.target.value = "";
                                    }}
                                  />
                                  <button
                                    type="button"
                                    className="text-button"
                                    disabled={importingPdfCite}
                                    onClick={() =>
                                      pdfCiteInput.current?.click()
                                    }
                                  >
                                    {importingPdfCite
                                      ? "导入中…"
                                      : "+ 引用 PDF"}
                                  </button>
                                </>
                              )}
                            </div>
                            {relations?.outgoing?.length ? (
                              relations.outgoing
                                .slice(0, 12)
                                .map((link: any, i: number) => (
                                  <button
                                    key={i}
                                    className="related-link"
                                    title={
                                      link.sha256
                                        ? `SHA-256: ${link.sha256}`
                                        : link.to_ref
                                    }
                                    onClick={() => {
                                      if (link.kind === "asset")
                                        setAttachment(link);
                                      else if (link.kind === "interactive")
                                        void followLink(
                                          link.to_ref,
                                          link.label,
                                        );
                                      else if (link.resolved)
                                        void openNote(link.to_ref);
                                      else {
                                        setQuery(link.to_ref);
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
                                  onClick={() => void openNote(link.from_path)}
                                >
                                  <ArrowLeft size={12} />
                                  {notes.find((n) => n.path === link.from_path)
                                    ?.title || link.from_path}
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
                          vaultId={status.vault.id}
                          note={t.note}
                          selection={editorSelection}
                          relatedNotesList={[
                            ...new Map<string, { path: string; title: string }>(
                              [
                                ...(relations?.outgoing || [])
                                  .filter(
                                    (link: any) =>
                                      link.kind === "note" && link.resolved,
                                  )
                                  .map(
                                    (
                                      link: any,
                                    ): [
                                      string,
                                      { path: string; title: string },
                                    ] => {
                                      const matched = notes.find(
                                        (n) => n.path === link.to_ref,
                                      );
                                      return [
                                        link.to_ref,
                                        {
                                          path: link.to_ref,
                                          title:
                                            matched?.title ||
                                            link.label ||
                                            link.to_ref,
                                        },
                                      ];
                                    },
                                  ),
                                ...(relations?.incoming || []).map(
                                  (
                                    link: any,
                                  ): [
                                    string,
                                    { path: string; title: string },
                                  ] => {
                                    const matched = notes.find(
                                      (n) => n.path === link.from_path,
                                    );
                                    return [
                                      link.from_path,
                                      {
                                        path: link.from_path,
                                        title: matched?.title || link.from_path,
                                      },
                                    ];
                                  },
                                ),
                              ].filter(([refPath]) => refPath !== t.note.path),
                            ).values(),
                          ]}
                          enabled={Boolean(
                            status?.capabilities?.noteChat ??
                              status?.capabilities?.codexCli ??
                              status?.capabilities?.antigravityCli,
                          )}
                          canOptimize={Boolean(
                            status?.capabilities?.noteOptimization &&
                              t.note.owner !== "paperdesk",
                          )}
                          capabilities={status?.capabilities || {}}
                          onBeforeSend={async () => {
                            const currentTab = tabs.current[active];
                            if (
                              currentTab?.dirty &&
                              currentTab.status !== "conflict"
                            ) {
                              await flushPath(active);
                            }
                          }}
                          onInsertAtCursor={(text) => {
                            editor.current?.insertAtCursor(text);
                            notify("已插入到笔记当前位置");
                          }}
                          onAppendToNote={(text) => {
                            editor.current?.append(text);
                            notify("已追加到笔记末尾");
                          }}
                          onConvertToOptimize={(instruction) => {
                            setOptimizeInstruction(instruction);
                            setOptimizing(t.note);
                          }}
                          notify={notify}
                        />
                      )}
                    </div>
                  </aside>
                )}
              </div>
            )}
          </>
        )}
        {status?.warnings?.length > 0 && (
          <div className="warning-bar" role="status">
            {status.warnings[0]}
            {status.warnings.length > 1
              ? ` · 另有 ${status.warnings.length - 1} 项`
              : ""}
          </div>
        )}
      </main>
      {toast && (
        <div
          className={`toast ${toast.error ? "error" : ""}`}
          role={toast.error ? "alert" : "status"}
        >
          {toast.error ? <span>!</span> : <Check size={16} />}
          <p>{toast.text}</p>
          {toast.undo && (
            <button
              className="secondary"
              disabled={noteActionPending || folderActionPending}
              onClick={() => void toast.undo?.()}
            >
              撤销删除
            </button>
          )}
          <button
            className="icon"
            aria-label="关闭提示"
            onClick={() => setToast(null)}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {settings && (
        <Settings
          capabilities={status?.capabilities || {}}
          onClose={() => setSettings(false)}
          refresh={refresh}
          notify={notify}
        />
      )}
      {attachment && (
        <Modal
          title={attachment.label}
          wide={Boolean(attachment.isPdf)}
          onClose={() => setAttachment(null)}
        >
          {attachment.isPdf ? (
            <>
              <iframe
                className="pdf-preview-frame"
                title={attachment.label}
                src={
                  assetUrl(attachment.assetPath) +
                  (attachment.page ? `#page=${attachment.page}` : "")
                }
              />
              <footer className="modal-footer">
                {window.workbench?.openAsset && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() =>
                      void window.workbench!.openAsset!(attachment.assetPath)
                    }
                  >
                    系统打开
                  </button>
                )}
                <button
                  type="button"
                  className="primary"
                  onClick={() => setAttachment(null)}
                >
                  关闭
                </button>
              </footer>
            </>
          ) : (
            <>
              <img
                src={assetUrl(attachment.assetPath)}
                alt={attachment.label}
                style={{ maxWidth: "100%" }}
              />
              <p style={{ overflowWrap: "anywhere" }}>
                SHA-256: {attachment.sha256}
              </p>
            </>
          )}
        </Modal>
      )}
      {creation && (
        <NewNoteDialog
          folders={folders}
          initialFolder={activeWorkspace || folders.root}
          initialTitle={creation.parent?.title}
          child={Boolean(creation.parent)}
          onCreate={addNote}
          onImport={(selectedFolder) => {
            setCreation(null);
            startImport(selectedFolder);
          }}
          onClose={() => setCreation(null)}
        />
      )}
      {importingNotesFolder !== null && (
        <ImportNoteDialog
          folders={folders}
          initialFolder={importingNotesFolder}
          onImport={importMarkdownNotes}
          onClose={() => setImportingNotesFolder(null)}
        />
      )}
      <div
        ref={folderMenu}
        popover="manual"
        className="note-context-menu"
        role="menu"
        aria-label="文件夹操作"
        onKeyDown={(event) => {
          if (event.key === "Escape" || event.key === "Tab")
            event.currentTarget.hidePopover();
          if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            const buttons = [...event.currentTarget.querySelectorAll("button")];
            if (!buttons.length) return;
            const currentIndex = buttons.indexOf(
              document.activeElement as HTMLButtonElement,
            );
            const delta = event.key === "ArrowDown" ? 1 : -1;
            const nextIndex =
              currentIndex < 0
                ? 0
                : (currentIndex + delta + buttons.length) % buttons.length;
            buttons[nextIndex]?.focus();
          }
        }}
      >
        <button
          role="menuitem"
          onClick={() => void chooseFolderAction("import")}
        >
          <FileUp size={15} /> 导入 Markdown 到此文件夹
        </button>
        <button
          role="menuitem"
          onClick={() => void chooseFolderAction("rename")}
        >
          <Pencil size={15} /> 重命名文件夹
        </button>
        <hr />
        <button
          role="menuitem"
          className="note-delete-action"
          onClick={() => void chooseFolderAction("trash")}
        >
          <Trash2 size={15} /> 删除文件夹
        </button>
      </div>
      {(folderCreating || folderRenaming) && (
        <NewFolderDialog
          key={folderRenaming}
          folders={folders}
          initialParent={activeWorkspace || folders.root}
          renaming={folderRenaming}
          onSubmit={folderRenaming ? renameFolder : addFolder}
          onClose={() => {
            setFolderCreating(false);
            setFolderRenaming("");
          }}
        />
      )}
      {folderDeleting && (
        <Modal
          title="删除文件夹"
          onClose={() => {
            if (!folderActionPending) setFolderDeleting(null);
          }}
        >
          <p>
            将「{workspaceLabel(folderDeleting.path, folders.root)}」和其中的{" "}
            {folderDeleting.files}{" "}
            个文件移到知识库回收站。子文件夹会一起移入，你可以撤销删除。
          </p>
          <footer className="modal-footer">
            <button
              className="secondary"
              disabled={folderActionPending}
              onClick={() => setFolderDeleting(null)}
            >
              取消
            </button>
            <button
              className="primary note-delete-confirm"
              disabled={folderActionPending}
              onClick={() => void trashFolder()}
            >
              {folderActionPending ? "正在移动…" : "移到回收站"}
            </button>
          </footer>
        </Modal>
      )}
      {optimizing && (
        <NoteOptimization
          note={optimizing}
          notes={scopedNotes}
          scope={effectiveScope}
          capabilities={status?.capabilities || {}}
          initialInstruction={optimizeInstruction}
          saveSelected={async (paths) => {
            await Promise.all(paths.map(flushNoteAction));
          }}
          onClose={() => {
            setOptimizing(null);
            setOptimizeInstruction("");
          }}
          onStarted={(job) => {
            setOptimizing(null);
            setOptimizeInstruction("");
            setJobs((current) => [
              job,
              ...current.filter((item) => item.id !== job.id),
            ]);
            notify("已提交笔记优化，可在「待审稿」查看进度。");
            void navigate("review");
            void refresh().catch((e) => notify(e.message, true));
          }}
        />
      )}
      {history && (
        <Modal title="历史版本" wide onClose={() => setHistory(null)}>
          {history.length ? (
            <div className="history-grid">
              <div>
                {history.map((h) => (
                  <button
                    key={h.id}
                    className={h.id === historyItem?.id ? "active" : ""}
                    onClick={() => setHistoryItem(h)}
                  >
                    {shortDate(h.savedAt)}
                    <small>
                      {h.reason === "move"
                        ? "移动前"
                        : h.reason === "paperdesk"
                          ? "纸间正文"
                          : "保存前"}
                    </small>
                  </button>
                ))}
              </div>
              <pre>{historyItem?.content}</pre>
            </div>
          ) : (
            <p className="muted">编辑并保存后，修改前的版本会出现在这里。</p>
          )}
          <footer className="modal-footer">
            <button className="secondary" onClick={() => setHistory(null)}>
              返回
            </button>
            <button
              className="primary"
              disabled={!historyItem}
              onClick={() => void restoreHistory()}
            >
              恢复选中版本
            </button>
          </footer>
        </Modal>
      )}
      {conflict && t && (
        <Modal title="核对两份内容" wide onClose={() => setConflict(false)}>
          <p className="muted">
            绿色为当前草稿新增的部分，红色为当前草稿中删去的外部内容。
          </p>
          <Diff
            before={
              t.latest?.owner === "paperdesk"
                ? t.latest.body || ""
                : t.latest?.content || ""
            }
            after={t.content}
          />
          <footer className="modal-footer">
            <button
              className="secondary"
              onClick={() => {
                if (!t.latest) return;
                const preserved = t.content;
                void api("PUT", "/draft", {
                  path: active,
                  content: preserved,
                  expectedHash: t.hash,
                }).then(() => {
                  t.hash = t.latest!.hash;
                  t.note = t.latest!;
                  t.content =
                    t.latest!.owner === "paperdesk"
                      ? t.latest!.body || ""
                      : t.latest!.content;
                  t.dirty = false;
                  t.status = "saved";
                  render();
                  setConflict(false);
                  notify("已载入外部版本；原草稿仍保留在本机。");
                });
              }}
            >
              载入外部版本
            </button>
            <button
              className="primary"
              onClick={() => {
                if (!t.latest) return;
                t.hash = t.latest.hash;
                t.note = t.latest;
                t.status = "draft";
                t.dirty = true;
                setConflict(false);
                render();
                void flushPath(active)
                  .then(() => notify("已按核对后的版本保存"))
                  .catch((e) => notify(e.message, true));
              }}
            >
              确认用当前草稿保存
            </button>
          </footer>
        </Modal>
      )}
      {manualLink && (
        <Modal
          title="复制笔记链接"
          initialFocus='input[name="note-link"]'
          onClose={() => setManualLink("")}
        >
          <label>
            笔记链接
            <input
              name="note-link"
              value={manualLink}
              readOnly
              onFocus={(event) => event.currentTarget.select()}
            />
          </label>
        </Modal>
      )}
      {deleting && (
        <Modal
          title="删除笔记"
          onClose={() => {
            if (!noteActionPending) setDeleting(null);
          }}
        >
          <p className="note-delete-description">
            将「{deleting.title}」移到知识库回收站？你可以撤销删除。
          </p>
          <p className="muted note-delete-description">{deleting.path}</p>
          <footer className="modal-footer">
            <button
              className="secondary"
              disabled={noteActionPending}
              onClick={() => setDeleting(null)}
            >
              取消
            </button>
            <button
              className="primary note-delete-confirm"
              disabled={noteActionPending}
              onClick={() => void trashNote()}
            >
              {noteActionPending ? "正在移到回收站…" : "移到回收站"}
            </button>
          </footer>
        </Modal>
      )}
      {titleEdit && (
        <Modal
          title="修改笔记标题"
          initialFocus='input[name="note-title"]'
          onClose={() => {
            if (!noteActionPending) setTitleEdit(null);
          }}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void saveTitle();
            }}
          >
            <label>
              新标题
              <input
                name="note-title"
                value={titleEdit.value}
                maxLength={200}
                required
                readOnly={noteActionPending}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) =>
                  setTitleEdit({ ...titleEdit, value: e.target.value })
                }
              />
            </label>
            <footer className="modal-footer">
              <button
                type="button"
                className="secondary"
                disabled={noteActionPending}
                onClick={() => setTitleEdit(null)}
              >
                取消
              </button>
              <button
                type="submit"
                className="primary"
                disabled={
                  noteActionPending ||
                  !titleEdit.value.trim() ||
                  titleEdit.value.trim() === titleEdit.note.title
                }
              >
                {noteActionPending ? "正在保存…" : "保存标题"}
              </button>
            </footer>
          </form>
        </Modal>
      )}
      {moving && (
        <Modal
          title="重命名或移动笔记"
          wide
          onClose={() => {
            if (!noteActionPending) setMoving(null);
          }}
        >
          {status?.vault?.scopePath && (
            <p className="muted">
              当前只更新所选子文件夹内的链接。如需同时更新其他目录的引用，请先打开整个知识库。
            </p>
          )}
          <label>
            目标文件夹
            <select
              value={
                [folders.root, ...folders.folders].includes(
                  noteFolder(movePath),
                )
                  ? noteFolder(movePath)
                  : ""
              }
              disabled={noteActionPending}
              onChange={(event) => {
                if (!event.target.value) return;
                setMovePath(
                  event.target.value +
                    "/" +
                    movePath.slice(movePath.lastIndexOf("/") + 1),
                );
                setMovePreview(null);
              }}
            >
              <option value="" disabled>
                选择工作台文件夹
              </option>
              <FolderOptions {...folders} />
            </select>
          </label>
          <label>
            知识库内的新位置
            <input
              value={movePath}
              readOnly={noteActionPending}
              onChange={(e) => {
                setMovePath(e.target.value);
                setMovePreview(null);
              }}
            />
          </label>
          {movePreview && (
            <div className="move-preview">
              <p>
                将更新以下 {movePreview.changes.length} 篇笔记中的可解析链接：
              </p>
              {movePreview.changes.map((c) => (
                <details key={c.path}>
                  <summary>{c.path}</summary>
                  <Diff before={c.before} after={c.after} />
                </details>
              ))}
            </div>
          )}
          <footer className="modal-footer">
            <button
              className="secondary"
              disabled={noteActionPending}
              onClick={() => setMoving(null)}
            >
              返回
            </button>
            <button
              className="primary"
              disabled={
                noteActionPending ||
                !movePath.trim() ||
                movePath === moving.path
              }
              onClick={() => void move(Boolean(movePreview))}
            >
              {movePreview ? "确认移动并更新链接" : "预览链接更新"}
            </button>
          </footer>
        </Modal>
      )}
      <CommandPalette
        open={paletteOpen}
        notes={workspaceNotes}
        theme={normalizeTheme(status?.theme)}
        onClose={() => setPaletteOpen(false)}
        onOpenNote={(path) => void openNote(path)}
        onOpenSplit={(path) => void openSplitNote(path)}
        onToggleTheme={toggleQuickTheme}
        onNewNote={startCreate}
        onImportNote={() => startImport()}
        onNewFolder={() => setFolderCreating(true)}
        onNavigate={(next) => void navigate(next)}
        onRefresh={() =>
          void api("POST", "/refresh")
            .then(() => refreshLists(true))
            .then(() => notify("已重新读取知识库"))
            .catch((e) => notify(e.message, true))
        }
      />
    </div>
  );
}
