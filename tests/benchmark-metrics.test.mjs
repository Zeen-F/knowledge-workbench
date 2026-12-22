import test from "node:test";
import assert from "node:assert/strict";
import fs, { openSync, readFileSync, closeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { benchmark, warmups, samples } from "../scripts/benchmark-metrics.mjs";

test("performance probes count fd, path and prepared-statement operations once and only during collection", async (t) => {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "kwb-probe-")),
  );
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const meter = benchmark(root, "fixture", 2);
  const note = path.join(root, "note.md"),
    pdf = path.join(root, "file.pdf"),
    other = path.join(root, "other.md");
  for (const file of [note, pdf, other]) fs.writeFileSync(file, "synthetic");
  meter.track(note, "one");
  meter.track(pdf, "one", { pdf: true });
  meter.track(other, "two", { unrelated: true });
  const sql = "SELECT 'a' AS id, 'ref' AS ref, 'body' AS text";
  const get = db.prepare(sql);
  let runs = 0;
  await meter.measure(
    "probe",
    () => {
      runs++;
      const fd = openSync(note, "r");
      try {
        readFileSync(fd);
      } finally {
        closeSync(fd);
      }
      readFileSync(other);
      fs.readFileSync(pdf, "utf8");
      db.exec("BEGIN");
      get.get();
      get.all();
      db.prepare("SELECT 1").get();
      db.exec("COMMIT");
    },
    () => fs.readFileSync(note),
  );
  assert.equal(runs, warmups + 2 * samples);
  const { ms, ...result } = meter.results[0];
  assert.equal(ms.samples.length, samples);
  assert.equal(
    ms.median,
    [...ms.samples].sort((a, b) => a - b)[Math.floor(samples / 2)],
  );
  assert.deepEqual(result, {
    suite: "fixture",
    size: 2,
    name: "probe",
    requests: 0,
    opens: 3,
    noteOpens: 2,
    otherNoteOpens: 1,
    pdfOpens: 1,
    documents: 2,
    sql: 5,
    sourceRows: 2,
    sources: 1,
    varying: {},
  });
});

test("failed measurements release all global instrumentation", async () => {
  const saved = [
    fs.openSync,
    fs.readFileSync,
    fs.writeFileSync,
    DatabaseSync.prototype.exec,
    StatementSync.prototype.get,
  ];
  const meter = benchmark(os.tmpdir(), "fixture", 1);
  let calls = 0;
  await assert.rejects(
    meter.measure("failure", () => {
      if (++calls === warmups + samples + 1) throw Error("injected");
    }),
    /injected/,
  );
  assert.deepEqual(
    [
      openSync,
      readFileSync,
      fs.writeFileSync,
      DatabaseSync.prototype.exec,
      StatementSync.prototype.get,
    ],
    saved,
  );
  assert.deepEqual(meter.results, []);
});
