import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync, backup } from "node:sqlite";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { openDatabase } from "../server/database.ts";
import { Vault } from "../server/vault.ts";
import { Captures } from "../server/capture.ts";
import { Processing } from "../server/processing.ts";
import { Paperdesk } from "../server/paperdesk.ts";
import { startService } from "../server/app.ts";
import { requestDigest } from "../server/source-packet.ts";
import { png, packageFile } from "./synthetic-packet.ts";

const blocked = { code: "SOURCE_REVIEW_REQUIRED" };
const stale = { code: "PREVIEW_CHANGED" };
function temporary() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-check-"));
  const dir = path.join(root, "vault"),
    data = path.join(root, "profile");
  fs.mkdirSync(path.join(dir, ".obsidian"), { recursive: true });

  return { root, dir, data };
}
function fixture(t: TestContext, legacy = false, image = false) {
  const { root, dir, data } = temporary(),
    db = openDatabase(data);
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const vault = new Vault(dir, data, db),
    c = new Captures(vault);
  const pkg = packageFile(dir, { legacy, image });
  assert.equal(c.importPaperdesk().imported, 1);
  const source = c.list()[0];
  const p = new Processing(vault, c, async () => {
    throw Error("no provider");
  });
  const reader = new Paperdesk(vault);
  t.mock.method(reader, "verify", async () => ({
    baseUrl: "http://127.0.0.1:1234",
  }));
  t.mock.method(reader, "request", async () => ({
    documentId: pkg.packet.source.documentId,
    pdfSha256: pkg.packet.source.pdfSha256,
    pageCount: 6,
  }));
  const preview = () => p.preview([source.id], [], "codex", "");
  const create = (hash?: string) =>
    p.create([source.id], [], "codex", "", undefined, hash);
  const info = () => c.reviews.inspect(source.id);
  const edit = (before: string, after: string) => {
    const note = vault.read(c.get(source.id).path);
    assert.ok(note.content.includes(before));
    return vault.save(
      note.path,
      note.content.replace(before, after),
      note.hash,
    );
  };
  return {
    ...pkg,
    dir,
    db,
    vault,
    c,
    source,
    p,
    reader,
    preview,
    create,
    info,
    edit,
  };
}
test("migration is atomic, independent of PRAGMA and preserves old positional rows, backups and decisions", async (t) => {
  const { root, data, dir } = temporary();
  const file = path.join(data, "workbench.sqlite");
  let db = openDatabase(data);
  t.after(() => {
    if (db.isOpen) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const v = new Vault(dir, data, db),
    c = new Captures(v),
    p = new Processing(v, c, async () => {
      throw Error("offline");
    });
  const s = c.add({ title: "old" }),
    job = p.create([s.id], [], "codex", "unchanged");
  const draft = p.submit(
    job.id,
    "stable",
    {
      title: "synthetic",
      action: "create",
      markdown: "draft",
      sourceIds: [s.id],
    },
    job.snapshot.inputHash,
  );
  const original = JSON.stringify(job.snapshot);
  v.keepDraft(s.path, "local edit", v.read(s.path).hash);
  c.setDeleted([s.id], true);
  db.prepare("INSERT INTO settings VALUES(?,?)").run("theme", '"ink"');
  db.exec(
    "DROP TABLE source_receipts; DROP TABLE source_versions; DROP TABLE source_review_events; DROP TABLE source_migrations",
  );
  const copy = path.join(root, "restore");
  fs.mkdirSync(copy);
  await backup(db, path.join(copy, "workbench.sqlite"));
  // The SQLite snapshot and the quiescent file portions together form the
  // restore set. Never copy a live WAL database with ordinary file copying.
  fs.cpSync(path.join(data, "drafts"), path.join(copy, "drafts"), {
    recursive: true,
  });
  const restoredDir = path.join(root, "restored-vault");
  fs.cpSync(dir, restoredDir, { recursive: true });
  const verify = (index: DatabaseSync) => {
    assert.equal(
      index.prepare("PRAGMA integrity_check").get()?.integrity_check,
      "ok",
    );
    assert.equal(
      index.prepare("SELECT snapshot FROM jobs WHERE id=?").get(job.id)
        ?.snapshot,
      original,
    );
    assert.equal(
      index.prepare("SELECT status FROM proposals WHERE id=?").get(draft.id)
        ?.status,
      "pending",
    );
    assert.equal(
      index.prepare("SELECT value FROM settings WHERE key='theme'").get()
        ?.value,
      '"ink"',
    );
    assert.ok(
      index.prepare("SELECT * FROM capture_trash WHERE source_id=?").get(s.id),
    );
  };
  const restored = openDatabase(copy);
  try {
    verify(restored);
    const copyVault = new Vault(restoredDir, copy, restored);
    assert.equal(copyVault.read(s.path).draft?.content, "local edit");
    assert.equal(copyVault.read(draft.path).hash, v.read(draft.path).hash);
  } finally {
    restored.close();
  }
  // Force a DDL failure after migration has started. No partial marker or receipt may survive.
  db.exec("CREATE TABLE source_versions(interruption INTEGER)");
  db.close();
  assert.throws(() => openDatabase(data), /already exists/);
  db = new DatabaseSync(file);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('source_receipts','source_migrations')",
      )
      .get()?.n,
    0,
  );
  db.exec("DROP TABLE source_versions");
  db.close();
  db = openDatabase(data);
  verify(db);
  const vault = new Vault(dir, data, db);
  assert.equal(vault.read(s.path).draft?.content, "local edit");
  assert.match(vault.read(draft.path).body || "", /draft/);
  const kit = packageFile(dir, { legacy: true });
  const captures = new Captures(vault);
  captures.importPaperdesk();
  const legacy = captures.list()[0];
  const reader = new Paperdesk(vault);
  t.mock.method(
    reader,
    "sourceUrl",
    async () => "http://127.0.0.1:1234/?page=6",
  );
  const open = await captures.reviews.begin(legacy.id, reader);
  await captures.reviews.confirm(legacy.id, open.ticket, reader);
  const reviewedCopy = path.join(root, "review-copy");
  fs.mkdirSync(reviewedCopy);
  await backup(db, path.join(reviewedCopy, "workbench.sqlite"));
  db.close();
  const rolled = new DatabaseSync(file);
  const later = randomUUID();
  rolled.exec("PRAGMA user_version=1");
  rolled
    .prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?)")
    .run(later, "shared", "codex", "later", null, original);
  rolled
    .prepare("INSERT INTO job_items VALUES(?,?,?,?,?)")
    .run(later, s.id, "pending", null, null);
  rolled
    .prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?,?)")
    .run(randomUUID(), later, "pending", "later.md", "{}", "later", null);
  rolled.close();
  db = openDatabase(data);
  verify(db);
  assert.ok(db.prepare("SELECT id FROM jobs WHERE id=?").get(later));
  const restoredReview = openDatabase(reviewedCopy);
  try {
    for (const current of [db, restoredReview]) {
      assert.equal(
        current.prepare("SELECT count(*) AS n FROM source_migrations").get()?.n,
        1,
      );
      assert.equal(
        current
          .prepare(
            "SELECT count(*) AS n FROM source_review_events WHERE action='confirmed' AND transfer_id=?",
          )
          .get(kit.packet.id)?.n,
        1,
      );
      assert.equal(
        current
          .prepare("SELECT state FROM source_receipts WHERE source_id=?")
          .get(legacy.id)?.state,
        "reviewed",
      );
    }
  } finally {
    restoredReview.close();
  }
});

test("legacy evidence needs a one-use verified page, user edits only require preview, changed evidence invalidates approval", async (t) => {
  const f = fixture(t, true);
  assert.equal(f.info().status, "legacy");
  assert.throws(f.preview, blocked);
  const { ticket, url } = await f.c.reviews.begin(f.source.id, f.reader);
  assert.equal(new URL(url).searchParams.has("capture"), false);
  assert.equal(new URL(url).searchParams.get("page"), "6");
  assert.throws(f.preview, blocked);
  await assert.rejects(
    f.c.reviews.confirm(f.source.id, randomUUID(), f.reader),
    blocked,
  );
  await f.c.reviews.confirm(f.source.id, ticket, f.reader);
  await assert.rejects(
    f.c.reviews.confirm(f.source.id, ticket, f.reader),
    blocked,
  );
  const hash = f.preview().previewHash;
  assert.throws(() => f.create(), stale);
  f.edit("检查供电电压", "我的新评论");
  assert.equal(f.info().status, "reviewed");
  assert.throws(() => f.create(hash), stale);
  const job = f.create(f.preview().previewHash);
  assert.match(job.snapshot.sources[0].text, /我的新评论/);
  f.edit("> VDD = 1.2 V", "> VDD = 1.8 V");
  assert.equal(f.info().status, "conflict");
  assert.throws(f.preview, blocked);
  const second = await f.c.reviews.begin(f.source.id, f.reader);
  f.edit("> VDD = 1.8 V", "> VDD = 1.2 V");
  await assert.rejects(
    f.c.reviews.confirm(f.source.id, second.ticket, f.reader),
    blocked,
  );
  assert.throws(f.preview, blocked);
  assert.equal(
    f.db
      .prepare(
        "SELECT count(*) AS n FROM source_review_events WHERE action='confirmed'",
      )
      .get()?.n,
    1,
  );
});
test("a page outside the verified PDF never grants approval", async (t) => {
  const f = fixture(t, true);
  const opened = await f.c.reviews.begin(f.source.id, f.reader);
  t.mock.method(f.reader, "request", async () => ({
    documentId: f.packet.source.documentId,
    pdfSha256: f.packet.source.pdfSha256,
    pageCount: 5,
  }));
  await assert.rejects(
    f.c.reviews.confirm(f.source.id, opened.ticket, f.reader),
    { code: "SOURCE_CHANGED" },
  );
  assert.equal(f.info().status, "legacy");
  assert.throws(f.preview, blocked);
});
test("known conflicting content survives downgrade, rehash, restore, index rebuild, rename and trash", async (t) => {
  const f = fixture(t);
  const frozen = f.create(f.preview().previewHash);
  f.edit("检查供电电压", "个人评论保留");
  const altered = {
    ...f.packet,
    source: { ...f.packet.source, quote: "VDD = 1.8 V" },
  };
  f.write(altered);
  assert.equal(f.c.importPaperdesk().issues[0].state, "conflict");
  f.write({ ...altered, requestHash: undefined });
  assert.equal(f.info().status, "conflict");
  f.write({ ...altered, requestHash: requestDigest(altered) });
  assert.throws(f.preview, blocked);
  f.write();
  assert.equal(f.info().status, "conflict");
  assert.throws(() => f.p.assertSources(frozen.snapshot), blocked);
  const renamed = "新位置.md";
  fs.renameSync(f.vault.absolute(f.source.path), f.vault.absolute(renamed));
  f.db.exec("DELETE FROM sources; DELETE FROM notes; DELETE FROM notes_fts;");
  assert.equal(f.c.importPaperdesk().imported, 0);
  f.vault.scan();
  assert.equal(f.c.get(f.source.id).path, renamed);
  assert.match(f.c.get(f.source.id).text, /个人评论保留/);
  const other = f.c.add({ title: "另一条" });
  assert.throws(() => f.p.preview([other.id], [renamed], "codex", ""), blocked);
  f.c.setDeleted([f.source.id], true);
  assert.equal(f.c.importPaperdesk().imported, 0);
  assert.equal(f.c.list().length, 1);
  f.c.setDeleted([f.source.id], false);
  assert.equal(f.info().status, "conflict");
  assert.equal(f.c.list().length, 2);
  assert.equal(
    f.p.get(frozen.id).snapshot.inputHash,
    frozen.snapshot.inputHash,
  );
});
test("missing, incomplete, unsupported, unreadable and conflicting files retain distinct diagnoses", (t) => {
  const f = fixture(t, false, true);
  fs.unlinkSync(f.file);
  assert.equal(f.info().status, "missing");
  assert.throws(f.preview, blocked);
  f.write({ schema: "unknown/v2" });
  assert.equal(f.info().status, "unsupported");
  fs.writeFileSync(f.file, "{");
  assert.equal(f.info().status, "incomplete");
  fs.unlinkSync(f.file);
  fs.mkdirSync(f.file);
  assert.equal(f.info().status, "unreadable");
  fs.rmdirSync(f.file);
  f.write();
  assert.equal(f.c.importPaperdesk().imported, 0);
  fs.writeFileSync(f.vault.absolute(f.source.ref.assetPath!), "bad");
  assert.equal(f.info().status, "conflict");
  assert.throws(f.preview, blocked);
  assert.equal(f.info().canReview, false);
  assert.equal(f.c.list().length, 1);
});
test("a changed quote in a pre-upgrade note is caught even on first validation, without rewriting it", (t) => {
  const f = fixture(t);
  f.db.exec(
    "DELETE FROM source_receipts; DELETE FROM source_versions; DELETE FROM source_review_events",
  );
  const note = f.edit("> VDD = 1.2 V", "> VDD = 1.8 V");
  assert.throws(f.preview, blocked);
  assert.equal(f.info().baseline?.source.quote, "VDD = 1.2 V");
  assert.equal(f.vault.read(note.path).hash, note.hash);
  assert.equal(f.info().status, "conflict");
});
test("invalid new quote waits, byte-valid duplicate imports only once, and recovery keeps both versions", (t) => {
  const f = fixture(t);
  const other = packageFile(f.dir);
  other.write({ ...other.packet, comment: "changed" });
  assert.equal(f.c.importPaperdesk().imported, 0);
  other.write();
  assert.equal(f.c.importPaperdesk().imported, 1);
  assert.equal(f.c.importPaperdesk().imported, 0);
  const item = f.c.list().find((c) => c.ref.transferId === other.packet.id)!;
  const info = f.c.reviews.details(item.id);
  assert.equal(info.status, "conflict");
  assert.equal(info.previous.packet.comment, "changed");
  assert.equal(info.baseline?.comment, other.packet.comment);
});

test("old shares, references, image reads, retries, new drafts, acceptance and follow-ups all recheck the packet", async (t) => {
  const { root, dir, data } = temporary();
  const pkg = packageFile(dir, { image: true });
  let calls = 0;
  const service = await startService({
    vaultDir: dir,
    dataDir: data,
    noteChatRunner: async () => {
      calls++;
      return "test";
    },
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const c = service.captures!,
    p = service.processing!,
    vault = service.vault!,
    source = c.list()[0];
  const request = async (route: string, body?: unknown) =>
    fetch(service.baseUrl + "/api" + route, {
      headers: {
        Authorization: "Bearer " + service.token,
        "Content-Type": "application/json",
      },
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
    });
  const preview = p.preview([source.id], [], "codex", "");
  const job = p.create(
    [source.id],
    [],
    "codex",
    "",
    undefined,
    preview.previewHash,
  );
  const other = c.add({ title: "independent" });
  const queued = p.create(
    [source.id],
    [],
    "api",
    "",
    undefined,
    p.preview([source.id], [], "api", "").previewHash,
  );
  const proposal = {
    title: "draft",
    action: "create",
    sourceIds: [source.id],
    markdown: "untouched",
  };
  const draft = p.submit(job.id, "shared", proposal, job.snapshot.inputHash);
  const route = "/mcp/batches/" + job.id;
  assert.equal((await request(route)).status, 200);
  const main = vault.create("other", "concept", "independent");
  const session = service.noteChat!.createSession(main.path);
  const context = {
    notePath: main.path,
    includeReferences: true,
    referencePaths: [source.path],
  };
  const previewChat = await (
    await request("/note-chat/context", context)
  ).json();
  const send = (previewId?: string) =>
    request("/note-chat/sessions/" + session.id + "/turns", {
      ...context,
      requestId: randomUUID(),
      question: "check",
      previewId,
    });
  assert.ok(previewChat.previewId);
  assert.equal((await send()).status, 409);
  const edited = vault.read(source.path);
  vault.save(source.path, edited.content + "personal edit", edited.hash);
  assert.equal((await send(previewChat.previewId)).status, 409);
  vault.save(source.path, edited.content, vault.read(source.path).hash);
  const again = await (await request("/note-chat/context", context)).json();
  pkg.write({ ...pkg.packet, comment: "changed" });
  assert.equal((await send(again.previewId)).status, 409);
  assert.equal((await request("/note-chat/context", context)).status, 409);
  assert.equal(
    (await request("/note-chat/context", { notePath: source.path })).status,
    409,
  );
  assert.throws(
    () => p.preview([other.id], [source.path], "codex", ""),
    blocked,
  );
  assert.throws(
    () =>
      p.create([source.id], [], "codex", "", undefined, preview.previewHash),
    blocked,
  );
  assert.throws(
    () => p.continueWithCodex(draft.id, "more", draft.draftHash!, randomUUID()),
    blocked,
  );
  await assert.rejects(p.run(queued.id), blocked);
  await assert.rejects(
    p.accept(draft.id, "untouched", async () => {
      throw Error("no writing");
    }),
    blocked,
  );
  assert.equal(p.getProposal(draft.id).status, "pending");
  assert.deepEqual(await (await request("/mcp/batches")).json(), []);
  for (const suffix of [
    "",
    "/images/" + source.id,
    "/sources/" + source.id + "/figures",
  ])
    assert.equal((await request(route + suffix)).status, 409);
  assert.equal((await request("/jobs/" + job.id + "/share", {})).status, 409);
  assert.equal(
    (
      await request(route + "/proposals", {
        proposal,
        requestId: "later",
        inputHash: job.snapshot.inputHash,
      })
    ).status,
    409,
  );
  assert.equal(p.proposals().length, 1);
  assert.equal(calls, 0);
  assert.equal(
    (await request("/note?path=" + encodeURIComponent(source.path))).status,
    200,
  );
  pkg.write();
  assert.equal((await request(route)).status, 409);
  assert.equal(c.reviews.inspect(source.id).status, "conflict");
});
test("a queued model dispatch checks again after loading credentials, while completed local output can still recover", async (t) => {
  const f = fixture(t);
  const queued = () =>
    f.p.create(
      [f.source.id],
      [],
      "api",
      "",
      undefined,
      f.p.preview([f.source.id], [], "api", "").previewHash,
    );
  const live = queued(),
    saved = queued();
  const mock = t.mock.method(globalThis, "fetch", async () => {
    throw Error("network forbidden");
  });
  f.p.getProvider = async () => {
    f.write({ ...f.packet, comment: "changed" });
    return {
      baseUrl: "http://127.0.0.1:1",
      model: "test",
      protocol: "responses",
    };
  };
  await f.p.run(live.id);
  while (f.p.running.has(live.id)) await new Promise((r) => setTimeout(r, 10));
  assert.equal(f.p.get(live.id).state, "failed");
  assert.equal(mock.mock.callCount(), 0);
  f.db
    .prepare("UPDATE job_items SET state='done' WHERE job_id=?")
    .run(saved.id);
  const folder = path.join(f.vault.dataDir, "responses");
  fs.mkdirSync(folder, { recursive: true });
  const raw = JSON.stringify({
    drafts: [
      {
        title: "draft",
        action: "create",
        sourceIds: [f.source.id],
        markdown: "recovered",
      },
    ],
  });
  fs.writeFileSync(
    path.join(folder, saved.id + ".json"),
    JSON.stringify({ inputHash: saved.snapshot.inputHash, raw }),
  );
  await f.p.run(saved.id);
  while (f.p.running.has(saved.id)) await new Promise((r) => setTimeout(r, 10));
  assert.equal(f.p.get(saved.id).state, "review");
  const recovered = f.p.proposals()[0];
  assert.equal(recovered.markdown.trim(), "recovered");
  await assert.rejects(
    f.p.accept(recovered.id, "recovered", async () => {
      throw Error("no writing");
    }),
    blocked,
  );
  assert.equal(mock.mock.callCount(), 0);
});
test("recognizable citations, copied metadata, detached identity and recomputed hashes do not bypass the gate", (t) => {
  const f = fixture(t);
  const other = f.c.add({ title: "independent" });
  const linked = f.vault.create(
    "citation",
    "concept",
    "[[" + f.source.path + "]]",
  );
  const hash = f.preview().previewHash;
  f.write({ ...f.packet, requestHash: undefined });
  assert.throws(
    () => f.p.preview([other.id], [linked.path], "codex", ""),
    blocked,
  );
  f.write();
  assert.throws(() => f.create(hash), blocked);
  const note = f.vault.read(f.source.path);
  const renamed = "colliding.md";
  fs.writeFileSync(f.vault.absolute(renamed), note.content);
  f.vault.index(renamed);
  assert.throws(() => f.p.preview([other.id], [renamed], "codex", ""), blocked);
  assert.equal(f.c.get(f.source.id).path, note.path);
  f.vault.save(note.path, "# still readable", note.hash);
  assert.throws(
    () => f.p.preview([other.id], [note.path], "codex", ""),
    blocked,
  );
  assert.match(f.vault.read(note.path).content, /readable/);
});

test("an unchanged approval survives sync unavailability and a reindex, but cannot be transferred to another binding", async (t) => {
  const f = fixture(t, true);
  const first = await f.c.reviews.begin(f.source.id, f.reader);
  f.db
    .prepare("INSERT INTO settings VALUES('paperdesk',?)")
    .run(JSON.stringify({ libraryId: randomUUID(), subdir: "Paperdesk" }));
  await assert.rejects(
    f.c.reviews.confirm(f.source.id, first.ticket, f.reader),
    blocked,
  );
  const second = await f.c.reviews.begin(f.source.id, f.reader);
  await f.c.reviews.confirm(f.source.id, second.ticket, f.reader);
  fs.unlinkSync(f.file);
  assert.throws(f.preview, blocked);
  assert.equal(f.info().status, "missing");
  f.write();
  f.db.exec("DELETE FROM sources; DELETE FROM notes; DELETE FROM notes_fts");
  f.vault.scan();
  assert.equal(f.info().status, "reviewed");
  assert.ok(f.preview().previewHash);
  assert.equal(
    f.db
      .prepare(
        "SELECT COUNT(*) AS n FROM source_review_events WHERE action='confirmed'",
      )
      .get()?.n,
    1,
  );
});
test("unchanged background scans avoid rehashing images but on-use and explicit refresh never use a cached decision", (t) => {
  const f = fixture(t, false, true);
  f.c.importPaperdesk(true);
  const read = t.mock.method(fs, "readFileSync");
  f.c.importPaperdesk(true);
  const count = () =>
    read.mock.calls.filter((call) =>
      String(call.arguments[0]).endsWith("selection.png"),
    ).length;
  assert.equal(count(), 0);
  f.preview();
  assert.ok(count() > 0);
  const before = count();
  f.c.importPaperdesk();
  assert.ok(count() > before);
  read.mock.restore();
  fs.writeFileSync(path.join(f.folder, "selection.png"), "partial");
  assert.equal(f.c.importPaperdesk(true).issues[0].state, "incomplete");
  fs.writeFileSync(path.join(f.folder, "selection.png"), png);
  assert.equal(f.info().status, "conflict");
});
test("frozen citations and note optimization cannot reuse a source that became inconsistent", async (t) => {
  const f = fixture(t);
  const job = f.create(f.preview().previewHash);
  const draft = f.p.submit(
    job.id,
    "verified",
    {
      action: "create",
      title: "citation",
      sourceIds: [f.source.id],
      markdown: "quoted",
    },
    job.snapshot.inputHash,
  );
  const result = await f.p.accept(draft.id, draft.markdown, async (p, c, h) =>
    f.vault.save(p, c, h),
  );
  const other = f.c.add({ title: "plain" });
  const useNote = () => f.p.preview([other.id], [result.path!], "codex", "");
  assert.ok(useNote().sourceChecks);
  f.edit("检查供电电压", "new personal comment");
  assert.ok(useNote().sourceChecks);
  f.p.callLocalCodex = async () => {
    throw Error("no model");
  };
  const optimize = () =>
    f.p.previewNoteOptimization({
      path: result.path!,
      scope: "workbench",
      instruction: "",
      referencePaths: [],
    });
  assert.ok(optimize().sourceChecks);
  f.write({ ...f.packet, comment: "tampered" });
  assert.throws(useNote, blocked);
  assert.throws(optimize, blocked);
});

test("a confirmed source with two live file identities must be resolved and reviewed again", async (t) => {
  const f = fixture(t, true);
  const opened = await f.c.reviews.begin(f.source.id, f.reader);
  await f.c.reviews.confirm(f.source.id, opened.ticket, f.reader);
  const copy = f.vault.absolute("duplicate.md");
  fs.copyFileSync(f.vault.absolute(f.source.path), copy);
  f.vault.scan();
  assert.equal(f.info().canReview, false);
  assert.throws(f.preview, blocked);
  fs.unlinkSync(copy);
  f.vault.scan();
  assert.equal(f.info().status, "conflict");
  assert.throws(f.preview, blocked);
});

test("chat follow-ups recheck prior context even with the current note excluded", async (t) => {
  const { root, dir, data } = temporary(),
    pkg = packageFile(dir);
  let calls = 0;
  const service = await startService({
    vaultDir: dir,
    dataDir: data,
    noteChatRunner: async () => {
      calls++;
      return "synthetic";
    },
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const path = service.captures!.list()[0].path;
  const send = async (route: string, body: unknown) =>
    fetch(service.baseUrl + "/api/note-chat/" + route, {
      headers: {
        Authorization: "Bearer " + service.token,
        "Content-Type": "application/json",
      },
      method: "POST",
      body: JSON.stringify(body),
    });
  const session = service.noteChat!.createSession(path);
  const route = "sessions/" + session.id + "/turns";
  const preview = await (await send("context", { notePath: path })).json();
  assert.equal(
    (
      await send(route, {
        previewId: preview.previewId,
        requestId: randomUUID(),
        question: "one",
      })
    ).status,
    202,
  );
  assert.equal(calls, 1);
  pkg.write({ ...pkg.packet, comment: "changed in the background" });
  const follow = await send(route, {
    includeNote: false,
    question: "two",
    requestId: randomUUID(),
  });
  assert.equal(follow.status, 409);
  assert.equal((await follow.json()).code, "SOURCE_REVIEW_REQUIRED");
  assert.equal(calls, 1);
});

test("draft links cannot introduce an unreviewed source outside the selected batch", async (t) => {
  const f = fixture(t, true);
  const independent = f.c.add({ title: "plain" });
  const job = f.p.create([independent.id], [], "codex", "");
  const draft = {
    title: "test",
    action: "create",
    markdown: "draft",
    sourceIds: [independent.id],
  };
  const link = "[[" + f.source.path + "]]";
  assert.throws(
    () =>
      f.p.submit(
        job.id,
        "new-link",
        { ...draft, markdown: link },
        job.snapshot.inputHash,
      ),
    blocked,
  );
  const saved = f.p.submit(
    job.id,
    "independent",
    draft,
    job.snapshot.inputHash,
  );
  await assert.rejects(
    f.p.accept(saved.id, link, async () => {
      throw Error("no write");
    }),
    blocked,
  );
  assert.equal(f.p.getProposal(saved.id).status, "pending");
});
