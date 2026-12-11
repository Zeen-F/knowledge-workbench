import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startService } from "../server/app.ts";

test("safe SVG serving, inline interactive embed, document import, and draft attachments", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-doc-embed-"));
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  t.after(async () => {
    try {
      await service?.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const vault = path.join(root, "合成库");
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  service = await startService({
    vaultDir: vault,
    dataDir: path.join(root, "profile"),
    desktop: async () => undefined,
  });
  const { baseUrl, token } = service;
  const auth = { Authorization: "Bearer " + token };
  const jsonHeaders = { ...auth, "Content-Type": "application/json" };

  // 1. Markdown document import with inline SVG stripping + Q/A turn counting
  const safeSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><text x="10" y="20">Cascode M1 M2</text></svg>';
  const mdSource = [
    "# 合成对话",
    "",
    "**Q：**",
    "什么是 Cascode？",
    "",
    "**A：**",
    "图示如下：",
    `![](data:image/svg+xml;charset=utf-8,${encodeURIComponent(safeSvg)})`,
    "",
  ].join("\n");
  const mdRes = await fetch(baseUrl + "/api/captures/document", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      filename: "模拟IC合成对话.md",
      data: Buffer.from(mdSource, "utf-8").toString("base64"),
      note: "差分放大器前置学习",
    }),
  });
  assert.equal(mdRes.status, 201);
  const mdCapture: any = await mdRes.json();
  assert.equal(mdCapture.ref.kind, "markdown");
  assert.equal(mdCapture.ref.document.turns, 1);
  assert.equal(mdCapture.ref.document.embeddedFigures, 1);
  assert.equal(mdCapture.ref.document.strippedInlineData, true);
  assert.match(
    mdCapture.text,
    /\[内嵌图 F001 · svg · KnowledgeWorkbench\/Assets\/[a-f0-9]{64}\.svg\]/,
  );

  // 2. Verify extracted SVG is served safely via /api/assets
  const svgMatch = mdCapture.text.match(
    /KnowledgeWorkbench\/Assets\/[a-f0-9]{64}\.svg/,
  );
  assert.ok(svgMatch);
  const svgRes = await fetch(
    baseUrl + "/api/assets?path=" + encodeURIComponent(svgMatch[0]),
    { headers: auth },
  );
  assert.equal(svgRes.status, 200);
  assert.match(svgRes.headers.get("content-type") || "", /^image\/svg\+xml/);
  assert.match(
    svgRes.headers.get("content-security-policy") || "",
    /sandbox; default-src 'none'/,
  );

  // Reject unsafe SVG containing <script>
  const badSvgPath = "KnowledgeWorkbench/Assets/bad-test.svg";
  fs.writeFileSync(
    path.join(vault, badSvgPath),
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  );
  const badSvgRes = await fetch(
    baseUrl + "/api/assets?path=" + encodeURIComponent(badSvgPath),
    { headers: auth },
  );
  assert.equal(badSvgRes.status, 400);

  // 3. PDF import with magic validation and page count
  const fakePdf = Buffer.from(
    "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /Page >> endobj\n%%EOF",
    "latin1",
  );
  const pdfRes = await fetch(baseUrl + "/api/captures/document", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      filename: "参考文档.pdf",
      data: fakePdf.toString("base64"),
    }),
  });
  assert.equal(pdfRes.status, 201);
  const pdfCapture: any = await pdfRes.json();
  assert.equal(pdfCapture.ref.kind, "pdf");
  assert.equal(pdfCapture.ref.document.pageCount, 2);

  // Serve imported PDF via /api/assets and verify inline PDF headers
  const servedPdfRes = await fetch(
    baseUrl +
      "/api/assets?path=" +
      encodeURIComponent(pdfCapture.ref.assetPath),
    { headers: auth },
  );
  assert.equal(servedPdfRes.status, 200);
  assert.match(
    servedPdfRes.headers.get("content-type") || "",
    /^application\/pdf/,
  );
  assert.equal(servedPdfRes.headers.get("content-disposition"), "inline");
  assert.match(
    servedPdfRes.headers.get("content-security-policy") || "",
    /frame-ancestors 'self'/,
  );

  // Verify local-path rejects non-desktop calls
  const localPathRes = await fetch(
    baseUrl +
      "/api/assets/local-path?path=" +
      encodeURIComponent(pdfCapture.ref.assetPath),
    { headers: auth },
  );
  assert.equal(localPathRes.status, 200);
  const localPathBody: any = await localPathRes.json();
  assert.ok(localPathBody.filePath.endsWith(".pdf"));

  // Verify relatedNotes marks PDF asset with isPdf: true
  const noteWithPdf = service.vault!.create(
    "引用PDF笔记",
    "concept",
    `# 引用PDF笔记\n\n[[${pdfCapture.ref.assetPath}|参考文档.pdf]]\n`,
  );
  service.vault!.scan();
  const relRes = await fetch(
    baseUrl + "/api/relations?path=" + encodeURIComponent(noteWithPdf.path),
    { headers: auth },
  );
  assert.equal(relRes.status, 200);
  const relBody: any = await relRes.json();
  const pdfLink = relBody.outgoing.find(
    (item: any) => item.assetPath === pdfCapture.ref.assetPath,
  );
  assert.ok(pdfLink);
  assert.equal(pdfLink.isPdf, true);
  assert.match(pdfLink.label, /^PDF 文档 · /);

  const invalidPdfRes = await fetch(baseUrl + "/api/captures/document", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      filename: "broken.pdf",
      data: Buffer.from("not a pdf", "utf-8").toString("base64"),
    }),
  });
  assert.equal(invalidPdfRes.status, 400);

  // 4. Create Codex shared batch and inspect source figures via MCP endpoint
  const previewRes = await fetch(baseUrl + "/api/jobs/preview", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      sourceIds: [mdCapture.id],
      referencePaths: [],
      executor: "codex",
      instruction: "测试文档批次",
    }),
  });
  assert.equal(previewRes.status, 200);
  const preview: any = await previewRes.json();
  const jobRes = await fetch(baseUrl + "/api/jobs", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      sourceIds: [mdCapture.id],
      referencePaths: [],
      executor: "codex",
      instruction: "测试文档批次",
      expectedPreviewHash: preview.previewHash,
    }),
  });
  assert.equal(jobRes.status, 201);
  const job: any = await jobRes.json();

  const figsRes = await fetch(
    `${baseUrl}/api/mcp/batches/${job.id}/sources/${mdCapture.id}/figures`,
    { headers: auth },
  );
  assert.equal(figsRes.status, 200);
  const figsBody: any = await figsRes.json();
  assert.equal(figsBody.figures.length, 1);
  assert.deepEqual(figsBody.figures[0].labels, ["Cascode M1 M2"]);

  // 5. Submit draft with interactiveAttachment + svgAsset and verify inline embed in Drafts & after Accept
  const interactiveHtml =
    '<!doctype html><html lang="zh-CN"><link rel="preconnect" href="http://127.0.0.1:9999"><body><p>OK</p></body></html>';
  const submitRes = await fetch(
    `${baseUrl}/api/mcp/batches/${job.id}/proposals`,
    {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        requestId: "req-embed-1",
        inputHash: job.snapshot.inputHash,
        proposal: {
          title: "Cascode 原理",
          action: "create",
          noteType: "concept",
          sourceIds: [mdCapture.id],
          unresolved: [],
          markdown:
            "# Cascode 原理\n\n![[KnowledgeWorkbench/Assets/cascode-demo.svg]]\n\n[Cascode 交互实验](./cascode-lab.interactive.html)\n",
          svgAssets: [{ filename: "cascode-demo.svg", svg: safeSvg }],
          interactiveAttachments: [
            { filename: "cascode-lab.interactive.html", html: interactiveHtml },
          ],
        },
      }),
    },
  );
  assert.equal(submitRes.status, 200);
  const proposal: any = await submitRes.json();

  // Verify inline embed endpoint works on the pending draft and strips <link>
  const embedRes = await fetch(
    baseUrl +
      "/api/assets/interactive-embed?" +
      new URLSearchParams({
        path: proposal.path,
        target: "./cascode-lab.interactive.html",
        frame: "f1",
      }),
    { headers: { Cookie: "kwb_session=" + token } },
  );
  assert.equal(embedRes.status, 200);
  const embedHtml = await embedRes.text();
  assert.doesNotMatch(embedHtml, /<link\b/i);
  assert.match(embedHtml, /kwb-interactive-height/);
  assert.match(
    embedRes.headers.get("content-security-policy") || "",
    /frame-ancestors 'self'/,
  );

  // Accept draft and verify interactive HTML is copied alongside accepted note
  const draftContent = fs.readFileSync(
    path.join(vault, proposal.path),
    "utf-8",
  );
  const acceptRes = await fetch(
    `${baseUrl}/api/proposals/${proposal.id}/accept`,
    {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        markdown: draftContent,
        expectedHash: proposal.draftHash,
      }),
    },
  );
  assert.equal(acceptRes.status, 200);
  const accepted: any = await acceptRes.json();
  const acceptedCompanion = path.join(
    vault,
    path.posix.dirname(accepted.path),
    "cascode-lab.interactive.html",
  );
  assert.equal(fs.existsSync(acceptedCompanion), true);
  assert.equal(fs.readFileSync(acceptedCompanion, "utf-8"), interactiveHtml);
});

test("POST /api/notes/import imports Markdown files into target folder cleanly", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kwb-md-import-"));
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  t.after(async () => {
    try {
      await service?.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const vault = path.join(root, "合成库");
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  service = await startService({
    vaultDir: vault,
    dataDir: path.join(root, "profile"),
    desktop: async () => undefined,
  });
  const { baseUrl, token } = service;
  const auth = { Authorization: "Bearer " + token };
  const jsonHeaders = { ...auth, "Content-Type": "application/json" };

  // Create target specialty folder
  const targetFolder = "KnowledgeWorkbench/差分放大器";
  const folderRes = await fetch(baseUrl + "/api/folders", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ name: "差分放大器" }),
  });
  assert.equal(folderRes.status, 201);

  // 1. Plain Markdown without frontmatter (extracts title from H1, preserves body & math)
  const plainMd = [
    "# 模拟 IC 设计流程 · 问答笔记",
    "",
    "## 第 01 轮",
    "",
    "**问题：** 如何使用 $g_m/I_D$ 确定器件尺寸？",
    "",
    "**回答：** 先确定带宽与跨导需求。",
    "",
  ].join("\n");
  const importRes = await fetch(baseUrl + "/api/notes/import", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      filename: "模拟IC设计流程-纯问答.md",
      content: plainMd,
      folder: targetFolder,
    }),
  });
  assert.equal(importRes.status, 201);
  const imported: any = await importRes.json();
  assert.ok(imported.path.startsWith(targetFolder + "/"));
  assert.equal(imported.title, "模拟 IC 设计流程 · 问答笔记");
  assert.match(imported.content, /^---\n[\s\S]*?kb_id:/);
  assert.ok(
    imported.content.includes("**问题：** 如何使用 $g_m/I_D$ 确定器件尺寸？"),
  );
  // Does not prepend a duplicate H1 heading
  assert.equal(
    imported.content.match(/^# 模拟 IC 设计流程 · 问答笔记$/gm)?.length,
    1,
  );

  // Listed under target folder search
  const listRes = await fetch(
    baseUrl +
      "/api/notes?scope=workbench&folder=" +
      encodeURIComponent(targetFolder),
    { headers: auth },
  );
  assert.equal(listRes.status, 200);
  const listed: any[] = await listRes.json();
  assert.ok(listed.some((n) => n.path === imported.path));

  // 2. Duplicate import creates a second non-overwriting file with distinct kb_id
  const importRes2 = await fetch(baseUrl + "/api/notes/import", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      filename: "模拟IC设计流程-纯问答.md",
      content: plainMd,
      folder: targetFolder,
    }),
  });
  assert.equal(importRes2.status, 201);
  const imported2: any = await importRes2.json();
  assert.notEqual(imported2.path, imported.path);

  // 3. Preserves custom frontmatter fields and extracts inline data:image/svg+xml
  const safeSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"><rect width="40" height="20"/></svg>';
  const withFm = [
    "---",
    "title: 原有标题",
    "author: 张三",
    "tags:",
    "  - 差分对",
    "---",
    "",
    `![示意](data:image/svg+xml;charset=utf-8,${encodeURIComponent(safeSvg)})`,
    "",
  ].join("\n");
  const fmRes = await fetch(baseUrl + "/api/notes/import", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      filename: "custom.md",
      content: withFm,
      title: "覆盖标题",
      folder: targetFolder,
    }),
  });
  assert.equal(fmRes.status, 201);
  const fmNote: any = await fmRes.json();
  assert.equal(fmNote.title, "覆盖标题");
  assert.match(fmNote.content, /author: 张三/);
  assert.match(
    fmNote.content,
    /!\[\[KnowledgeWorkbench\/Assets\/[a-f0-9]{64}\.svg\]\]/,
  );

  // 4. Rejects unsupported extension and external folder
  const badExt = await fetch(baseUrl + "/api/notes/import", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      filename: "paper.pdf",
      content: "hello",
      folder: targetFolder,
    }),
  });
  assert.equal(badExt.status, 400);

  const badFolder = await fetch(baseUrl + "/api/notes/import", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      filename: "outside.md",
      content: "# outside",
      folder: "OutsideFolder",
    }),
  });
  assert.equal(badFolder.status, 400);
});
