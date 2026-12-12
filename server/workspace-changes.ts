import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  sections,
  type Revisions,
  type Section,
} from "../shared/workspace-refresh.ts";
import type { Captures } from "./capture.ts";

// Temporary triggers share the writer's transaction, including savepoint and
// rollback behavior. No migration or durable per-client cursor is required.
function observe(db: DatabaseSync) {
  db.exec(`CREATE TEMP TABLE view_changes (
    notes INTEGER, captures INTEGER, tasks INTEGER, jobs INTEGER, proposals INTEGER, issues INTEGER
  );
  INSERT INTO view_changes VALUES (0,0,0,0,0,0);`);
  function watch(
    table: string,
    columns: string,
    targets: Section[],
    when?: (rows: string[]) => string,
  ) {
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      const rows =
        op === "INSERT" ? ["NEW"] : op === "DELETE" ? ["OLD"] : ["OLD", "NEW"];
      const conditions = [];
      if (op === "UPDATE")
        conditions.push(
          columns
            .split(" ")
            .map((c) => `OLD.${c} IS NOT NEW.${c}`)
            .join(" OR "),
        );
      if (when) conditions.push(when(rows));
      const check = conditions.map((c) => "(" + c + ")").join(" AND ");
      db.exec(`CREATE TEMP TRIGGER changed_${table}_${targets.join("_")}_${op} AFTER ${op} ON main.${table}
        ${check ? "WHEN " + check : ""} BEGIN
          UPDATE view_changes SET ${targets.map((k) => k + "=" + k + "+1").join(",")};
        END;`);
    }
  }
  watch(
    "notes",
    "path id title note_type domain status hash updated_at tags owner missing parent_path",
    ["notes"],
  );
  watch("notes", "path hash missing", ["proposals"], (rows) =>
    rows.map((r) => `instr(${r}.path, '/Drafts/') > 0`).join(" OR "),
  );
  watch("sources", "id path ref text", ["captures"]);
  const task = (row: string) =>
    `CASE WHEN json_valid(${row}.ref) THEN json_extract(${row}.ref,'$.taskId') END`;
  watch("sources", "id ref", ["tasks"], (rows) =>
    rows.length === 2
      ? `OLD.id IS NOT NEW.id OR ${task("OLD")} IS NOT ${task("NEW")}`
      : `${task(rows[0])} IS NOT NULL`,
  );
  watch("capture_trash", "source_id", ["captures", "tasks"]);
  watch("collection_tasks", "id name created_at updated_at ended", ["tasks"]);
  // An incomplete, unbound package has no material card yet.
  watch(
    "source_receipts",
    "vault_id source_id state",
    ["captures", "issues"],
    (rows) => rows.map((row) => `${row}.source_id IS NOT NULL`).join(" OR "),
  );
  watch("jobs", "id state executor created_at error snapshot", ["jobs"]);
  // A follow-up can change a pending proposal's "revising" indicator.
  watch("jobs", "state snapshot", ["proposals"], (rows) =>
    rows
      .map(
        (r) =>
          `CASE WHEN json_valid(${r}.snapshot) THEN json_extract(${r}.snapshot,'$.codexFollowUp.proposalId') IS NOT NULL END`,
      )
      .join(" OR "),
  );
  watch("job_items", "job_id source_id state output error", ["jobs"]);
  watch("codex_threads", "root_job_id thread_id", ["jobs"]);
  watch("ai_threads", "root_job_id executor thread_id", ["jobs"]);
  watch("proposals", "id job_id status path body request_id accepted_path", [
    "proposals",
  ]);
  return db.prepare(
    "SELECT *, (SELECT data_version FROM pragma_data_version) AS external FROM temp.view_changes",
  );
}

export function workspaceChanges(captures: Captures) {
  const { vault } = captures;
  const counters = observe(vault.db);
  let previous: Record<Section, number> | undefined;
  let external: number | undefined;
  let stamp: Revisions;
  return (): Revisions => {
    const row = counters.get()!;
    const current = {
      notes: Number(row.notes),
      captures: Number(row.captures),
      tasks: Number(row.tasks),
      jobs: Number(row.jobs),
      proposals: Number(row.proposals) + vault.draftRevision,
      issues: Number(row.issues) + captures.issueRevision,
      folders: vault.folderRevision,
    };
    // Another SQLite connection does not run this connection's TEMP triggers.
    // A new epoch forces all clients to reload in that case or after restart.
    if (!previous || external !== Number(row.external)) {
      external = Number(row.external);
      stamp = {
        instance: randomUUID(),
        sequence: 0,
        notes: 0,
        captures: 0,
        tasks: 0,
        jobs: 0,
        proposals: 0,
        folders: 0,
        issues: 0,
      };
    } else {
      const changed = sections.filter((k) => previous![k] !== current[k]);
      if (changed.length) {
        stamp = { ...stamp, sequence: stamp.sequence + 1 };
        for (const key of changed) stamp[key] = stamp.sequence;
      }
    }
    previous = current;
    return stamp;
  };
}
