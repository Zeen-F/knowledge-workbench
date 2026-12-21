import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { startService } from "../server/app.ts";
import { createLocalAiRegistry } from "../server/ai-engines.ts";
import {
  prepareGuideWorkspace,
  writeTempImages,
} from "../server/ai-sandbox.ts";
import type { NoteChatRunner } from "../server/codex-cli.ts";

async function readSseEvents(
  response: Response,
  stopWhen: (events: { event: string; data: any }[]) => boolean,
  timeoutMs = 3000,
) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: { event: string; data: any }[] = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), remaining),
      ),
    ]);
    if (chunk.done || !chunk.value) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let split = buffer.indexOf("\n\n");
    while (split >= 0) {
      const block = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      let event = "message";
      let data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (data) {
        events.push({ event, data: JSON.parse(data) });
        if (stopWhen(events)) {
          await reader.cancel();
          return events;
        }
      }
      split = buffer.indexOf("\n\n");
    }
  }
  await reader.cancel();
  return events;
}

test("SSE /api/events requires authentication and streams note-chat and workspace updates cleanly", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-sse-"));
  const vaultDir = path.join(root, "vault");
  const dataDir = path.join(root, "profile");
  fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });

  const runner: NoteChatRunner = async ({ onDispatch, onProgress }) => {
    onDispatch();
    await new Promise((r) => setTimeout(r, 20));
    onProgress({ turnId: "sse-turn", text: "流式片段1" });
    await new Promise((r) => setTimeout(r, 20));
    onProgress({ turnId: "sse-turn", text: "流式片段1+2" });
    return "最终回答";
  };

  const service = await startService({
    vaultDir,
    dataDir,
    noteChatRunner: runner,
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Unauthenticated SSE access must be rejected with 401.
  const unauth = await fetch(service.baseUrl + "/api/events");
  assert.equal(unauth.status, 401);

  const note = service.vault!.create("SSE笔记", "note", "# SSE 测试");
  const session = service.noteChat!.createSession(note.path, "SSE会话");

  const controller = new AbortController();
  const sseRes = await fetch(service.baseUrl + "/api/events", {
    headers: { Authorization: "Bearer " + service.token },
    signal: controller.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.match(
    sseRes.headers.get("content-type") || "",
    /^text\/event-stream/i,
  );

  // Start collecting SSE frames before triggering note-chat streaming and a workspace mutation.
  const collecting = readSseEvents(
    sseRes,
    (evts) =>
      evts.some(
        (e) =>
          e.event === "note-chat" &&
          e.data?.session?.turns?.[0]?.status === "completed",
      ) && evts.some((e) => e.event === "workspace"),
  );

  await fetch(`${service.baseUrl}/api/note-chat/sessions/${session.id}/turns`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + service.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      requestId: randomUUID(),
      question: "验证 SSE 实时推送",
      includeNote: true,
      includeImages: false,
      includeReferences: false,
    }),
  });
  await fetch(`${service.baseUrl}/api/collection-tasks`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + service.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "SSE 触发任务" }),
  });

  const received = await collecting;
  const chatEvents = received.filter((e) => e.event === "note-chat");
  const workspaceEvents = received.filter((e) => e.event === "workspace");
  assert.ok(
    chatEvents.some((e) => e.data?.session?.turns?.[0]?.answer === "流式片段1"),
  );
  assert.ok(
    chatEvents.some((e) => e.data?.session?.turns?.[0]?.status === "completed"),
  );
  assert.ok(workspaceEvents.length >= 1);
  assert.ok(workspaceEvents[0].data?.revisions?.sequence >= 1);
  controller.abort();
});

test("Local AI registry and shared sandbox helpers handle defaults and temp artifacts uniformly", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-ai-reg-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const desktopReg = createLocalAiRegistry({ dataDir: root, desktop: true });
  for (const engine of ["codex-cli", "antigravity-cli"] as const) {
    const adapter = desktopReg[engine];
    assert.equal(adapter.readDefaults(), undefined);
    const saved = adapter.saveDefaults({
      model: "gpt-5.4",
      effort: "high",
      fast: false,
    });
    assert.equal(saved.model, "gpt-5.4");
    assert.deepEqual(adapter.readDefaults(), saved);
    assert.ok(adapter.runBatch);
    assert.ok(adapter.runNoteChat);
  }

  const webReg = createLocalAiRegistry({ dataDir: root, desktop: false });
  assert.equal(webReg["codex-cli"].runBatch, undefined);
  assert.throws(
    () =>
      webReg["antigravity-cli"].saveDefaults({
        model: "gpt-5.4",
        effort: "medium",
        fast: false,
      }),
    /桌面工作台/,
  );

  // Shared sandbox helpers materialize AGENTS.md and decoded images cleanly.
  const ws = path.join(root, "sandbox");
  const guide = prepareGuideWorkspace(ws);
  assert.ok(guide.length > 0);
  assert.equal(fs.readFileSync(path.join(ws, "AGENTS.md"), "utf8"), guide);

  const imgPaths = writeTempImages(ws, [
    { data: Buffer.from("png").toString("base64"), mime: "image/png" },
    { data: Buffer.from("jpg").toString("base64"), mime: "image/jpeg" },
    { data: Buffer.from("webp").toString("base64"), mime: "image/webp" },
  ]);
  assert.deepEqual(
    imgPaths.map((p) => path.basename(p)),
    ["image-1.png", "image-2.jpg", "image-3.webp"],
  );
});
