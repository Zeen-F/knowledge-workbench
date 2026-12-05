import { workspaceLabel, type NoteFolders } from "../shared/note-folders";

export function FolderOptions({ root, folders }: NoteFolders) {
  return (
    <>
      <option value={root}>{workspaceLabel(root, root)}</option>
      {folders.map((folder) => (
        <option key={folder} value={folder}>
          {workspaceLabel(folder, root)}
        </option>
      ))}
    </>
  );
}
