import { useState } from "react";
import type { NoteFolders } from "../shared/note-folders";
import { FolderOptions } from "./FolderOptions";
import { Modal } from "./Panels";

export type NewNoteInput = { title: string; folder?: string };

export function NewNoteDialog({
  folders,
  initialFolder,
  initialTitle = "",
  child = false,
  onCreate,
  onImport,
  onClose,
}: {
  folders: NoteFolders;
  initialFolder: string;
  initialTitle?: string;
  child?: boolean;
  onCreate: (note: NewNoteInput) => Promise<void>;
  onImport?: (folder: string) => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(initialTitle);
  const [folder, setFolder] = useState(initialFolder);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onCreate({
        title: title.trim() || "未命名笔记",
        ...(child ? {} : { folder }),
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={child ? "新建子笔记" : "写一篇新笔记"}
      initialFocus='input[name="new-note-title"]'
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label>
          标题
          <input
            name="new-note-title"
            aria-label="新笔记标题"
            value={title}
            maxLength={200}
            readOnly={busy}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="给这篇笔记起个名字"
          />
        </label>
        {!child && (
          <label>
            保存到
            <select
              value={folder}
              disabled={busy}
              onChange={(event) => setFolder(event.target.value)}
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
          {!child && onImport && (
            <button
              type="button"
              className="secondary"
              style={{ marginRight: "auto" }}
              disabled={busy}
              onClick={() => onImport(folder)}
            >
              导入本地 .md…
            </button>
          )}
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "正在创建…" : child ? "创建并打开" : "开始写作"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
