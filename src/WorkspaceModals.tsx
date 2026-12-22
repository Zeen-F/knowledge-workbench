import type { FolderTrashPreview, NoteSummary } from "../shared/contracts";
import {
  noteFolder,
  workspaceLabel,
  type NoteFolders,
} from "../shared/note-folders";
import { shortDate } from "./client";
import { FolderOptions } from "./FolderOptions";
import { assetUrl } from "./markdown";
import { Diff, Modal } from "./PanelPrimitives";

export type MovePreviewData = {
  changes: { path: string; before: string; after: string }[];
  hash: string;
};

export function AttachmentPreviewModal({
  attachment,
  onClose,
}: {
  attachment: any;
  onClose: () => void;
}) {
  return (
    <Modal
      title={attachment.label}
      wide={Boolean(attachment.isPdf)}
      onClose={onClose}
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
            <button type="button" className="primary" onClick={onClose}>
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
  );
}

export function FolderDeleteModal({
  folderDeleting,
  foldersRoot,
  pending,
  onCancel,
  onConfirm,
}: {
  folderDeleting: FolderTrashPreview;
  foldersRoot: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      title="删除文件夹"
      onClose={() => {
        if (!pending) onCancel();
      }}
    >
      <p>
        将「{workspaceLabel(folderDeleting.path, foldersRoot)}」和其中的{" "}
        {folderDeleting.files}{" "}
        个文件移到知识库回收站。子文件夹会一起移入，你可以撤销删除。
      </p>
      <footer className="modal-footer">
        <button className="secondary" disabled={pending} onClick={onCancel}>
          取消
        </button>
        <button
          className="primary note-delete-confirm"
          disabled={pending}
          onClick={onConfirm}
        >
          {pending ? "正在移动…" : "移到回收站"}
        </button>
      </footer>
    </Modal>
  );
}

export function NoteHistoryModal({
  history,
  historyItem,
  onSelect,
  onClose,
  onRestore,
}: {
  history: any[];
  historyItem: any;
  onSelect: (item: any) => void;
  onClose: () => void;
  onRestore: () => void;
}) {
  return (
    <Modal title="历史版本" wide onClose={onClose}>
      {history.length ? (
        <div className="history-grid">
          <div>
            {history.map((h) => (
              <button
                key={h.id}
                className={h.id === historyItem?.id ? "active" : ""}
                onClick={() => onSelect(h)}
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
        <button className="secondary" onClick={onClose}>
          返回
        </button>
        <button className="primary" disabled={!historyItem} onClick={onRestore}>
          恢复选中版本
        </button>
      </footer>
    </Modal>
  );
}

export function ManualLinkModal({
  manualLink,
  onClose,
}: {
  manualLink: string;
  onClose: () => void;
}) {
  return (
    <Modal
      title="复制笔记链接"
      initialFocus='input[name="note-link"]'
      onClose={onClose}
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
  );
}

export function NoteDeleteModal({
  deleting,
  pending,
  onCancel,
  onConfirm,
}: {
  deleting: NoteSummary;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      title="删除笔记"
      onClose={() => {
        if (!pending) onCancel();
      }}
    >
      <p className="note-delete-description">
        将「{deleting.title}」移到知识库回收站？你可以撤销删除。
      </p>
      <p className="muted note-delete-description">{deleting.path}</p>
      <footer className="modal-footer">
        <button className="secondary" disabled={pending} onClick={onCancel}>
          取消
        </button>
        <button
          className="primary note-delete-confirm"
          disabled={pending}
          onClick={onConfirm}
        >
          {pending ? "正在移到回收站…" : "移到回收站"}
        </button>
      </footer>
    </Modal>
  );
}

export function TitleEditModal({
  titleEdit,
  pending,
  onChange,
  onCancel,
  onSubmit,
}: {
  titleEdit: { note: NoteSummary; value: string };
  pending: boolean;
  onChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  return (
    <Modal
      title="修改笔记标题"
      initialFocus='input[name="note-title"]'
      onClose={() => {
        if (!pending) onCancel();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <label>
          新标题
          <input
            name="note-title"
            value={titleEdit.value}
            maxLength={200}
            required
            readOnly={pending}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => onChange(e.target.value)}
          />
        </label>
        <footer className="modal-footer">
          <button
            type="button"
            className="secondary"
            disabled={pending}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="submit"
            className="primary"
            disabled={
              pending ||
              !titleEdit.value.trim() ||
              titleEdit.value.trim() === titleEdit.note.title
            }
          >
            {pending ? "正在保存…" : "保存标题"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

export function NoteMoveModal({
  moving,
  movePath,
  movePreview,
  folders,
  scopedVault,
  pending,
  onChangePath,
  onCancel,
  onSubmit,
}: {
  moving: NoteSummary;
  movePath: string;
  movePreview: MovePreviewData | null;
  folders: NoteFolders;
  scopedVault: boolean;
  pending: boolean;
  onChangePath: (nextPath: string) => void;
  onCancel: () => void;
  onSubmit: (apply: boolean) => void;
}) {
  return (
    <Modal
      title="重命名或移动笔记"
      wide
      onClose={() => {
        if (!pending) onCancel();
      }}
    >
      {scopedVault && (
        <p className="muted">
          当前只更新所选子文件夹内的链接。如需同时更新其他目录的引用，请先打开整个知识库。
        </p>
      )}
      <label>
        目标文件夹
        <select
          value={
            [folders.root, ...folders.folders].includes(noteFolder(movePath))
              ? noteFolder(movePath)
              : ""
          }
          disabled={pending}
          onChange={(event) => {
            if (!event.target.value) return;
            onChangePath(
              event.target.value +
                "/" +
                movePath.slice(movePath.lastIndexOf("/") + 1),
            );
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
          readOnly={pending}
          onChange={(e) => onChangePath(e.target.value)}
        />
      </label>
      {movePreview && (
        <div className="move-preview">
          <p>将更新以下 {movePreview.changes.length} 篇笔记中的可解析链接：</p>
          {movePreview.changes.map((c) => (
            <details key={c.path}>
              <summary>{c.path}</summary>
              <Diff before={c.before} after={c.after} />
            </details>
          ))}
        </div>
      )}
      <footer className="modal-footer">
        <button className="secondary" disabled={pending} onClick={onCancel}>
          返回
        </button>
        <button
          className="primary"
          disabled={pending || !movePath.trim() || movePath === moving.path}
          onClick={() => onSubmit(Boolean(movePreview))}
        >
          {movePreview ? "确认移动并更新链接" : "预览链接更新"}
        </button>
      </footer>
    </Modal>
  );
}
