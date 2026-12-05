export type NoteFolders = { root: string; folders: string[] };

const reservedRoots = new Set([
  "assets",
  "cards",
  "children",
  "drafts",
  "inbox",
  "journal",
]);
const legacyBuckets = new Set(["cards", "children", "journal"]);

export function noteFolder(path: string) {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

export function inFolder(path: string, folder: string) {
  return Boolean(folder) && (path === folder || path.startsWith(folder + "/"));
}

export function renamedFolderPath(path: string, from: string, to: string) {
  return inFolder(path, from) ? to + path.slice(from.length) : path;
}

export function isNoteFolder(folder: string, root: string) {
  if (folder === root) return true;
  if (!folder.startsWith(root + "/")) return false;
  const parts = folder
    .slice(root.length + 1)
    .toLowerCase()
    .split("/");
  return (
    !reservedRoots.has(parts[0]) &&
    parts.every(
      (part) =>
        part &&
        !part.startsWith(".") &&
        !["_templates", "node_modules", "drafts", "inbox"].includes(part),
    )
  );
}

export function workspaceLabel(folder: string, root: string) {
  return folder === root ? "工作台根目录" : folder.slice(root.length + 1);
}

// The old buckets still contain valid files. Only their sidebar grouping changes.
export function noteTreePath(path: string, root: string) {
  if (!root) return path;
  const directory = noteFolder(path);
  if (
    noteFolder(directory) !== root ||
    !legacyBuckets.has(directory.slice(root.length + 1).toLowerCase())
  )
    return path;
  return root + path.slice(directory.length);
}
