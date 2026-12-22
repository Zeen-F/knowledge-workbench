import type { Note } from "../shared/contracts";

export type NoteWrite = { path: string; content: string; expectedHash: string };
type Draft = NonNullable<Note["draft"]>;
type StorageAccess = () => Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type DraftIO = {
  local?: StorageAccess;
  writeDraft: (input: NoteWrite) => Promise<void>;
  warn: (message: string) => void;
};

export function draftKey(vaultId: string, path: string) {
  return `kwb-draft:${vaultId}:${path}`;
}

function parseDraft(raw: string): Draft | undefined {
  const draft = JSON.parse(raw);
  if (
    typeof draft?.content === "string" &&
    typeof draft.baseHash === "string" &&
    typeof draft.savedAt === "string"
  )
    return draft;
}

// One instance per open file. A panel has no browser storage and must keep
// /draft writes in order, even if a previous request failed.
export class NoteDrafts {
  private owned?: string;
  private queued?: { input: NoteWrite; done: Promise<void> };
  constructor(
    private key: string,
    private io: DraftIO,
  ) {}

  recover(remote?: Draft) {
    try {
      const raw = this.io.local?.().getItem(this.key);
      if (raw) {
        const local = parseDraft(raw);
        if (local && (!remote || local.savedAt > remote.savedAt)) {
          this.owned = raw;
          return local;
        }
        // A failed save may have mirrored this exact edit to the service
        // slightly later. Its local copy should retire with the same edit.
        if (
          local &&
          remote &&
          local.content === remote.content &&
          local.baseHash === remote.baseHash
        )
          this.owned = raw;
      }
    } catch {
      /* The service draft is also available in an opaque panel. */
    }
    return remote;
  }

  remember(input: NoteWrite, source: "edit" | "receipt" = "edit") {
    if (!this.io.local) {
      void this.persist(input).catch((error) =>
        this.io.warn("本机草稿保存失败，请保留此面板：" + error.message),
      );
      return;
    }
    try {
      const local = this.io.local();
      // Only a new edit can take over a key changed by another window.
      if (
        source === "receipt" &&
        local.getItem(this.key) !== (this.owned ?? null)
      )
        return;
      const raw = JSON.stringify({
        content: input.content,
        baseHash: input.expectedHash,
        savedAt: new Date().toISOString(),
      });
      local.setItem(this.key, raw);
      this.owned = raw;
    } catch {
      this.io.warn("浏览器草稿空间不可用，请立即保存并保留当前窗口。");
    }
  }

  persist(input: NoteWrite) {
    const prior = this.queued;
    if (
      prior &&
      prior.input.content === input.content &&
      prior.input.expectedHash === input.expectedHash
    )
      return prior.done;
    const done = (prior?.done ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.io.writeDraft(input));
    this.queued = { input, done };
    void done.catch(() => {
      if (this.queued?.done === done) this.queued = undefined;
    });
    return done;
  }

  saved() {
    this.queued = undefined;
    const raw = this.owned;
    this.owned = undefined;
    if (!raw || !this.io.local) return;
    try {
      const local = this.io.local();
      // Even an identical body can belong to another window or base version.
      if (local.getItem(this.key) === raw) local.removeItem(this.key);
    } catch {
      /* Leave the recovery copy in place on storage errors. */
    }
  }
}
