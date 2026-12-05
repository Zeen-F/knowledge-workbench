import test from "node:test";
import assert from "node:assert/strict";
import type { NoteSummary } from "../shared/contracts.ts";
import {
  childNoteHierarchy,
  isFormalNote,
  notesInFolder,
} from "../src/note-navigation.ts";

const note = (path: string, noteType = "concept", missing = false) =>
  ({ path, noteType, missing }) as NoteSummary;

test("a user folder includes descendants whose files still use older locations", () => {
  const folder = "KnowledgeWorkbench/电路";
  const journal = note(folder + "/Video.md", "learning-log");
  const derivation = {
    ...note("KnowledgeWorkbench/Cards/Derivation.md"),
    parentPath: journal.path,
  };
  const nested = {
    ...note("KnowledgeWorkbench/Children/Appendix.md"),
    parentPath: derivation.path,
  };
  const card = note("KnowledgeWorkbench/Cards/Independent.md");
  const library = [nested, derivation, card, journal];
  assert.deepEqual(notesInFolder(library, folder), [
    nested,
    derivation,
    journal,
  ]);
  assert.deepEqual(notesInFolder(library, ""), library);
});

test("circular and missing parents leave their notes reachable", () => {
  const a = { ...note("A.md"), parentPath: "B.md" };
  const b = { ...note("B.md"), parentPath: "A.md" };
  const orphan = { ...note("C.md"), parentPath: "Missing.md" };
  const { parents, children } = childNoteHierarchy([a, b, orphan]);
  assert.equal(parents.size, 1);
  assert.equal(parents.has(orphan.path), false);
  assert.equal(children.size, 1);
});

test("pending and retained accepted drafts do not inflate workspace counts", () => {
  const retainedDraft = note("KnowledgeWorkbench/Drafts/Synthetic-LDO.md");
  assert.equal([retainedDraft].filter(isFormalNote).length, 0);
  const afterAcceptance = [
    retainedDraft,
    note("KnowledgeWorkbench/Cards/Synthetic-LDO.md"),
  ];
  const original = structuredClone(afterAcceptance);
  assert.equal(afterAcceptance.filter(isFormalNote).length, 1);
  assert.deepEqual(afterAcceptance.filter(isFormalNote), [afterAcceptance[1]]);
  // Counting changes presentation only; the accepted draft is retained intact.
  assert.deepEqual(afterAcceptance, original);
});

test("folder and all-notes views omit collection items, drafts and missing files", () => {
  const notes = [
    note("KnowledgeWorkbench/Cards/Card.md"),
    note("KnowledgeWorkbench/Logs/Log.md", "learning-log"),
    note("KnowledgeWorkbench/Drafts/Log.md", "learning-log"),
    note("KnowledgeWorkbench/Inbox/Capture.md"),
    note("KnowledgeWorkbench/Cards/Missing.md", "concept", true),
    note("KnowledgeWorkbench/Logs/Missing.md", "learning-log", true),
    note("External/Reading.md", "reading"),
  ];
  assert.deepEqual(notesInFolder(notes, ""), [notes[0], notes[1], notes[6]]);
  assert.deepEqual(notesInFolder(notes, "KnowledgeWorkbench/Logs"), [notes[1]]);
});
