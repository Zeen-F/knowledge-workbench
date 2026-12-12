import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mock } from "node:test";
import { readWorkspace } from "../shared/workspace-refresh.ts";
import { startService } from "../server/app.ts";

export async function benchmarkCollections({
  root,
  size,
  client,
  track,
  measure,
}) {
  const vaultDir = path.join(root, "vault");
  fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });
  // Run the app's own 5s scanner on demand, never in a foreground sample.
  mock.timers.enable({ apis: ["setInterval"] });
  let service;
  try {
    service = await startService({
      vaultDir,
      dataDir: path.join(root, "profile"),
    });
    const { captures, vault } = service;
    const api = client(service.baseUrl, service.token);
    const tasks = Array.from({ length: 50 }, (_, i) =>
      captures.createTask("Task " + (i + 1)),
    );
    for (let i = 0; i < size; i++) {
      const label = String(i + 1).padStart(4, "0");
      const item = captures.add({
        title: "Synthetic " + label,
        text: "合成材料 " + label + "，用于核对任务数量与查询次数。",
        taskId: tasks[i % tasks.length].id,
        ref: {
          id: "00000000-0000-4000-8000-00000000" + label,
          capturedAt: "2026-12-01T00:00:00.000Z",
        },
      });
      track(vault.absolute(item.path), item.id);
    }
    vault.scan();
    const expected = new Set(tasks.map((t) => t.id));
    await measure("task-list", async () => {
      const list = await api("/collection-tasks");
      assert.equal(list.length, tasks.length);
      assert.deepEqual(new Set(list.map((t) => t.id)), expected);
      assert.ok(list.every((task) => task.count === size / tasks.length));
    });
    await measure("capture-list", async () =>
      assert.equal((await api("/captures")).length, size),
    );
    // Exercise the same renderer plan for initial load and steady-state polling.
    // The inbox loads its task picker separately.
    let cursor;
    await measure("ui-full-refresh", async () => {
      const status = await api("/status");
      assert.equal(status.vault.id, service.vaultId);
      const {
        updates: { notes, captures: items, jobs, proposals, folders },
      } = await readWorkspace(null, status, api);
      assert.equal(items.length, size);
      assert.ok(notes.length > 0 && folders.root);
      assert.equal(jobs.length + proposals.length, 0);
      cursor = status;
    });
    await measure("ui-refresh", async () => {
      const status = await api("/status");
      assert.equal(status.vault.id, service.vaultId);
      const { updates, changed } = await readWorkspace(cursor, status, api);
      assert.equal(changed.size, 0);
      assert.deepEqual(updates, {});
      cursor = status;
    });
    await measure("background-scan", () => {
      mock.timers.tick(5000);
      assert.deepEqual(vault.warnings, []);
    });
  } finally {
    try {
      await service?.close();
    } finally {
      mock.timers.reset();
    }
  }
}
