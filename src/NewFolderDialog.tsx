import { useState } from "react";
import { workspaceLabel, type NoteFolders } from "../shared/note-folders";
import { FolderOptions } from "./FolderOptions";
import { Modal } from "./Panels";

export function NewFolderDialog({
  folders,
  initialParent,
  renaming,
  onSubmit,
  onClose,
}: {
  folders: NoteFolders;
  initialParent: string;
  renaming?: string;
  onSubmit: (name: string, parent: string) => Promise<void>;
  onClose: () => void;
}) {
  const original = renaming?.split("/").at(-1) ?? "";
  const [name, setName] = useState(original);
  const [parent, setParent] = useState(initialParent);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  return (
    <Modal
      title={renaming ? "重命名文件夹" : "新建文件夹"}
      initialFocus='input[name="folder-name"]'
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || !name.trim() || name.trim() === original) return;
          setBusy(true);
          setError("");
          try {
            await onSubmit(name.trim(), parent);
          } catch (e) {
            setError((e as Error).message);
            setBusy(false);
          }
        }}
      >
        {renaming && (
          <p className="muted">{workspaceLabel(renaming, folders.root)}</p>
        )}
        <label>
          文件夹名称
          <input
            name="folder-name"
            value={name}
            maxLength={60}
            readOnly={busy}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        {!renaming && (
          <label>
            上级文件夹
            <select
              value={parent}
              disabled={busy}
              onChange={(event) => setParent(event.target.value)}
            >
              <FolderOptions {...folders} />
            </select>
          </label>
        )}
        {error && (
          <p role="alert" className="note-create-error">
            {error}
          </p>
        )}
        <footer className="modal-footer">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="submit"
            className="primary"
            disabled={busy || !name.trim() || name.trim() === original}
          >
            {renaming
              ? busy
                ? "正在改名…"
                : "保存名称"
              : busy
                ? "正在创建…"
                : "创建并打开"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
