import { _electron as electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { waitForDesktopReady } from "./desktop-readiness.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-interactive-ui-"));
const vault = path.join(root, "合成 样本库");
const profile = path.join(root, "桌面 测试配置");
const dir = path.join(vault, "KnowledgeWorkbench/Journal/电子 电路");
fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
const hostFile = path.join(root, "outside-script.js");
fs.writeFileSync(hostFile, "document.body.dataset.localScript = 'executed'");

let connections = 0;
const probe = createServer((_request, response) => {
  response.end("local probe");
});
probe.on("connection", () => connections++);
const udpProbe = createSocket("udp4");
let udpListening = false;
let datagrams = 0;
udpProbe.on("message", () => datagrams++);
let app;
const completed = [];
try {
  await new Promise((resolve, reject) =>
    probe.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  await new Promise((resolve, reject) =>
    udpProbe.once("error", reject).bind(0, "127.0.0.1", resolve),
  );
  udpListening = true;
  const url = "http://127.0.0.1:" + probe.address().port;
  const env = { ...process.env, KWB_VAULT: vault, KWB_PROFILE: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({
    executablePath:
      process.env.KWB_TEST_EXE || createRequire(import.meta.url)("electron"),
    args: process.env.KWB_TEST_EXE ? [] : ["."],
    env,
  });
  const page = await app.firstWindow();
  const vaultId = createHash("sha256")
    .update(fs.realpathSync(vault))
    .digest("hex");
  await waitForDesktopReady(page, vaultId);

  fs.mkdirSync(dir, { recursive: true });
  const heading = "离线互动合成笔记";
  const note = path.join(dir, "示范.md");
  const companion = path.join(dir, "电路 曲线.interactive.html");
  fs.writeFileSync(
    note,
    `# ${heading}

静态结论仍可阅读。

[打开互动演示](./${encodeURIComponent(path.basename(companion))})

[缺少附件](missing.interactive.html)

<script>document.body.dataset.markdownScript = "executed"</script>
`,
  );
  fs.writeFileSync(
    companion,
    `<!doctype html>
<html lang="zh-CN"><meta charset="UTF-8"><title>合成演示</title>
<style>svg { color: rgb(20, 65, 120) }</style>
<h1>合成曲线</h1>
<label>参数 <input id="gain" type="range" min="1" max="4" value="2"></label>
<output id="value"></output>
<button id="reset" type="button">重置</button>
<svg viewBox="0 0 40 20" width="200"><circle id="dot" cy="10" r="2" fill="currentColor"></circle></svg>
<a href="${url}/navigation">请求网页</a>
<a href="${pathToFileURL(hostFile).href}">请求本机路径</a>
<button type="button" id="popup">请求新窗口</button>
<form action="${url}/form"><button>请求提交</button></form>
<link rel="preconnect" href="${url}">
<img src="${url}/image" alt="">
<script src="${url}/script"></script>
<script src="${pathToFileURL(hostFile).href}"></script>
<script>
const slider = document.getElementById('gain');
const draw = () => {
  document.getElementById('value').textContent = slider.value;
  document.getElementById('dot').setAttribute('cx', Number(slider.value) * 5);
};
slider.addEventListener('input', draw);
document.getElementById('reset').onclick = () => { slider.value = 2; draw(); };
document.getElementById('popup').onclick = () => window.open('${url}/popup');
draw();
</script></html>`,
  );
  await page.getByRole("button", { name: "刷新知识库" }).click();
  await page
    .locator(".note-list")
    .getByRole("button", { name: heading, exact: true })
    .click();
  const editor = page.getByLabel("笔记编辑器");
  await expect(editor).toContainText("静态结论仍可阅读。");
  const link = editor.getByRole("link", { name: "打开互动演示" });
  await expect(link).toBeVisible();
  assert.equal(app.windows().length, 1);
  assert.equal(
    await page.locator("body").getAttribute("data-markdown-script"),
    null,
  );
  completed.push(
    "复制 Markdown 与同目录附件后刷新，正文可读，点击前无演示窗口",
  );

  const [demo] = await Promise.all([app.waitForEvent("window"), link.click()]);
  await expect(demo.getByRole("heading", { name: "合成曲线" })).toBeVisible();
  const demoUrl = demo.url();
  assert.match(demoUrl, /^kwb-interactive:\/\/preview\//);
  const proxy = await app.evaluate(
    async ({ BrowserWindow }, { demoUrl, url }) =>
      BrowserWindow.getAllWindows()
        .find((item) => item.webContents.getURL() === demoUrl)
        .webContents.session.resolveProxy(url),
    { demoUrl, url },
  );
  assert.equal(proxy, "PROXY 127.0.0.1:0");
  const slider = demo.getByRole("slider", { name: "参数" });
  const value = demo.locator("output");
  const dot = demo.locator("circle");
  await expect(value).toHaveText("2");
  await expect(demo.locator("svg")).toHaveCSS("color", "rgb(20, 65, 120)");
  await slider.press("ArrowRight");
  await expect(value).toHaveText("3");
  await expect(dot).toHaveAttribute("cx", "15");
  await slider.press("Home");
  await expect(value).toHaveText("1");
  await expect(dot).toHaveAttribute("cx", "5");
  await demo.getByRole("button", { name: "重置" }).click();
  await expect(value).toHaveText("2");
  await expect(dot).toHaveAttribute("cx", "10");
  completed.push("原生滑块驱动 SVG 和数值，两个非默认点及重置");

  const isolation = await demo.evaluate(async (probeUrl) => {
    const cannotUseStorage = () => {
      try {
        localStorage.length;
        return false;
      } catch {
        return true;
      }
    };
    // sendBeacon reports whether it can queue the call. The listener below
    // checks whether the renderer actually opened a connection.
    navigator.sendBeacon(probeUrl + "/beacon", "synthetic");
    return {
      hostBridge: typeof window.workbench,
      node: typeof window.process + "/" + typeof window.require,
      origin: window.origin,
      opener: window.opener === null,
      storageBlocked: cannotUseStorage(),
      fetchBlocked: await fetch(probeUrl + "/fetch").then(
        () => false,
        () => true,
      ),
    };
  }, url);
  assert.deepEqual(isolation, {
    hostBridge: "undefined",
    node: "undefined/undefined",
    origin: "null",
    opener: true,
    storageBlocked: true,
    fetchBlocked: true,
  });
  await demo.evaluate(
    async ({ stun, turn }) => {
      const peer = new RTCPeerConnection({
        iceServers: [
          { urls: stun },
          { urls: turn, username: "test", credential: "test" },
        ],
      });
      try {
        peer.createDataChannel("test");
        await peer.setLocalDescription(await peer.createOffer());
        await new Promise((resolve) => setTimeout(resolve, 800));
      } finally {
        peer.close();
      }
    },
    {
      stun: "stun:127.0.0.1:" + udpProbe.address().port,
      turn: "turn:127.0.0.1:" + probe.address().port + "?transport=tcp",
    },
  );
  // Use native mouse input for these checks. Locator actions wait for pending
  // navigations, including one that Electron cancels before it can commit.
  const targets = await Promise.all(
    [
      demo.getByRole("link", { name: "请求网页" }),
      demo.getByRole("link", { name: "请求本机路径" }),
      demo.getByRole("button", { name: "请求新窗口" }),
      demo.getByRole("button", { name: "请求提交" }),
    ].map((element) => element.boundingBox()),
  );
  for (const bounds of targets) {
    assert(bounds);
    await demo.mouse.click(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
  }
  const afterClicks = await demo.evaluate(() => ({
    url: location.href,
    localScript: document.body.getAttribute("data-local-script"),
  }));
  assert.deepEqual(afterClicks, { url: demoUrl, localScript: null });
  assert.equal(app.windows().length, 2);
  assert.equal(connections, 0);
  assert.equal(datagrams, 0);
  completed.push(
    "独立会话、匿名来源，拦截网络、宿主桥接、本机文件导航、表单和弹窗",
  );

  await demo.close();
  const attachment = page.getByRole("button", {
    name: "互动演示 · 电路 曲线.interactive.html",
  });
  const [reopened] = await Promise.all([
    app.waitForEvent("window"),
    attachment.click(),
  ]);
  await expect(
    reopened.getByRole("heading", { name: "合成曲线" }),
  ).toBeVisible();
  await reopened.close();
  completed.push("侧栏附件入口可再次打开演示");
  await editor.getByRole("link", { name: "缺少附件" }).click();
  await expect(
    page.getByText("找不到互动演示", { exact: false }),
  ).toBeVisible();
  assert.equal(app.windows().length, 1);
  completed.push("缺附件时留在笔记并提示");
  console.log(JSON.stringify({ completed }, null, 2));
} catch (error) {
  console.error("Completed before failure:", completed);
  throw error;
} finally {
  try {
    if (app) await app.close();
  } finally {
    probe.closeAllConnections();
    if (probe.listening) await new Promise((resolve) => probe.close(resolve));
    if (udpListening) udpProbe.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
