import { useEffect, useReducer, useState } from "react";
import type { Note } from "../shared/contracts";
import { api } from "./client";
import { NoteEditors } from "./note-editors";

// One editor collection lives for the lifetime of a keyed Workspace. The
// desktop IPC and MCP panel use the same flush contract, but separate storage.
export function useNoteEditors(
  vaultId: () => string,
  warn: (message: string) => void,
) {
  const [, changed] = useReducer((value: number) => value + 1, 0);
  const [editors] = useState(
    () =>
      new NoteEditors({
        vaultId,
        changed,
        warn,
        local: window.workbench?.panel ? undefined : () => window.localStorage,
        read: (path) =>
          api<Note>("GET", "/note?path=" + encodeURIComponent(path)),
        writeDraft: (input) => api<void>("PUT", "/draft", input),
        save: (input) => api<Note>("PUT", "/note", input),
      }),
  );
  useEffect(() => {
    const unsubscribe = window.workbench?.onFlush(() => editors.flushAll());
    const before = (event: BeforeUnloadEvent) => {
      if (editors.hasUnsaved()) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", before);
    return () => {
      unsubscribe?.();
      window.removeEventListener("beforeunload", before);
      editors.dispose();
    };
  }, [editors]);
  return editors;
}
