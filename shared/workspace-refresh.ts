import type { Capture, Job, NoteSummary, Proposal } from "./contracts.ts";
import type { NoteFolders } from "./note-folders.ts";

export const lists = [
  "notes",
  "captures",
  "jobs",
  "proposals",
  "folders",
] as const;
export const sections = [...lists, "tasks", "issues"] as const;
export type Section = (typeof sections)[number];
export type Revisions = Record<Section, number> & {
  instance: string;
  sequence: number;
};
export type WorkspaceStatus = {
  vault: { id: string } | null;
  revisions?: Revisions;
};
type Lists = {
  notes: NoteSummary[];
  captures: Capture[];
  jobs: Job[];
  proposals: Proposal[];
  folders: NoteFolders;
};

function valid(stamp?: Revisions): stamp is Revisions {
  return (
    !!stamp &&
    typeof stamp.instance === "string" &&
    !!stamp.instance &&
    Number.isSafeInteger(stamp.sequence) &&
    stamp.sequence >= 0 &&
    sections.some((key) => stamp[key] === stamp.sequence) &&
    sections.every(
      (key) =>
        Number.isSafeInteger(stamp[key]) &&
        stamp[key] >= 0 &&
        stamp[key] <= stamp.sequence,
    )
  );
}

// Only advance the cursor after every requested list has succeeded. Older
// services omit revisions and keep the original full-read behavior.
export function refreshPlan(
  previous: WorkspaceStatus | null,
  next: WorkspaceStatus,
) {
  const prior = previous?.revisions,
    current = next.revisions;
  if (
    !previous?.vault ||
    previous.vault.id !== next.vault?.id ||
    !valid(prior) ||
    !valid(current) ||
    prior.instance !== current.instance ||
    current.sequence < prior.sequence ||
    current.sequence > prior.sequence + 1 ||
    sections.some(
      (key) =>
        current[key] < prior[key] ||
        (current[key] !== prior[key] && current[key] <= prior.sequence),
    )
  ) {
    return { full: true, changed: new Set<Section>(sections) };
  }
  return {
    full: false,
    changed: new Set(sections.filter((key) => prior[key] !== current[key])),
  };
}

export async function readWorkspace<T extends WorkspaceStatus>(
  previous: WorkspaceStatus | null,
  next: T,
  get: <V>(route: string) => Promise<V>,
) {
  const plan = refreshPlan(previous, next);
  const updates: Partial<Lists> = {};
  if (next.vault) {
    const read = async <K extends keyof Lists>(key: K) => {
      if (plan.changed.has(key)) updates[key] = await get<Lists[K]>("/" + key);
    };
    await Promise.all(lists.map(read));
  }
  return { ...plan, updates };
}
