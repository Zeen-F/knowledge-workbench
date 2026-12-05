import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startService } from "../server/app.ts";
import { interactiveAttachmentName } from "../shared/interactive-attachments.ts";

test("interactive previews accept only a single relative HTML companion", () => {
  assert.equal(
    interactiveAttachmentName(
      "./%E7%94%B5%E8%B7%AF%20%E5%9B%BE.interactive.html",
    ),
    "电路 图.interactive.html",
  );
  assert.equal(
    interactiveAttachmentName("电路 图.interactive.html"),
    "电路 图.interactive.html",
  );
  for (const target of [
    "demo.html",
    ".interactive.html",
    "../demo.interactive.html",
    "./sub/demo.interactive.html",
    "%2e%2e%2fdemo.interactive.html",
    "dir%5cdemo.interactive.html",
    "%2fdemo.interactive.html",
    "/demo.interactive.html",
    "//host/demo.interactive.html",
    "http://localhost/demo.interactive.html",
    "file:demo.interactive.html",
    "demo.interactive.html#part",
    "demo.interactive.html?view=1",
    "%ZZ.interactive.html",
  ])
    assert.equal(interactiveAttachmentName(target), undefined, target);
});

test("desktop attachment reads enforce the saved Markdown link, scope, and file limits", async (t) => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "kwb-interactive-service-"),
  );
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  t.after(async () => {
    try {
      await service?.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const vault = path.join(root, "合成库");
  const scope = path.join(vault, "分区");
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  fs.mkdirSync(scope);
  const notePath = "分区/示范.md";
  const html = "<!doctype html><script>document.title = 'synthetic'</script>";
  fs.writeFileSync(
    path.join(vault, notePath),
    [
      "# 静态正文",
      "[打开](<./电路 图.interactive.html>)",
      "[缺失](missing.interactive.html)",
      "[过大](large.interactive.html)",
      "[编码](invalid.interactive.html)",
      "[符号链接](alias.interactive.html)",
      "![图片](image.interactive.html)",
      "```md\n[代码](code.interactive.html)\n```",
    ].join("\n\n"),
  );
  fs.writeFileSync(path.join(scope, "电路 图.interactive.html"), html);
  fs.writeFileSync(
    path.join(scope, "large.interactive.html"),
    Buffer.alloc(2 * 1024 * 1024 + 1),
  );
  fs.writeFileSync(
    path.join(scope, "invalid.interactive.html"),
    Buffer.from([255]),
  );
  fs.writeFileSync(
    path.join(vault, "外部.md"),
    "# 外部\n\n[打开](outside.interactive.html)\n",
  );
  fs.writeFileSync(path.join(vault, "outside.interactive.html"), html);
  if (process.platform !== "win32")
    fs.symlinkSync(
      path.join(scope, "电路 图.interactive.html"),
      path.join(scope, "alias.interactive.html"),
    );
  service = await startService({
    vaultDir: scope,
    dataDir: path.join(root, "profile"),
    desktop: async () => undefined,
  });
  const { baseUrl, token } = service;
  const auth = { Authorization: "Bearer " + token };
  const url = (target: string, file = notePath) =>
    baseUrl +
    "/api/assets/interactive?" +
    new URLSearchParams({ path: file, target });
  const open = (target: string, file?: string) =>
    fetch(url(target, file), { headers: auth });

  const response = await open("./电路%20图.interactive.html");
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") || "",
    /^application\/json/,
  );
  assert.deepEqual(await response.json(), { html });
  assert.equal(
    (
      await fetch(url("电路 图.interactive.html"), {
        headers: { Cookie: "kwb_session=" + token },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(
        baseUrl +
          "/api/assets?" +
          new URLSearchParams({
            path: "分区/电路 图.interactive.html",
          }),
        { headers: auth },
      )
    ).status,
    400,
  );
  for (const [target, status] of [
    ["missing.interactive.html", 404],
    ["large.interactive.html", 413],
    ["invalid.interactive.html", 400],
    ["image.interactive.html", 409],
    ["code.interactive.html", 409],
    ["unreferenced.interactive.html", 409],
    ["../outside.interactive.html", 400],
  ] as const)
    assert.equal((await open(target)).status, status, target);
  if (process.platform !== "win32")
    assert.equal((await open("alias.interactive.html")).status, 403);
  assert.equal((await open("outside.interactive.html", "外部.md")).status, 403);
});
