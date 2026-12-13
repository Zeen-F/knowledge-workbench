import type { Note, NoteSummary } from "../shared/contracts";
import {
  draftKey,
  NoteDrafts,
  type DraftIO,
  type NoteWrite,
} from "./note-drafts.ts";

export type EditorTab = Readonly<{
  note: Note;
  content: string;
  hash: string;
  dirty: boolean;
  status: "saved" | "saving" | "draft" | "error" | "conflict";
  error?: string;
  latest?: Note;
}>;

type OpenFile = {
  tab: EditorTab;
  drafts: NoteDrafts;
  timer?: ReturnType<typeof setTimeout>;
  saving?: Promise<void>;
};
type EditorIO = DraftIO & {
  vaultId: () => string;
  read: (path: string) => Promise<Note>;
  save: (input: NoteWrite) => Promise<Note>;
  changed: () => void;
};
export function editableContent(note: Note) {
  return note.owner === "paperdesk" ? (note.body ?? "") : note.content;
}
function clean(note: Note): EditorTab {
  return {
    note,
    content: editableContent(note),
    hash: note.hash,
    status: "saved",
    dirty: false,
  };
}
function write(tab: EditorTab): NoteWrite {
  return { path: tab.note.path, content: tab.content, expectedHash: tab.hash };
}

// The UI holds immutable snapshots. Late reads and conflict buttons can only
// apply to the exact snapshot they observed, including after an edit and undo.
export class NoteEditors {
  private files = new Map<string, OpenFile>();
  private summaries = new Map<string, NoteSummary>();
  private epoch = 0;
  constructor(private io: EditorIO) {}
  get(path: string) {
    return this.files.get(path)?.tab;
  }
  paths() {
    return Array.from(this.files.keys());
  }
  hasUnsaved() {
    return Array.from(this.files.values()).some(
      (file) => file.tab.dirty || file.saving,
    );
  }
  private update(file: OpenFile, tab: EditorTab) {
    file.tab = tab;
    this.io.changed();
  }
  private drafts(path: string) {
    return new NoteDrafts(draftKey(this.io.vaultId(), path), this.io);
  }
  private async read(path: string) {
    const note = await this.io.read(path);
    if (note.path !== path)
      throw new Error("返回的笔记路径不一致，请重新打开。");
    return note;
  }
  async open(path: string, current = () => true) {
    const existing = this.get(path);
    if (existing) return existing;
    const epoch = this.epoch;
    const note = await this.read(path);
    if (epoch !== this.epoch || !current()) return;
    const opened = this.get(path);
    if (opened) return opened;
    const drafts = this.drafts(path);
    const draft = drafts.recover(note.draft);
    let tab = clean(note);
    if (draft && draft.content !== tab.content) {
      const conflict = draft.baseHash !== note.hash;
      tab = {
        note,
        content: draft.content,
        hash: draft.baseHash,
        dirty: true,
        status: conflict ? "conflict" : "draft",
        ...(conflict
          ? {
              latest: note,
              error: "恢复的草稿与当前文件版本不同，请核对差异。",
            }
          : {}),
      };
    }
    this.files.set(path, { tab, drafts });
    return tab;
  }

  change(path: string, content: string) {
    const file = this.files.get(path);
    if (!file || file.tab.content === content) return;
    const tab = file.tab;
    this.update(file, {
      ...tab,
      content,
      dirty: true,
      status: tab.status === "conflict" ? "conflict" : "draft",
    });
    file.drafts.remember(write(file.tab));
    clearTimeout(file.timer);
    if (tab.status !== "conflict")
      file.timer = setTimeout(() => void this.flush(path).catch(() => {}), 900);
  }

  flush(path: string): Promise<void> {
    const file = this.files.get(path);
    if (!file) return Promise.resolve();
    clearTimeout(file.timer);
    if (file.saving) return file.saving;
    if (!file.tab.dirty) return Promise.resolve();
    // Publish the single in-flight promise before invoking transport or UI code.
    return (file.saving = Promise.resolve().then(() => this.drain(path, file)));
  }

  private async drain(path: string, file: OpenFile) {
    try {
      while (this.files.get(path) === file && file.tab.dirty) {
        if (file.tab.status === "conflict")
          throw new Error("请先处理笔记修改冲突");
        clearTimeout(file.timer);
        const saving: EditorTab = { ...file.tab, status: "saving" };
        this.update(file, saving);
        const input = write(saving);
        try {
          await file.drafts.persist(input);
          if (this.files.get(path) !== file) return;
          if (file.tab !== saving) continue;
          const saved = await this.io.save(input);
          if (this.files.get(path) !== file) return;
          if (saved.path !== path)
            throw new Error("保存回执与笔记路径不一致，已保留输入。");
          if (file.tab === saving) {
            file.drafts.saved();
            this.update(file, { ...clean(saved), content: saving.content });
          } else {
            // The write committed its own version. New keystrokes still need
            // a recovery copy and a second save against the returned hash.
            this.update(file, {
              ...file.tab,
              note: saved,
              hash: saved.hash,
              status: "draft",
              error: undefined,
            });
            file.drafts.remember(write(file.tab), "receipt");
          }
        } catch (error) {
          if (this.files.get(path) !== file) throw error;
          const e = error as Error & { code?: string };
          const conflict = e.code === "VERSION_CONFLICT";
          clearTimeout(file.timer);
          const failed: EditorTab = {
            ...file.tab,
            status: conflict ? "conflict" : "error",
            error: e.message,
            latest: undefined,
          };
          this.update(file, failed);
          file.drafts.remember(write(failed), "receipt");
          if (conflict) {
            try {
              const latest = await this.read(path);
              if (this.get(path) === failed)
                this.update(file, { ...failed, latest });
            } catch {
              /* Retry when the user requests the diff. */
            }
          }
          throw error;
        }
      }
    } finally {
      file.saving = undefined;
    }
  }

  async flushAll() {
    // A second tab can become dirty while we wait for a slow first tab.
    do {
      const outcomes = await Promise.allSettled(
        this.paths().map((path) => this.flush(path)),
      );
      const failure = outcomes.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    } while (this.hasUnsaved());
  }

  async prepareAction(path: string) {
    if (!this.get(path)) {
      let stored: string | null | undefined;
      try {
        stored = this.io.local?.().getItem(draftKey(this.io.vaultId(), path));
      } catch {
        /* The service also checks for a recovery draft. */
      }
      if (stored) throw new Error("请先打开这篇笔记，处理未保存的草稿。");
    }
    await this.flush(path);
  }

  private reviewed(tab: EditorTab) {
    const file = this.files.get(tab.note.path);
    if (!file || file.tab !== tab || file.saving || tab.status !== "conflict")
      throw new Error("笔记已有变化，请重新核对差异。");
    return file;
  }

  async review(tab: EditorTab) {
    const file = this.reviewed(tab);
    if (tab.latest) return tab;
    const latest = await this.read(tab.note.path);
    this.reviewed(tab);
    this.update(file, { ...tab, latest });
    return file.tab;
  }

  async resolve(tab: EditorTab, choice: "external" | "draft") {
    const file = this.reviewed(tab);
    if (!tab.latest) throw new Error("请先读取外部版本并核对差异。");
    if (choice === "external") {
      await file.drafts.persist(write(tab));
      this.reviewed(tab);
      const remote = await this.read(tab.note.path);
      this.reviewed(tab);
      if (remote.hash !== tab.latest.hash) {
        this.update(file, { ...tab, latest: remote });
        throw new Error("外部版本又有变化，请重新核对差异。");
      }
      this.update(file, clean(remote));
      return;
    }
    const rebased: EditorTab = {
      ...clean(tab.latest),
      content: tab.content,
      dirty: true,
      status: "draft",
    };
    this.update(file, rebased);
    file.drafts.remember(write(rebased));
    await this.flush(tab.note.path);
  }

  async reconcile(notes: NoteSummary[] | undefined, current: () => boolean) {
    // Keep summaries for opens in progress and retry interrupted reads without
    // requesting any lists again on the next idle poll.
    if (notes) this.summaries = new Map(notes.map((note) => [note.path, note]));
    for (const [path, file] of this.files) {
      if (!current()) return;
      const tab = file.tab,
        summary = this.summaries.get(path);
      if (!summary || summary.missing || file.saving) continue;
      if (summary.hash === tab.hash || summary.hash === tab.latest?.hash) {
        this.summaries.delete(path);
        continue;
      }
      let remote: Note;
      try {
        remote = await this.read(path);
      } catch {
        continue;
      }
      if (!current() || this.get(path) !== tab || file.saving) continue;
      this.summaries.delete(path);
      if (remote.hash === tab.hash) continue;
      this.update(
        file,
        tab.dirty
          ? {
              ...tab,
              latest: remote,
              status: "conflict",
              error: "检测到外部修改，请核对后继续。",
            }
          : clean(remote),
      );
    }
  }

  // History, title and child-note operations also return saved versions.
  // They must not overwrite input entered after the operation started.
  applySaved(tab: EditorTab, saved: Note) {
    const from = tab.note.path;
    const file = this.files.get(from);
    if (!file || file.tab !== tab || file.saving || tab.dirty) return false;
    if (from !== saved.path) {
      if (this.files.has(saved.path)) return false;
      this.files.delete(from);
      this.summaries.delete(from);
      file.drafts = this.drafts(saved.path);
      this.files.set(saved.path, file);
    }
    this.update(file, clean(saved));
    return true;
  }
  async relocate(move: (path: string) => string) {
    const affected = Array.from(this.files.values(), ({ tab }) => tab).filter(
      ({ note }) => move(note.path) !== note.path,
    );
    const reads = await Promise.allSettled(
      affected.map(({ note }) => this.read(move(note.path))),
    );
    // Collect all reads before switching paths. Until then even the fastest
    // tab must stay available at the old path, including for further edits.
    const destinations = new Map<string, string>();
    let incomplete = false;
    for (const [i, result] of reads.entries()) {
      const tab = affected[i];
      const path = tab.note.path;
      if (result.status === "fulfilled" && this.applySaved(tab, result.value)) {
        destinations.set(path, result.value.path);
        continue;
      }
      incomplete = true;
      if (
        result.status === "rejected" &&
        this.get(path) === tab &&
        !tab.dirty
      ) {
        this.remove(path);
        destinations.set(path, "");
      }
    }
    return {
      remap: (path: string) => destinations.get(path) ?? path,
      incomplete,
    };
  }
  remove(path: string) {
    const file = this.files.get(path);
    if (!file) return;
    if (file.tab.dirty || file.saving)
      throw new Error("仍有未保存的修改，请重试。");
    clearTimeout(file.timer);
    this.files.delete(path);
    this.summaries.delete(path);
  }
  async close(path: string) {
    const file = this.files.get(path);
    await this.flush(path);
    if (file !== this.files.get(path))
      throw new Error("当前标签页已变化，请重试。");
    this.remove(path);
  }
  dispose() {
    this.epoch++;
    for (const file of this.files.values()) clearTimeout(file.timer);
    this.files.clear();
    this.summaries.clear();
  }
}
