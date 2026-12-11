import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { startService } from "../server/app.ts";
import {
  antigravityCliStatusAndCatalog,
  callAntigravityCli,
  callAntigravityNoteChat,
  parseAgyModelsOutput,
} from "../server/antigravity-cli.ts";
import type { NoteChatRunner } from "../server/codex-cli.ts";
import type { NoteChatSession } from "../shared/note-chat.ts";

test("review continuation works on MCP-created proposals with both Codex and Antigravity and preserves attachments", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-dual-review-"));
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  t.after(async () => {
    try {
      await service?.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  const vault = path.join(root, "vault");
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  service = await startService({
    vaultDir: vault,
    dataDir: path.join(root, "profile"),
    desktop: async () => undefined,
  });

  const codexCalls: { threadId?: string; prompt: string }[] = [];
  const agyCalls: { threadId?: string; prompt: string }[] = [];

  service.processing!.callLocalCodex = async (
    prompt,
    _images,
    _signal,
    _profile,
    _options,
    conversation,
  ) => {
    codexCalls.push({ threadId: conversation?.threadId, prompt });
    conversation?.onThread("codex-thread-1");
    conversation?.live?.onDispatch();
    return "Codex 回复：该极点公式在饱和区成立。";
  };
  service.processing!.callLocalAntigravity = async (
    prompt,
    _images,
    _signal,
    _profile,
    _options,
    conversation,
  ) => {
    agyCalls.push({ threadId: conversation?.threadId, prompt });
    conversation?.onThread("agy-conv-1");
    conversation?.live?.onDispatch();
    return JSON.stringify({
      markdown:
        "# 优化稿\n\n已按 Antigravity 审稿意见修订。\n\n[交互图](./lab.interactive.html)\n",
      unresolved: [],
    });
  };

  const { baseUrl, token } = service;
  const auth = {
    Authorization: "Bearer " + token,
    "Content-Type": "application/json",
  };

  const capRes = await fetch(baseUrl + "/api/captures", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "原始材料",
      text: "饱和区跨导 gm = 2*Id/Vov。",
    }),
  });
  const cap: any = await capRes.json();

  const jobRes = await fetch(baseUrl + "/api/jobs", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      sourceIds: [cap.id],
      executor: "codex",
      instruction: "生成测试草稿",
    }),
  });
  const job: any = await jobRes.json();

  const submitRes = await fetch(
    `${baseUrl}/api/mcp/batches/${job.id}/proposals`,
    {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        requestId: "mcp-draft-1",
        inputHash: job.snapshot.inputHash,
        proposal: {
          title: "跨导推导",
          action: "create",
          markdown:
            "# 跨导推导\n\n初稿内容。\n\n[交互图](./lab.interactive.html)\n",
          sourceIds: [cap.id],
          unresolved: [],
          interactiveAttachments: [
            {
              filename: "lab.interactive.html",
              html: "<!doctype html><html><body>Lab</body></html>",
            },
          ],
        },
      }),
    },
  );
  const proposal: any = await submitRes.json();

  // Conversation endpoint works even for MCP-created proposal before any CLI turn.
  const initialConvRes = await fetch(
    `${baseUrl}/api/codex/conversation?jobId=${job.id}&brief=1`,
    { headers: auth },
  );
  assert.equal(initialConvRes.status, 200);

  // Turn 1: Ask Codex about the MCP proposal.
  const chatReq = await fetch(
    `${baseUrl}/api/proposals/${proposal.id}/continue`,
    {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        feedback: "公式在什么条件成立？",
        expectedHash: proposal.draftHash,
        requestId: randomUUID(),
        review: { mode: "chat", executor: "codex-cli" },
      }),
    },
  );
  assert.equal(chatReq.status, 202);
  const chatJob: any = await chatReq.json();
  assert.equal(chatJob.executor, "codex-cli");

  for (let i = 0; i < 60; i++) {
    const conv: any = await (
      await fetch(`${baseUrl}/api/codex/conversation?jobId=${job.id}&brief=1`, {
        headers: auth,
      })
    ).json();
    if (conv.turns.at(-1)?.state === "completed") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(codexCalls.length, 1);

  // Turn 2: Switch to Antigravity to revise the draft.
  const revReq = await fetch(
    `${baseUrl}/api/proposals/${proposal.id}/continue`,
    {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        feedback: "按审稿意见修订",
        expectedHash: proposal.draftHash,
        requestId: randomUUID(),
        review: {
          mode: "revision",
          executor: "antigravity-cli",
          comments: [{ text: "补充饱和区假设" }],
        },
      }),
    },
  );
  assert.equal(revReq.status, 202);
  const revJob: any = await revReq.json();
  assert.equal(revJob.executor, "antigravity-cli");

  let updatedProposals: any[] = [];
  for (let i = 0; i < 60; i++) {
    updatedProposals = await (
      await fetch(`${baseUrl}/api/proposals`, { headers: auth })
    ).json();
    if (updatedProposals.length >= 2) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const jobsAfter: any[] = await (
    await fetch(`${baseUrl}/api/jobs`, { headers: auth })
  ).json();
  const revAfter = jobsAfter.find((j) => j.id === revJob.id);
  assert.equal(revAfter?.state, "review", `revAfter error: ${revAfter?.error}`);
  assert.equal(agyCalls.length, 1);
  // Antigravity must NOT receive Codex's threadId.
  assert.equal(agyCalls[0].threadId, undefined);
  const newDraft = updatedProposals.find((p) => p.id !== proposal.id);
  assert.ok(newDraft);
  assert.equal(newDraft.interactiveAttachments?.length, 1);
  assert.equal(
    newDraft.interactiveAttachments[0].filename,
    "lab.interactive.html",
  );

  const finalConv: any = await (
    await fetch(`${baseUrl}/api/codex/conversation?jobId=${job.id}&brief=1`, {
      headers: auth,
    })
  ).json();
  assert.equal(finalConv.turns.length, 3);
  assert.equal(finalConv.turns[1].executor, "codex-cli");
  assert.equal(finalConv.turns[2].executor, "antigravity-cli");
});

test("sidebar note chat supports switching between Codex and Antigravity with isolated threads", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-dual-chat-"));
  const vault = path.join(root, "vault");
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  const service = await startService({
    vaultDir: vault,
    dataDir: path.join(root, "profile"),
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const note = service.vault!.create("测试笔记", "note", "# 测试\n\n内容。");
  service.vault!.scan();

  const seen: { engine: string; threadId?: string; prompt: string }[] = [];
  const makeRunner =
    (engine: string, tid: string): NoteChatRunner =>
    async ({ threadId, onThread, prompt, onDispatch }) => {
      seen.push({ engine, threadId, prompt });
      onThread(threadId || tid);
      onDispatch();
      return `${engine} 回答`;
    };

  // Replace noteChat runners via a fresh NoteChatService instance test on app route isn't needed if we test NoteChatService directly:
  const { NoteChatService } = await import("../server/note-chat.ts");
  const chat = new NoteChatService(service.vault!, path.join(root, "nc"), {
    "codex-cli": makeRunner("codex", "codex-t1"),
    "antigravity-cli": makeRunner("antigravity", "agy-t1"),
  });

  const session = chat.createSession(note.path);
  chat.sendTurn(session.id, {
    requestId: randomUUID(),
    question: "第一问",
    includeNote: true,
    includeImages: false,
    includeReferences: false,
    engine: "codex-cli",
  });
  await new Promise((r) => setTimeout(r, 80));

  chat.sendTurn(session.id, {
    requestId: randomUUID(),
    question: "第二问换 Antigravity",
    includeNote: true,
    includeImages: false,
    includeReferences: false,
    engine: "antigravity-cli",
  });
  await new Promise((r) => setTimeout(r, 80));

  const saved: NoteChatSession = chat.getSession(session.id);
  assert.equal(saved.turns.length, 2);
  assert.equal(saved.turns[0].engine, "codex-cli");
  assert.equal(saved.turns[1].engine, "antigravity-cli");
  assert.equal(saved.threadIds?.["codex-cli"], "codex-t1");
  assert.equal(saved.threadIds?.["antigravity-cli"], "agy-t1");
  assert.equal(seen[1].threadId, undefined);
  assert.match(seen[1].prompt, /前序对话摘录/);
});

test("antigravity-cli parses models and executes stream-json turns via fake agy binary", async (t) => {
  const parsed = parseAgyModelsOutput(
    "\r⠋ Fetching...\r\x1b[2Kgemini-4-neon-high  Gemini 4 Neon (High)\nclaude-sonnet-5-5-medium  Claude Sonnet 5.5 (Medium)\ncustom-model  Custom Model\n",
  );
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0].efforts, []);
  assert.deepEqual(parsed[2].efforts, ["low", "medium", "high", "xhigh"]);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-fake-agy-"));
  const prevEnv = process.env.KWB_AGY_CLI;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.KWB_AGY_CLI;
    else process.env.KWB_AGY_CLI = prevEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const isWin = process.platform === "win32";
  const scriptPath = path.join(root, "fake-agy.mjs");
  fs.writeFileSync(
    scriptPath,
    [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      "if (args[0] === 'models') {",
      "  process.stdout.write('\\r⠋ Fetching...\\ngemini-4-neon-high  Gemini 4 Neon (High)\\n');",
      "  process.exit(0);",
      "}",
      "const convArg = args.find((a, i) => args[i - 1] === '--conversation') || '';",
      "const printArg = args.find((a) => a.startsWith('--print=')) || '';",
      "const cid = convArg || '11111111-2222-4333-8444-555555555555';",
      "process.stdout.write(JSON.stringify({ event: 'init', conversation_id: cid }) + '\\n');",
      "process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: '你好' } }) + '\\n');",
      "process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: '你好：' + printArg.slice(8, 28) } }) + '\\n');",
    ].join("\n"),
    { mode: 0o755 },
  );

  let fakeBin = scriptPath;
  if (isWin) {
    fakeBin = path.join(root, "fake-agy.cmd");
    fs.writeFileSync(fakeBin, `@echo off\r\nnode "${scriptPath}" %*\r\n`);
  }
  process.env.KWB_AGY_CLI = fakeBin;

  const catalogRes = await antigravityCliStatusAndCatalog(true);
  assert.equal(catalogRes.status, "ready");
  assert.equal(catalogRes.catalog?.models[0].id, "gemini-4-neon-high");

  const workspace = path.join(root, "ws");
  let capturedThread = "";
  const chatOut = await callAntigravityNoteChat({
    workspace,
    onThread: (id) => {
      capturedThread = id;
    },
    requestId: "req-1",
    prompt: "测试问题",
    options: { model: "gemini-4-neon-high", fast: false },
    onDispatch: () => {},
    onProgress: () => {},
    onRetry: () => {},
  });
  assert.equal(capturedThread, "11111111-2222-4333-8444-555555555555");
  assert.match(chatOut, /^你好：/);

  const cliOut = await callAntigravityCli(
    "整理这条材料",
    [],
    undefined,
    undefined,
    { model: "gemini-4-neon-high", fast: false },
    {
      workspace,
      threadId: capturedThread,
      onThread: () => {},
    },
  );
  assert.match(cliOut, /^你好：/);
});
