import type { NoteSummary } from "../shared/contracts.ts";

export function isFormalNote(note: NoteSummary) {
  return (
    !note.missing &&
    !note.path.includes("/Drafts/") &&
    !note.path.includes("/Inbox/")
  );
}

export function childNoteHierarchy(notes: readonly NoteSummary[]) {
  const available = new Map(
    notes.filter((note) => !note.missing).map((note) => [note.path, note]),
  );
  const parents = new Map<string, string>();
  for (const note of available.values())
    if (note.parentPath && available.has(note.parentPath))
      parents.set(note.path, note.parentPath);

  // Edited Markdown can contain circular backlinks. Break each cycle so
  // the affected notes remain visible and the tree always terminates.
  const visited = new Set<string>();
  for (const start of parents.keys()) {
    const chain = new Set<string>();
    let current: string | undefined = start;
    while (current && !visited.has(current)) {
      visited.add(current);
      chain.add(current);
      current = parents.get(current);
    }
    if (current && chain.has(current)) parents.delete(current);
  }

  const children = new Map<string, NoteSummary[]>();
  for (const [child, parent] of parents) {
    const siblings = children.get(parent);
    if (siblings) siblings.push(available.get(child)!);
    else children.set(parent, [available.get(child)!]);
  }
  return { parents, children };
}

export function notesInFolder(notes: readonly NoteSummary[], folder: string) {
  const formal = notes.filter(isFormalNote);
  if (!folder) return formal;
  const { children } = childNoteHierarchy(formal);
  const family = formal.filter((note) => note.path.startsWith(folder + "/"));
  const included = new Set(family.map((note) => note.path));
  for (const note of family) {
    for (const child of children.get(note.path) || []) {
      if (included.has(child.path)) continue;
      included.add(child.path);
      family.push(child);
    }
  }
  return formal.filter((note) => included.has(note.path));
}
