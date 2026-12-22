import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { startService } from "../server/app.ts";
import { atomicWrite } from "../server/files.ts";
import type { NoteChatRunner } from "../server/codex-cli.ts";

test("NoteChat throttles streaming progress writes and caches unchanged session listings", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-hotspots-chat-"));
  const vaultDir = path.join(root, "vault");
  const dataDir = path.join(root, "profile");
  fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });

  const runner: NoteChatRunner = async ({ onDispatch, onProgress }) => {
    onDispatch();
    let acc = "";
    for (let i = 1; i <= 25; i++) {
      acc += `chunk-${i} `;
      onProgress({ turnId: "turn-stream", text: acc });
    }
    return acc.trim();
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

  const noteA = service.vault!.create("热点测试A", "note", "# A\n\n内容A");
  const noteB = service.vault!.create("热点测试B", "note", "# B\n\n内容B");
  const chat = service.noteChat!;

  // Create several sessions across different notes to verify listSessions indexing.
  const sessionA = chat.createSession(noteA.path, "会话A");
  for (let i = 0; i < 6; i++) chat.createSession(noteB.path, `会话B-${i}`);

  // Warm list cache once, then assert repeated listSessions reads zero session JSON files.
  assert.equal(chat.listSessions(noteA.path).length, 1);
  assert.equal(chat.listSessions(noteB.path).length, 6);
  const readSpy = t.mock.method(fs, "readFileSync");
  assert.equal(chat.listSessions(noteA.path).length, 1);
  assert.equal(chat.listSessions(noteB.path).length, 6);
  const sessionReads = readSpy.mock.calls.filter((call) =>
    String(call.arguments[0]).includes("note-chat"),
  );
  assert.equal(sessionReads.length, 0);
  readSpy.mock.restore();

  // Spy writes during a 25-chunk streaming turn: throttled far below 25 disk writes.
  const writeSpy = t.mock.method(fs, "writeFileSync");
  chat.sendTurn(sessionA.id, {
    requestId: randomUUID(),
    question: "流式节流验证",
    includeNote: true,
    includeImages: false,
    includeReferences: false,
  });
  const deadline = Date.now() + 3000;
  let finalSession = chat.getSession(sessionA.id);
  while (
    finalSession.turns[0]?.status !== "completed" &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 15));
    finalSession = chat.getSession(sessionA.id);
  }
  assert.equal(finalSession.turns[0]?.status, "completed");
  assert.match(finalSession.turns[0].answer, /chunk-25/);
  const sessionWrites = writeSpy.mock.calls.filter((call) =>
    String(call.arguments[0]).includes(sessionA.id),
  );
  // Expect initial turn write + dispatch + completion (<= 6), NOT 25+ unthrottled progress writes.
  assert.ok(
    sessionWrites.length <= 6,
    `expected throttled writes <= 6, got ${sessionWrites.length}`,
  );
  writeSpy.mock.restore();

  // Verify the completed answer was durably flushed to disk.
  const onDisk = JSON.parse(
    fs.readFileSync(
      path.join(
        dataDir,
        "vaults",
        service.vaultId!,
        "note-chat",
        "sessions",
        `${sessionA.id}.json`,
      ),
      "utf8",
    ),
  );
  assert.equal(onDisk.turns[0].status, "completed");
  assert.match(onDisk.turns[0].answer, /chunk-25/);
});

test("Processing.proposals avoids redundant SQL writes, double file reads, and N+1 revision queries", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-hotspots-prop-"));
  const vaultDir = path.join(root, "vault");
  const dataDir = path.join(root, "profile");
  fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });

  const service = await startService({ vaultDir, dataDir });
  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const c = service.captures!;
  const p = service.processing!;
  const item = c.add({ title: "源材料", text: "测试提案列表性能" });
  const job = p.create([item.id], [], "codex", "生成多份待审稿");
  for (let i = 0; i < 8; i++) {
    p.submit(
      job.id,
      `req-${i}`,
      {
        title: `草稿-${i}`,
        action: "create",
        sourceIds: [item.id],
        markdown: `# 草稿-${i}\n\n内容 ${i}`,
      },
      job.snapshot.inputHash,
    );
  }

  const prepareSpy = t.mock.method(service.db!, "prepare");
  const readSpy = t.mock.method(fs, "readFileSync");
  const listed = p.proposals();
  assert.equal(listed.length, 8);

  const sqls = prepareSpy.mock.calls.map((c) => String(c.arguments[0]));
  const updates = sqls.filter((s) => /^UPDATE proposals/i.test(s.trim()));
  const revisionQueries = sqls.filter((s) => s.includes("codexFollowUp"));
  // Zero redundant UPDATE proposals when state matches Markdown; constant 2 batch queries for revisions (not 16).
  assert.equal(updates.length, 0);
  assert.equal(revisionQueries.length, 2);

  // Each draft markdown file should be read once by vault.read, not twice.
  const draftReads = readSpy.mock.calls.filter((call) =>
    /[\\/]Drafts[\\/]/.test(String(call.arguments[0])),
  );
  assert.equal(draftReads.length, 8);
  prepareSpy.mock.restore();
  readSpy.mock.restore();
});

test("Vault.linkPaths caches scoped parent walks for reads and refreshes on mutations", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-hotspots-links-"));
  const vaultRoot = path.join(root, "vault");
  fs.mkdirSync(path.join(vaultRoot, ".obsidian"), { recursive: true });
  atomicWrite(path.join(vaultRoot, "ParentNote.md"), "# Parent");
  atomicWrite(
    path.join(vaultRoot, "KnowledgeWorkbench", "Cards", "Inside.md"),
    "# Inside\n\n[[ParentNote]]",
  );

  const service = await startService({
    vaultDir: path.join(vaultRoot, "KnowledgeWorkbench"),
    dataDir: path.join(root, "profile"),
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const vault = service.vault!;
  // First read populates cache.
  assert.equal(
    vault.resolveLink(
      "ParentNote",
      "KnowledgeWorkbench/Cards/Inside.md",
      "wiki",
    ),
    "ParentNote.md",
  );

  // Subsequent reads within TTL hit cache without walking the parent vault directory again.
  const readdirSpy = t.mock.method(fs, "readdirSync");
  for (let i = 0; i < 5; i++) {
    assert.equal(
      vault.resolveLink(
        "ParentNote",
        "KnowledgeWorkbench/Cards/Inside.md",
        "wiki",
      ),
      "ParentNote.md",
    );
  }
  assert.equal(readdirSpy.mock.callCount(), 0);

  // Explicit fresh=true bypasses cache and discovers newly created parent files immediately.
  atomicWrite(path.join(vaultRoot, "FreshParent.md"), "# Fresh");
  assert.ok(vault.linkPaths({ fresh: true }).includes("FreshParent.md"));
  assert.ok(readdirSpy.mock.callCount() > 0);
  readdirSpy.mock.restore();
});
