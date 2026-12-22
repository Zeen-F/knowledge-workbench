import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export const warmups = 2;
export const samples = 7;

function summary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    min: sorted[0],
    median: sorted[Math.floor(sorted.length / 2)],
    max: sorted.at(-1),
  };
}

// Installed only during the separate counting pass, in the benchmark process.
// Both apps use synchronous vault I/O. Count a path-based convenience call once,
// even when Node implements it through another observed open. An fd is already open.
async function withCounters(root, files, sample) {
  const undo = [];
  const replace = (target, key, wrap) => {
    const original = target[key];
    target[key] = wrap(original);
    undo.push(() => {
      target[key] = original;
    });
  };
  let active,
    nesting = 0;
  function recordSource(row) {
    if (
      row?.id &&
      typeof row.ref === "string" &&
      typeof row.text === "string"
    ) {
      active.count.sourceRows++;
      active.sources.add(row.id);
    }
  }
  const start = () => {
    active = {
      count: {
        requests: 0,
        opens: 0,
        noteOpens: 0,
        otherNoteOpens: 0,
        pdfOpens: 0,
        sql: 0,
        sourceRows: 0,
      },
      documents: new Set(),
      sources: new Set(),
    };
  };
  const stop = () => {
    const { count, documents, sources } = active;
    active = null;
    return { ...count, documents: documents.size, sources: sources.size };
  };
  try {
    for (const method of ["openSync", "readFileSync", "writeFileSync"]) {
      replace(
        fs,
        method,
        (original) =>
          function (file, ...args) {
            if (!active || nesting || typeof file === "number")
              return original.call(this, file, ...args);
            nesting++;
            try {
              const result = original.call(this, file, ...args);
              const full = path.resolve(
                file instanceof URL ? fileURLToPath(file) : String(file),
              );
              if (full.startsWith(root + path.sep)) {
                active.count.opens++;
                const entry = files.get(full);
                if (entry) {
                  active.documents.add(entry.id);
                  if (entry.pdf) active.count.pdfOpens++;
                  else {
                    active.count.noteOpens++;
                    if (entry.unrelated) active.count.otherNoteOpens++;
                  }
                }
              }
              return result;
            } finally {
              nesting--;
            }
          },
      );
    }
    // Count executions, not prepares or result rows. Only simple transaction
    // statements use exec on these paths. Fail if a future batch needs parsing.
    replace(
      DatabaseSync.prototype,
      "exec",
      (original) =>
        function (sql) {
          if (active) {
            assert.doesNotMatch(
              sql.trim().replace(/;$/, ""),
              /;/,
              "unmeasured SQLite batch",
            );
            active.count.sql++;
          }
          return original.call(this, sql);
        },
    );
    for (const method of ["get", "all", "run", "iterate"]) {
      replace(
        StatementSync.prototype,
        method,
        (original) =>
          function (...args) {
            const result = original.apply(this, args);
            if (active) {
              active.count.sql++;
              // Count full source records, including repeated reads, not ID-only lookups.
              if (method === "get") recordSource(result);
              if (method === "all") result.forEach(recordSource);
            }
            return result;
          },
      );
    }
    syncBuiltinESMExports();
    await sample(start, stop, () => {
      if (active) active.count.requests++;
    });
  } finally {
    for (const restore of undo.reverse()) restore();
    syncBuiltinESMExports();
  }
}

export function benchmark(root, suite, size) {
  const files = new Map(),
    results = [];
  let requestStarted;
  function track(file, id, options = {}) {
    files.set(path.resolve(file), { id, ...options });
  }
  function client(base, token) {
    assert.equal(new URL(base).hostname, "127.0.0.1");
    return async (
      route,
      body,
      method = body === undefined ? "GET" : "POST",
    ) => {
      requestStarted?.();
      const response = await fetch(base + "/api" + route, {
        method,
        redirect: "error",
        headers: {
          ...(token ? { Authorization: "Bearer " + token } : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      assert.ok(
        response.ok,
        `${suite} ${method} ${route.split("?")[0]} returned ${response.status}`,
      );
      return response.json();
    };
  }
  async function measure(name, run, after) {
    const ms = [],
      observations = [];
    for (let i = 0; i < warmups; i++) {
      const value = await run();
      await after?.(value);
    }
    for (let i = 0; i < samples; i++) {
      const start = performance.now();
      const value = await run();
      ms.push(Number((performance.now() - start).toFixed(3)));
      await after?.(value);
    }
    await withCounters(root, files, async (start, stop, onRequest) => {
      requestStarted = onRequest;
      try {
        for (let i = 0; i < samples; i++) {
          start();
          const value = await run();
          observations.push(stop());
          await after?.(value);
        }
      } finally {
        requestStarted = undefined;
      }
    });
    const counts = {},
      varying = {};
    for (const key of Object.keys(observations[0])) {
      const { min, median, max } = summary(observations.map((row) => row[key]));
      counts[key] = median;
      if (min !== max) varying[key] = [min, max];
    }
    results.push({
      suite,
      size,
      name,
      ...counts,
      varying,
      ms: { ...summary(ms), samples: ms },
    });
  }
  return { client, track, measure, results };
}
