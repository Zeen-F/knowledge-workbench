import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { exchangeVersions } from "./exchange-versions.mjs";
import { startService } from "../server/app.ts";
import { png } from "../tests/synthetic-packet.ts";

const xi = fs.realpathSync(
  path.resolve(process.argv[2] || "../PDF_Vibecoding"),
);
const readXi = (file) => import(pathToFileURL(path.join(xi, file)).href);
const { clearInheritedTestStorage } = await readXi("scripts/test-isolated.mjs");
clearInheritedTestStorage();
delete process.env.KWB_DISABLE_ANSWER_IMPORT;
delete process.env.XIREADER_DISABLE_ANSWER_EXPORT;
const { createApp } = await readXi("server/app.mjs");
const { mockCodex } = await readXi("tests/fixtures/codex-rpc.mjs");

const { priorReader, priorWorkbench, reviewWorkbench, priorAI } =
  await exchangeVersions(xi);

const exportsApi = "/integrations/knowledge/export";
const answersApi = "/integrations/knowledge/answer";
const text = "Reading with intention";
const answer = "Synthetic interpretation, still awaiting review.";
const comment = "Separate human comment";
const blocked = { code: "SOURCE_REVIEW_REQUIRED" };

async function withReader(dir, create, run) {
  const mock = mockCodex();
  const runtime = create({
    vaultDir: path.join(dir, "vault"),
    dataDir: path.join(dir, "reader"),
    codexOptions: { runtimeFactory: async () => mock.rpc },
  });
  let server;
  try {
    await runtime.ready;
    server = runtime.app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port;
    const request = (route, body) =>
      fetch(
        base + "/api" + route,
        body === undefined
          ? {}
          : {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            },
      );
    const json = async (route, body, status) => {
      const response = await request(route, body);
      const value = await response.json();
      assert.ok(
        status ? response.status === status : response.ok,
        route + " " + JSON.stringify(value),
      );
      return value;
    };
    return await run({ json, request, mock, base });
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await runtime.close();
  }
}

async function startTurn(json, doc) {
  const { libraryId } = await json("/plugin/status");
  const { id: documentId, pdfSha256 } = doc;
  const route = "/documents/" + documentId + "/codex";
  const { session } = await json(
    route + "/sessions",
    {
      libraryId,
      pdfSha256,
      ownerId: randomUUID(),
      requestId: randomUUID(),
    },
    201,
  );
  const capture = {
    libraryId,
    documentId,
    pdfSha256,
    capturedAt: Date.now(),
    page: 1,
    visible: [],
    selection: null,
    annotationId: null,
    includeContext: true,
    mode: "follow",
  };
  const { previewId } = await json(route + "/context", { libraryId, capture });
  const turnRequestId = randomUUID();
  const run = await json(route + "/sessions/" + session.id + "/turns", {
    libraryId,
    requestId: turnRequestId,
    previewId,
    capture,
    question: "private test question",
  });
  return {
    session: run.session,
    libraryId,
    route: route + "/sessions/" + session.id,
    turnRequestId,
  };
}

async function exportAnswer({ json, request, mock }, doc) {
  const { session, turnRequestId } = await startTurn(json, doc);
  const documentId = doc.id;
  mock.finish(session.threadId, answer);
  const ref = { documentId, sessionId: session.id, turnRequestId, itemId: "a" };
  const { previewHash } = await json(answersApi + "/preview", ref);
  const payload = { ...ref, previewHash, comment };
  process.env.XIREADER_DISABLE_ANSWER_EXPORT = "1";
  try {
    await json(answersApi, payload, 409);
  } finally {
    delete process.env.XIREADER_DISABLE_ANSWER_EXPORT;
  }
  // Defer consuming the first acknowledgement until after retry and receipt.
  const late = await request(answersApi, payload);
  assert.equal(late.status, 201);
  const retry = await json(answersApi, payload, 200);
  assert.equal(retry.duplicate, true);
  assert.equal(mock.calls.filter((c) => c.method === "turn/start").length, 1);
  return { id: retry.id, payload, late };
}

async function produce(dir, create) {
  const vault = path.join(dir, "vault");
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  fs.copyFileSync(
    path.join(xi, "public/examples/reading-demo.pdf"),
    path.join(vault, "sample.pdf"),
  );
  return withReader(dir, create, async (reader) => {
    const { json } = reader;
    const { document } = await json("/vault/pdfs/open", { path: "sample.pdf" });
    const payload = {
      documentId: document.id,
      page: 1,
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.2 }],
      quote: text,
      comment: "Human note",
      requestId: randomUUID(),
    };
    const selection = await json(exportsApi, payload, 201);
    const region = await json(
      exportsApi,
      {
        ...payload,
        page: 2,
        quote: "",
        image: png.toString("base64"),
        requestId: randomUUID(),
      },
      201,
    );
    assert.equal((await json(exportsApi, payload, 200)).id, selection.id);
    const saved =
      create === createApp ? await exportAnswer(reader, document) : null;
    const folder = path.join(vault, "Paperdesk/Exports");
    assert.equal(fs.readdirSync(folder).length, saved ? 3 : 2);
    const file = (id) => path.join(folder, id, "manifest.json");
    return { selection: selection.id, region: region.id, payload, saved, file };
  });
}

async function withWorkbench(dir, start, run) {
  const service = await start({
    vaultDir: path.join(dir, "vault"),
    dataDir: path.join(dir, "workbench"),
  });
  try {
    return await run(service);
  } finally {
    await service.close();
  }
}

function ordinary(w, batch) {
  const list = w.captures.list();
  const byId = (id) => list.find((c) => c.ref.transferId === id);
  const selection = byId(batch.selection);
  const region = byId(batch.region);
  assert.equal(selection.ref.paperdesk.quote, text);
  assert.match(selection.text, /Human note/);
  assert.equal(region.ref.paperdesk.page, 2);
  assert.deepEqual(w.captures.image(region.ref), png);
  assert.equal(w.captures.importPaperdesk().imported, 0);
  if (w.captures.reviews) {
    assert.equal(
      w.captures.reviews.receipt(batch.selection).source_id,
      selection.id,
    );
    assert.equal(w.captures.reviews.receipt(batch.region).source_id, region.id);
  }
  return { selection: selection.id, region: region.id };
}

function importedAnswer(w, batch) {
  const id = w.captures.reviews.receipt(batch.saved.id).source_id;
  const result = w.captures.get(id);
  assert.equal(result.ref.kind, "ai-answer");
  assert.equal(result.ref.paperdesk, undefined);
  assert.equal(result.ref.aiAnswer.page, 1);
  assert.ok(result.text.includes(answer) && result.text.includes(comment));
  assert.doesNotMatch(result.text, /private test question/);
  assert.equal(w.captures.reviews.inspect(id).status, "valid");
  assert.equal(w.captures.list().length, 3);
  assert.equal(w.captures.importPaperdesk().imported, 0);
  return id;
}

// Exercise a partial rollout on one live pair of synthetic directories. Check
// persisted values, not only what the current index happens to display.
function durableState(w) {
  const rows = (query) => w.db.prepare(query).all();
  const files = w.captures
    .list()
    .concat(w.processing.proposals())
    .map(({ path }) => path)
    .sort();
  return {
    notes: files.map((name) => [name, w.vault.read(name).content]),
    jobs: rows("SELECT id,snapshot,state FROM jobs ORDER BY id"),
    drafts: rows("SELECT * FROM proposals ORDER BY id"),
    receipts: rows("SELECT * FROM source_receipts ORDER BY transfer_id"),
    events: rows("SELECT * FROM source_review_events ORDER BY sequence"),
  };
}

async function legacyAndRollback(dir, batch) {
  // Some older archives predate requestHash, although the pinned sender has it.
  const file = batch.file(batch.selection);
  const legacy = JSON.parse(fs.readFileSync(file, "utf8"));
  delete legacy.requestHash;
  const original = JSON.stringify(legacy);
  fs.writeFileSync(file, original);
  const before = await withWorkbench(dir, priorWorkbench, (w) =>
    ordinary(w, batch),
  );
  const state = await withWorkbench(dir, startService, async (w) => {
    assert.deepEqual(ordinary(w, batch), before);
    const { selection: id } = before;
    const reviews = w.captures.reviews;
    const preview = () => w.processing.preview([id], [], "codex", "");
    assert.equal(reviews.inspect(id).status, "legacy");
    assert.throws(preview, blocked);
    await withReader(dir, priorReader, async ({ base, json }) => {
      await w.paperdesk.bind(base);
      const { ticket, url } = await reviews.begin(id, w.paperdesk);
      assert.equal(new URL(url).searchParams.get("page"), "1");
      assert.throws(preview, blocked);
      await reviews.confirm(id, ticket, w.paperdesk);
      assert.equal(reviews.inspect(id).status, "reviewed");
      const job = w.processing.create(
        [id],
        [],
        "codex",
        "",
        undefined,
        preview().previewHash,
      );
      const draft = w.processing.submit(
        job.id,
        randomUUID(),
        {
          title: "Rollback draft",
          action: "create",
          sourceIds: [id],
          markdown: "Synthetic pending draft",
        },
        job.snapshot.inputHash,
      );
      assert.equal(draft.status, "pending");
      const extra = await json(
        exportsApi,
        {
          ...batch.payload,
          requestId: randomUUID(),
          comment: "Post-upgrade note",
        },
        201,
      );
      assert.equal(w.captures.importPaperdesk().imported, 1);
      assert.ok(reviews.receipt(extra.id).source_id);
    });
    const frozen = durableState(w);
    assert.equal(
      frozen.events.filter((e) => e.action === "confirmed").length,
      1,
    );
    return frozen;
  });
  for (const start of [reviewWorkbench, startService]) {
    await withWorkbench(dir, start, (w) => {
      assert.deepEqual(ordinary(w, batch), before);
      assert.equal(
        w.captures.reviews.inspect(before.selection).status,
        "reviewed",
      );
      assert.equal(w.processing.proposals()[0].status, "pending");
      assert.deepEqual(durableState(w), state);
      if (start === startService) {
        fs.writeFileSync(file, original.replace(text, "Changed quote"));
        assert.equal(w.captures.importPaperdesk().issues[0].state, "conflict");
        fs.writeFileSync(file, original);
        assert.throws(
          () => w.processing.preview([before.selection], [], "codex", ""),
          blocked,
        );
        assert.deepEqual(durableState(w).jobs, state.jobs);
      }
    });
  }
}

async function pendingThenUpgrade(dir, batch) {
  const file = batch.file(batch.saved.id);
  const packet = fs.readFileSync(file);
  const before = await withWorkbench(dir, priorWorkbench, (w) => {
    const ids = ordinary(w, batch);
    assert.deepEqual(w.captures.importPaperdesk().pending, [batch.saved.id]);
    assert.equal(w.captures.list().length, 2);
    for (const capture of w.captures.list()) {
      assert.ok(
        !capture.text.includes(answer) && !capture.text.includes(comment),
      );
    }
    return ids;
  });
  await withWorkbench(dir, reviewWorkbench, (w) => {
    assert.deepEqual(ordinary(w, batch), before);
    assert.deepEqual(w.captures.importPaperdesk().pending, [batch.saved.id]);
    assert.equal(
      w.captures.reviews.receipt(batch.saved.id).state,
      "unsupported",
    );
  });
  process.env.KWB_DISABLE_ANSWER_IMPORT = "1";
  try {
    await withWorkbench(dir, startService, (w) => {
      assert.deepEqual(ordinary(w, batch), before);
      assert.deepEqual(w.captures.importPaperdesk().pending, [batch.saved.id]);
      assert.equal(w.captures.reviews.owner(batch.saved.id), undefined);
    });
  } finally {
    delete process.env.KWB_DISABLE_ANSWER_IMPORT;
  }
  assert.deepEqual(fs.readFileSync(file), packet);
  await withWorkbench(dir, startService, async (w) => {
    assert.deepEqual(ordinary(w, batch), before);
    importedAnswer(w, batch);
    assert.equal((await batch.saved.late.json()).id, batch.saved.id);
    assert.deepEqual(fs.readFileSync(file), packet);
  });
}

async function rollbackAI(dir, batch) {
  const { payload, id } = batch.saved;
  const file = batch.file(id);
  // Only the intent has synced. Neither rolling back nor reopening a preview
  // should recreate a missing manifest or infer consent to send again.
  const held = path.join(dir, "delayed-manifest.json");
  const intent = path.join(path.dirname(file), ".request.json");
  const digest = fs.readFileSync(intent);
  fs.renameSync(file, held);
  await withReader(dir, priorAI, async ({ json, mock }) => {
    const { document } = await json("/vault/pdfs/open", { path: "sample.pdf" });
    assert.match((await json(answersApi, payload, 409)).error, /AI 组件不支持/);
    assert.equal(fs.existsSync(file), false);
    assert.equal(mock.calls.length, 0);
    const first = await startTurn(json, document);
    const second = await startTurn(json, document);
    assert.notEqual(first.session.threadId, second.session.threadId);
    const { session } = await json(second.route + "/stop", {
      libraryId: second.libraryId,
    });
    assert.equal(session.turns[0].status, "interrupted");
    mock.finish(first.session.threadId, "Only in the first session");
    const read = async (turn) =>
      (await json(turn.route + "?libraryId=" + turn.libraryId)).session
        .turns[0];
    assert.equal(
      (await read(first)).items[0].text,
      "Only in the first session",
    );
    assert.equal((await read(second)).items.length, 0);
    assert.equal(mock.calls.filter((c) => c.method === "turn/start").length, 2);
    assert.equal(
      mock.calls.filter((c) => c.method === "turn/interrupt").length,
      1,
    );
  });
  await withReader(dir, createApp, async ({ json, mock }) => {
    const { comment: unused, previewHash, ...ref } = payload;
    const preview = await json(answersApi + "/preview", ref);
    assert.equal(preview.saved, false);
    assert.equal(preview.previewHash, previewHash);
    assert.equal(mock.calls.length, 0);
  });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readFileSync(intent), digest);
  fs.renameSync(held, file);
  assert.equal(
    fs.readdirSync(path.join(dir, "vault", "Paperdesk/Exports")).length,
    3,
  );
}

async function retryAndRebuild(dir, batch) {
  const { saved } = batch;
  const id = await withWorkbench(dir, startService, async (w) => {
    ordinary(w, batch);
    const id = importedAnswer(w, batch);
    const receipt = w.captures.reviews.receipt(saved.id);
    assert.equal((await saved.late.json()).id, saved.id);
    await withReader(dir, createApp, async ({ json, mock }) => {
      const retry = await json(answersApi, saved.payload, 200);
      assert.equal(retry.id, saved.id);
      assert.equal(retry.duplicate, true);
      assert.equal(
        mock.calls.filter((c) => c.method === "turn/start").length,
        0,
      );
    });
    assert.equal(importedAnswer(w, batch), id);
    assert.deepEqual(w.captures.reviews.receipt(saved.id), receipt);
    w.captures.setDeleted([id], true);
    return id;
  });
  await withWorkbench(dir, startService, (w) => {
    assert.deepEqual(
      w.captures.list(true).map((item) => item.id),
      [id],
    );
    w.db.exec("DELETE FROM sources; DELETE FROM notes; DELETE FROM notes_fts;");
    assert.equal(w.captures.importPaperdesk().imported, 0);
    w.vault.scan();
    assert.equal(w.captures.list().length, 2);
    assert.deepEqual(
      w.captures.list(true).map((item) => item.id),
      [id],
    );
    w.captures.setDeleted([id], false);
    assert.equal(importedAnswer(w, batch), id);
    const file = batch.file(saved.id);
    const original = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, original.replace(answer, "Changed answer"));
    assert.equal(w.captures.importPaperdesk().issues[0].state, "conflict");
    fs.writeFileSync(file, original);
    assert.throws(() => w.processing.preview([id], [], "codex", ""), blocked);
    assert.equal(w.captures.list().length, 3);
  });
}

const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "kwb-exchange-")),
);
try {
  const control = path.join(root, "control");
  const baseline = await produce(control, priorReader);
  await withWorkbench(control, priorWorkbench, (w) => {
    ordinary(w, baseline);
    assert.equal(w.captures.list().length, 2);
    assert.deepEqual(w.captures.importPaperdesk().pending, []);
  });
  console.log("PASS old → old: offline text and image");
  const upgrade = path.join(root, "upgrade");
  await legacyAndRollback(upgrade, await produce(upgrade, priorReader));
  console.log(
    "PASS old → new: review, new note and draft, 1.4 rollback, re-upgrade, conflict",
  );
  const pending = path.join(root, "pending");
  await pendingThenUpgrade(pending, await produce(pending, createApp));
  console.log(
    "PASS new → old: ordinary captures, pending answer retained until upgrade",
  );
  const retry = path.join(root, "retry");
  const batch = await produce(retry, createApp);
  await rollbackAI(retry, batch);
  console.log(
    "PASS AI-only rollback: isolated sessions, stop, no replay after upgrade",
  );
  await retryAndRebuild(retry, batch);
  console.log(
    "PASS new → new: independent answer, delayed reply, restart, trash, rebuild and conflict",
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
