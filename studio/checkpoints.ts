// Local history for projects not linked to GitHub (linked ones have their stack, studio/git.ts): a checkpoint of the
// project's source after each AI builder turn (and each `commit_change` from a connected agent) that changed it, the
// user's own edits before a turn, and where it started when opened. Any checkpoint can be restored, and Discard goes
// back to the latest one. Restoring never loses anything: the state it replaces is kept as a checkpoint first.
//
// A checkpoint holds the files as they'd be committed or deployed (projectSources: no local secret files, a dotenv
// file's public entries only), so restoring leaves local secrets alone, as a pull does. Kept in this browser's
// IndexedDB, in a database of its own: the newest MAX_COUNT per project, and at most MAX_BYTES of them.
import type { GitFile } from "./git.ts";

export interface Checkpoint {
  id: number;
  project: string;
  title: string;
  /** When it was made (ms). */
  at: number;
  /** Of its files' paths and bytes (`hashFiles`): the same source, the same hash. */
  hash: string;
  bytes: number;
}
export type NewCheckpoint = Omit<Checkpoint, "id">;

export interface CheckpointStore {
  /** A project's checkpoints, oldest first. */
  list(project: string): Promise<Checkpoint[]>;
  files(id: number): Promise<GitFile[] | undefined>;
  add(c: NewCheckpoint, files: GitFile[]): Promise<Checkpoint>;
  remove(ids: number[]): Promise<void>;
  clear(project: string): Promise<void>;
}

/** What a restore's title names: the checkpoint it restored (not “Restored “Restored …””). */
export const restoredOf = (title: string) => title.replace(/^Restored “(.*)”$/s, "$1");

export const MAX_COUNT = 30;
export const MAX_BYTES = 64 * 1024 * 1024;

const enc = new TextEncoder();
const size = (files: GitFile[]) => files.reduce((n, f) => n + f.path.length + f.data.length, 0);

/** The files by path and bytes (a file sent as UTF-8 text or base64 hashes the same). */
export async function hashFiles(files: GitFile[]): Promise<string> {
  const parts = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((f) => {
    const bytes = f.encoding === "base64" ? Uint8Array.from(atob(f.data), (ch) => ch.charCodeAt(0)) : enc.encode(f.data);
    return [enc.encode(`${f.path}\0${bytes.length}\0`), bytes];
  }).flat();
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The ids to drop (oldest first) so `list` keeps MAX_COUNT and MAX_BYTES; the newest is always kept. */
export function toPrune(list: Checkpoint[], maxCount = MAX_COUNT, maxBytes = MAX_BYTES): number[] {
  const keep: Checkpoint[] = [];
  let bytes = 0;
  for (const c of [...list].reverse()) {
    if (keep.length && (keep.length >= maxCount || bytes + c.bytes > maxBytes)) break;
    keep.push(c);
    bytes += c.bytes;
  }
  const kept = new Set(keep.map((c) => c.id));
  return list.filter((c) => !kept.has(c.id)).map((c) => c.id);
}

export interface History {
  list(): Promise<Checkpoint[]>;
  /** A checkpoint of the workspace now, titled `title`, unless it's the same as the latest. */
  record(title: string): Promise<{ checkpoint: Checkpoint; added: boolean }>;
  /** Whether the workspace differs from the latest checkpoint (true when there's none). */
  changed(): Promise<boolean>;
  /**
   * Makes the workspace hold checkpoint `id`. What it held is kept as a checkpoint first (titled `before`), and the
   * restored state is one too. False when the workspace already holds it.
   */
  restore(id: number, before?: string): Promise<boolean>;
}

/** One project's history over a store; one step at a time. */
export function createHistory(o: {
  store: CheckpointStore;
  project: string;
  /** The workspace's source now. */
  sources(): Promise<GitFile[]>;
  /** Makes the workspace hold `files` (engine.ts hydrate). */
  hydrate(files: GitFile[]): Promise<void>;
  now?: () => number;
}): History {
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };
  const latest = async () => (await o.store.list(o.project)).at(-1);

  async function add(title: string, files: GitFile[], hash: string) {
    const last = await latest();
    if (last?.hash === hash) return { checkpoint: last, added: false };
    const checkpoint = await o.store.add({ project: o.project, title: title.slice(0, 200), at: (o.now ?? Date.now)(), hash, bytes: size(files) }, files);
    const drop = toPrune(await o.store.list(o.project));
    if (drop.length) await o.store.remove(drop);
    return { checkpoint, added: true };
  }
  async function record(title: string) {
    const files = await o.sources();
    return add(title, files, await hashFiles(files));
  }

  return {
    list: () => o.store.list(o.project),
    record: (title) => serial(() => record(title)),
    changed: () => serial(async () => {
      const last = await latest();
      return !last || last.hash !== await hashFiles(await o.sources());
    }),
    restore: (id, before = "Before restoring") => serial(async () => {
      const target = (await o.store.list(o.project)).find((c) => c.id === id);
      const files = target && await o.store.files(id);
      if (!target || !files) throw new Error("that checkpoint is gone (only the newest are kept)");
      const now = await o.sources();
      const hash = await hashFiles(now);
      if (hash === target.hash) return false;
      await add(before, now, hash);
      try {
        await o.hydrate(files);
      } finally {
        // What it holds now (all of it, or as far as it got): a checkpoint too, so this is undone like any other.
        await record(`Restored “${restoredOf(target.title)}”`);
      }
      return true;
    }),
  };
}

// IndexedDB: metadata and files in two stores (listing doesn't read every snapshot's files).
const DB = "cresslet-checkpoints";
let dbp: Promise<IDBDatabase> | undefined;
function db() {
  return dbp ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const meta = req.result.createObjectStore("meta", { keyPath: "id", autoIncrement: true });
      meta.createIndex("project", "project");
      req.result.createObjectStore("files");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function tx<T>(mode: IDBTransactionMode, fn: (meta: IDBObjectStore, files: IDBObjectStore) => (() => T) | void): Promise<T | undefined> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(["meta", "files"], mode);
    const result = fn(t.objectStore("meta"), t.objectStore("files"));
    t.oncomplete = () => resolve(result ? result() : undefined);
    t.onerror = () => reject(t.error);
    // A commit can fail with only `abort` (e.g. QuotaExceededError): without this the promise never settles.
    t.onabort = () => reject(t.error ?? new DOMException("transaction aborted", "AbortError"));
  });
}

export const checkpoints: CheckpointStore = {
  list: (project) => tx<Checkpoint[]>("readonly", (meta) => {
    const r: IDBRequest<Checkpoint[]> = meta.index("project").getAll(project);
    return () => r.result.sort((a, b) => a.id - b.id);
  }).then((l) => l ?? []),
  files: (id) => tx<GitFile[] | undefined>("readonly", (_, files) => {
    const r: IDBRequest<GitFile[] | undefined> = files.get(id);
    return () => r.result;
  }),
  add: (c, list) => tx<Checkpoint>("readwrite", (meta, files) => {
    const r = meta.add(c);
    r.onsuccess = () => files.put(list, r.result);
    return () => ({ ...c, id: r.result as number });
  }) as Promise<Checkpoint>,
  remove: (ids) => tx("readwrite", (meta, files) => {
    for (const id of ids) {
      meta.delete(id);
      files.delete(id);
    }
  }).then(() => {}),
  clear: (project) => tx("readwrite", (meta, files) => {
    const r = meta.index("project").getAllKeys(project);
    r.onsuccess = () => {
      for (const id of r.result) {
        meta.delete(id);
        files.delete(id);
      }
    };
  }).then(() => {}),
};
