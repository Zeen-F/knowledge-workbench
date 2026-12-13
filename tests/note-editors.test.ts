import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Note } from "../shared/contracts.ts";
import { NoteEditors } from "../src/note-editors.ts";
import { draftKey, type NoteWrite } from "../src/note-drafts.ts";

function note(path: string, content: string, hash: string): Note {
  return {
    id: path,
    path,
    content,
    title: path,
    noteType: "note",
    domain: "",
    status: "working",
    hash,
    updatedAt: "2026-12-12",
    tags: [],
    owner: "workbench",
    metadata: {},
  };
}
function gate() {
  let signal!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    signal = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered,
    release,
    pause: () => {
      signal();
      return wait;
    },
  };
}
const a = "A.md",
  b = "B.md";
function setup(t: TestContext, panel = false) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const disk = new Map([
    [a, note(a, "first", "a0")],
    [b, note(b, "second", "b0")],
  ]);
  const storage = new Map<string, string>(),
    saves: NoteWrite[] = [],
    drafts: NoteWrite[] = [],
    warnings: string[] = [];
  const key = (path: string) => draftKey("vault", path);
  const local = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, value: string) => {
      storage.set(k, value);
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
  };
  const io = {
    vaultId: () => "vault",
    local: panel ? undefined : () => local,
    changed: () => {},
    warn: (message: string) => {
      warnings.push(message);
    },
    read: async (path: string) => disk.get(path)!,
    writeDraft: async (input: NoteWrite) => {
      drafts.push(input);
    },
    save: async (input: NoteWrite) => {
      saves.push(input);
      if (disk.get(input.path)!.hash !== input.expectedHash)
        throw Object.assign(Error("stale revision"), {
          code: "VERSION_CONFLICT",
        });
      const saved = note(input.path, input.content, input.expectedHash + "+");
      disk.set(input.path, saved);
      return saved;
    },
  };
  const editors = new NoteEditors(io);
  t.after(() => editors.dispose());
  return { editors, disk, io, drafts, saves, storage, key, warnings, local };
}

test("a slow save cannot clear later input, the next save uses its new hash and other files proceed independently", async (t) => {
  const { editors, io, disk, key, storage, saves } = setup(t);
  await editors.open(a);
  await editors.open(b);
  const first = gate(),
    second = gate();
  const save = io.save;
  io.save = async (input) => {
    if (input.path === a)
      await (input.content === "v1" ? first : second).pause();
    return save(input);
  };
  editors.change(a, "v1");
  t.mock.timers.tick(899);
  assert.equal(editors.get(a)?.status, "draft");
  t.mock.timers.tick(1);
  await first.entered;
  const pending = editors.flush(a);
  assert.equal(editors.flush(a), pending);
  editors.change(a, "v2");
  editors.change(b, "other");
  await editors.flush(b);
  assert.equal(disk.get(b)?.content, "other");
  assert.equal(storage.has(key(b)), false);
  assert.equal(editors.get(a)?.content, "v2");
  first.release();
  await second.entered;
  assert.equal(disk.get(a)?.content, "v1");
  assert.ok(editors.get(a)?.dirty);
  const local = JSON.parse(storage.get(key(a))!);
  assert.equal(local.content, "v2");
  assert.equal(local.baseHash, "a0+");
  second.release();
  await pending;
  assert.deepEqual(
    saves.map((s) => [s.content, s.expectedHash]),
    [
      ["other", "b0"],
      ["v1", "a0"],
      ["v2", "a0+"],
    ],
  );
  assert.equal(editors.hasUnsaved(), false);
  assert.equal(storage.size, 0);
});

test("closing waits for input in another tab after its first flush and keeps failed tabs recoverable", async (t) => {
  const { editors, io, disk, storage, key } = setup(t);
  await editors.open(a);
  await editors.open(b);
  const slow = gate(),
    save = io.save;
  io.save = async (input) => {
    if (input.path === a) await slow.pause();
    else throw Error("offline");
    return save(input);
  };
  editors.change(a, "ready");
  const close = editors.flushAll();
  await slow.entered;
  editors.change(b, "keep this");
  slow.release();
  await assert.rejects(close, /offline/);
  assert.equal(disk.get(a)?.content, "ready");
  assert.equal(editors.get(b)?.status, "error");
  await assert.rejects(editors.close(b), /offline/);
  assert.equal(editors.get(b)?.content, "keep this");
  assert.equal(JSON.parse(storage.get(key(b))!).content, "keep this");
  assert.ok(editors.hasUnsaved());
  io.save = save;
  await editors.close(b);
  assert.equal(disk.get(b)?.content, "keep this");
  assert.equal(editors.get(b), undefined);
  assert.equal(editors.hasUnsaved(), false);
});

test("panel draft writes are serialized, coalesced with flush and never copied into browser storage", async (t) => {
  const { editors, io, drafts, saves, storage } = setup(t, true);
  await editors.open(a);
  const pending = gate(),
    draft = io.writeDraft;
  io.writeDraft = async (input) => {
    if (input.content === "typing") await pending.pause();
    await draft(input);
  };
  editors.change(a, "typing");
  await pending.entered;
  const flushed = editors.flushAll();
  await Promise.resolve();
  editors.change(a, "typed");
  assert.equal(drafts.length + saves.length, 0);
  pending.release();
  await flushed;
  assert.deepEqual(
    drafts.map((d) => d.content),
    ["typing", "typed"],
  );
  assert.deepEqual(
    saves.map((s) => s.content),
    ["typed"],
  );
  assert.equal(storage.size, 0);
});

test("old panel draft errors do not poison subsequent writes and a failed close retains the latest text", async (t) => {
  const { editors, io, drafts, saves, warnings } = setup(t, true);
  await editors.open(a);
  const draft = io.writeDraft;
  io.writeDraft = async () => {
    throw Error("draft offline");
  };
  editors.change(a, "pending");
  await assert.rejects(editors.flushAll(), /draft offline/);
  assert.ok(warnings.some((w) => w.includes("draft offline")));
  assert.equal(saves.length, 0);
  assert.equal(editors.get(a)?.status, "error");
  io.writeDraft = draft;
  editors.change(a, "next draft");
  await editors.flushAll();
  assert.equal(drafts.at(-1)?.content, "next draft");
  assert.equal(saves[0].content, "next draft");
});

test("stale conflict choices and interrupted external reads cannot discard the latest input", async (t) => {
  const { editors, disk, io, storage, key, saves } = setup(t);
  await editors.open(a);
  const outside = note(a, "external", "remote1");
  disk.set(a, outside);
  const read = io.read,
    oldRead = gate();
  io.read = async (path) => {
    await oldRead.pause();
    return read(path);
  };
  const poll = editors.reconcile([outside], () => true);
  await oldRead.entered;
  editors.change(a, "my draft");
  oldRead.release();
  await poll;
  assert.equal(editors.get(a)?.status, "draft");
  await editors.reconcile(undefined, () => true);
  const original = editors.get(a)!;
  assert.equal(original.status, "conflict");
  assert.equal(original.latest?.hash, "remote1");
  await assert.rejects(editors.close(a), /冲突/);
  const slow = gate();
  io.writeDraft = () => slow.pause();
  const loading = editors.resolve(original, "external");
  await slow.entered;
  editors.change(a, "new typing");
  slow.release();
  await assert.rejects(loading, /重新核对/);
  assert.equal(editors.get(a)?.content, "new typing");
  assert.equal(JSON.parse(storage.get(key(a))!).content, "new typing");
  editors.change(a, "my draft");
  await assert.rejects(editors.resolve(original, "draft"), /重新核对/);
  assert.equal(saves.length, 0);
  disk.set(a, note(a, "changed again", "remote2"));
  await assert.rejects(editors.resolve(editors.get(a)!, "draft"), {
    code: "VERSION_CONFLICT",
  });
  assert.equal(disk.get(a)?.content, "changed again");
  assert.equal(editors.get(a)?.latest?.hash, "remote2");
  await editors.resolve(editors.get(a)!, "draft");
  assert.equal(disk.get(a)?.content, "my draft");
  assert.deepEqual(
    saves.map((s) => s.expectedHash),
    ["remote1", "remote2"],
  );
  assert.equal(storage.size, 0);
});

test("conflict checks retry unreadable versions and loading the external copy preserves the user's draft", async (t) => {
  const { editors, disk, io, storage, key, drafts } = setup(t);
  await editors.open(a);
  editors.change(a, "keep");
  disk.set(a, note(a, "outside", "external"));
  const read = io.read;
  io.read = async () => {
    throw Error("not synced");
  };
  await assert.rejects(editors.flush(a), { code: "VERSION_CONFLICT" });
  await assert.rejects(editors.review(editors.get(a)!), /not synced/);
  io.read = read;
  const reviewed = await editors.review(editors.get(a)!);
  disk.set(a, note(a, "another change", "external-2"));
  await assert.rejects(editors.resolve(reviewed, "external"), /重新核对/);
  assert.equal(editors.get(a)?.content, "keep");
  await editors.resolve(editors.get(a)!, "external");
  assert.equal(editors.get(a)?.content, "another change");
  assert.equal(editors.hasUnsaved(), false);
  assert.equal(JSON.parse(storage.get(key(a))!).content, "keep");
  assert.equal(drafts.at(-1)?.content, "keep");
});

test("old desktop recovery keys, newer server drafts and local records from another writer stay distinct", async (t) => {
  const { editors, io, storage, key, disk } = setup(t);
  const local = { content: "legacy", baseHash: "a0", savedAt: "2026-01-01" };
  storage.set("kwb-draft:vault:A.md", JSON.stringify(local));
  storage.set("kwb-draft:elsewhere:A.md", "unrelated");
  await assert.rejects(editors.prepareAction(a), /未保存/);
  assert.equal((await editors.open(a))?.content, "legacy");
  const slow = gate(),
    save = io.save;
  io.save = async (input) => {
    await slow.pause();
    return save(input);
  };
  const pending = editors.flush(a);
  await slow.entered;
  const newer = JSON.stringify({
    ...local,
    savedAt: "2026-02-01",
    baseHash: "other",
  });
  storage.set(key(a), newer);
  slow.release();
  await pending;
  assert.equal(storage.get(key(a)), newer);
  assert.equal(storage.get("kwb-draft:elsewhere:A.md"), "unrelated");
  disk.set(b, {
    ...disk.get(b)!,
    draft: {
      content: "server draft",
      baseHash: "stale",
      savedAt: "2026-02-02",
    },
  });
  storage.set(key(b), JSON.stringify({ ...local, baseHash: "b0" }));
  const restored = await editors.open(b);
  assert.equal(restored?.content, "server draft");
  assert.equal(restored?.status, "conflict");
  assert.equal(restored?.latest?.content, "second");
});

test("late rebases and failures leave a newer desktop draft from another window intact", async (t) => {
  const { editors, io, storage, key } = setup(t);
  await editors.open(a);
  const first = gate(),
    second = gate(),
    save = io.save;
  io.save = async (input) => {
    if (input.content === "before") {
      await first.pause();
      return save(input);
    }
    await second.pause();
    throw Error("offline");
  };
  editors.change(a, "before");
  const saving = editors.flush(a);
  await first.entered;
  editors.change(a, "later");
  const other = JSON.stringify({
    content: "another window",
    baseHash: "a0",
    savedAt: "2026-12-13",
  });
  storage.set(key(a), other);
  first.release();
  await second.entered;
  assert.equal(storage.get(key(a)), other);
  second.release();
  await assert.rejects(saving, /offline/);
  assert.equal(storage.get(key(a)), other);
  assert.equal(editors.get(a)?.content, "later");
  assert.equal(editors.get(a)?.status, "error");
  assert.ok(editors.hasUnsaved());
});

test("a folder rename switches paths together, retaining new input when another read fails", async (t) => {
  const { editors, disk, io, key, storage } = setup(t);
  const c = "C.md";
  disk.set(c, note(c, "third", "c0"));
  for (const path of [a, b, c]) await editors.open(path);
  const slow = gate();
  const move = (path: string) => "renamed/" + path;
  io.read = async (path) => {
    if (path === move(b)) {
      await slow.pause();
      throw Error("unavailable");
    }
    return note(path, "moved", "m1");
  };
  const pending = editors.relocate(move);
  await slow.entered;
  assert.equal(editors.get(a)?.content, "first");
  assert.equal(editors.get(move(a)), undefined);
  editors.change(c, "new text");
  slow.release();
  const { remap, incomplete } = await pending;
  assert.ok(incomplete);
  assert.deepEqual([a, b, c].map(remap), [move(a), "", c]);
  assert.equal(editors.get(a), undefined);
  assert.equal(editors.get(b), undefined);
  assert.equal(editors.get(move(a))?.hash, "m1");
  assert.equal(editors.get(c)?.content, "new text");
  assert.ok(editors.get(c)?.dirty);
  assert.equal(JSON.parse(storage.get(key(c))!).content, "new text");
  editors.change(move(a), "edited after move");
  assert.equal(JSON.parse(storage.get(key(move(a)))!).baseHash, "m1");
  assert.equal(storage.has(key(a)), false);
});

test("XiReader notes expose only the body and submit it with the expected note version", async (t) => {
  const { editors, disk, io, drafts, saves } = setup(t);
  const managed = {
    ...note(a, "<!-- paperdesk-generated: protected -->", "revision"),
    owner: "paperdesk" as const,
    body: "editable",
  };
  disk.set(a, managed);
  io.save = async (input) => {
    saves.push(input);
    return { ...managed, body: input.content, hash: "new-revision" };
  };
  assert.equal((await editors.open(a))?.content, "editable");
  editors.change(a, "body only");
  await editors.flushAll();
  assert.deepEqual(saves, [
    { path: a, content: "body only", expectedHash: "revision" },
  ]);
  assert.deepEqual(drafts, saves);
  assert.equal(editors.get(a)?.content, "body only");
  assert.equal(editors.get(a)?.note.content, managed.content);
});

test("late note opens, apply responses and disposed timers cannot replace an unsaved or reopened tab", async (t) => {
  const { editors, io, saves } = setup(t);
  const wait = gate(),
    read = io.read;
  io.read = async (path) => {
    if (path === a) await wait.pause();
    return read(path);
  };
  let current = true;
  const opening = editors.open(a, () => current);
  await wait.entered;
  current = false;
  const first = (await editors.open(b))!;
  editors.change(b, "keep");
  wait.release();
  assert.equal(await opening, undefined);
  assert.equal(editors.applySaved(first, note(b, "history", "old")), false);
  assert.equal(editors.get(b)?.content, "keep");
  editors.dispose();
  t.mock.timers.tick(1000);
  assert.equal(saves.length, 0);
  const reopened = (await editors.open(b))!;
  assert.equal(reopened.content, "keep");
  assert.equal(
    editors.applySaved(first, note("moved.md", "late", "late")),
    false,
  );
  assert.equal(editors.get(b), reopened);
});

test("reopening a mirrored draft clears its matching recovery copy only after the correct acknowledgement", async (t) => {
  const { editors, storage, key, disk, io } = setup(t);
  const recovery = {
    content: "mirrored",
    baseHash: "a0",
    savedAt: "2026-12-01",
  };
  storage.set(key(a), JSON.stringify(recovery));
  disk.set(a, {
    ...disk.get(a)!,
    draft: { ...recovery, savedAt: "2026-12-02" },
  });
  await editors.open(a);
  const save = io.save;
  io.save = async () => disk.get(b)!;
  await assert.rejects(editors.flush(a), /笔记路径不一致/);
  assert.equal(editors.get(a)?.note.path, a);
  assert.equal(editors.get(a)?.content, "mirrored");
  assert.equal(editors.get(a)?.dirty, true);
  assert.ok(storage.has(key(a)));
  io.save = save;
  await editors.flushAll();
  assert.equal(storage.has(key(a)), false);
  assert.equal(disk.get(a)?.content, "mirrored");
});
