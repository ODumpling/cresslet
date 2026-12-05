// Local history for unlinked projects (studio/checkpoints.ts): checkpoints after turns, restore and discard, pruning.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHistory, hashFiles, toPrune, type Checkpoint, type CheckpointStore } from "../studio/checkpoints.ts";
import type { GitFile } from "../studio/git.ts";

function memoryStore(): CheckpointStore & { data: Map<number, { meta: Checkpoint; files: GitFile[] }> } {
  const data = new Map<number, { meta: Checkpoint; files: GitFile[] }>();
  let next = 1;
  return {
    data,
    list: async (project) => [...data.values()].map((d) => d.meta).filter((c) => c.project === project).sort((a, b) => a.id - b.id),
    files: async (id) => data.get(id)?.files,
    add: async (c, files) => {
      const meta = { ...c, id: next++ };
      data.set(meta.id, { meta, files: structuredClone(files) });
      return meta;
    },
    remove: async (ids) => void ids.forEach((id) => data.delete(id)),
    clear: async (project) => void [...data.values()].filter((d) => d.meta.project === project).forEach((d) => data.delete(d.meta.id)),
  };
}

/** A workspace as a map of path → text. */
function workspace(initial: Record<string, string>) {
  let files = { ...initial };
  return {
    get: () => files,
    set: (f: Record<string, string>) => void (files = { ...f }),
    sources: async (): Promise<GitFile[]> => Object.entries(files).map(([path, data]) => ({ path, data })),
    hydrate: async (list: GitFile[]) => void (files = Object.fromEntries(list.map((f) => [f.path, f.data]))),
  };
}

test("hashFiles: by path and bytes, not order or encoding", async () => {
  const a = await hashFiles([{ path: "a", data: "hi" }, { path: "b", data: "x" }]);
  assert.equal(await hashFiles([{ path: "b", data: "x" }, { path: "a", data: btoa("hi"), encoding: "base64" }]), a);
  assert.notEqual(await hashFiles([{ path: "a", data: "hi!" }, { path: "b", data: "x" }]), a);
  assert.notEqual(await hashFiles([{ path: "ab", data: "" }]), await hashFiles([{ path: "a", data: "b" }]));
});

test("record: one checkpoint per distinct state", async () => {
  const store = memoryStore(), ws = workspace({ "index.html": "v1" });
  const h = createHistory({ store, project: "p", sources: ws.sources, hydrate: ws.hydrate });
  assert.equal(await h.changed(), true); // none yet
  assert.equal((await h.record("Starting point")).added, true);
  assert.equal((await h.record("Opened")).added, false); // unchanged
  assert.equal(await h.changed(), false);
  ws.set({ "index.html": "v2" });
  assert.equal(await h.changed(), true);
  await h.record("Make it v2");
  assert.deepEqual((await h.list()).map((c) => c.title), ["Starting point", "Make it v2"]);
});

test("restore: back to an earlier checkpoint, what it replaced kept, and the restore itself undoable", async () => {
  const store = memoryStore(), ws = workspace({ "index.html": "v1" });
  const h = createHistory({ store, project: "p", sources: ws.sources, hydrate: ws.hydrate });
  const start = (await h.record("Starting point")).checkpoint;
  ws.set({ "index.html": "v2", "new.ts": "x" });
  const turn = (await h.record("Add new.ts")).checkpoint;
  ws.set({ "index.html": "v3 by hand", "new.ts": "x" }); // not recorded yet

  assert.equal(await h.restore(start.id), true);
  assert.deepEqual(ws.get(), { "index.html": "v1" });
  assert.deepEqual((await h.list()).map((c) => c.title), ["Starting point", "Add new.ts", "Before restoring", "Restored “Starting point”"]);
  assert.equal(await h.changed(), false);
  assert.equal(await h.restore(start.id), false); // already there

  // The hand edit is recoverable, and so is the turn.
  const before = (await h.list()).find((c) => c.title === "Before restoring")!;
  await h.restore(before.id);
  assert.deepEqual(ws.get(), { "index.html": "v3 by hand", "new.ts": "x" });
  await h.restore(turn.id);
  assert.deepEqual(ws.get(), { "index.html": "v2", "new.ts": "x" });
});

test("discard: back to the latest checkpoint, the discarded edits kept under their own title", async () => {
  const store = memoryStore(), ws = workspace({ "a.ts": "1" });
  const h = createHistory({ store, project: "p", sources: ws.sources, hydrate: ws.hydrate });
  const last = (await h.record("Turn")).checkpoint;
  ws.set({ "a.ts": "broken" });
  assert.equal(await h.restore(last.id, "Discarded changes"), true);
  assert.deepEqual(ws.get(), { "a.ts": "1" });
  assert.deepEqual((await h.list()).map((c) => c.title), ["Turn", "Discarded changes", "Restored “Turn”"]);
  // Discarding again from a restore: titled after what it restored, not nested.
  ws.set({ "a.ts": "broken again" });
  await h.restore((await h.list()).at(-1)!.id, "Discarded changes");
  assert.equal((await h.list()).at(-1)!.title, "Restored “Turn”");
});

test("restore: a failed hydrate still records what the workspace holds", async () => {
  const store = memoryStore(), ws = workspace({ "a.ts": "1" });
  const h = createHistory({
    store, project: "p", sources: ws.sources,
    hydrate: async (files) => {
      await ws.hydrate(files); // files written, then npm install failed
      throw Object.assign(new Error("npm install failed"), { filesWritten: true });
    },
  });
  const first = (await h.record("One")).checkpoint;
  ws.set({ "a.ts": "2" });
  await h.record("Two");
  await assert.rejects(h.restore(first.id), /npm install failed/);
  assert.equal((await h.list()).at(-1)!.title, "Restored “One”");
  await assert.rejects(h.restore(999), /gone/);
});

test("steps run one at a time", async () => {
  const store = memoryStore(), ws = workspace({ "a.ts": "1" });
  const h = createHistory({ store, project: "p", sources: ws.sources, hydrate: ws.hydrate });
  const first = (await h.record("One")).checkpoint;
  ws.set({ "a.ts": "2" });
  // Asked together: the restore sees the record before it.
  const [, restored] = await Promise.all([h.record("Two"), h.restore(first.id)]);
  assert.equal(restored, true);
  assert.deepEqual((await h.list()).map((c) => c.title), ["One", "Two", "Restored “One”"]);
});

test("pruning: the newest MAX_COUNT, within MAX_BYTES, the newest always kept", async () => {
  const c = (id: number, bytes = 1): Checkpoint => ({ id, project: "p", title: "", at: id, hash: String(id), bytes });
  assert.deepEqual(toPrune([c(1), c(2), c(3), c(4)], 2), [1, 2]);
  assert.deepEqual(toPrune([c(1, 5), c(2, 5), c(3, 5)], 10, 11), [1]);
  assert.deepEqual(toPrune([c(1), c(2, 100)], 10, 50), [1]); // over on its own: still kept, alone
  assert.deepEqual(toPrune([]), []);

  const store = memoryStore(), ws = workspace({ "a.ts": "0" });
  const h = createHistory({ store, project: "p", sources: ws.sources, hydrate: ws.hydrate });
  for (let i = 0; i < 35; i++) {
    ws.set({ "a.ts": String(i) });
    await h.record(`Turn ${i}`);
  }
  const list = await h.list();
  assert.equal(list.length, 30);
  assert.equal(list[0].title, "Turn 5");
  assert.equal(store.data.size, 30); // files dropped with them
});
