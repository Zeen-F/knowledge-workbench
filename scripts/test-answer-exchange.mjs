import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { chromium, expect } from "@playwright/test";
import { startService } from "../server/app.ts";
import { packageFile } from "../tests/synthetic-packet.ts";

const xi = path.resolve(process.argv[2] || "../PDF_Vibecoding");
const readXi = (file) => import(pathToFileURL(path.join(xi, file)).href);
const { clearInheritedTestStorage } = await readXi("scripts/test-isolated.mjs");
clearInheritedTestStorage();
const { createApp } = await readXi("server/app.mjs");
const { mockCodex } = await readXi("tests/fixtures/codex-rpc.mjs");
const mock = mockCodex();
const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "kwb-answer-test-")),
);
const vaultDir = path.join(root, "vault");
let runtime, reader, browser, service, provider;
const errors = [],
  requests = [];
const base = (s) => "http://127.0.0.1:" + s.address().port;
const listen = async (s) => {
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
};
try {
  fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });
  runtime = createApp({
    vaultDir,
    dataDir: path.join(root, "reader"),
    codexOptions: { runtimeFactory: async () => mock.rpc },
  });
  await runtime.ready;
  reader = createServer(runtime.app);
  await listen(reader);
  browser = await chromium.launch({
    executablePath: process.env.KWB_TEST_EXECUTABLE,
    headless: true,
  });
  const context = await browser.newContext({
    viewport: { width: 1400, height: 935 },
  });
  context.on("page", (page) =>
    page.on("pageerror", (e) => errors.push(e.message)),
  );
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  await page.goto(base(reader));
  await page
    .getByLabel("选择 PDF 文件", { exact: true })
    .setInputFiles(path.join(xi, "public/examples/reading-demo.pdf"));
  await expect(
    page.locator('.pdf-paper[data-page="1"] .textLayer'),
  ).toBeVisible({ timeout: 30000 });
  await page.getByRole("tab", { name: "AI", exact: true }).click();
  const button = (root, name) =>
    root.getByRole("button", { name, exact: true });
  await button(page, "连接 Codex").click();
  await expect(page.getByLabel("Codex 模型", { exact: true })).toHaveValue(
    "synthetic-model",
  );
  const header = await page.locator(".v2-conn-header").boundingBox();
  const detail = await page
    .locator(".codex-connection-detail summary")
    .boundingBox();
  assert.ok(
    detail.y >= header.y + header.height - 1,
    "连接详情不能与连接控件重叠",
  );
  assert.equal(mock.calls.filter((c) => c.method === "turn/start").length, 0);
  await button(page, "开始 Codex 对话").click();
  await page
    .getByLabel("发给 Codex 的问题")
    .fill("Do not export this private question");
  await button(page, "发送给 Codex").click();
  await expect(button(page, "停止回答")).toBeVisible();
  const starts = () => mock.calls.filter((c) => c.method === "turn/start");
  mock.finish(
    starts()[0].params.threadId,
    "Synthetic answer · no invented selection",
  );
  const save = page
    .locator(".codex-message-actions")
    .getByRole("button", { name: "发送到知识库" });
  await expect(save).toBeVisible();
  await button(page, "下一页").click();
  await expect(
    page.locator('.pdf-paper[data-page="2"] .textLayer'),
  ).toBeVisible();
  await save.click();
  const dialog = page.getByRole("dialog", { name: "发送到知识库" });
  await expect(dialog).toContainText("Synthetic answer");
  await expect(dialog).toContainText("PDF 第 1 页");
  await dialog.getByLabel("你的想法（可选）").fill("合成附言");
  const attempts = [];
  let delayedRetry;
  await page.route("**/api/integrations/knowledge/answer", async (route) => {
    attempts.push(route.request().postDataJSON());
    if (attempts.length === 1) {
      assert.equal((await route.fetch()).status(), 201);
      await route.abort("connectionreset");
    } else {
      // The export is durable while the UI still has no acknowledgement.
      delayedRetry = { route, response: await route.fetch() };
    }
  });
  await button(dialog, "发送到知识库").click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await button(dialog, "重试发送").click();
  await expect.poll(() => delayedRetry?.response.status()).toBe(200);
  await expect(button(dialog, "正在保存…")).toBeDisabled();
  await expect(page.getByText(/已导出，等待接收/)).toHaveCount(0);
  await delayedRetry.route.fulfill({ response: delayedRetry.response });
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByText("已导出，等待接收。可在萃思收集箱确认。", { exact: true }),
  ).toBeVisible();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  await save.click();
  await expect(dialog).toContainText("已导出，等待接收");
  await expect(dialog).toContainText("接收和审核状态请在萃思收集箱查看");
  await expect(button(dialog, "发送到知识库")).toHaveCount(0);
  await expect(dialog.getByLabel("你的想法（可选）")).toHaveValue("合成附言");
  await button(dialog, "关闭").click();
  assert.equal(starts().length, 1);
  assert.equal(mock.calls.filter((c) => c.method === "model/list").length, 1);
  await page.close();
  // The durable export must be sufficient even if XiReader is no longer running.
  reader.closeAllConnections();
  await new Promise((resolve) => reader.close(resolve));
  reader = null;
  await runtime.close();
  runtime = null;
  assert.equal(
    fs.readdirSync(path.join(vaultDir, "Paperdesk/Exports")).length,
    1,
  );
  const legacy = packageFile(vaultDir, {
    legacy: true,
    image: true,
    title: "合成差异",
  });
  provider = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({ output_text: "已通过 <strong>未经人工核对</strong>" }),
    );
  });
  await listen(provider);
  service = await startService({
    vaultDir,
    dataDir: path.join(root, "workbench"),
    distDir: path.resolve("dist"),
    desktop: async () => {},
    encrypt: async (s) => s,
    decrypt: async (s) => s,
  });
  const captures = service.captures.list();
  assert.equal(captures.length, 2);
  const answer = captures.find((c) => c.ref.kind === "ai-answer");
  assert.equal(
    service.captures.reviews.receipt(answer.ref.transferId)?.source_id,
    answer.id,
  );
  assert.equal(answer.ref.aiAnswer.page, 1);
  assert.match(answer.text, /合成附言/);
  assert.match(answer.text, /Synthetic answer/);
  assert.doesNotMatch(answer.text, /private question/);
  assert.equal(service.captures.reviews.inspect(answer.id).status, "valid");
  const sourceId = service.captures.reviews.owner(legacy.packet.id);
  service.db.prepare("INSERT INTO settings VALUES('provider',?)").run(
    JSON.stringify({
      baseUrl: base(provider),
      model: "mock-review",
      secret: "synthetic",
      protocol: "responses",
    }),
  );
  const work = await context.newPage();
  work.setDefaultTimeout(9000);
  // No local CLI or model discovery in a synthetic browser test.
  await work.route("**/api/settings/*-cli*", (route) =>
    route.fulfill({ json: { status: "unavailable" } }),
  );
  await work.goto(service.baseUrl);
  await work.getByRole("button", { name: /^收集箱/ }).click();
  await work.getByRole("button", { name: /^未分类 \/ 历史收集 ·/ }).click();
  await expect(
    work.locator(".capture-card").filter({ hasText: "AI 解读 · 待审核" }),
  ).toHaveCount(1);
  const answerCard = work
    .locator(".capture-card")
    .filter({ hasText: "AI 解读 · 待审核" });
  await expect(answerCard).toContainText("Synthetic answer");
  await expect(answerCard).toContainText("PDF 第 1 页");
  await work
    .locator(".capture-card h3 button")
    .filter({ hasText: "合成差异" })
    .click();
  await button(work, "核对来源").click();
  const modal = work.getByRole("dialog", { name: "核对 XiReader 来源" });
  await modal.getByLabel("差异核对引擎").selectOption("api");
  await button(modal, "预览核对内容").click();
  await expect(modal).toContainText("mock-review");
  assert.equal(requests.length, 0);
  await button(modal, "确认发送本次核对").click();
  await expect(modal).toContainText("<strong>未经人工核对</strong>");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].input.length, 1);
  assert.equal(requests[0].input[0].content.length, 2);
  assert.equal(requests[0].store, false);
  assert.equal(requests[0].tools, undefined);
  assert.doesNotMatch(
    JSON.stringify(requests[0]),
    /合成附言|private question|检查供电电压/,
  );
  assert.equal(service.captures.reviews.inspect(sourceId).status, "legacy");
  assert.deepEqual(errors, []);
  console.log(
    "PASS: isolated preview, explicit one-shot comparison, connection layout, original page after navigation, lost receipt, retry and reopen, one independent answer imported.",
  );
} finally {
  await browser?.close();
  await service?.close();
  for (const server of [provider, reader])
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  await runtime?.close();
  fs.rmSync(root, { recursive: true, force: true });
}
