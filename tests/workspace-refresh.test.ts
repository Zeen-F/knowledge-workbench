import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startService } from "../server/app.ts";
import {
  lists,
  readWorkspace,
  refreshPlan,
  sections,
  type WorkspaceStatus,
  type Section,
} from "../shared/workspace-refresh.ts";
import { packageFile, png } from "./synthetic-packet.ts";

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-refresh-"));
  const dir = path.join(root, "vault"),
    data = path.join(root, "profile");
  fs.mkdirSync(path.join(dir, ".obsidian"), { recursive: true });
  t.mock.timers.enable({ apis: ["setInterval"] });
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  t.after(async () => {
    try {
      await service?.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  service = await startService({ vaultDir: dir, dataDir: data });
  const tick = () => t.mock.timers.tick(5000);
  const api = async <T>(route: string, body?: unknown): Promise<T> => {
    const response = await fetch(service.baseUrl + "/api" + route, {
      headers: {
        Authorization: "Bearer " + service.token,
        "Content-Type": "application/json",
      },
      method: body ? "POST" : "GET",
      body: JSON.stringify(body),
    });
    assert.ok(response.ok, route + " " + response.status);
    return response.json() as Promise<T>;
  };
  const status = () => api<WorkspaceStatus>("/status");
  let cursor: WorkspaceStatus | null = null;
  const cache: Partial<Record<Section, unknown>> = {};
  const routes: Record<Section, string> = {
    notes: "/notes",
    captures: "/captures",
    jobs: "/jobs",
    proposals: "/proposals",
    folders: "/folders",
    tasks: "/collection-tasks",
    issues: "/paperdesk/issues",
  };
  async function sync(expected: readonly Section[], full = false) {
    const next = await status();
    const requests: string[] = [];
    const {
      updates,
      changed,
      full: actual,
    } = await readWorkspace(cursor, next, <V>(route: string) => {
      requests.push(route);
      return api<V>(route);
    });
    assert.equal(actual, full);
    assert.deepEqual(changed, new Set(expected));
    assert.deepEqual(
      requests,
      lists.filter((k) => expected.includes(k)).map((k) => routes[k]),
    );
    Object.assign(cache, updates);
    for (const key of ["tasks", "issues"] as const)
      if (changed.has(key)) cache[key] = await api(routes[key]);
    cursor = next;
  }
  async function compare() {
    for (const key of sections)
      assert.deepEqual(cache[key], await api(routes[key]), key);
  }
  await sync(sections, true);
  return {
    dir,
    service,
    db: service.db!,
    vault: service.vault!,
    c: service.captures!,
    p: service.processing!,
    tick,
    api,
    status,
    sync,
    compare,
  };
}

test("idle scans read no lists, external edits and moving a folder match a full refresh", async (t) => {
  const { dir, vault, tick, sync, api, compare, c, p } = await fixture(t);
  const calls = [
    t.mock.method(vault, "list"),
    t.mock.method(c, "list"),
    t.mock.method(p, "proposals"),
    t.mock.method(p, "list"),
    t.mock.method(vault, "noteFolders"),
  ];
  for (let i = 0; i < 4; i++) {
    tick();
    await sync([]);
  }
  assert.deepEqual(await api("/refresh", { incremental: true }), { ok: true });
  await sync([]);
  for (const spy of calls) {
    assert.equal(spy.mock.callCount(), 0);
    spy.mock.restore();
  }
  const external = path.join(dir, "External.md");
  fs.writeFileSync(external, "# chapter one");
  tick();
  await sync(["notes"]);
  await compare();
  fs.writeFileSync(external, "# chapter two and new content");
  tick();
  await sync(["notes"]);
  await compare();
  const folder = vault.absolute(vault.managed + "/Topic");
  fs.mkdirSync(folder);
  tick();
  await sync(["folders"]);
  await compare();
  fs.renameSync(external, path.join(folder, "Note.md"));
  tick();
  await sync(["notes"]);
  await compare();
  fs.renameSync(folder, vault.absolute(vault.managed + "/Moved"));
  tick();
  await sync(["notes", "folders"]);
  await compare();
  tick();
  await sync([]);
});

test("committed task, material, job and review changes only invalidate dependent lists", async (t) => {
  const { c, p, db, vault, sync, tick, compare } = await fixture(t);
  const task = c.createTask("Topic");
  await sync(["tasks"]);
  db.exec("BEGIN; UPDATE collection_tasks SET ended=1; ROLLBACK;");
  await sync([]);
  const item = c.add({ title: "A", text: "thinking", taskId: task.id });
  await sync(["notes", "captures", "tasks"]);
  await compare();
  for (const deleted of [true, false]) {
    c.setDeleted([item.id], deleted, task.id);
    await sync(["captures", "tasks"]);
    await compare();
  }
  const preview = p.preview([item.id], [], "codex", "", undefined, task.id);
  const job = p.create(
    [item.id],
    [],
    "codex",
    "",
    undefined,
    preview.previewHash,
    task.id,
  );
  await sync(["jobs"]);
  await compare();
  db.prepare("UPDATE job_items SET output=? WHERE job_id=?").run(
    "synthetic",
    job.id,
  );
  await sync(["jobs"]);
  await compare();
  const draft = p.submit(
    job.id,
    "synthetic-review",
    {
      title: "Draft",
      action: "create",
      sourceIds: [item.id],
      markdown: "first text",
    },
    job.snapshot.inputHash,
  );
  await sync(["notes", "jobs", "proposals"]);
  await compare();
  tick();
  await sync([]);
  fs.appendFileSync(vault.absolute(draft.path), "\nsecond text");
  tick();
  await sync(["notes", "proposals"]);
  await compare();
  const current = vault.read(draft.path);
  vault.keepDraft(draft.path, "unfinished recovery", current.hash);
  await sync(["proposals"]);
  await compare();
  vault.clearDraft(draft.path);
  await sync(["proposals"]);
  await compare();
  tick();
  await sync([]);
});

test("missing images are retried without an open renderer, unchanged packets skip body reads and on-use checks stay strict", async (t) => {
  const { dir, c, p, vault, tick, sync, compare } = await fixture(t);
  const pkg = packageFile(dir, { image: true });
  const image = path.join(pkg.folder, "selection.png");
  fs.unlinkSync(image);
  tick();
  assert.equal(c.list().length, 0);
  assert.equal(c.issues.length, 1);
  await sync(["issues"]);
  await compare();
  tick();
  await sync([]);
  fs.writeFileSync(image, png);
  t.mock.method(
    vault,
    "scan",
    () => {
      throw Error("offline directory");
    },
    { times: 1 },
  );
  tick();
  assert.equal(c.issues.length, 0);
  const [source] = c.list();
  assert.equal(source.ref.transferId, pkg.packet.id);
  await sync(["captures", "issues", "notes"]);
  await compare();
  tick();
  await sync([]);
  const files = t.mock.method(fs, "readFileSync");
  const get = t.mock.method(c, "get");
  tick();
  tick();
  await sync([]);
  assert.equal(get.mock.callCount(), 0);
  assert.equal(
    files.mock.calls.filter(({ arguments: [file] }) =>
      [pkg.file, image].includes(String(file)),
    ).length,
    0,
  );
  files.mock.restore();
  get.mock.restore();
  fs.writeFileSync(image, Buffer.concat([png, Buffer.from("tampered")]));
  assert.throws(() => p.preview([source.id], [], "codex", ""), {
    code: "SOURCE_REVIEW_REQUIRED",
  });
  tick();
  await sync(["captures", "issues"]);
  await compare();
  assert.equal(c.list().length, 1);
});

test("missing cursors, version gaps, reconnection and a different vault force a complete reload", async (t) => {
  const { status, db, c, sync, compare } = await fixture(t);
  const first = await status();
  assert.ok(first.revisions);
  const old = first.revisions;
  for (const next of [
    { vault: first.vault },
    { ...first, vault: { id: "different" } },
    { ...first, revisions: { ...old, instance: "restart" } },
    { ...first, revisions: { ...old, notes: NaN } },
    { ...first, revisions: { ...old, sequence: old.sequence + 1 } },
    {
      ...first,
      revisions: {
        ...old,
        sequence: old.sequence + 2,
        notes: old.sequence + 2,
      },
    },
  ])
    assert.equal(refreshPlan(first, next).full, true);
  assert.equal(refreshPlan(null, first).full, true);
  assert.equal(refreshPlan(first, { vault: null }).full, true);
  c.createTask("event one");
  await status();
  c.createTask("event two");
  await sync(sections, true);
  await sync([]);
  const other = new DatabaseSync(db.location()!);
  try {
    other.exec("UPDATE collection_tasks SET ended=1");
  } finally {
    other.close();
  }
  await sync(sections, true);
  await compare();
  await sync([]);
});

test("a failed list stays pending and services with the fallback flag still refresh fully", async (t) => {
  const previous = process.env.KWB_FULL_LIST_REFRESH;
  process.env.KWB_FULL_LIST_REFRESH = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.KWB_FULL_LIST_REFRESH;
    else process.env.KWB_FULL_LIST_REFRESH = previous;
  });
  const { status, sync, compare } = await fixture(t);
  const snapshot = await status();
  assert.equal(snapshot.revisions, undefined);
  await assert.rejects(
    readWorkspace(snapshot, snapshot, async () => {
      throw Error("offline");
    }),
    /offline/,
  );
  await sync(sections, true);
  await compare();
});
