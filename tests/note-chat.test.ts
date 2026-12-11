import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { startService } from "../server/app.ts";
import type { NoteChatRunner } from "../server/codex-cli.ts";
import type { NoteChatSession } from "../shared/note-chat.ts";

async function waitForStatus(
  request: (route: string) => Promise<Response>,
  sessionId: string,
  predicate: (session: NoteChatSession) => boolean,
  timeoutMs = 3000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await request(`/note-chat/sessions/${sessionId}`);
    assert.equal(res.status, 200);
    const { session } = (await res.json()) as { session: NoteChatSession };
    if (predicate(session)) return session;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for note chat session state");
}

async function chatFixture(t: any, noteChatRunner: NoteChatRunner) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-note-chat-"));
  const vaultDir = path.join(root, "vault");
  fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });
  const service = await startService({
    vaultDir,
    dataDir: path.join(root, "profile"),
    noteChatRunner,
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const request = (route: string, method = "GET", body?: unknown) =>
    fetch(service.baseUrl + "/api" + route, {
      method,
      headers: {
        Authorization: "Bearer " + service.token,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const ref = service.vault!.create(
    "参考笔记-噪声模型",
    "note",
    "# 参考笔记-噪声模型\n\n热噪声谱密度为 $4kTR$。",
  );
  const refStem = path.posix.basename(ref.path, ".md");
  const main = service.vault!.create(
    "运算放大器补偿推导",
    "note",
    `# 运算放大器补偿推导\n\n参考 [[${refStem}]]，米勒补偿后主极点为 $p_1$。`,
  );
  service.vault!.scan();
  return { root, vaultDir, service, request, main, ref };
}

test("sidebar note chat supports direct-send, selection, linked references, retrying recovery and follow-up threads", async (t) => {
  const calls: { prompt: string; threadId?: string }[] = [];
  const runner: NoteChatRunner = async ({
    threadId,
    onThread,
    prompt,
    onDispatch,
    onProgress,
    onRetry,
  }) => {
    calls.push({ prompt, threadId });
    onThread(threadId || "11111111-1111-4111-8111-111111111111");
    onDispatch();
    onRetry(true);
    await new Promise((r) => setTimeout(r, 30));
    onProgress({ turnId: "turn-1", text: "第一步：" });
    await new Promise((r) => setTimeout(r, 20));
    return "第一步：主极点由 $C_c$ 放大产生，详见 $p_1 \\approx -1/(g_{m2} r_{o2} r_{o1} C_c)$。";
  };

  const { vaultDir, request, main, ref } = await chatFixture(t, runner);
  const status = await (await request("/status")).json();
  assert.equal(status.capabilities.noteChat, true);

  const createdRes = await request("/note-chat/sessions", "POST", {
    notePath: main.path,
  });
  assert.equal(createdRes.status, 201);
  const { session } = (await createdRes.json()) as { session: NoteChatSession };

  const reqId = randomUUID();
  const sendRes = await request(
    `/note-chat/sessions/${session.id}/turns`,
    "POST",
    {
      requestId: reqId,
      question: "为什么主极点会被米勒效应放大？",
      includeNote: true,
      includeReferences: true,
      selection: {
        text: "米勒补偿后主极点为 $p_1$",
        line: 3,
        column: 18,
      },
      codexOptions: { model: "gpt-5.4", effort: "medium", fast: false },
    },
  );
  assert.equal(sendRes.status, 202);

  // Idempotent retry with same requestId should not invoke runner twice.
  const dupRes = await request(
    `/note-chat/sessions/${session.id}/turns`,
    "POST",
    {
      requestId: reqId,
      question: "为什么主极点会被米勒效应放大？",
      includeNote: true,
    },
  );
  assert.equal(dupRes.status, 202);

  // Conflicting question on same requestId must fail with 409.
  const conflictRes = await request(
    `/note-chat/sessions/${session.id}/turns`,
    "POST",
    {
      requestId: reqId,
      question: "换一个问题",
      includeNote: true,
    },
  );
  assert.equal(conflictRes.status, 409);

  const completed = await waitForStatus(
    request,
    session.id,
    (s) => s.turns[0]?.status === "completed",
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /米勒补偿后主极点为 \$p_1\$/);
  assert.match(calls[0].prompt, /热噪声谱密度为 \$4kTR\$/);
  assert.equal(completed.turns[0].retrying, false);
  assert.equal(completed.turns[0].error, undefined);
  assert.equal(completed.turns[0].snapshot.references.length, 1);
  assert.equal(completed.turns[0].snapshot.references[0].path, ref.path);
  assert.equal(completed.threadId, "11111111-1111-4111-8111-111111111111");

  // Follow-up turn resumes the same threadId.
  const secondRes = await request(
    `/note-chat/sessions/${session.id}/turns`,
    "POST",
    {
      requestId: randomUUID(),
      question: "右半平面零点怎么消去？",
      includeNote: false,
    },
  );
  assert.equal(secondRes.status, 202);
  const completedSecond = await waitForStatus(
    request,
    session.id,
    (s) => s.turns[1]?.status === "completed",
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1].threadId, "11111111-1111-4111-8111-111111111111");
  assert.equal(completedSecond.turns[1].snapshot.included, false);

  // Chat sessions must live outside the Obsidian vault.
  const vaultEntries = fs.readdirSync(vaultDir);
  assert.ok(!vaultEntries.some((name) => /note-chat/i.test(name)));
});

test("sidebar note chat supports optional context preview and stop/interrupt", async (t) => {
  const runner: NoteChatRunner = async ({ signal, onDispatch, onProgress }) => {
    onDispatch();
    onProgress({ turnId: "turn-stop", text: "部分流式内容" });
    return await new Promise<string>((_resolve, reject) => {
      signal?.addEventListener(
        "abort",
        () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        },
        { once: true },
      );
    });
  };

  const { request, main } = await chatFixture(t, runner);
  const previewRes = await request("/note-chat/context", "POST", {
    notePath: main.path,
    includeNote: true,
    includeReferences: true,
  });
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json();
  assert.ok(preview.previewId);
  assert.equal(preview.snapshot.notePath, main.path);
  assert.equal(preview.snapshot.references.length, 1);

  const { session } = await (
    await request("/note-chat/sessions", "POST", { notePath: main.path })
  ).json();
  const sendRes = await request(
    `/note-chat/sessions/${session.id}/turns`,
    "POST",
    {
      requestId: randomUUID(),
      question: "详细推导一遍",
      includeNote: true,
      includeReferences: true,
      previewId: preview.previewId,
    },
  );
  assert.equal(sendRes.status, 202);

  await waitForStatus(
    request,
    session.id,
    (s) =>
      s.turns[0]?.status === "running" && s.turns[0].answer.includes("部分"),
  );

  const stopRes = await request(
    `/note-chat/sessions/${session.id}/stop`,
    "POST",
  );
  assert.equal(stopRes.status, 200);

  const stopped = await waitForStatus(
    request,
    session.id,
    (s) => s.turns[0]?.status === "interrupted",
  );
  assert.equal(stopped.turns[0].answer, "部分流式内容");
  assert.equal(stopped.turns[0].error, undefined);

  // Reusing a consumed previewId is rejected with 409 PREVIEW_EXPIRED.
  const expiredRes = await request(
    `/note-chat/sessions/${session.id}/turns`,
    "POST",
    {
      requestId: randomUUID(),
      question: "复用旧预览",
      includeNote: true,
      previewId: preview.previewId,
    },
  );
  assert.equal(expiredRes.status, 409);
  assert.equal((await expiredRes.json()).code, "PREVIEW_EXPIRED");

  // Delete session cleanly once stopped.
  const delRes = await request(`/note-chat/sessions/${session.id}`, "DELETE");
  assert.equal(delRes.status, 200);
  const listAfter = await (
    await request("/note-chat/sessions?path=" + encodeURIComponent(main.path))
  ).json();
  assert.equal(listAfter.sessions.length, 0);
});

test("sidebar note chat attaches embedded note images (including short Obsidian wiki names) to Codex", async (t) => {
  const seenImages: { count: number; mimes: string[]; prompt: string }[] = [];
  const runner: NoteChatRunner = async ({
    prompt,
    images = [],
    onDispatch,
  }) => {
    onDispatch();
    seenImages.push({
      count: images.length,
      mimes: images.map((i) => i.mime),
      prompt,
    });
    return "已识读两张规格图。";
  };

  const { vaultDir, service, request } = await chatFixture(t, runner);
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB3sAAAAASUVORK5CYII=",
    "base64",
  );
  const fullImgRel = "KnowledgeWorkbench/Assets/spec-full.png";
  const shortImgRel = "KnowledgeWorkbench/Assets/spec-short.png";
  fs.mkdirSync(path.join(vaultDir, "KnowledgeWorkbench/Assets"), {
    recursive: true,
  });
  fs.writeFileSync(path.join(vaultDir, fullImgRel), pngBytes);
  fs.writeFileSync(path.join(vaultDir, shortImgRel), pngBytes);

  const specNote = service.vault!.create(
    "Spec要求",
    "note",
    `# Spec要求\n\n![[${fullImgRel}]]\n\n![[spec-short.png]]\n`,
  );
  service.vault!.scan();

  const { session } = await (
    await request("/note-chat/sessions", "POST", { notePath: specNote.path })
  ).json();

  // Default includeImages=true sends both embedded images.
  const res1 = await request(
    `/note-chat/sessions/${session.id}/turns`,
    "POST",
    {
      requestId: randomUUID(),
      question: "查看这个spec",
      includeNote: true,
    },
  );
  assert.equal(res1.status, 202);
  const done1 = await waitForStatus(
    request,
    session.id,
    (s) => s.turns[0]?.status === "completed",
  );
  assert.equal(seenImages[0].count, 2);
  assert.deepEqual(seenImages[0].mimes, ["image/png", "image/png"]);
  assert.match(seenImages[0].prompt, /随当前笔记附带的本地图片（共 2 张/);
  assert.equal(done1.turns[0].snapshot.images?.length, 2);

  // Explicitly disabling includeImages sends 0 images.
  const res2 = await request(
    `/note-chat/sessions/${session.id}/turns`,
    "POST",
    {
      requestId: randomUUID(),
      question: "仅按文字总结",
      includeNote: true,
      includeImages: false,
    },
  );
  assert.equal(res2.status, 202);
  const done2 = await waitForStatus(
    request,
    session.id,
    (s) => s.turns[1]?.status === "completed",
  );
  assert.equal(seenImages[1].count, 0);
  assert.equal(done2.turns[1].snapshot.images?.length, 0);
});
