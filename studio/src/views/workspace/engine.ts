// A project's running parts, imperative (#78): the container (files, shell, dev server), the terminal and the editor.
// The workspace creates one when it mounts and disposes of it when it unmounts (leaving the project, or opening
// another), so no container workers, relay frame or processes outlive the view. The view's state around them (the
// file tree, the open file, the preview, the status) goes back to React through `Callbacks`.
import { Container } from "../../../vendor/cresslet-container/cresslet-container.js";
import { applyTheme, fileUri, isCode, languageFor, monaco, setCompilerOptions, setTypeLibs } from "./monaco.ts";
import { FitAddon, Terminal } from "../../../vendor/terminal.js";
import { fromTree, ignored, migrateDeployKeys, projects, toTree, type Deploy, type StoredProject } from "../../../store.ts";
import { createCresslet, localOnly, mergeDotenv, privateDotenvLines, projectSources, sourceDigest, type CressletConfig } from "../../../cresslet-plugin.ts";
import { createGitWorkspace, type GitFile, type GitWorkspace, type ProjectGitState } from "../../../git.ts";
import { api, errorMessage, meta } from "../../lib/api.ts";
import { session } from "../../lib/session.ts";
import { projectWrites, type WriteQueue } from "../../../project-lock.ts";

export interface TreeItem {
  path: string;
  name: string;
  depth: number;
  dir: boolean;
}

export interface Callbacks {
  status(text: string, state?: string): void;
  /** The preview: where the dev server listens (null: not yet), the message shown meanwhile, the spinner. */
  previewReady(url: string): void;
  previewFailed(message: string): void;
  tree(items: TreeItem[]): void;
  openFile(path: string | null): void;
  /** The container is up: the AI builder and Deploy need it. */
  booted(c: Container, cresslet: ReturnType<typeof createCresslet>): void;
  deployed(d: Deploy): void;
  /** The AI builder: whether one of its commands runs, and asking the user to approve a deploy. */
  builderRunning(): boolean;
  /** Who is currently driving the builder (built-in "Claude", or a connected desktop agent). */
  builderActor?(): string;
  /**
   * The request it's working on: a deploy while one of its commands runs commits that turn as a change first (one
   * started by hand meanwhile too: the turn's edits are in it).
   */
  builderTurn(): { title: string; prompt: string } | null;
  approveDeploy(text: string, signal?: AbortSignal): Promise<boolean>;
  /** Source control: the project's repository and branch changed (or it was linked or unlinked). */
  git(state: ProjectGitState | undefined): void;
  /** The preview's database changed (the app or the Database view wrote to it). */
  dbChanged(): void;
  /** The workspace's files changed (the user, a command, or the AI builder's tools; not a restore or pull). */
  edited?(): void;
}

// ANSI colors too: xterm's defaults are made for black and fail AA on these surfaces (≥ 4.5:1 here).
const ANSI = {
  dark: {
    black: "#a1a1aa", red: "#ff7a7a", green: "#4ade94", yellow: "#f5b84a", blue: "#7aa2ff", magenta: "#d0a4ff", cyan: "#5ee0e6", white: "#ededf0",
    brightBlack: "#8e8e98", brightRed: "#ff9b9b", brightGreen: "#7beab0", brightYellow: "#f8cb78", brightBlue: "#a3bfff", brightMagenta: "#e0c2ff", brightCyan: "#8debef", brightWhite: "#ffffff",
  },
  light: {
    black: "#18181b", red: "#c42b2b", green: "#0f7a52", yellow: "#8f5a00", blue: "#1d4ed8", magenta: "#9333ea", cyan: "#0e7490", white: "#55555f",
    brightBlack: "#63636e", brightRed: "#a61f1f", brightGreen: "#0b6343", brightYellow: "#754a00", brightBlue: "#1e40af", brightMagenta: "#7e22ce", brightCyan: "#155e75", brightWhite: "#18181b",
  },
};
/** Files the editor keeps as models (for the TypeScript service) up to this size. */
const MODEL_MAX = 512 * 1024;
/** Type declarations loaded from node_modules, at most (bytes). */
const TYPES_MAX = 48 * 1024 * 1024;

export class Engine {
  c: Container | null = null;
  cresslet: ReturnType<typeof createCresslet> | null = null;
  /** The open file. */
  current: string | null = null;
  /** The terminal's latest output, for the AI builder's read_dev_log. */
  termOut = "";
  private disposed = false;
  private term: Terminal;
  private fit = new FitAddon();
  private termOpen = false;
  private termResize: ResizeObserver | null = null;
  private editor: monaco.editor.IStandaloneCodeEditor;
  /** The project's files as Monaco models (the open one, and the code files the TypeScript service resolves). */
  private models = new Map<string, monaco.editor.ITextModel>();
  /** Writing a file's contents into its model (opened, or changed outside the editor): not an edit to save. */
  private suppress = false;
  private typesTimer: ReturnType<typeof setTimeout> | undefined;
  private typesRun = 0;
  private scheme = matchMedia("(prefers-color-scheme: dark)");
  /** The workspace's theme sets the scheme (light or dark); null follows the system's. */
  private forceDark: boolean | null = null;
  private get dark() {
    return this.forceDark ?? this.scheme.matches;
  }
  private onScheme = () => {};
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private treeTimer: ReturnType<typeof setTimeout> | undefined;
  private saving: Promise<void> | null = null;
  /** A file changed (a command, the AI builder) and the save that follows hasn't started yet. */
  private dirty = false;
  private input: WritableStreamDefaultWriter<string> | null = null;
  private cleanups: (() => void)[] = [];

  private project: StoredProject;
  private cb: Callbacks;
  /** The project's writes from this tab, one at a time (project-lock.ts): a slow save can't land after a later one. */
  private writes: WriteQueue;
  /** Source control (studio/git.ts): its app's repository, when linked. */
  readonly git: GitWorkspace;
  /** Paths a pull or merge just wrote (until when): the watcher's reports of those aren't the user's changes. */
  private quiet = new Map<string, number>();
  /** Paths the editor just wrote (until when): the watcher's reports of those are hand edits. */
  private hand = new Map<string, number>();
  /** Changes the watcher saw that weren't hand edits (a command's, or the AI builder's tools'). */
  commandRev = 0;
  /** A `cresslet deploy` command was declined: the rest are refused (until the project is opened again). */
  private deploysRefused = false;
  /** The last hydrate's npm install failed. */
  private installFailed = false;
  /** Counts the workspace's changes (studio/git.ts: a sync is clean only if none came in meanwhile). */
  private rev = 0;
  /** When the workspace last changed (ms). */
  changedAt = 0;

  constructor(project: StoredProject, cb: Callbacks, editorEl: HTMLElement) {
    this.project = project;
    this.cb = cb;
    this.writes = projectWrites(project.id);
    this.git = createGitWorkspace({
      app: () => project.deploy?.name,
      api: (path, init) => api(path, init),
      state: () => project.git,
      save: async (s) => {
        project.git = s;
        await this.persist();
        if (!this.disposed) cb.git(s);
      },
      files: () => projectSources(this.c!), // booted: the workspace's tools run after
      hydrate: (files) => this.hydrate(files),
      revision: () => this.rev,
      log: (line) => this.term.writeln(`\x1b[36m${line}\x1b[0m`),
    });
    this.term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono"),
      fontSize: 12.5,
      screenReaderMode: true, // output is mirrored into a live region screen readers can read
      theme: this.termTheme(),
    });
    this.term.loadAddon(this.fit);
    // xterm sends Tab to the shell; Esc then Tab (or Shift+Tab) moves focus out instead, like the editor.
    let escaped = false;
    this.term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      if (e.key === "Tab" && escaped) {
        escaped = false;
        return false; // xterm ignores it: the browser moves focus
      }
      escaped = e.key === "Escape";
      return true;
    });
    this.term.onData((d) => {
      void this.input?.write(d);
    });

    applyTheme(this.dark);
    this.editor = monaco.editor.create(editorEl, {
      model: null,
      automaticLayout: true,
      ariaLabel: "Code",
      editContext: false, // a textarea: screen readers and aria-describedby
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono"),
      fontSize: 13,
      lineHeight: 1.6,
      minimap: { enabled: true },
      scrollBeyondLastLine: false,
      fixedOverflowWidgets: true,
      tabSize: 2,
      bracketPairColorization: { enabled: true },
      guides: { bracketPairs: "active", indentation: true },
      stickyScroll: { enabled: true },
      formatOnPaste: true,
      inlayHints: { enabled: "offUnlessPressed" },
    });
    this.editor.getDomNode()?.querySelector("textarea")?.setAttribute("aria-describedby", "editor-help");
    // Tab indents; Esc then Tab (or Shift+Tab) leaves the editor: the Tab never reaches Monaco, the browser moves focus.
    let edEscaped = false;
    const edKeys = (e: KeyboardEvent) => {
      if (e.key === "Tab" && edEscaped) e.stopPropagation();
      edEscaped = e.key === "Escape";
    };
    editorEl.addEventListener("keydown", edKeys, true);
    this.cleanups.push(() => editorEl.removeEventListener("keydown", edKeys, true));
    // Go to definition (and references) in another file opens it here, at the place.
    const opener = monaco.editor.registerEditorOpener({
      openCodeEditor: (_source, resource, selection) => {
        const path = this.pathOf(resource);
        if (path === null) return false;
        void this.openFile(path).then(() => {
          if (this.current !== path || !selection) return;
          const range = "endLineNumber" in selection ? selection : { startLineNumber: selection.lineNumber, startColumn: selection.column, endLineNumber: selection.lineNumber, endColumn: selection.column };
          this.editor.setSelection(range);
          this.editor.revealRangeInCenterIfOutsideViewport(range);
          this.editor.focus();
        });
        return true;
      },
    });
    this.cleanups.push(() => opener.dispose());
    // Colors follow the light/dark preference; CSS tokens are the source of truth.
    const onScheme = this.onScheme = () => {
      applyTheme(this.dark);
      this.term.options.theme = this.termTheme();
    };
    this.scheme.addEventListener("change", onScheme);
    this.cleanups.push(() => this.scheme.removeEventListener("change", onScheme));
    // A reload or closing the tab mid-debounce: don't start an export the page won't finish.
    const unload = () => clearTimeout(this.saveTimer);
    addEventListener("beforeunload", unload);
    this.cleanups.push(() => removeEventListener("beforeunload", unload));
  }

  private termTheme() {
    const v = (n: string) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    return {
      ...ANSI[this.dark ? "dark" : "light"],
      background: v("--surface"), foreground: v("--text"), cursor: v("--accent-text"), cursorAccent: v("--surface"), selectionBackground: v("--accent-soft"),
    };
  }

  /** Opened the first time the drawer shows (xterm measures its cells on open); output before that is kept. */
  openTerminal(el: HTMLElement) {
    if (this.termOpen || this.disposed) return;
    this.termOpen = true;
    this.term.open(el);
    this.term.textarea?.setAttribute("aria-describedby", "terminal-help");
    this.fit.fit();
    this.termResize = new ResizeObserver(() => this.fit.fit());
    this.termResize.observe(el);
  }
  /** The editor and terminal take the workspace's scheme (its CSS tokens are already set): dark, light, or null (the system's). */
  setDark(dark: boolean | null) {
    if (dark === this.forceDark) return;
    this.forceDark = dark;
    this.onScheme();
  }
  /** The editor was shown: it measures itself. */
  measureEditor() {
    this.editor.layout();
  }

  async boot() {
    const cb = this.cb;
    cb.status("Booting");
    let c: Container;
    try {
      // Previews on their own origin: preview code can't read this page's storage (the API token).
      // Fail closed: never fall back to running previews on this origin.
      const { previewOrigin } = await meta();
      let po;
      try {
        po = new URL(String(previewOrigin)).origin; // (URL stringifies it too: a missing one throws)
      } catch {
        throw new Error("the server didn't say where previews run (GET /v1 → previewOrigin); refusing to run them on the studio's origin");
      }
      if (po === location.origin) throw new Error("previewOrigin must differ from the studio's origin");
      // Earlier versions registered the container's worker on this origin: drop it (only that one), and
      // reload once if it still controls this page.
      let dropped = false;
      for (const r of await navigator.serviceWorker?.getRegistrations?.() ?? []) {
        const w = r.active ?? r.waiting ?? r.installing;
        if (w && new URL(w.scriptURL).origin === location.origin && new URL(w.scriptURL).pathname === "/cresslet-sw.js") {
          dropped = (await r.unregister()) || dropped;
        }
      }
      const ctl = navigator.serviceWorker?.controller;
      if (dropped && ctl && new URL(ctl.scriptURL).origin === location.origin && new URL(ctl.scriptURL).pathname === "/cresslet-sw.js") {
        return void location.reload();
      }
      // All local projects' deploy keys out of IndexedDB before any app code runs (workers can read it).
      if (await migrateDeployKeys()) {
        throw new Error("couldn't move deploy keys out of IndexedDB into localStorage (is site storage blocked for this site?). Not starting app code until it can; allow site storage and reload");
      }
      c = await Container.boot({ previewOrigin: po });
    } catch (e) {
      if (this.disposed) return;
      cb.status("Runtime failed", "error");
      cb.previewFailed(`Could not start the runtime: ${errorMessage(e)}`);
      this.term.writeln(`\x1b[31m${(e as Error).stack ?? errorMessage(e)}\x1b[0m`);
      return;
    }
    if (this.disposed) return c.teardown(); // left while it booted
    this.c = c;
    const wd = c.workdir, project = this.project;
    await c.mount(toTree(project.files));
    if (this.disposed) return;

    /** What a `cresslet deploy` command will do, as the user is asked it. */
    const deploying = (target: string | null) => {
      const g = this.git.connected ? project.git! : null;
      // `<app> (staging)`: an environment's deploy builds the branch as it is (promoting merges it).
      if (target && / \([a-z]+\)$/.test(target)) return `deploy ${target}${g ? ` from ${g.activeBranch}, not merged` : ""}`;
      return g && target && g.activeBranch !== g.defaultBranch
        ? `merge ${g.activeBranch} into ${g.defaultBranch} and deploy ${target} from ${g.defaultBranch}`
        : `deploy ${target ? `to ${target}` : "this project as a new app"}${g ? ` from ${g.defaultBranch}` : ""}`;
    };
    this.cresslet = createCresslet(c, {
      user: () => session().user,
      project: () => project,
      onDeployed: async (r) => {
        const deploy: Deploy = project.deploy = { name: r.app.name, deployKey: r.deployKey ?? project.deploy?.deployKey, url: r.app.url };
        const saved = await this.persist().catch(() => false);
        if (!saved && deploy.deployKey) {
          // Site storage refused the key; it's not kept anywhere app code can read, so hand it over.
          prompt("This browser blocked saving the app's deploy key. Copy it now (needed to redeploy without logging in):", deploy.deployKey);
        }
        cb.deployed(deploy);
      },
      // `cresslet deploy` in a command the AI builder (or a connected desktop agent) started: the user says yes first.
      builderRunning: () => cb.builderRunning(),
      approveDeploy: (target, signal) => cb.approveDeploy(`${cb.builderActor?.() ?? "Claude"} wants to ${deploying(target)}. It goes live at once.`, signal),
      // `cresslet deploy` from the terminal or the project's own code (which runs as it opens): the user types "deploy"
      // to say yes, so an Enter meant for something else (the editor, the terminal) can't. Once declined, the rest are
      // refused until the project is opened again: code that keeps asking gets one try. The Deploy button still deploys.
      confirmDeploy: async (target) => {
        if (this.deploysRefused) return false;
        const ok = prompt(`A command in this project's terminal wants to ${deploying(target)}. It goes live at once.\n\nType deploy to go ahead. (Anything else refuses terminal deploys until the project is opened again; the Deploy button still works.)`)?.trim().toLowerCase() === "deploy";
        this.deploysRefused = !ok;
        return ok;
      },
      // Linked to a repository: Deploy commits the branch, merges it into the default branch and deploys that.
      beforeDeploy: async (log, signal, app, env) => {
        if (this.git.connected && (!app || app === project.deploy?.name)) {
          // Where it came from, as it was asked for (a builder command's, approved; or by hand): not when its queued
          // step runs, when another command of a request started since may be running.
          const fromBuilder = cb.builderRunning();
          const { files, ...p } = await this.git.prepareDeploy(log, signal, { turn: () => cb.builderTurn(), running: () => fromBuilder }, { merge: !env });
          return { ...p, source: sourceDigest(files) };
        }
        // Linked to a repository elsewhere (another browser, the CLI), not here: deploying this workspace would skip it.
        const name = app ?? project.deploy?.name;
        const linked = name && session().user
          ? await api<{ repo?: { fullName: string } | null }>(`/v1/apps/${encodeURIComponent(name)}`).then((d) => d.repo, () => null)
          : null;
        if (linked) throw new Error(`${name} is linked to ${linked.fullName}, but this workspace isn't: open Source control (the branch button) to load it first`);
        return null;
      },
      dbChanged: (port) => !this.disposed && port === this.previewPort && cb.dbChanged(), // the database the preview (and Database view) shows
      devFailed: (message) => {
        if (this.disposed || this.previewBase) return; // (another one still serves the preview)
        cb.status("No preview", "error");
        cb.previewFailed(message);
      },
    });

    // keep the tree in sync with terminal changes
    const watcher = c.fs.watch(wd, { recursive: true }, (_e, filename) => {
      if (filename && ignored(filename.replace(`${wd}/`, ""))) return;
      this.dirty = true; // saved below, or when the view goes before that
      const rel = filename?.replace(`${wd}/`, "");
      if (!(rel && ((this.quiet.get(rel) ?? 0) > Date.now() || localOnly(rel)))) {
        this.changed();
        // A command the AI builder runs (not a terminal command, the file tree, or the editor).
        if (this.cb.builderRunning() && (!rel || (this.hand.get(rel) ?? 0) <= Date.now())) this.commandRev++;
      }
      clearTimeout(this.treeTimer);
      this.treeTimer = setTimeout(() => {
        void this.renderTree();
        this.save();
        // the open file removed (a command, the AI builder): openFile clears the editor
        const open = this.current;
        if (open) c.fs.exists(`${wd}/${open}`).then((ok): unknown => ok || this.openFile(open), () => {});
      }, 300);
    });
    this.cleanups.push(() => watcher.close());

    await this.renderTree();
    await this.openFile(["src/App.tsx", "src/App.svelte", "src/App.vue", "src/main.ts", "src/routes/index.tsx"].find((f) => project.files[f] !== undefined) ?? "index.html");
    if (this.disposed) return;

    c.on("server-ready", (port, url) => {
      if (port !== 3000 && this.previewBase) return;
      this.previewBase = url;
      this.previewPort = port;
      cb.status("Running", "ready");
      cb.previewReady(url);
      this.loadTypesSoon(); // the dependencies are installed
    });
    c.on("error", (e) => this.term.writeln(`\x1b[31m${e?.message ?? e}\x1b[0m`));

    // shell
    const shell = await c.spawn("jsh", [], { cwd: wd, terminal: true });
    if (this.disposed) return;
    void shell.output.pipeTo(new WritableStream({ write: (d) => {
      this.term.write(d);
      this.termOut = (this.termOut + d).slice(-64_000);
    } })).catch(() => {});
    this.input = shell.input.getWriter();
    cb.booted(c, this.cresslet);
    this.start();
  }
  private previewBase: string | null = null;
  /** The port the preview shows (the one `cresslet dev` starts on, until a server is ready). */
  previewPort = 3000;

  /** Installs the dependencies and starts the dev server (the preview): every project runs as it opens. */
  private start() {
    this.cb.status("Installing");
    void this.input?.write("npm install && cresslet dev\r");
  }

  /** The project as it is now into IndexedDB, after the writes queued before (its files as last exported). */
  persist() {
    return this.writes.run(() => projects.put(this.project));
  }

  /** The project's source files into IndexedDB, debounced. */
  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.saveNow(), 400);
  }
  private saveNow() {
    const c = this.c;
    if (!c) return Promise.resolve();
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    this.dirty = false;
    // Exported and put in turn: an export that started earlier can't put an older snapshot over a later one.
    const run = this.writes.run(async () => {
      const tree = await c.export(c.workdir, { excludes: ["node_modules/**", "dist/**", ".cresslet/**"] });
      this.project.files = Object.fromEntries(Object.entries(fromTree(tree)).filter(([p]) => !ignored(p)));
      await projects.put(this.project);
    }).then(() => (this.disposed ? undefined : this.renderTree()));
    const done: Promise<void> = run.catch(() => {}).finally(() => {
      if (this.saving === done) this.saving = null;
    });
    return (this.saving = done);
  }

  private async listFiles(dir = "", depth = 0, out: TreeItem[] = []) {
    const c = this.c!; // booted
    const entries = await c.fs.readdir(`${c.workdir}${dir ? "/" + dir : ""}`, { withFileTypes: true });
    entries.sort((a, b) => (Number(b.isDirectory()) - Number(a.isDirectory())) || a.name.localeCompare(b.name));
    for (const e of entries) {
      const path = dir ? `${dir}/${e.name}` : e.name;
      if (ignored(path)) continue;
      if (e.isDirectory()) {
        out.push({ path, name: e.name, depth, dir: true });
        await this.listFiles(path, depth + 1, out);
      } else out.push({ path, name: e.name, depth, dir: false });
    }
    return out;
  }
  async renderTree() {
    if (!this.c) return;
    const items = await this.listFiles().catch(() => []);
    if (this.disposed) return;
    this.cb.tree(items);
    void this.syncModels(items);
  }

  /** The project file a model URI is (null: not one of its files, e.g. a type declaration in node_modules). */
  private pathOf(uri: monaco.Uri): string | null {
    for (const [path, m] of this.models) if (m.uri.toString() === uri.toString()) return path;
    return uri.scheme === "file" && !uri.path.startsWith("/node_modules/") ? uri.path.slice(1) : null;
  }

  /** A file's model, made if needed (its edits are written to the file), holding `text`. */
  private model(path: string, text: string) {
    const had = this.models.get(path);
    if (had && !had.isDisposed()) {
      this.setText(had, text);
      return had;
    }
    const m = monaco.editor.getModel(fileUri(path)) ?? monaco.editor.createModel(text, languageFor(path), fileUri(path));
    this.setText(m, text);
    // Edits in any file (typed, or a rename or quick fix that changed several) go to the container and are saved.
    m.onDidChangeContent(() => {
      const c = this.c;
      if (this.suppress || !c || this.models.get(path) !== m) return;
      this.hand.set(path, Date.now() + 1500);
      void c.fs.writeFile(`${c.workdir}/${path}`, m.getValue());
      this.save();
      this.changed();
    });
    this.models.set(path, m);
    return m;
  }
  /** The file's contents into its model, as one undoable edit (a command's, or the AI builder's), not saved again. */
  private setText(m: monaco.editor.ITextModel, text: string) {
    if (m.getValue() === text || m.getValue() === text.replace(/\r\n/g, m.getEOL())) return;
    this.suppress = true;
    try {
      m.pushEditOperations([], [{ range: m.getFullModelRange(), text }], () => null);
    } finally {
      this.suppress = false;
    }
  }
  private dropModel(path: string) {
    this.models.get(path)?.dispose();
    this.models.delete(path);
    this.viewStates.delete(path);
  }
  /** Each file's cursor, selection and scroll, kept while another one is open. */
  private viewStates = new Map<string, monaco.editor.ICodeEditorViewState | null>();
  private syncRun = 0;
  private pkgJson: string | null = null;

  /**
   * The code files as models, as they are now (a command, the AI builder, a pull), so imports between them resolve and
   * renames reach them; gone files' models dropped. The project's tsconfig.json sets the compiler options, and a
   * package.json change loads type declarations again.
   */
  private async syncModels(items: TreeItem[]) {
    const c = this.c;
    if (!c) return;
    const run = ++this.syncRun;
    const files = items.filter((f) => !f.dir && isCode(f.path)).map((f) => f.path);
    const read = (p: string) => c.fs.readFile(`${c.workdir}/${p}`, "utf8").catch(() => null);
    const texts = await Promise.all(files.map(read));
    const tsconfig = files.includes("tsconfig.json") ? texts[files.indexOf("tsconfig.json")] : null;
    if (run !== this.syncRun || this.disposed) return;
    const keep = new Set<string>();
    files.forEach((p, i) => {
      const text = texts[i];
      if (text === null || text.length > MODEL_MAX) return;
      keep.add(p);
      this.model(p, text);
    });
    for (const p of [...this.models.keys()]) if (!keep.has(p) && p !== this.current) this.dropModel(p);
    setCompilerOptions(tsconfig);
    const pkg = files.includes("package.json") ? texts[files.indexOf("package.json")] : null;
    if (this.pkgJson !== null && pkg !== this.pkgJson) this.loadTypesSoon(3000);
    this.pkgJson = pkg;
  }

  /** Type declarations from node_modules again, shortly (dependencies were just installed or changed). */
  loadTypesSoon(ms = 500) {
    clearTimeout(this.typesTimer);
    this.typesTimer = setTimeout(() => void this.loadTypes(), ms);
  }
  /**
   * The dependencies' type declarations (their .d.ts files and package.json, and their own dependencies', or the
   * @types package of one that has none) for the TypeScript service: imports of packages resolve, with their types.
   */
  private async loadTypes() {
    const c = this.c;
    if (!c || this.disposed) return;
    const run = ++this.typesRun;
    const nm = `${c.workdir}/node_modules`;
    const readJson = async (p: string): Promise<Record<string, any> | null> => {
      try {
        return JSON.parse(await c.fs.readFile(p, "utf8"));
      } catch {
        return null;
      }
    };
    const pkg = (await readJson(`${c.workdir}/package.json`)) ?? {};
    const queue = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})];
    for (const t of await c.fs.readdir(`${nm}/@types`).catch((): string[] => [])) queue.push(`@types/${t}`);
    const seen = new Set(["typescript"]); // its own lib files: the service has them
    const libs: { path: string; content: string }[] = [];
    let bytes = 0;
    const walk = async (dir: string, rel: string): Promise<void> => {
      for (const e of await c.fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (bytes > TYPES_MAX) return;
        if (e.isDirectory()) {
          if (e.name !== "node_modules" && !e.name.startsWith(".")) await walk(`${dir}/${e.name}`, `${rel}/${e.name}`);
        } else if (/\.d\.[mc]?ts$/.test(e.name)) {
          const content = await c.fs.readFile(`${dir}/${e.name}`, "utf8").catch(() => null);
          if (content === null) continue;
          bytes += content.length;
          libs.push({ path: `${rel}/${e.name}`, content });
        }
      }
    };
    while (queue.length && bytes <= TYPES_MAX) {
      const name = queue.shift()!;
      if (seen.has(name)) continue;
      seen.add(name);
      const meta = await readJson(`${nm}/${name}/package.json`);
      if (!meta) continue;
      libs.push({ path: `node_modules/${name}/package.json`, content: JSON.stringify(meta) });
      const before = libs.length;
      await walk(`${nm}/${name}`, `node_modules/${name}`);
      if (libs.length > before) queue.push(...Object.keys(meta.dependencies ?? {}), ...Object.keys(meta.peerDependencies ?? {}));
      else if (!name.startsWith("@types/")) queue.push(`@types/${name.replace(/^@([^/]+)\//, "$1__")}`);
    }
    if (run !== this.typesRun || this.disposed) return;
    setTypeLibs(libs);
  }

  async openFile(path: string) {
    const c = this.c;
    if (!c) return;
    let text;
    try {
      text = await c.fs.readFile(`${c.workdir}/${path}`, "utf8");
    } catch {
      if (path === this.current) {
        // The open file is gone (deleted from the terminal or by the AI builder): no model, so typing can't recreate it.
        this.current = null;
        this.editor.setModel(null);
        this.editor.updateOptions({ ariaLabel: "Code" });
        this.cb.openFile(null);
      }
      this.dropModel(path);
      return;
    }
    if (this.disposed) return;
    const m = this.model(path, text);
    if (this.editor.getModel() !== m) {
      if (this.current) this.viewStates.set(this.current, this.editor.saveViewState());
      this.editor.setModel(m);
      const state = this.viewStates.get(path);
      if (state) this.editor.restoreViewState(state);
    }
    this.current = path;
    this.editor.updateOptions({ ariaLabel: `Code: ${path}` });
    this.cb.openFile(path);
  }

  /** The workspace changed (the user, or the AI builder's tools). */
  changed() {
    this.rev++;
    this.changedAt = Date.now();
    this.git.markDirty();
    if (!this.disposed) this.cb.edited?.();
  }

  async newFile(path: string) {
    const c = this.c;
    if (!c) return;
    this.checkPath(path);
    if (await c.fs.exists(`${c.workdir}/${path}`)) throw new Error(`${path} already exists`);
    await c.fs.writeFile(`${c.workdir}/${path}`, "");
    this.save();
    await this.renderTree();
    await this.openFile(path);
  }

  /** A path the file explorer may write: inside the project, not where installs and builds go. */
  private checkPath(path: string) {
    if (!path || path.startsWith("/") || path.split("/").some((s) => !s || s === "." || s === "..")) throw new Error(`${path || "(empty)"} isn't a path in the project`);
    if (ignored(path)) throw new Error(`${path} is in a folder the project doesn't keep (node_modules, dist, .cresslet)`);
  }

  /** A folder (shown until reloaded only while empty: the project keeps files, not folders). */
  async newFolder(path: string) {
    const c = this.c;
    if (!c) return;
    this.checkPath(path);
    if (await c.fs.exists(`${c.workdir}/${path}`)) throw new Error(`${path} already exists`);
    await c.fs.mkdir(`${c.workdir}/${path}`, { recursive: true });
    await this.renderTree();
  }

  /** Renames or moves a file or folder; the open file follows it. */
  async rename(from: string, to: string) {
    const c = this.c;
    if (!c) return;
    this.checkPath(from);
    this.checkPath(to);
    if (to.startsWith(`${from}/`)) throw new Error(`can't move ${from} into itself`);
    if (await c.fs.exists(`${c.workdir}/${to}`)) throw new Error(`${to} already exists`);
    const i = to.lastIndexOf("/");
    if (i > 0) await c.fs.mkdir(`${c.workdir}/${to.slice(0, i)}`, { recursive: true });
    await c.fs.rename(`${c.workdir}/${from}`, `${c.workdir}/${to}`);
    const open = this.current;
    const moved = open && (open === from || open.startsWith(`${from}/`)) ? to + open.slice(from.length) : null;
    for (const p of [...this.models.keys()]) if (p === from || p.startsWith(`${from}/`)) this.dropModel(p);
    this.save();
    await this.renderTree();
    if (moved) await this.openFile(moved);
  }

  /** Deletes a file or folder (and everything in it). */
  async remove(path: string) {
    const c = this.c;
    if (!c) return;
    this.checkPath(path);
    await c.fs.rm(`${c.workdir}/${path}`, { recursive: true });
    this.save();
    await this.renderTree();
    const open = this.current;
    if (open && (open === path || open.startsWith(`${path}/`))) await this.openFile(open); // gone: the editor clears
  }

  /** Writes files dropped or picked from the computer (replacing any at the same path); opens the only one. */
  async upload(files: { path: string; data: Uint8Array }[]) {
    const c = this.c;
    if (!c) throw new Error("the runtime isn't running");
    for (const f of files) this.checkPath(f.path);
    for (const f of files) {
      const i = f.path.lastIndexOf("/");
      if (i > 0) await c.fs.mkdir(`${c.workdir}/${f.path.slice(0, i)}`, { recursive: true });
      await c.fs.writeFile(`${c.workdir}/${f.path}`, f.data);
    }
    this.save();
    await this.renderTree();
    if (files.length === 1 && isCode(files[0].path)) await this.openFile(files[0].path);
    else if (this.current && files.some((f) => f.path === this.current)) await this.openFile(this.current);
  }

  /** The project's source as it would be committed (no local secrets). */
  sources(): Promise<GitFile[]> {
    if (!this.c) return Promise.reject(new Error("the runtime isn't running"));
    return projectSources(this.c);
  }

  /**
   * Makes the workspace hold `files` (a branch pulled, or a merge that brought the default branch's commits): changed
   * ones written, ones it no longer has removed, dependencies installed again if package.json or its lockfile
   * changed. Local-only files (.env.local, .dev.vars…) stay. A dotenv file takes the repository's public entries and
   * keeps its own private ones (the repository never has those). If only installing fails, the error says
   * `filesWritten`.
   */
  async hydrate(files: GitFile[]) {
    const c = this.c;
    if (!c) throw new Error("the runtime isn't running");
    const wd = c.workdir;
    const dotenv = /(?:^|\/)\.env[^/]*$/i;
    const want = new Map(files.map((f) => [f.path, f]));
    const quiet = (rel: string, ms = 2000) => {
      for (let p = rel; p; p = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "") this.quiet.set(p, Date.now() + ms);
    };
    /** A dotenv file's own lines, those the repository never has (the deploy filter's own reading of it). */
    const privateLines = privateDotenvLines;
    /** Any file under a folder (empty folders don't count). */
    const hasFiles = async (dir: string): Promise<boolean> => {
      for (const e of await c.fs.readdir(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || await hasFiles(`${dir}/${e.name}`)) return true;
      }
      return false;
    };
    const isDir = (path: string) => c.fs.stat(path).then((st) => st.isDirectory(), () => false);
    let deps = false;
    for (const f of await projectSources(c)) {
      if (want.has(f.path)) continue;
      quiet(f.path);
      if (dotenv.test(f.path)) {
        // Gone from the repository: its public entries go, its private ones stay.
        const own = privateLines(await c.fs.readFile(`${wd}/${f.path}`, "utf8").catch(() => ""));
        if (own.length) {
          await c.fs.writeFile(`${wd}/${f.path}`, own.join("\n") + "\n");
          continue;
        }
      }
      await c.fs.rm(`${wd}/${f.path}`).catch(() => {});
      deps ||= /^package(?:-lock)?\.json$/.test(f.path);
    }
    for (const f of files) {
      if (localOnly(f.path)) continue;
      const path = `${wd}/${f.path}`;
      let data: string | Uint8Array = f.encoding === "base64" ? Uint8Array.from(atob(f.data), (ch) => ch.charCodeAt(0)) : f.data;
      // A directory where a file now goes (foo/index.ts → foo): it's emptied of source above; local files keep it.
      if (await isDir(path)) {
        if (await hasFiles(path)) throw new Error(`${f.path} is a file now, but this workspace has local files in a folder of that name`);
        quiet(f.path);
        await c.fs.rm(path, { recursive: true });
      }
      const exists = await c.fs.exists(path).catch(() => false);
      if (exists) {
        const now = await c.fs.readFile(path, typeof data === "string" ? "utf8" : undefined).catch(() => null);
        if (dotenv.test(f.path) && typeof now === "string" && typeof data === "string") {
          // The repository's public entries, exactly, and this file's own private lines; if they can't both be kept,
          // the file is left as it is (its secrets aren't dropped).
          data = mergeDotenv(now, data) ?? now;
        }
        if (typeof data === "string" ? now === data : now instanceof Uint8Array && now.length === data.length && now.every((b, i) => b === (data as Uint8Array)[i])) continue;
      }
      const i = f.path.lastIndexOf("/");
      quiet(f.path); // and its folders, before mkdir reports them
      if (i > 0) await c.fs.mkdir(`${wd}/${f.path.slice(0, i)}`, { recursive: true });
      await c.fs.writeFile(path, data);
      deps ||= /^package(?:-lock)?\.json$/.test(f.path);
    }
    await this.saveNow();
    if (this.current) await this.openFile(this.current);
    if (deps || this.installFailed) {
      this.term.writeln("\x1b[36mdependencies changed: npm install\x1b[0m");
      // A lockfile it rewrites is a change to commit (it differs from the commit loaded), even inside the quiet window.
      const lock = () => c.fs.readFile(`${wd}/package-lock.json`, "utf8").catch(() => null);
      const before = await lock();
      const p = await c.spawn("jsh", ["-c", "npm install"], { cwd: wd });
      void p.output.pipeTo(new WritableStream({ write: (d) => this.term.write(d) })).catch(() => {});
      await p.input.close().catch(() => {});
      this.installFailed = await p.exit !== 0; // tried again on the next pull, even if nothing changes then
      if (await lock() !== before) this.changed();
      this.loadTypesSoon();
      if (this.installFailed) throw Object.assign(new Error("npm install failed (see the terminal)"), { filesWritten: true });
    }
  }

  writeln(text: string) {
    this.term.writeln(text);
  }

  /** Reads the project config (cresslet.json) for Deploy. */
  config(): Promise<CressletConfig | undefined> {
    return this.cresslet ? this.cresslet.config().catch(() => undefined) : Promise.resolve(undefined);
  }

  /**
   * Stops everything: its edits saved first (an in-app navigation away; queued now, so the project's lock is let go
   * only after it commits), then the container, terminal and editor.
   */
  dispose() {
    if (this.disposed) return;
    const pending = this.saveTimer !== undefined || this.dirty ? this.saveNow() : this.saving;
    this.disposed = true;
    clearTimeout(this.treeTimer);
    clearTimeout(this.typesTimer);
    for (const f of this.cleanups.splice(0)) {
      try {
        f();
      } catch { /* already gone */ }
    }
    this.termResize?.disconnect();
    this.editor.dispose();
    for (const m of this.models.values()) m.dispose();
    this.models.clear();
    setTypeLibs([]);
    this.term.dispose();
    void this.input?.close().catch(() => {});
    const c = this.c;
    if (c) void Promise.resolve(pending).finally(() => c.teardown());
  }
}
