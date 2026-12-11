import { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import type { NoteSummary } from "../shared/contracts";
import { primaryModifier } from "./platform";

type PaletteItem = {
  id: string;
  kind: "note" | "command";
  title: string;
  detail: string;
  canSplit?: boolean;
  run: (split: boolean) => void;
};

export function CommandPalette({
  open,
  notes,
  theme,
  onClose,
  onOpenNote,
  onOpenSplit,
  onToggleTheme,
  onNewNote,
  onImportNote,
  onNewFolder,
  onNavigate,
  onRefresh,
}: {
  open: boolean;
  notes: NoteSummary[];
  theme: "paper" | "ink";
  onClose: () => void;
  onOpenNote: (path: string) => void;
  onOpenSplit: (path: string) => void;
  onToggleTheme: () => void;
  onNewNote: () => void;
  onImportNote?: () => void;
  onNewFolder: () => void;
  onNavigate: (view: "all" | "inbox" | "review") => void;
  onRefresh: () => void;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelected(0);
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const needle = query.trim().toLocaleLowerCase();
    const commands: PaletteItem[] = [
      {
        id: "cmd:theme",
        kind: "command",
        title:
          theme === "ink"
            ? "切换为日间主题「素纸 Paper」"
            : "切换为夜间主题「墨夜 Ink」",
        detail: "命令 · 界面外观",
        run: () => onToggleTheme(),
      },
      {
        id: "cmd:new-note",
        kind: "command",
        title: "新建知识点笔记",
        detail: `命令 · ${primaryModifier} N`,
        run: () => onNewNote(),
      },
      ...(onImportNote
        ? [
            {
              id: "cmd:import-note",
              kind: "command" as const,
              title: "导入本地 Markdown 文件",
              detail: "命令 · 导入到专题文件夹",
              run: () => onImportNote(),
            },
          ]
        : []),
      {
        id: "cmd:new-folder",
        kind: "command",
        title: "新建专题文件夹",
        detail: "命令 · 工作区管理",
        run: () => onNewFolder(),
      },
      {
        id: "cmd:inbox",
        kind: "command",
        title: "打开收集箱",
        detail: "命令 · 材料收集与 AI 整理",
        run: () => onNavigate("inbox"),
      },
      {
        id: "cmd:review",
        kind: "command",
        title: "打开待审稿",
        detail: "命令 · 审稿与 AI 追问",
        run: () => onNavigate("review"),
      },
      {
        id: "cmd:refresh",
        kind: "command",
        title: "刷新知识库索引",
        detail: "命令 · 重新扫描 Markdown 与同目录互动演示",
        run: () => onRefresh(),
      },
    ];
    const noteItems: PaletteItem[] = notes.map((note) => ({
      id: "note:" + note.path,
      kind: "note",
      title: (note.parentPath ? "↳ " : "") + note.title,
      detail:
        (note.parentPath ? "子笔记 · " : "") +
        note.path +
        (note.tags.length
          ? " · " + note.tags.map((t) => "#" + t).join(" ")
          : ""),
      canSplit: true,
      run: (split) => (split ? onOpenSplit(note.path) : onOpenNote(note.path)),
    }));
    const all = [...noteItems, ...commands];
    if (!needle) return all.slice(0, 18);
    return all
      .filter((item) =>
        `${item.title}\n${item.detail}`.toLocaleLowerCase().includes(needle),
      )
      .slice(0, 24);
  }, [
    notes,
    query,
    theme,
    onNavigate,
    onNewFolder,
    onNewNote,
    onOpenNote,
    onOpenSplit,
    onRefresh,
    onToggleTheme,
  ]);

  useEffect(() => {
    setSelected((prev) =>
      items.length ? Math.min(prev, items.length - 1) : 0,
    );
  }, [items.length]);

  if (!open) return null;

  function trigger(item: PaletteItem | undefined, split: boolean) {
    if (!item) return;
    onClose();
    item.run(split);
  }

  return (
    <div
      className="command-palette-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="全局知识检索与命令"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        } else if (event.key === "ArrowDown") {
          event.preventDefault();
          setSelected((prev) => (items.length ? (prev + 1) % items.length : 0));
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          setSelected((prev) =>
            items.length ? (prev - 1 + items.length) % items.length : 0,
          );
        } else if (event.key === "Enter") {
          event.preventDefault();
          trigger(items[selected], event.metaKey || event.ctrlKey);
        }
      }}
    >
      <div className="command-palette-box">
        <div className="command-palette-input">
          <Search size={16} />
          <input
            ref={inputRef}
            aria-label="快速搜索笔记或命令"
            placeholder="搜索知识点、子笔记、标签，或输入命令…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(0);
            }}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="command-palette-list" role="listbox">
          {items.map((item, index) => (
            <div
              key={item.id}
              role="option"
              aria-selected={index === selected}
              className="command-palette-row"
              onMouseEnter={() => setSelected(index)}
              onClick={() => trigger(item, false)}
            >
              <div className="command-palette-row-main">
                <strong>{item.title}</strong>
                <small>{item.detail}</small>
              </div>
              {item.canSplit && (
                <button
                  type="button"
                  className="secondary"
                  style={{ padding: "3px 8px", fontSize: "11.5px" }}
                  onClick={(event) => {
                    event.stopPropagation();
                    trigger(item, true);
                  }}
                >
                  分屏对照
                </button>
              )}
            </div>
          ))}
          {!items.length && (
            <p
              className="muted"
              style={{ padding: "16px", textAlign: "center" }}
            >
              没有匹配的知识点或命令
            </p>
          )}
        </div>
        <div className="command-palette-footer">
          <span>
            <kbd>Enter</kbd> 当前页打开 · <kbd>{primaryModifier} Enter</kbd>{" "}
            右侧分屏对照
          </span>
          <span>{notes.length} 篇正式笔记</span>
        </div>
      </div>
    </div>
  );
}
