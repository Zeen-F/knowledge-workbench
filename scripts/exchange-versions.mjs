import assert from "node:assert/strict";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

export async function exchangeVersions(xi) {
  const kw = path.resolve(import.meta.dirname, "..");
  // Use the actual pre-upgrade servers and the first review-capable receiver.
  // Keep their module graphs separate without touching either checkout or vault.
  const oldXi = "f0a9deee9373f4c27a8368703ddaacecccc044fc";
  const oldKw = "28f65f731301bba9d716b7b245357a085bca152f";
  const reviewKw = "b4f7e99f97c1529b11eb6925b9182f54a4ec82bd";
  const revisions = new Map([
    [oldXi, xi],
    [oldKw, kw],
    [reviewKw, kw],
  ]);
  const rollbackUrl =
    pathToFileURL(path.join(xi, "server/app.mjs")).href + "?rollback=ai";
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      // Only this import changes during an AI-only rollback. Keep today's
      // export handler and all other reader components in place.
      if (
        context.parentURL === rollbackUrl &&
        specifier === "./codex-api.mjs"
      ) {
        return {
          shortCircuit: true,
          url:
            new URL(specifier, context.parentURL).href + "?revision=" + oldXi,
        };
      }
      if (
        specifier.startsWith(".") &&
        context.parentURL?.includes("?revision=")
      ) {
        const parent = new URL(context.parentURL);
        const url = new URL(specifier, parent);
        if (!path.extname(url.pathname)) url.pathname += ".ts";
        url.search = parent.search;
        return { shortCircuit: true, url: url.href };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (!url.includes("?revision=")) return next(url, context);
      const revision = new URL(url).searchParams.get("revision");
      const cwd = revisions.get(revision);
      if (!cwd) return next(url, context);
      const file = path
        .relative(cwd, fileURLToPath(url))
        .split(path.sep)
        .join("/");
      assert.match(file, /^(server|shared|desktop)\/.*\.(ts|mjs)$/);
      const contents = execFileSync("git", ["show", revision + ":" + file], {
        cwd,
        encoding: "utf8",
      });
      const source = file.endsWith(".ts")
        ? transformSync(contents, {
            loader: "ts",
            format: "esm",
            target: "node24",
            sourcefile: file,
          }).code
        : contents;
      return { shortCircuit: true, format: "module", source };
    },
  });
  try {
    const historical = (revision, file) =>
      import(
        pathToFileURL(path.join(revisions.get(revision), file)).href +
          "?revision=" +
          revision
      );
    const { createApp: priorReader } = await historical(
      oldXi,
      "server/app.mjs",
    );
    const { startService: priorWorkbench } = await historical(
      oldKw,
      "server/app.ts",
    );
    const { startService: reviewWorkbench } = await historical(
      reviewKw,
      "server/app.ts",
    );
    const { createApp: priorAI } = await import(rollbackUrl);
    return { priorReader, priorWorkbench, reviewWorkbench, priorAI };
  } finally {
    hooks.deregister();
  }
}
