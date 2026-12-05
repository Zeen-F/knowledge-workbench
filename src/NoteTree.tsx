import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  FileText,
  Folder,
  Link2,
  MoveRight,
  Pencil,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { NoteSummary } from "../shared/contracts";
import { noteFolder, noteTreePath } from "../shared/note-folders";
import { childNoteHierarchy } from "./note-navigation";

type Branch = {
  notes: NoteSummary[];
  children: Map<string, Branch>;
  count: number;
};
type TreeProps = {
  notes: NoteSummary[];
  basePath?: string;
  active: string;
  dirty: (path: string) => boolean;
  onOpen: (path: string) => void;
  onOpenSplit?: (path: string) => void;
};
type MenuOpener = (
  button: HTMLButtonElement,
  note: NoteSummary,
  x: number,
  y: number,
) => void;
type NoteItemsProps = Omit<TreeProps, "notes" | "basePath"> & {
  openMenu?: MenuOpener;
  childrenByParent: Map<string, NoteSummary[]>;
  activeTrail: Set<string>;
  compact: boolean;
};
type BranchProps = NoteItemsProps & {
  activeRoot: string;
  onFolderMenu?: (path: string, x: number, y: number) => boolean;
};
const noFolders: string[] = [];
type NoteAction = "title" | "move" | "copy-link" | "optimize" | "delete";
const PAGE_SIZE = 100;

function NoteTreeItem({
  note,
  ...props
}: NoteItemsProps & { note: NoteSummary }) {
  const {
    active,
    activeTrail,
    childrenByParent,
    compact,
    dirty,
    onOpen,
    onOpenSplit,
    openMenu,
  } = props;
  const [choice, setChoice] = useState<{ active: string; open: boolean }>();
  const groupId = useId();
  const children = childrenByParent.get(note.path);
  const open =
    choice?.active === active
      ? choice.open
      : !compact || activeTrail.has(note.path);
  const button = (
    <div className="note-row-wrap">
      <button
        className={"note-row" + (active === note.path ? " active" : "")}
        title={note.path}
        aria-haspopup={openMenu ? "menu" : undefined}
        onClick={() => onOpen(note.path)}
        onContextMenu={
          openMenu &&
          ((event) => {
            event.preventDefault();
            openMenu(event.currentTarget, note, event.clientX, event.clientY);
          })
        }
        onKeyDown={
          openMenu &&
          ((event) => {
            if (
              event.key !== "ContextMenu" &&
              !(event.shiftKey && event.key === "F10")
            )
              return;
            event.preventDefault();
            const bounds = event.currentTarget.getBoundingClientRect();
            openMenu(event.currentTarget, note, bounds.left, bounds.bottom);
          })
        }
      >
        <FileText size={14} />
        <div>
          <span>{note.title}</span>
        </div>
        {dirty(note.path) && <b className="dirty-dot" />}
      </button>
      {onOpenSplit && note.path !== active && (
        <button
          type="button"
          className="note-split-trigger"
          aria-label={`分屏对照 ${note.title}`}
          title="在右侧分屏对照打开"
          onClick={(event) => {
            event.stopPropagation();
            onOpenSplit(note.path);
          }}
        >
          分屏
        </button>
      )}
    </div>
  );
  if (!children?.length) return button;
  return (
    <div className="note-family">
      <div className="note-family-heading">
        <button
          type="button"
          className="note-family-toggle"
          aria-label={
            (open ? "折叠" : "展开") + "「" + note.title + "」的子笔记"
          }
          aria-controls={open ? groupId : undefined}
          aria-expanded={open}
          onClick={() => setChoice({ active, open: !open })}
        >
          <ChevronRight size={13} />
        </button>
        {button}
        <small
          className="note-family-count"
          aria-label={children.length + " 篇子笔记"}
        >
          {children.length}
        </small>
      </div>
      {open && (
        <div
          className="note-family-children"
          role="group"
          id={groupId}
          aria-label={note.title + "的子笔记"}
        >
          <NoteItems {...props} notes={children} />
        </div>
      )}
    </div>
  );
}

function NoteItems({
  notes,
  ...props
}: NoteItemsProps & { notes: NoteSummary[] }) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const visible = notes.slice(0, limit);
  const selected = notes.find((note) => props.activeTrail.has(note.path));
  if (selected && !visible.includes(selected)) visible.push(selected);
  return (
    <>
      {visible.map((note) => (
        <NoteTreeItem key={note.path} note={note} {...props} />
      ))}
      {notes.length > limit && (
        <button
          className="note-row note-more"
          onClick={() => setLimit((value) => value + PAGE_SIZE)}
        >
          再显示 {Math.min(PAGE_SIZE, notes.length - limit)} 篇（共{" "}
          {notes.length} 篇）
        </button>
      )}
    </>
  );
}

function BranchNotes({
  branch,
  prefix,
  activeRoot,
  ...props
}: BranchProps & {
  branch: Branch;
  prefix: string;
}) {
  return (
    <>
      <NoteItems {...props} notes={branch.notes} />
      {[...branch.children]
        .sort(([a], [b]) => a.localeCompare(b, "zh"))
        .map(([name, child]) => (
          <TreeFolder
            {...props}
            key={name}
            name={name}
            branch={child}
            activeRoot={activeRoot}
            prefix={prefix + name + "/"}
          />
        ))}
    </>
  );
}
function TreeFolder(
  props: BranchProps & {
    name: string;
    branch: Branch;
    prefix: string;
  },
) {
  const [choice, setChoice] = useState<{ active: string; open: boolean }>();
  // A newly opened note remains reachable even if its folder was collapsed.
  const open =
    choice?.active === props.active
      ? choice.open
      : !props.compact || props.activeRoot.startsWith(props.prefix);
  return (
    <details open={open} className="note-folder">
      <summary
        onClick={(event) => {
          event.preventDefault();
          setChoice({ active: props.active, open: !open });
        }}
        onContextMenu={(event) => {
          if (
            props.onFolderMenu?.(
              props.prefix.slice(0, -1),
              event.clientX,
              event.clientY,
            )
          )
            event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (
            event.key !== "ContextMenu" &&
            !(event.shiftKey && event.key === "F10")
          )
            return;
          const box = event.currentTarget.getBoundingClientRect();
          if (
            props.onFolderMenu?.(
              props.prefix.slice(0, -1),
              box.left,
              box.bottom,
            )
          )
            event.preventDefault();
        }}
      >
        <Folder size={14} />
        <span>{props.name}</span>
        <small>{props.branch.count}</small>
      </summary>
      {open && (
        <div>
          <BranchNotes {...props} />
        </div>
      )}
    </details>
  );
}
export function NoteTree({
  notes,
  basePath = "",
  managedRoot = "",
  folders = noFolders,
  onAction,
  onFolderMenu,
  canOptimize = false,
  ...props
}: TreeProps & {
  managedRoot?: string;
  folders?: string[];
  onAction?: (action: NoteAction, note: NoteSummary) => void;
  onFolderMenu?: BranchProps["onFolderMenu"];
  canOptimize?: boolean;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const target = useRef<{
    button: HTMLButtonElement;
    path: string;
    top: number;
    left: number;
  }>(null);
  useEffect(() => {
    const dismiss = (event: Event) => {
      const popover = menu.current;
      if (
        popover?.matches(":popover-open") &&
        !event.composedPath().includes(popover)
      )
        popover.hidePopover();
    };
    const dismissOnScroll = () => {
      if (!target.current || !menu.current?.matches(":popover-open")) return;
      const { button, top, left } = target.current;
      const bounds = button.getBoundingClientRect();
      if (!button.isConnected || bounds.top !== top || bounds.left !== left)
        menu.current.hidePopover();
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("scroll", dismissOnScroll, true);
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("scroll", dismissOnScroll, true);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
    };
  }, []);
  function closeMenu() {
    menu.current?.hidePopover();
    target.current?.button.focus({ preventScroll: true });
  }
  const openMenu: MenuOpener = (button, note, x, y) => {
    const item = menu.current!;
    if (item.matches(":popover-open")) item.hidePopover();
    const { top, left } = button.getBoundingClientRect();
    target.current = { button, path: note.path, top, left };
    for (const control of item.querySelectorAll<HTMLElement>(
      "[data-note-edit]",
    ))
      control.hidden = note.owner === "paperdesk";
    button.focus({ preventScroll: true });
    item.showPopover();
    item.style.left = `${Math.max(6, Math.min(x, window.innerWidth - item.offsetWidth - 6))}px`;
    item.style.top = `${Math.max(6, Math.min(y, window.innerHeight - item.offsetHeight - 6))}px`;
    item
      .querySelector<HTMLButtonElement>("button:not([hidden])")
      ?.focus({ preventScroll: true });
  };
  function choose(action: NoteAction) {
    closeMenu();
    const note = notes.find((note) => note.path === target.current?.path);
    if (note && (action === "copy-link" || note.owner !== "paperdesk"))
      onAction?.(action, note);
  }
  const base = basePath ? basePath.replace(/\/$/, "") + "/" : "";
  const hierarchy = useMemo(() => childNoteHierarchy(notes), [notes]);
  const { activeRoot, activeTrail } = useMemo(() => {
    const activeTrail = new Set<string>();
    let activeRoot = props.active;
    for (
      let current = props.active;
      current;
      current = hierarchy.parents.get(current) || ""
    ) {
      activeRoot = current;
      activeTrail.add(current);
    }
    return { activeRoot: noteTreePath(activeRoot, managedRoot), activeTrail };
  }, [hierarchy, props.active, managedRoot]);
  const root = useMemo(() => {
    const root: Branch = { notes: [], children: new Map(), count: 0 };
    function branchAt(directory: string, counted = false) {
      let branch = root;
      if (counted) branch.count++;
      const relative = base
        ? (directory + "/").startsWith(base)
          ? directory.slice(base.length)
          : ""
        : directory;
      for (const folder of relative.split("/").filter(Boolean)) {
        let next = branch.children.get(folder);
        if (!next) {
          next = { notes: [], children: new Map(), count: 0 };
          branch.children.set(folder, next);
        }
        branch = next;
        if (counted) branch.count++;
      }
      return branch;
    }
    for (const folder of folders) branchAt(folder);
    for (const note of notes) {
      if (hierarchy.parents.has(note.path)) continue;
      branchAt(
        noteFolder(noteTreePath(note.path, managedRoot)),
        true,
      ).notes.push(note);
    }
    return root;
  }, [hierarchy, notes, base, managedRoot, folders]);
  return (
    <>
      <BranchNotes
        branch={root}
        prefix={base}
        childrenByParent={hierarchy.children}
        activeRoot={activeRoot}
        activeTrail={activeTrail}
        compact={notes.length > 300}
        openMenu={onAction ? openMenu : undefined}
        onFolderMenu={onFolderMenu}
        {...props}
      />
      {onAction && (
        <div
          ref={menu}
          popover="manual"
          className="note-context-menu"
          role="menu"
          aria-label="笔记操作"
          onKeyDown={(event) => {
            if (event.key === "Escape" || event.key === "Tab") closeMenu();
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key))
              return;
            event.preventDefault();
            const items = [
              ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
                "button:not([hidden])",
              ),
            ];
            const current = items.findIndex(
              (item) => item === document.activeElement,
            );
            const offset = event.key === "ArrowUp" ? -1 : 1;
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? items.length - 1
                  : (current + offset + items.length) % items.length;
            items[next]?.focus();
          }}
        >
          <button
            role="menuitem"
            tabIndex={-1}
            data-note-edit
            onClick={() => choose("title")}
          >
            <Pencil size={15} /> 修改标题
          </button>
          <button
            role="menuitem"
            tabIndex={-1}
            data-note-edit
            onClick={() => choose("move")}
          >
            <MoveRight size={15} /> 重命名或移动笔记
          </button>
          <button
            role="menuitem"
            tabIndex={-1}
            onClick={() => choose("copy-link")}
          >
            <Link2 size={15} /> 复制笔记链接
          </button>
          {canOptimize && (
            <button
              role="menuitem"
              tabIndex={-1}
              data-note-edit
              onClick={() => choose("optimize")}
            >
              <Sparkles size={15} /> 交给 Codex 优化
            </button>
          )}
          <hr data-note-edit />
          <button
            role="menuitem"
            tabIndex={-1}
            className="note-delete-action"
            data-note-edit
            onClick={() => choose("delete")}
          >
            <Trash2 size={15} /> 删除笔记
          </button>
        </div>
      )}
    </>
  );
}
