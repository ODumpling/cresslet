// The workspace's file explorer: folders that collapse (remembered in this browser, per project), a context menu
// (right-click, Shift+F10 or the Menu key: new file or folder, upload, rename, copy path, delete), files and folders
// dropped in from the computer (uploaded into the folder they're dropped on) and tree items dragged onto a folder
// (moved). Arrow keys move between items; Left/Right collapse and expand folders.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "../../lib/toast.tsx";
import { Icon, SrOnly } from "../../ui/icons.tsx";
import type { TreeItem } from "./engine.ts";

/** What the tree asks the workspace to do. Paths are relative to the project root; "" is the root. */
export interface TreeOps {
  open(path: string): void;
  newFile(path: string): Promise<void>;
  newFolder(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  upload(files: Upload[]): Promise<void>;
}
export interface Upload {
  path: string;
  data: Uint8Array;
}

/** A dragged tree item's path (moves inside the tree). */
const DRAG_TYPE = "application/x-cresslet-path";
/** Uploads above this, per file, are refused (the project lives in this browser's storage). */
const UPLOAD_MAX = 20 * 1024 * 1024;

const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
/** A path typed by the user, cleaned; null if it can't be one (empty, `..`, absolute). */
function cleanPath(input: string | null | undefined): string | null {
  const p = input?.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/\/{2,}/g, "/");
  if (!p || p.split("/").some((s) => s === ".." || s === ".")) return null;
  return p;
}

/** Everything under the dropped entries (folders read recursively), as files under `dir`. */
async function readDrop(dt: DataTransfer, dir: string): Promise<Upload[]> {
  const out: Upload[] = [];
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
  const fileOf = (e: FileSystemFileEntry) => new Promise<File>((res, rej) => e.file(res, rej));
  const children = (d: FileSystemDirectoryEntry) => new Promise<FileSystemEntry[]>((res, rej) => {
    const r = d.createReader(), all: FileSystemEntry[] = [];
    const next = () => r.readEntries((batch) => (batch.length ? (all.push(...batch), next()) : res(all)), rej);
    next();
  });
  const walk = async (e: FileSystemEntry, at: string): Promise<void> => {
    if (e.isFile) {
      const f = await fileOf(e as FileSystemFileEntry);
      out.push(await toUpload(f, join(at, e.name)));
    } else if (e.isDirectory) {
      if (e.name === "node_modules" || e.name === ".git") return; // never wanted, and huge
      for (const c of await children(e as FileSystemDirectoryEntry)) await walk(c, join(at, e.name));
    }
  };
  if (entries.length) for (const e of entries) await walk(e, dir);
  else for (const f of dt.files) out.push(await toUpload(f, join(dir, f.name)));
  return out;
}
async function toUpload(f: File, path: string): Promise<Upload> {
  if (f.size > UPLOAD_MAX) throw new Error(`${f.name} is over ${UPLOAD_MAX / 1024 / 1024} MB`);
  return { path, data: new Uint8Array(await f.arrayBuffer()) };
}

const collapsedKey = (projectId: string) => `cresslet.tree.${projectId}`;
function loadCollapsed(projectId: string): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(collapsedKey(projectId)) ?? "[]"));
  } catch {
    return new Set();
  }
}

interface MenuState {
  /** The item it's for (null: the tree itself, the root). */
  item: TreeItem | null;
  x: number;
  y: number;
  /** Where focus goes back when it closes. */
  from: HTMLElement | null;
}

export function FileTree({ projectId, items, current, ops }: { projectId: string; items: TreeItem[]; current: string | null; ops: TreeOps }) {
  const [collapsed, setCollapsed] = useState(() => loadCollapsed(projectId));
  const [menu, setMenu] = useState<MenuState | null>(null);
  /** The folder a drag is over ("" the root), highlighted. */
  const [dropAt, setDropAt] = useState<string | null>(null);
  const navRef = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const filesInput = useRef<HTMLInputElement>(null), folderInput = useRef<HTMLInputElement>(null);
  /** The folder the file picker uploads into. */
  const uploadDir = useRef("");

  useEffect(() => {
    try {
      localStorage.setItem(collapsedKey(projectId), JSON.stringify([...collapsed]));
    } catch { /* storage blocked: kept for this visit */ }
  }, [projectId, collapsed]);
  // The open file's folders open (a file opened from ⌘K or go to definition shows where it is).
  useEffect(() => {
    if (!current) return;
    const up: string[] = [];
    for (let d = parentOf(current); d; d = parentOf(d)) if (collapsed.has(d)) up.push(d);
    if (up.length) setCollapsed((s) => new Set([...s].filter((d) => !up.includes(d))));
  }, [current]); // only when another file opens (not when a folder is collapsed)

  const visible = useMemo(() => items.filter((f) => {
    for (let d = parentOf(f.path); d; d = parentOf(d)) if (collapsed.has(d)) return false;
    return true;
  }), [items, collapsed]);
  const dirs = useMemo(() => new Set(items.filter((f) => f.dir).map((f) => f.path)), [items]);

  const toggle = (path: string, open?: boolean) => setCollapsed((s) => {
    const n = new Set(s);
    if (open ?? n.has(path)) n.delete(path);
    else n.add(path);
    return n;
  });

  // ---- actions (each asks with prompt/confirm, like the rest of the workspace)
  const act = (p: Promise<unknown>, what: string) => void p.catch((e) => toast(`Couldn't ${what}: ${(e as Error).message}`, 8000));
  const newFile = (dir: string) => {
    const name = cleanPath(prompt(`New file in ${dir || "the project root"} (a name, or a path such as ${dir ? "ui/Button.tsx" : "src/Button.tsx"})`));
    if (!name) return;
    if (dir) setCollapsed((s) => new Set([...s].filter((d) => d !== dir)));
    act(ops.newFile(join(dir, name)), "create the file");
  };
  const newFolder = (dir: string) => {
    const name = cleanPath(prompt(`New folder in ${dir || "the project root"}`));
    if (!name) return;
    if (dir) setCollapsed((s) => new Set([...s].filter((d) => d !== dir)));
    act(ops.newFolder(join(dir, name)), "create the folder");
  };
  const rename = (item: TreeItem) => {
    const to = cleanPath(prompt(`Rename or move ${item.path} to`, item.path));
    if (!to || to === item.path) return;
    act(ops.rename(item.path, to), `rename ${item.name}`);
  };
  const remove = (item: TreeItem) => {
    if (!confirm(item.dir ? `Delete the folder ${item.path} and everything in it?` : `Delete ${item.path}?`)) return;
    act(ops.remove(item.path), `delete ${item.name}`);
  };
  const copyPath = (item: TreeItem) => void navigator.clipboard.writeText(item.path).then(() => toast(`Copied ${item.path}`), () => toast("Couldn't copy (clipboard blocked)"));
  const pickUpload = (dir: string, folder = false) => {
    uploadDir.current = dir;
    (folder ? folderInput : filesInput).current?.click();
  };
  const upload = (files: Upload[]) => {
    if (!files.length) return;
    act(ops.upload(files).then(() => toast(`Uploaded ${files.length} ${files.length === 1 ? "file" : "files"}`)), "upload");
  };
  const picked = (input: HTMLInputElement) => {
    const list = [...(input.files ?? [])];
    input.value = "";
    // A folder pick names each file by its path inside the folder picked (webkitRelativePath).
    void Promise.all(list.map((f) => toUpload(f, join(uploadDir.current, f.webkitRelativePath || f.name))))
      .then((u) => upload(u.filter((f) => !/(?:^|\/)(?:node_modules|\.git)\//.test(f.path))), (e) => toast(`Couldn't upload: ${(e as Error).message}`, 8000));
  };

  // ---- the context menu (a native popover: Escape and a click outside close it)
  const openMenu = (item: TreeItem | null, x: number, y: number, from: HTMLElement | null) => setMenu({ item, x, y, from });
  useLayoutEffect(() => {
    const m = menuRef.current;
    if (!menu || !m) return;
    m.showPopover();
    m.style.left = `${Math.max(8, Math.min(menu.x, innerWidth - m.offsetWidth - 8))}px`;
    m.style.top = `${Math.max(8, Math.min(menu.y, innerHeight - m.offsetHeight - 8))}px`;
    m.querySelector<HTMLElement>("button")?.focus();
    const closed = (e: Event) => {
      if ((e as ToggleEvent).newState !== "closed") return;
      // Back to the item it was for, unless focus already went somewhere on purpose.
      if (!document.activeElement || document.activeElement === document.body || m.contains(document.activeElement)) menu.from?.focus();
      setMenu(null);
    };
    m.addEventListener("toggle", closed);
    return () => m.removeEventListener("toggle", closed);
  }, [menu]);
  /** Runs a menu item: the menu closes first, so a prompt or file picker isn't drawn over it. */
  const run = (f: () => void) => () => {
    menuRef.current?.hidePopover();
    f();
  };
  const menuKeys = (e: React.KeyboardEvent) => {
    const btns = [...menuRef.current!.querySelectorAll<HTMLElement>("button")];
    const i = btns.indexOf(document.activeElement as HTMLElement);
    const to = e.key === "ArrowDown" ? (i + 1) % btns.length : e.key === "ArrowUp" ? (i - 1 + btns.length) % btns.length
      : e.key === "Home" ? 0 : e.key === "End" ? btns.length - 1 : -1;
    if (to < 0) {
      if (e.key === "Tab") menuRef.current?.hidePopover();
      return;
    }
    e.preventDefault();
    btns[to].focus();
  };

  // ---- keyboard: arrows between items, Left/Right on folders, Shift+F10 / Menu for the context menu
  const itemKeys = (e: React.KeyboardEvent<HTMLButtonElement>, item: TreeItem) => {
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      return openMenu(item, r.left + 24, r.bottom, e.currentTarget);
    }
    const btns = [...navRef.current!.querySelectorAll<HTMLButtonElement>("li > button")];
    const i = btns.indexOf(e.currentTarget);
    let to: HTMLButtonElement | undefined;
    if (e.key === "ArrowDown") to = btns[i + 1];
    else if (e.key === "ArrowUp") to = btns[i - 1];
    else if (e.key === "Home") to = btns[0];
    else if (e.key === "End") to = btns.at(-1);
    else if (e.key === "ArrowRight" && item.dir) {
      if (collapsed.has(item.path)) toggle(item.path, true);
      else to = btns[i + 1];
    } else if (e.key === "ArrowLeft") {
      if (item.dir && !collapsed.has(item.path)) toggle(item.path, false);
      else to = btns.find((b) => b.dataset.path === parentOf(item.path));
    } else if (e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) {
      e.preventDefault();
      return remove(item);
    } else if (e.key === "F2") {
      e.preventDefault();
      return rename(item);
    } else return;
    e.preventDefault();
    to?.focus();
  };

  // ---- drag and drop: files from the computer (uploads), tree items (moves)
  const dropDir = (e: React.DragEvent): string => {
    const li = (e.target as Element).closest<HTMLElement>("li[data-item]");
    const p = li?.dataset.path ?? "";
    return dirs.has(p) ? p : parentOf(p);
  };
  const dragOver = (e: React.DragEvent) => {
    const types = e.dataTransfer.types;
    if (!types.includes("Files") && !types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = types.includes("Files") ? "copy" : "move";
    setDropAt(dropDir(e));
  };
  const drop = (e: React.DragEvent) => {
    const dir = dropDir(e);
    setDropAt(null);
    const moved = e.dataTransfer.getData(DRAG_TYPE);
    if (moved) {
      e.preventDefault();
      const name = moved.slice(moved.lastIndexOf("/") + 1);
      if (dir === moved || dir.startsWith(`${moved}/`) || parentOf(moved) === dir) return; // into itself, or where it is
      return act(ops.rename(moved, join(dir, name)), `move ${name}`);
    }
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    if (dir) setCollapsed((s) => new Set([...s].filter((d) => d !== dir)));
    void readDrop(e.dataTransfer, dir).then(upload, (err) => toast(`Couldn't upload: ${(err as Error).message}`, 8000));
  };

  const m = menu?.item;
  return (
    <>
      <div className="pane-head">
        <h2 id="files-title" className="pane-title">Files</h2>
        <button className="icon-btn" id="new-file" type="button" aria-label="New file" title="New file" onClick={() => newFile("")}><Icon name="file-plus" /></button>
        <button className="icon-btn" id="new-folder" type="button" aria-label="New folder" title="New folder" onClick={() => newFolder("")}><Icon name="folder-plus" /></button>
        <button className="icon-btn" id="upload-files" type="button" aria-label="Upload files" title="Upload files (or drop them on the tree)" onClick={() => pickUpload("")}><Icon name="upload" /></button>
        <button className="icon-btn" id="collapse-all" type="button" aria-label="Collapse all folders" title="Collapse all folders" onClick={() => setCollapsed(new Set(dirs))}><Icon name="collapse" /></button>
      </div>
      <nav id="tree" className={`tree${dropAt === "" ? " drop" : ""}`} aria-labelledby="files-title" aria-describedby="tree-help" ref={navRef}
        onContextMenu={(e) => {
          if ((e.target as Element).closest("li")) return;
          e.preventDefault();
          openMenu(null, e.clientX, e.clientY, null);
        }}
        onDragOver={dragOver} onDragLeave={(e) => !navRef.current!.contains(e.relatedTarget as Node) && setDropAt(null)} onDrop={drop}>
        <ul>
          {visible.map((f) => {
            const open = f.dir && !collapsed.has(f.path);
            const where = f.depth ? <SrOnly>{` in ${parentOf(f.path)}`}</SrOnly> : null;
            return (
              <li key={f.path} data-item={f.path} className={f.dir && dropAt === f.path ? "drop" : undefined}>
                <button type="button" data-path={f.path} className={f.dir ? "dir" : undefined} draggable
                  style={{ "--depth": String(f.depth) } as React.CSSProperties}
                  aria-expanded={f.dir ? open : undefined}
                  aria-current={f.path === current ? "true" : undefined}
                  onClick={() => (f.dir ? toggle(f.path) : ops.open(f.path))}
                  onKeyDown={(e) => itemKeys(e, f)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openMenu(f, e.clientX, e.clientY, e.currentTarget);
                  }}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(DRAG_TYPE, f.path);
                    e.dataTransfer.effectAllowed = "move";
                  }}>
                  {f.dir ? <Icon name="chevron" className={`icon chev${open ? " open" : ""}`} /> : <span className="chev-space" />}
                  <Icon name={f.dir ? (open ? "folder-open" : "folder") : "file"} /><span>{f.name}</span>{where}
                </button>
              </li>
            );
          })}
        </ul>
        {!items.length ? <p className="tree-empty">Drop files here to add them.</p> : null}
      </nav>
      <p className="sr-only" id="tree-help">Arrow keys move between files. Shift+F10 opens the file's menu. Drop files from your computer onto a folder to upload them.</p>
      <input type="file" multiple hidden ref={filesInput} onChange={(e) => picked(e.currentTarget)} />
      <input type="file" multiple hidden ref={folderInput} onChange={(e) => picked(e.currentTarget)} {...{ webkitdirectory: "" }} />
      {menu ? (
        <div className="menu" popover="" role="menu" aria-label={m ? `Actions for ${m.path}` : "Files"} ref={menuRef} onKeyDown={menuKeys}>
          {!m || m.dir ? (
            <>
              <button className="menu-item" type="button" role="menuitem" onClick={run(() => newFile(m?.path ?? ""))}><Icon name="file-plus" />New file…</button>
              <button className="menu-item" type="button" role="menuitem" onClick={run(() => newFolder(m?.path ?? ""))}><Icon name="folder-plus" />New folder…</button>
              <button className="menu-item" type="button" role="menuitem" onClick={run(() => pickUpload(m?.path ?? ""))}><Icon name="upload" />Upload files…</button>
              <button className="menu-item" type="button" role="menuitem" onClick={run(() => pickUpload(m?.path ?? "", true))}><Icon name="folder" />Upload a folder…</button>
            </>
          ) : (
            <>
              <button className="menu-item" type="button" role="menuitem" onClick={run(() => ops.open(m.path))}><Icon name="file" />Open</button>
              <button className="menu-item" type="button" role="menuitem" onClick={run(() => newFile(parentOf(m.path)))}><Icon name="file-plus" />New file beside it…</button>
            </>
          )}
          {m ? (
            <>
              <hr className="menu-sep" />
              <button className="menu-item" type="button" role="menuitem" onClick={run(() => rename(m))}><Icon name="pencil" />Rename or move…<kbd className="menu-key">F2</kbd></button>
              <button className="menu-item" type="button" role="menuitem" onClick={run(() => copyPath(m))}><Icon name="copy" />Copy path</button>
              <hr className="menu-sep" />
              <button className="menu-item danger" type="button" role="menuitem" onClick={run(() => remove(m))}><Icon name="trash" />Delete<kbd className="menu-key">Del</kbd></button>
            </>
          ) : (
            <>
              <hr className="menu-sep" />
              <button className="menu-item" type="button" role="menuitem" onClick={run(() => setCollapsed(new Set(dirs)))}><Icon name="collapse" />Collapse all folders</button>
            </>
          )}
        </div>
      ) : null}
    </>
  );
}
