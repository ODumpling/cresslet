// Browser-local project storage (IndexedDB). A project = { id, name, template, files, deploy, updatedAt }.
// `files` is a flat map path → string | Uint8Array, excluding node_modules / build output.
import type { FileSystemTree } from "./vendor/cresslet-container/cresslet-container.js";
import type { ProjectGitState } from "./git.ts";

export type Files = Record<string, string | Uint8Array>;
/** Where the project was last deployed. `deployKey` (returned when the app was created) lives in localStorage, never in IndexedDB. */
export interface Deploy {
  name: string;
  url?: string;
  deployKey?: string;
  /** When it last went live from this browser (ms): the workspace's ship line. */
  at?: number;
}
export interface Project {
  id: string;
  name: string;
  template: string;
  files: Files;
  deploy: Deploy | null;
  /** Its app's repository and the branch it's on (source control, studio/git.ts). No tokens. */
  git?: ProjectGitState;
  /** Set by `projects.put`. */
  updatedAt?: number;
}
export type StoredProject = Project & { updatedAt: number };

const DB = "cresslet-studio";
let dbp: Promise<IDBDatabase> | undefined;

function db() {
  return dbp ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("projects", { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Runs `fn` in a transaction; resolves to the result of the request it returns (if any) once that commits. */
async function tx<T = undefined>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction("projects", mode);
    const r = fn(t.objectStore("projects"));
    t.oncomplete = () => resolve(r?.result);
    t.onerror = () => reject(t.error);
    // A commit can fail with only `abort` (e.g. QuotaExceededError): without this the promise never settles.
    t.onabort = () => reject(t.error ?? new DOMException("transaction aborted", "AbortError"));
  });
}

// Deploy keys live in localStorage, not IndexedDB: app code runs in workers on this origin and
// workers can read IndexedDB, but not localStorage.
const keyOf = (id: string) => `cresslet.deployKey.${id}`;
const deployKeys = {
  get(id: string) {
    try {
      return localStorage.getItem(keyOf(id));
    } catch {
      return null;
    }
  },
  /** True if stored (verified by reading back). */
  set(id: string, v: string | null | undefined) {
    try {
      v ? localStorage.setItem(keyOf(id), v) : localStorage.removeItem(keyOf(id));
      return localStorage.getItem(keyOf(id)) === (v || null);
    } catch {
      return false;
    }
  },
};
const withKey = (p: StoredProject | undefined) => p && p.deploy ? { ...p, deploy: { ...p.deploy, deployKey: deployKeys.get(p.id) ?? p.deploy.deployKey } } : p;
const stripKey = (p: Project): Project => {
  // Keep the key in the record if localStorage can't hold it: losing it would lock the user out of an
  // anonymous app.
  if (!p.deploy?.deployKey || !deployKeys.set(p.id, p.deploy.deployKey)) return p;
  const { deployKey: _, ...deploy } = p.deploy;
  return { ...p, deploy };
};

/**
 * Moves every record's deploy key out of IndexedDB in one read-write transaction (so a concurrent save
 * or delete in another tab can't be undone). Resolves to the number of keys that couldn't be moved.
 */
export async function migrateDeployKeys(): Promise<number> {
  const d = await db();
  return new Promise((resolve, reject) => {
    let left = 0;
    const t = d.transaction("projects", "readwrite");
    const req = t.objectStore("projects").openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return;
      const value: Project = cur.value;
      if (value.deploy?.deployKey) {
        const next = stripKey(value);
        if (next.deploy?.deployKey) left++;
        else cur.update(next);
      }
      cur.continue();
    };
    t.oncomplete = () => resolve(left);
    t.onerror = () => reject(t.error);
    // A commit can fail with only `abort` (e.g. QuotaExceededError): without this the promise never settles.
    t.onabort = () => reject(t.error ?? new DOMException("transaction aborted", "AbortError"));
  });
}

export const projects = {
  list: () => tx<StoredProject[]>("readonly", (s) => s.getAll()).then((all = []) => all.sort((a, b) => b.updatedAt - a.updatedAt)),
  get: (id: string) => tx<StoredProject | undefined>("readonly", (s) => s.get(id)).then(withKey),
  /**
   * Never writes a deploy key to IndexedDB (app workers run while the studio saves). Resolves to false
   * if the key couldn't be kept in localStorage, so the caller can show it to the user.
   */
  async put(p: Project) {
    let kept = true;
    let rec = p;
    if (p.deploy?.deployKey) {
      kept = deployKeys.set(p.id, p.deploy.deployKey);
      const { deployKey: _, ...deploy } = p.deploy;
      rec = { ...p, deploy };
    }
    await tx("readwrite", (s) => s.put({ ...rec, updatedAt: Date.now() }));
    return kept;
  },
  /** Changes only the name (in one transaction): never touches deploy keys or files. */
  rename: (id: string, name: string) => tx("readwrite", (s) => {
    const r: IDBRequest<StoredProject | undefined> = s.get(id);
    r.onsuccess = () => r.result && s.put({ ...r.result, name, updatedAt: Date.now() });
  }),
  /** Projects deployed to app `from` deploy to `to` now (it was renamed): one transaction, deploy keys untouched. */
  relink: (from: string, to: string, url: string) => tx("readwrite", (s) => {
    const r = s.openCursor();
    r.onsuccess = () => {
      const cur = r.result;
      if (!cur) return;
      const p = cur.value as StoredProject;
      if (p.deploy?.name === from) cur.update({ ...p, deploy: { ...p.deploy, name: to, url } });
      cur.continue();
    };
  }),
  delete: (id: string) => (deployKeys.set(id, null), tx("readwrite", (s) => s.delete(id))),
};

export const IGNORE = [/^node_modules(\/|$)/, /^dist(\/|$)/, /^\.cresslet(\/|$)/];
export const ignored = (path: string) => IGNORE.some((re) => re.test(path));

/** Flat map → WebContainer-style tree. */
export function toTree(files: Files): FileSystemTree {
  // Prototype-free: file/dir names like "__proto__" or "constructor" are ordinary names here.
  const root: FileSystemTree = Object.create(null);
  for (const [path, contents] of Object.entries(files)) {
    const parts = path.split("/");
    let node = root;
    for (const dir of parts.slice(0, -1)) {
      if (!Object.hasOwn(node, dir)) node[dir] = { directory: Object.create(null) };
      const sub = node[dir];
      // A path both a file and a directory's parent (no such tree from a flat map of files); as before, a TypeError.
      if (!("directory" in sub)) throw new TypeError(`${dir} is a file`);
      node = sub.directory;
    }
    node[parts.at(-1)!] = { file: { contents } }; // split always yields at least one part
  }
  return root;
}

/** WebContainer-style tree → flat map. */
export function fromTree(tree: FileSystemTree, prefix = "", out: Files = {}): Files {
  for (const [name, node] of Object.entries(tree)) {
    const path = prefix ? `${prefix}/${name}` : name;
    if ("directory" in node && node.directory) fromTree(node.directory, path, out);
    else if ("file" in node && node.file && "contents" in node.file) out[path] = node.file.contents;
  }
  return out;
}

const stored = (key: string) => ({
  get(): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(v: string | null) {
    try {
      v ? localStorage.setItem(key, v) : localStorage.removeItem(key);
    } catch { /* storage blocked */ }
  },
});
const user = stored("cresslet.user"), email = stored("cresslet.email"), legacy = stored("cresslet.token");

/**
 * This browser's login. The credential is an HttpOnly session cookie (server/api.ts) page script can't read; `user`
 * is the logged-in account's id, kept so every tab knows it's logged in, and as whom.
 */
export const auth = {
  get user() {
    return user.get();
  },
  set user(v: string | null) {
    user.set(v);
  },
  get email() {
    return email.get();
  },
  set email(v: string | null) {
    email.set(v);
  },
  /** A token stored before session cookies: the session (lib/session.ts) hands it to the cookie, then drops it. */
  get legacyToken() {
    return legacy.get();
  },
  set legacyToken(v: string | null) {
    legacy.set(v);
  },
};
