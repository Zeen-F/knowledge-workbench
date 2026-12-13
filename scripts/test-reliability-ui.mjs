import { chromium, expect } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startService } from "../server/app.ts";
import { packageFile, png } from "../tests/synthetic-packet.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-ui-recovery-"));
const vaultDir = path.join(root, "vault");
fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });
fs.writeFileSync(path.join(vaultDir, "Alpha.md"), "# Alpha\n\n[[Beta]]");
fs.writeFileSync(path.join(vaultDir, "Beta.md"), "# Beta\n\n新操作");
const evidence = path.resolve("output/reliability");
fs.mkdirSync(evidence, { recursive: true });
const service = await startService({
  vaultDir,
  dataDir: path.join(root, "profile"),
  distDir: path.resolve("dist"),
});
let browser;
const checks = [],
  errors = [];
try {
  browser = await chromium.launch({
    executablePath: process.env.KWB_TEST_EXECUTABLE,
    channel:
      process.env.KWB_TEST_BROWSER ||
      (process.platform === "win32" ? "msedge" : undefined),
    headless: true,
  });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  });
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(service.baseUrl);
  const inbox = async () => {
    await page
      .getByRole("button", { name: /收集箱/ })
      .first()
      .click();
    await page.getByRole("button", { name: /^未分类 \/ 历史收集 ·/ }).click();
  };
  const all = async () => {
    const draft = page.getByLabel("快速记录想法");
    const hasDraft = (await draft.count()) && Boolean(await draft.inputValue());
    await page
      .getByRole("button", { name: /全部笔记/ })
      .first()
      .click();
    if (hasDraft)
      await page
        .getByRole("button", { name: "保留草稿并离开", exact: true })
        .click();
    await page.getByLabel("笔记范围").selectOption("vault");
  };
  await inbox();
  await page.getByLabel("想法标题").fill("未保存标题");
  await page.getByLabel("快速记录想法").fill("未点击保存也必须恢复");
  await all();
  await inbox();
  await expect(page.getByLabel("快速记录想法")).toHaveValue(
    "未点击保存也必须恢复",
  );
  checks.push("inbox navigation recovery");
  page.on("dialog", (d) => d.accept());
  await page.reload();
  await inbox();
  await expect(page.getByLabel("想法标题")).toHaveValue("未保存标题");
  await expect(page.getByLabel("快速记录想法")).toHaveValue(
    "未点击保存也必须恢复",
  );
  checks.push("inbox reload recovery");
  await page.route("**/api/captures", async (route) => {
    if (route.request().method() === "POST") await route.abort("failed");
    else await route.continue();
  });
  await page.getByRole("button", { name: "保存想法", exact: true }).click();
  await expect(page.getByLabel("快速记录想法")).toHaveValue(
    "未点击保存也必须恢复",
  );
  await expect(
    page.getByRole("button", { name: "保存想法", exact: true }),
  ).toBeEnabled();
  await page.unroute("**/api/captures");
  let release, entered;
  const arrived = new Promise((r) => {
    entered = r;
  });
  const gate = new Promise((r) => {
    release = r;
  });
  await page.route("**/api/captures", async (route) => {
    if (route.request().method() === "POST") {
      entered();
      await gate;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "保存想法", exact: true }).click();
  await arrived;
  await page.getByLabel("快速记录想法").fill("保存过程中继续写的新想法");
  release();
  await expect(page.locator(".capture-card")).toHaveCount(1);
  await expect(page.getByLabel("快速记录想法")).toHaveValue(
    "保存过程中继续写的新想法",
  );
  await all();
  await inbox();
  await expect(page.getByLabel("快速记录想法")).toHaveValue(
    "保存过程中继续写的新想法",
  );
  checks.push("failed retry and input during save");
  await page.unroute("**/api/captures");
  await page.screenshot({
    path: path.join(evidence, "inbox-recovery.png"),
    fullPage: true,
  });
  await expect(page.getByRole("button", { name: /框选截图/ })).toBeDisabled();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "准备本地插件", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "保存配置", exact: true }),
  ).toBeDisabled();
  await page.screenshot({
    path: path.join(evidence, "browser-capabilities.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "完成", exact: true }).click();
  checks.push("browser capability affordances");
  await all();
  let releaseNote, noteEntered;
  const noteArrived = new Promise((r) => {
    noteEntered = r;
  });
  const noteGate = new Promise((r) => {
    releaseNote = r;
  });
  await page.route("**/api/note?*", async (route) => {
    if (
      new URL(route.request().url()).searchParams.get("path") === "Alpha.md"
    ) {
      noteEntered();
      await noteGate;
    }
    await route.continue();
  });
  await page
    .getByRole("button", { name: "Alpha", exact: true })
    .first()
    .click();
  await noteArrived;
  await page.getByRole("button", { name: "Beta", exact: true }).first().click();
  await expect(page.getByLabel("笔记编辑器")).toContainText("新操作");
  const alphaResponse = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/note" &&
      new URL(r.url()).searchParams.get("path") === "Alpha.md",
  );
  releaseNote();
  await alphaResponse;
  await page.evaluate(
    () =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  await page.unroute("**/api/note?*");
  await expect(page.getByLabel("笔记编辑器")).toContainText("新操作");
  checks.push("out of order note opens");
  let releaseSearch, searchEntered;
  const searchArrived = new Promise((r) => {
    searchEntered = r;
  });
  const searchGate = new Promise((r) => {
    releaseSearch = r;
  });
  await page.route("**/api/notes?*", async (route) => {
    if (new URL(route.request().url()).searchParams.get("q") === "Alpha") {
      searchEntered();
      await searchGate;
    }
    await route.continue();
  });
  const search = page.getByLabel("搜索知识库");
  await search.fill("Alpha");
  await searchArrived;
  await search.fill("新操作");
  await expect(page.locator(".note-list")).toContainText("Beta");
  const oldSearch = page.waitForResponse((r) =>
    r.url().includes("/api/notes?q=Alpha"),
  );
  releaseSearch();
  await oldSearch;
  await page.evaluate(
    () =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  await expect(page.locator(".note-list")).not.toContainText("Alpha");
  await page.unroute("**/api/notes?*");
  await search.fill("");
  checks.push("out of order searches");
  let releaseRelation, relationEntered;
  const relationArrived = new Promise((r) => {
    relationEntered = r;
  });
  const relationGate = new Promise((r) => {
    releaseRelation = r;
  });
  await page.route("**/api/relations?*", async (route) => {
    if (
      new URL(route.request().url()).searchParams.get("path") === "Alpha.md"
    ) {
      relationEntered();
      await relationGate;
      await route.fulfill({
        json: {
          outgoing: [{ to_ref: "Beta.md", label: "STALE_RELATION" }],
          incoming: [],
          related: [],
        },
      });
    } else await route.continue();
  });
  await page
    .getByRole("button", { name: "Alpha", exact: true })
    .first()
    .click();
  await relationArrived;
  await page.getByRole("button", { name: "Beta", exact: true }).first().click();
  const oldRelation = page.waitForResponse((r) =>
    r.url().includes("/api/relations?path=Alpha.md"),
  );
  releaseRelation();
  await oldRelation;
  await page.evaluate(
    () =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  await expect(page.getByText("STALE_RELATION", { exact: true })).toHaveCount(
    0,
  );
  await page.unroute("**/api/relations?*");
  checks.push("out of order relation reads");

  // Exercise a real timer tick after a clean refresh and keep all editor tabs
  // open. Count the actual network calls, including any editor body re-reads.
  const pulse = (event) =>
    page.evaluate((name) => window.dispatchEvent(new Event(name)), event);
  const frames = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
  const statusResponse = () =>
    page.waitForResponse("**/api/status", { timeout: 10000 });
  await Promise.all([statusResponse(), pulse("focus")]);
  await frames();
  const lists = [];
  const record = (request) => {
    const url = new URL(request.url());
    if (
      /^\/api\/(notes?|captures|jobs|proposals|folders|collection-tasks|paperdesk\/issues)$/.test(
        url.pathname,
      )
    )
      lists.push(url.pathname);
  };
  page.on("request", record);
  await statusResponse();
  await frames();
  await statusResponse();
  await frames();
  page.off("request", record);
  expect(lists).toEqual([]);
  checks.push("two unchanged polls without list or editor body requests");

  let releaseList;
  let listArrived = false;
  const listGate = new Promise((resolve) => {
    releaseList = resolve;
  });
  await page.route(
    "**/api/notes",
    async (route) => {
      const response = await route.fetch();
      listArrived = true;
      await listGate;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const beta = path.join(vaultDir, "Beta.md");
  fs.writeFileSync(beta, "# Beta\n\n旧版内容");
  await pulse("focus");
  await expect.poll(() => listArrived).toBe(true);
  fs.writeFileSync(beta, "# Beta\n\n重连后新内容");
  fs.writeFileSync(path.join(vaultDir, "Newest.md"), "# Newest");
  service.vault.scan();
  await pulse("online");
  const noteEditor = page.getByLabel("笔记编辑器");
  await expect(noteEditor).toContainText("重连后新内容");
  const late = page.waitForResponse("**/api/notes");
  releaseList();
  await late;
  await frames();
  await expect(noteEditor).toContainText("重连后新内容");
  await expect(page.locator(".note-list")).toContainText("Newest");
  checks.push(
    "late list after reconnect cannot replace newer notes or editor content",
  );

  // Hold the acknowledgement after the file is already written. The second
  // revision must survive both the late acknowledgement and a failed close.
  const saveButton = page.locator(".editor-status button");
  const appendText = async (text) => {
    await noteEditor.click();
    await noteEditor.press(
      process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End",
    );
    await page.keyboard.insertText("\n" + text);
  };
  const draftKey = `kwb-draft:${service.vaultId}:Beta.md`;
  const localDraft = () =>
    page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key) || "null"),
      draftKey,
    );
  const held = Promise.withResolvers();
  let firstHash;
  const writes = [];
  await page.route("**/api/note", async (route) => {
    const request = route.request();
    if (request.method() !== "PUT" || request.postDataJSON().path !== "Beta.md")
      return route.continue();
    writes.push(request.postDataJSON());
    if (writes.length === 1) {
      const response = await route.fetch();
      firstHash = (await response.json()).hash;
      await held.promise;
      await route.fulfill({ response });
    } else {
      await route.fulfill({
        status: 503,
        json: { error: "synthetic save unavailable" },
      });
    }
  });
  try {
    await appendText("第一轮保存");
    await saveButton.click();
    await expect.poll(() => firstHash).toBeTruthy();
    await appendText("第二轮输入");
    await page
      .locator(".note-list")
      .getByRole("button", { name: "Alpha", exact: true })
      .click();
    await appendText("独立保存另一篇");
    await saveButton.click();
    await expect(page.locator(".editor-status")).toContainText(
      "已保存到知识库",
    );
    expect(fs.readFileSync(path.join(vaultDir, "Alpha.md"), "utf8")).toContain(
      "独立保存另一篇",
    );
    expect(fs.readFileSync(beta, "utf8")).not.toContain("第二轮输入");
    expect((await localDraft()).content).toContain("第二轮输入");
  } finally {
    held.resolve();
  }
  await page
    .locator(".tab-strip")
    .getByRole("button", { name: /^Beta/ })
    .click();
  await expect(page.locator(".editor-status")).toContainText("保存未完成");
  await expect(noteEditor).toContainText("第二轮输入");
  expect(writes[1].expectedHash).toBe(firstHash);
  expect((await localDraft()).baseHash).toBe(firstHash);
  await page.getByRole("button", { name: "关闭 Beta", exact: true }).click();
  await expect(page.locator(".toast")).toContainText("标签页已保留");
  await expect(noteEditor).toContainText("第二轮输入");
  expect(
    await page.evaluate(() =>
      window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    ),
  ).toBe(false);
  await page.unroute("**/api/note");
  await page.getByRole("button", { name: "重试保存", exact: true }).click();
  await expect(page.locator(".editor-status")).toContainText("已保存到知识库");
  expect(await localDraft()).toBeNull();
  expect(fs.readFileSync(beta, "utf8")).toContain("第二轮输入");
  checks.push(
    "late acknowledgement, independent editing, failed close, retained draft and retry",
  );

  await noteEditor.click();
  await page.keyboard.insertText("本地编辑需要保留");
  fs.writeFileSync(beta, "# Beta\n\n外部编辑需要保留");
  await pulse("focus");
  await expect(page.locator(".conflict-banner")).toBeVisible();
  await expect(noteEditor).toContainText("本地编辑需要保留");
  expect(fs.readFileSync(beta, "utf8")).toContain("外部编辑需要保留");
  checks.push("external edit preserves dirty editor and disk versions");
  const reviewConflict = page.getByRole("button", {
    name: "核对差异",
    exact: true,
  });
  await reviewConflict.click();
  const diff = page.getByRole("dialog", { name: "核对两份内容" });
  await expect(diff).toBeVisible();
  fs.writeFileSync(beta, "# Beta\n\n核对期间又有更新");
  await diff.getByRole("button", { name: "确认用当前草稿保存" }).click();
  await expect(diff).toHaveCount(0);
  await expect(page.locator(".editor-status")).toContainText("冲突待核对");
  expect(fs.readFileSync(beta, "utf8")).toContain("核对期间又有更新");
  await expect(noteEditor).toContainText("本地编辑需要保留");
  await reviewConflict.click();
  await diff.getByRole("button", { name: "载入外部版本" }).click();
  await expect(noteEditor).toContainText("核对期间又有更新");
  expect(service.vault.read("Beta.md").draft.content).toContain(
    "本地编辑需要保留",
  );
  checks.push(
    "a second external write invalidates the reviewed version and the local copy survives",
  );
  const source = service.captures.list()[0];
  const job = service.processing.create([source.id], [], "codex", "");
  const proposal = service.processing.submit(
    job.id,
    "ui-review",
    {
      title: "恢复审核",
      action: "create",
      markdown: "# 人工核对\n原始正文",
      sourceIds: [source.id],
    },
    job.snapshot.inputHash,
  );
  await page.reload();
  await page
    .getByRole("button", { name: /待审稿/ })
    .first()
    .click();
  await page.route("**/api/proposals/*", async (route) => {
    if (route.request().method() === "PUT") await route.abort("failed");
    else await route.continue();
  });
  const reviewEditor = page.getByLabel("笔记编辑器");
  await reviewEditor.click();
  await reviewEditor.press(
    process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End",
  );
  await page.keyboard.insertText("\n离线审核的新判断");
  await all();
  await page
    .getByRole("button", { name: /待审稿/ })
    .first()
    .click();
  await expect(reviewEditor).toContainText("离线审核的新判断");
  await page.reload();
  await page
    .getByRole("button", { name: /待审稿/ })
    .first()
    .click();
  await expect(reviewEditor).toContainText("离线审核的新判断");
  await page.unroute("**/api/proposals/*");
  await page.getByRole("button", { name: "确认并保存", exact: true }).click();
  await expect
    .poll(() => service.processing.getProposal(proposal.id).status)
    .toBe("accepted");
  expect(
    service.vault.read(service.processing.getProposal(proposal.id).acceptedPath)
      .content,
  ).toContain("离线审核的新判断");
  await page.screenshot({
    path: path.join(evidence, "accepted-recovery.png"),
    fullPage: true,
  });
  checks.push(
    "offline review navigation/reload recovery and latest acceptance",
  );
  // A second client can add a task, receive an attachment or restore trash
  // while a picker is already open. No close and reopen should be necessary.
  await Promise.all([
    page.waitForResponse("**/api/collection-tasks"),
    page.waitForResponse("**/api/paperdesk/issues"),
    page
      .getByRole("button", { name: /收集箱/ })
      .first()
      .click(),
  ]);
  await expect(page.getByLabel("已有收集任务")).toBeEmpty();
  await page.getByLabel("新收集任务名称").fill("未完成的任务名");
  const task = service.captures.createTask("其他窗口创建的任务");
  const packet = packageFile(vaultDir, { image: true });
  const image = path.join(packet.folder, "selection.png");
  fs.unlinkSync(image);
  await pulse("focus");
  const picker = page.getByLabel("已有收集任务");
  await expect(picker).toContainText("0 份材料");
  const pending = page.getByText("有 1 份 XiReader 材料尚未接收");
  await expect(pending).toBeVisible();
  const added = service.captures.add({
    title: "跨窗口材料",
    text: "test",
    taskId: task.id,
  });
  fs.writeFileSync(image, png);
  await pulse("focus");
  await expect(picker).toContainText("1 份材料");
  await expect(pending).toHaveCount(0);
  await expect(page.getByLabel("新收集任务名称")).toHaveValue("未完成的任务名");
  await page
    .getByRole("button", { name: "继续任务 其他窗口创建的任务" })
    .click();
  await page.getByRole("button", { name: "已删除 · 恢复材料" }).click();
  await expect(page.getByText("没有已删除的材料")).toBeVisible();
  service.captures.setDeleted([added.id], true, task.id);
  await pulse("focus");
  await expect(
    page.getByRole("button", { name: "恢复 跨窗口材料" }),
  ).toBeVisible();
  service.captures.setDeleted([added.id], false, task.id);
  await pulse("focus");
  await expect(page.getByText("没有已删除的材料")).toBeVisible();
  checks.push(
    "open task picker, delayed attachment and trash follow other clients while preserving input",
  );
  expect(errors).toEqual([]);
  console.log(JSON.stringify({ checks, errors }, null, 2));
} finally {
  fs.writeFileSync(
    path.join(evidence, "ui-result.json"),
    JSON.stringify({ checks, errors }, null, 2),
  );
  await browser?.close();
  await service.close();
  fs.rmSync(root, { recursive: true, force: true });
}
