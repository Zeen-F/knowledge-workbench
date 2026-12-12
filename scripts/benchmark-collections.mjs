import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mock } from "node:test";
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
    // App.refresh with a bound vault and no editor tabs. CollectionInbox.load
    // requests the task list separately, only when the inbox opens or changes.
    await measure("ui-refresh", async () => {
      assert.equal((await api("/status")).vault.id, service.vaultId);
      const [notes, items, jobs, proposals, folders] = await Promise.all(
        ["/notes", "/captures", "/jobs", "/proposals", "/folders"].map(
          (route) => api(route),
        ),
      );
      assert.equal(items.length, size);
      assert.ok(notes.length > 0 && folders.root);
      assert.equal(jobs.length + proposals.length, 0);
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
