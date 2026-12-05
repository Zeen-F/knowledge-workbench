import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NoteTree } from "../src/NoteTree.tsx";
import type { NoteSummary } from "../shared/contracts.ts";
const notes = (count: number, nested = false) =>
  Array.from(
    { length: count },
    (_, i) =>
      ({
        path: `${nested ? `Folder-${Math.floor(i / 100)}/` : ""}Note-${i}.md`,
        title: `Note ${i}`,
      }) as NoteSummary,
  );
const render = (
  values: NoteSummary[],
  active = "",
  basePath = "",
  folders: string[] = [],
) =>
  renderToStaticMarkup(
    createElement(NoteTree, {
      notes: values,
      basePath,
      managedRoot: basePath,
      folders,
      active,
      dirty: () => false,
      onOpen: () => {},
    }),
  );
test("flat trees mount a bounded page and retain a selected note beyond it", () => {
  const html = render(notes(10000), "Note-9999.md");
  assert.equal((html.match(/<button/g) || []).length, 102);
  assert.ok(html.includes('title="Note-9999.md"'));
  assert.ok(html.includes("再显示 100 篇（共 10000 篇）"));
});
test("large nested trees lazy-mount only expanded active branches", () => {
  const html = render(notes(10000, true), "Folder-99/Note-9999.md");
  assert.equal((html.match(/<button/g) || []).length, 100);
  assert.equal((html.match(/<summary/g) || []).length, 100);
  assert.ok(html.includes('title="Folder-99/Note-9999.md"'));
});
test("small trees retain initially expanded folders", () => {
  assert.equal((render(notes(200, true)).match(/<button/g) || []).length, 200);
});

test("children in old card folders appear once below their parent note", () => {
  const parent = {
    path: "KnowledgeWorkbench/Journal/Parent.md",
    title: "视频学习",
  } as NoteSummary;
  const child = {
    path: "KnowledgeWorkbench/Cards/Derivation.md",
    title: "详细推导",
    parentPath: parent.path,
  } as NoteSummary;
  const nested = {
    path: "KnowledgeWorkbench/Children/Appendix.md",
    title: "补充说明",
    parentPath: child.path,
  } as NoteSummary;
  const markup = render(
    [child, nested, parent],
    nested.path,
    "KnowledgeWorkbench",
  );
  assert.doesNotMatch(markup, /<summary/);
  assert.match(markup, /aria-label="视频学习的子笔记"/);
  assert.match(markup, /aria-label="详细推导的子笔记"/);
  assert.equal((markup.match(/Derivation\.md/g) || []).length, 1);
  assert.match(render([child]), /详细推导/);
});

test("a child opens its parents and the user folder in a paged tree", () => {
  const parent = {
    path: "KnowledgeWorkbench/自选目录/Parent.md",
    title: "视频学习",
  } as NoteSummary;
  const child = {
    path: "KnowledgeWorkbench/Children/Appendix.md",
    title: "补充说明",
    parentPath: parent.path,
  } as NoteSummary;
  const markup = render(
    [...notes(401), parent, child],
    child.path,
    "KnowledgeWorkbench",
  );
  assert.match(markup, /aria-label="视频学习的子笔记"/);
  assert.match(markup, /title="KnowledgeWorkbench\/Children\/Appendix\.md"/);
  assert.match(markup, /自选目录/);
});

test("an empty user folder appears in the tree", () => {
  assert.match(
    render([], "", "KnowledgeWorkbench", ["KnowledgeWorkbench/空目录"]),
    /<span>空目录<\/span>/,
  );
});
