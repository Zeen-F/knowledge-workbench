import { useRef, useState } from "react";
import { FileUp, X } from "lucide-react";
import type { NoteFolders } from "../shared/note-folders";
import { FolderOptions } from "./FolderOptions";
import { Modal } from "./Panels";

export type ImportNoteItem = {
  filename: string;
  content: string;
  title?: string;
  folder?: string;
};

const MAX_MARKDOWN_BYTES = 8 * 1024 * 1024;
const SUPPORTED_EXT_RE = /\.(md|markdown|txt)$/i;

function formatBytes(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function ImportNoteDialog({
  folders,
  initialFolder,
  onImport,
  onClose,
}: {
  folders: NoteFolders;
  initialFolder: string;
  onImport: (items: ImportNoteItem[], targetFolder: string) => Promise<void>;
  onClose: () => void;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [folder, setFolder] = useState(initialFolder);
  const [title, setTitle] = useState("");
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);

  function addFiles(incoming: FileList | File[] | null) {
    if (!incoming?.length) return;
    const list = [...incoming];
    const invalid: string[] = [];
    const oversized: string[] = [];
    const valid: File[] = [];
    for (const file of list) {
      if (!SUPPORTED_EXT_RE.test(file.name)) invalid.push(file.name);
      else if (file.size > MAX_MARKDOWN_BYTES) oversized.push(file.name);
      else valid.push(file);
    }
    if (oversized.length) {
      setError(`以下文件超过 8 MB 上限，请拆分后导入：${oversized.join("、")}`);
    } else if (invalid.length) {
      setError(
        `仅支持 .md / .markdown / .txt 文件，已忽略：${invalid.join("、")}`,
      );
    } else {
      setError("");
    }
    if (!valid.length) return;
    setFiles((prev) => {
      const seen = new Set(
        prev.map((f) => `${f.name}:${f.size}:${f.lastModified}`),
      );
      const next = [...prev];
      for (const file of valid) {
        const key = `${file.name}:${file.size}:${file.lastModified}`;
        if (!seen.has(key)) {
          seen.add(key);
          next.push(file);
        }
      }
      return next;
    });
  }

  async function submit() {
    if (busy || !files.length) return;
    setBusy(true);
    setError("");
    try {
      const items: ImportNoteItem[] = [];
      for (const file of files) {
        const content = await file.text();
        if (new TextEncoder().encode(content).byteLength > MAX_MARKDOWN_BYTES) {
          throw new Error(`「${file.name}」超过 8 MB 上限，请拆分后导入`);
        }
        items.push({
          filename: file.name,
          content,
          ...(files.length === 1 && title.trim()
            ? { title: title.trim() }
            : {}),
          folder,
        });
      }
      await onImport(items, folder);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="导入 Markdown 文件"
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
        <input
          ref={fileInput}
          type="file"
          aria-label="选择 Markdown 文件"
          accept=".md,.markdown,.txt,text/markdown,text/plain"
          multiple
          hidden
          disabled={busy}
          onChange={(event) => {
            addFiles(event.currentTarget.files);
            event.currentTarget.value = "";
          }}
        />
        <div
          role="button"
          tabIndex={0}
          className={`import-note-dropzone${dragging ? " dragging" : ""}`}
          onClick={() => {
            if (!busy) fileInput.current?.click();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              if (!busy) fileInput.current?.click();
            }
          }}
          onDragOver={(event) => {
            event.preventDefault();
            if (!busy) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            if (!busy) addFiles(event.dataTransfer.files);
          }}
        >
          <FileUp size={20} />
          <p>选择本地 Markdown 文件，或拖拽 .md 文件到此处</p>
          <small>
            支持 .md / .markdown / .txt，自动识别标题与正文（上限 8 MB）
          </small>
        </div>
        {files.length > 0 && (
          <div className="import-note-files" aria-label="已选文件">
            {files.map((file, index) => (
              <div
                key={`${file.name}:${file.size}:${file.lastModified}`}
                className="import-note-file-row"
              >
                <span>{file.name}</span>
                <small>{formatBytes(file.size)}</small>
                <button
                  type="button"
                  className="icon small"
                  aria-label={`移除 ${file.name}`}
                  disabled={busy}
                  onClick={() =>
                    setFiles((prev) => prev.filter((_, i) => i !== index))
                  }
                >
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
        <label>
          导入到文件夹
          <select
            aria-label="导入目标文件夹"
            value={folder}
            disabled={busy}
            onChange={(event) => setFolder(event.target.value)}
          >
            <FolderOptions {...folders} />
          </select>
        </label>
        {files.length === 1 && (
          <label>
            笔记标题（留空自动识别）
            <input
              name="import-note-title"
              aria-label="导入笔记标题"
              value={title}
              maxLength={200}
              readOnly={busy}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="留空自动使用文内一级标题或文件名"
            />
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
            disabled={busy || !files.length}
          >
            {busy ? "正在导入…" : "导入并打开"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
