import { useState } from "react";
import {
  editableContent,
  type EditorTab,
  type NoteEditors,
} from "./note-editors";
import { Diff, Modal } from "./Panels";

export function NoteConflictDialog({
  tab,
  editors,
  onClose,
  notify,
}: {
  tab: EditorTab;
  editors: NoteEditors;
  onClose: () => void;
  notify: (text: string, error?: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  async function resolve(choice: "external" | "draft") {
    if (busy) return;
    setBusy(true);
    try {
      await editors.resolve(tab, choice);
      notify(
        choice === "external"
          ? "已载入外部版本，原草稿仍保留在本机。"
          : "已按核对后的版本保存",
      );
    } catch (e) {
      notify((e as Error).message, true);
    } finally {
      onClose();
    }
  }
  return (
    <Modal
      title="核对两份内容"
      wide
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <p className="muted">
        绿色为当前草稿新增的部分，红色为当前草稿中删去的外部内容。
      </p>
      <Diff
        before={tab.latest ? editableContent(tab.latest) : ""}
        after={tab.content}
      />
      <footer className="modal-footer">
        <button
          className="secondary"
          disabled={busy}
          onClick={() => void resolve("external")}
        >
          载入外部版本
        </button>
        <button
          className="primary"
          disabled={busy}
          onClick={() => void resolve("draft")}
        >
          确认用当前草稿保存
        </button>
      </footer>
    </Modal>
  );
}
