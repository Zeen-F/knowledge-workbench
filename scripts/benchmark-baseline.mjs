import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { benchmark, samples, warmups } from "./benchmark-metrics.mjs";
import { benchmarkCollections } from "./benchmark-collections.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { quick: { type: "boolean", default: false } },
});
if (positionals.length > 1)
  throw Error("Expected one XiReader source directory");
const kw = path.resolve(import.meta.dirname, "..");
const xi = fs.realpathSync(
  positionals[0] || path.join(kw, "../PDF_Vibecoding"),
);
const { benchmarkReading } = await import(
  pathToFileURL(path.join(xi, "scripts/benchmark-reading.mjs")).href
);
const commit = (cwd) =>
  execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
const dirty = (cwd) =>
  Boolean(
    execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
    }).trim(),
  );
const report = {
  schema: "reading-collection-baseline/v1",
  commits: { reader: commit(xi), workbench: commit(kw) },
  dirty: { reader: dirty(xi), workbench: dirty(kw) },
  environment: {
    node: process.versions.node,
    sqlite: process.versions.sqlite,
    platform: process.platform,
    arch: process.arch,
  },
  quick: values.quick,
  warmups,
  samples,
  results: [],
};
for (const [suite, sizes, run] of [
  ["reader", [1, 25, 100, 250], benchmarkReading],
  ["workbench", [500, 1000], benchmarkCollections],
]) {
  for (const size of values.quick ? sizes.slice(0, 1) : sizes) {
    console.error(`Measuring ${suite} (${size})`);
    const root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "kwb-baseline-")),
    );
    try {
      const meter = benchmark(root, suite, size);
      await run({ root, size, ...meter });
      report.results.push(...meter.results);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}
console.log(JSON.stringify(report, null, 2));
