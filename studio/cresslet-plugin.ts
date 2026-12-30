// Registers the `cresslet` command inside cresslet-container so `cresslet dev|build|deploy`
// behave like the real CLI, entirely in the browser.
import { UPLOADS } from "./builder.ts";
import { createStartBuilder, isAstroApp, isStartApp } from "./start-build.js";
import { staticUrl } from "./static-url.js";
import type { CommandContext, Container, FileSystemTree, ProjectWorker } from "./vendor/cresslet-container/cresslet-container.js";
import type { Plugin } from "./vendor/cresslet-container/types/vendor/esbuild-wasm.js";
import type { FileItem, FileOp, FileResult, FileResults, FromWorker, HeaderList, ResponseMessage, SqlResult, ToWorker } from "./server-worker-protocol.ts";
import type { Project } from "./store.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

export function matchRoute(pattern: string, p: string) {
  if (pattern === "*" || pattern === "/*") return true;
  if (pattern.endsWith("/*")) {
    const base = pattern.slice(0, -2);
    return p === base || p.startsWith(base + "/");
  }
  return p === pattern;
}

/** Same as server/host.ts serverRoute: a `routes` match and no `!pattern` exclusion. */
export function serverRoute(routes: string[] | null | undefined, p: string) {
  let hit = false;
  for (const r of routes ?? ["/api/*"]) {
    if (r.startsWith("!")) {
      if (matchRoute(r.slice(1), p)) return false;
    } else if (!hit) hit = matchRoute(r, p);
  }
  return hit;
}

export function parseDotenv(text: string) {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    // Both groups always match. Quoted: what's between the quotes; unquoted: up to a ` # comment`, as dotenv reads it.
    const q = /^(['"])(.*?)\1(?:\s+#.*)?$/.exec(m[2]!);
    out[m[1]!] = q ? q[2]! : m[2]!.replace(/\s+#.*$/, "");
  }
  return out;
}

// Keep in sync with server/deploys.ts (NOT_SOURCE, DOTENV, publicDotenv).
const NOT_SOURCE = /(?:^|\/)(?:node_modules|\.git|\.cresslet|\.env[^/]*)\/|^(?:dist|\.cresslet-attachments)\/|(?:^|\/)\.env[^/]*(?:local|cresslet)[^/]*$|(?:^|\/)(?:\.envrc[^/]*|\.dev\.vars(?:[._-][^/]*)?)$/i;
// Any .env-prefixed file (sanitized: only public entries kept).
const DOTENV = /(?:^|\/)\.env[^/]*$/i;
/**
 * Same as server/deploys.ts publicDotenvText. Fail closed: dotenv parsers differ (multi-line quotes, escapes, values starting on the next line, `KEY: v`), so
 * only lines that every parser reads as one complete single-line entry are understood: `NAME=value`, a non-empty
 * unquoted value or a backslash-free single-line '…' / "…", optional `# comment`. Public ones (CRESSLET_PUBLIC_*,
 * VITE_*) are kept (a trailing comment cut off: it could hold anything), comments are dropped, and the first line not understood ends the file.
 */
const SAFE_ENTRY = /^([ \t]*(?:export[ \t]+)?([A-Za-z_][\w.-]*)[ \t]*=[ \t]*(?:[^\s"'\x60\\#][^"'\x60\\\r\n#]*|"[^"\\\r\n]*"|'[^'\\\r\n]*'))[ \t]*(?:#[^"'\x60\\\r\n]*)?$/;
export function publicDotenv(text: string) {
  const out: string[] = [];
  for (const l of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (/[\r\u2028\u2029]/.test(l)) break; // a line break to some parsers, not to others
    if (/^[ \t]*$/.test(l)) out.push(l);
    else if (!/^[ \t]*#/.test(l)) {
      const m = SAFE_ENTRY.exec(l);
      if (!m) break; // anything else may open a value that runs on: drop it and the rest
      if (/^(?:CRESSLET_PUBLIC_|VITE_)/.test(m[2]!)) out.push(m[1]!.trimEnd()); // both groups always match; its comment dropped
    }
  }
  return out.join("\n");
}

/**
 * A dotenv file's lines that `publicDotenv` doesn't keep, as written (private entries, comments, multi-line values,
 * and everything after the first line it can't read): what a repository's copy never has.
 */
export function privateDotenvLines(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/), own: string[] = [];
  for (const [i, l] of lines.entries()) {
    const m = /[\r\u2028\u2029]/.test(l) ? null : /^[ \t]*$/.test(l) ? "blank" : /^[ \t]*#/.test(l) ? "comment" : SAFE_ENTRY.exec(l);
    if (m === null) return [...own, ...lines.slice(i)]; // publicDotenv stops here: the rest is all private
    if (m === "blank") continue;
    if (m === "comment" || !/^(?:CRESSLET_PUBLIC_|VITE_)/.test(m[2]!)) own.push(l);
  }
  return own;
}

/**
 * A local dotenv file updated to the repository's public entries (`incoming`, as `publicDotenv` gives them), keeping
 * its own private lines. The result's public export is exactly `incoming` (or `null`: no layout keeps both, so the
 * caller leaves the file alone). A stale standalone public line among the private ones, for a key `incoming` sets,
 * is dropped (it would override the new value).
 */
export function mergeDotenv(local: string, incoming: string): string | null {
  const keys = new Set([...incoming.matchAll(/^[ \t]*(?:export[ \t]+)?([A-Za-z_][\w.-]*)[ \t]*=/gm)].map((m) => m[1]));
  const own = privateDotenvLines(local).filter((l) => {
    const m = SAFE_ENTRY.exec(l);
    return !(m && /^(?:CRESSLET_PUBLIC_|VITE_)/.test(m[2]!) && keys.has(m[2]!));
  });
  if (!own.length) return incoming;
  const head = incoming.replace(/\n*$/, "\n");
  // A blank line between them, or a final newline, decides how the export ends: whichever keeps it exact.
  for (const sep of ["", "\n"]) {
    for (const tail of ["", "\n"]) {
      const out = head + sep + own.join("\n") + tail;
      if (publicDotenv(out) === incoming) return out;
    }
  }
  return null;
}

/**
 * `import ... from "cresslet"` in server code: the SDK the studio ships (vendor/cresslet-sdk.js, `npm run vendor:sdk`),
 * as a virtual module, not the project's node_modules/cresslet (the CLI package: esbuild & co., maybe not installed
 * yet, maybe another version than this studio's preview and platform).
 */
let sdkSource: Promise<string> | undefined;
const sdkPlugin: Plugin = {
  name: "cresslet-sdk",
  setup(b) {
    b.onResolve({ filter: /^cresslet$/ }, () => ({ path: "cresslet", namespace: "cresslet-sdk" }));
    b.onLoad({ filter: /.*/, namespace: "cresslet-sdk" }, async () => {
      sdkSource ??= fetch(staticUrl("vendor/cresslet-sdk.js")).then((r) => {
        if (!r.ok) throw new Error(`cresslet SDK: ${r.status}`);
        return r.text();
      });
      try {
        return { contents: await sdkSource, loader: "js" };
      } catch (e) {
        sdkSource = undefined; // retry on the next build
        throw e;
      }
    });
  },
};

const CONTENT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8", json: "application/json", map: "application/json", txt: "text/plain; charset=utf-8",
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  avif: "image/avif", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2", wasm: "application/wasm",
};

function toBase64(bytes: Uint8Array & { toBase64?: () => string }) {
  if (bytes.toBase64) return bytes.toBase64(); // newer browsers
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** cresslet.json, as read here (JSON: any of it may be missing). */
export interface CressletConfig {
  name?: string;
  routes?: string[];
  crons?: unknown;
}

/** POST /v1/deploys's answer (docs/api.md), the parts read here. */
export interface DeployResult {
  app: { name: string; url: string; claimed?: boolean; expiresAt?: string | number };
  /** `tag`: the version tag its commit got (built from the linked repository's default branch). */
  deploy?: { warning?: string; tag?: string };
  deployKey?: string;
}

/** Where a deploy goes. `create`: a new app only. `env`: one of the app's environments (`staging`), not production. */
export interface Target {
  app: string | undefined;
  deployKey?: string;
  create?: boolean;
  env?: string;
}

export interface CressletOptions {
  /** The account logged in to the studio (its id): deploys go with its session cookie (else only a deploy key). */
  user?: () => string | null;
  project: () => Pick<Project, "deploy"> | null | undefined;
  onDeployed?: (r: DeployResult) => void;
  builderRunning?: () => boolean;
  /**
   * Asked before `cresslet deploy` runs while the AI builder runs a command (builderRunning), or in a process it
   * started (CRESSLET_AI_BUILDER set); without it, such deploys are refused. target: the app it deploys to, null for a
   * new one.
   */
  approveDeploy?: (target: string | null, signal: AbortSignal) => Promise<boolean>;
  /**
   * Asked before any other `cresslet deploy` command runs (typed in the terminal, or run by the project's own code: a
   * script it runs as it opens): false refuses it. The Deploy button doesn't come through here.
   */
  confirmDeploy?: (target: string | null) => Promise<boolean>;
  /**
   * Source control (studio/git.ts): runs after any approval and before the build. A project linked to a repository
   * commits and merges its branch here (it may change the workspace's files), and resolves to the commit to build
   * and record; it throws to stop the deploy before anything is built. Null: not linked.
   */
  /** `env`: a deploy to that environment (staging): the branch is committed, not merged (promoting merges it). */
  beforeDeploy?: (log: (line: string) => void, signal: AbortSignal | undefined, app: string | undefined, env?: string) => Promise<{ sha: string; branch: string; repo: string; source?: string } | null>;
  /** The database of the `cresslet dev` serving `port` changed (its server or a script wrote to it), once it's saved. */
  dbChanged?: (port: number) => void;
  /** `cresslet dev` couldn't start (e.g. a framework the studio can't build): nothing will serve the preview. */
  devFailed?: (message: string) => void;
}

type Log = (line: string) => void;

/**
 * The project's source as stored with a deploy or committed to its repository: regular files, without build output,
 * dependencies or local secrets, and other dotenv files cut to their public entries (as the server does again).
 */
export async function projectSources(c: Container): Promise<{ path: string; data: string; encoding?: "base64" }[]> {
  const sources: { path: string; data: string; encoding?: "base64" }[] = [];
  const walk = (tree: FileSystemTree, prefix: string) => {
    for (const [name, node] of Object.entries(tree)) {
      // Same path form as the server's check (it normalizes "\\" to "/").
      const rel = (prefix ? `${prefix}/${name}` : name).replace(/\\/g, "/");
      if ("directory" in node && node.directory) walk(node.directory, rel);
      // Regular files only (symlinks have no contents); same secret rules as the server, applied here
      // so local secrets never leave the browser.
      else if ("file" in node && node.file && "contents" in node.file && !NOT_SOURCE.test(rel)) {
        let v = node.file.contents;
        if (DOTENV.test(rel)) v = publicDotenv(typeof v === "string" ? v : dec.decode(v));
        sources.push(typeof v === "string" ? { path: rel, data: v } : { path: rel, data: toBase64(v), encoding: "base64" });
      }
    }
  };
  walk(await c.export(c.workdir, { excludes: ["node_modules/**", "dist/**", ".cresslet/**", ".git/**"] }), "");
  return sources;
}

/** Project source files, comparable (what was committed vs what's uploaded). */
export const sourceDigest = (files: { path: string; data: string; encoding?: string }[]) =>
  // By bytes: the server and the workspace may each send a file as UTF-8 text or base64.
  JSON.stringify([...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => [f.path, f.encoding === "base64" ? f.data : toBase64(enc.encode(f.data))]));

/** Never in a repository or deploy source (as NOT_SOURCE): a pull or merge leaves these local files alone. */
export const localOnly = (rel: string) => NOT_SOURCE.test(rel);

export function createCresslet(c: Container, opts: CressletOptions) {
  const wd = c.workdir;
  const p = (rel: string) => `${wd}/${rel}`;

  async function readText(rel: string) {
    try {
      return await c.fs.readFile(p(rel), "utf8");
    } catch {
      return null;
    }
  }

  async function config(): Promise<CressletConfig> {
    const raw = await readText("cresslet.json");
    try {
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      throw new Error(`invalid cresslet.json: ${(e as Error).message}`); // JSON.parse throws SyntaxErrors
    }
  }

  /** A TanStack Start app (start-build.ts): its own client and server build. Throws for one the studio can't build. */
  async function startApp() {
    let pkg;
    try {
      pkg = JSON.parse((await readText("package.json")) ?? "{}");
    } catch {
      return false;
    }
    // Not built as a plain client + server app: that would run (or deploy) something else than the project.
    if (isAstroApp(pkg)) throw new Error("Astro apps don't build in the studio yet: edit here, then run `cresslet dev` and `cresslet deploy` on your computer (`cresslet pull <app>` gets the source)");
    return isStartApp(pkg);
  }

  async function serverEntry() {
    for (const f of ["server/index.ts", "server/index.tsx", "server/index.js", "server/index.mjs"]) {
      if (await c.fs.exists(p(f))) return p(f);
    }
    return null;
  }

  async function bundleServer() {
    const entry = await serverEntry();
    if (!entry) return null;
    const r = await c.bundle({
      entryPoints: [entry],
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      mainFields: ["module", "main"],
      conditions: ["worker", "browser", "import", "default"],
      external: ["node:*"],
      // `.sql` imports are their text (drizzle-kit's drizzle/migrations.js), as in cresslet-cli's build
      loader: { ".sql": "text" },
      outfile: p(".cresslet/build/server.js"),
      write: false,
      plugins: [sdkPlugin],
    });
    const out = r.outputFiles.find((f) => f.path.endsWith(".js")) ?? r.outputFiles[0]!; // write: false, one entry
    return out.text ?? dec.decode(out.contents);
  }

  /** → { files: absolute paths, outDir: where the static files are (relative), server: code|null } */
  async function build(log: Log = () => {}): Promise<{ files: string[]; outDir: string; server: string | null | undefined }> {
    const t = performance.now();
    if (await startApp()) {
      const builder = createStartBuilder(c, { sdkPlugin });
      try {
        const r = await builder.build();
        await c.fs.writeFile(p(".cresslet/build/server.js"), r.server!); // a Start server bundle is always written
        log(`built ${r.files.length} files + server (TanStack Start) in ${Math.round(performance.now() - t)}ms`);
        return { files: r.files, outDir: r.outDir, server: r.server };
      } finally {
        builder.close();
      }
    }
    const r = await c.build({ root: wd, outDir: "dist" });
    const server = await bundleServer();
    if (server) await c.fs.writeFile(p(".cresslet/build/server.js"), server);
    log(`built ${r.files.length} files${server ? " + server" : ""} in ${Math.round(performance.now() - t)}ms`);
    return { files: r.files, outDir: "dist", server };
  }

  /** Where a deploy goes: the project's app (and its deploy key), else cresslet.json's name, else a new app. */
  const targetOf = (cfg: CressletConfig): Target => {
    const d = opts.project()?.deploy;
    return { app: d?.name ?? (cfg.name || undefined), deployKey: d?.deployKey };
  };

  /** `cfg`, `target`: read before an approval, so the app it named is the one deployed to. */
  /** Deploys under way (from the Deploy button, the terminal, the AI builder). */
  let deploying = 0;
  async function deploy(...args: Parameters<typeof deployNow>): Promise<DeployResult> {
    deploying++;
    try {
      return await deployNow(...args);
    } finally {
      deploying--;
    }
  }
  async function deployNow(log: Log = () => {}, signal: AbortSignal | undefined = undefined, cfg: CressletConfig | undefined = undefined, target: Target | undefined = undefined): Promise<DeployResult> {
    cfg ??= await config();
    target ??= targetOf(cfg);
    if (target.env && (!target.app || target.create)) throw new Error(`deploy the app to production once before deploying it to ${target.env}`);
    const prepared = await opts.beforeDeploy?.(log, signal, target.app, target.env) ?? null;
    const git = prepared && { sha: prepared.sha, branch: prepared.branch, repo: prepared.repo };
    signal?.throwIfAborted();
    // The merge may have brought another cresslet.json: its routes and crons are what's built (the target stays).
    if (git) cfg = { ...(await config()), name: cfg.name };
    const { files: built, outDir, server } = await build(log);
    signal?.throwIfAborted();
    const files: { path: string; data: string; encoding?: "base64" }[] = [];
    const out = p(`${outDir}/`);
    for (const f of built) {
      const abs = f.startsWith("/") ? f : out + f;
      const rel = abs.startsWith(out) ? abs.slice(out.length) : f;
      const bytes = await c.fs.readFile(abs);
      files.push({ path: rel, data: toBase64(typeof bytes === "string" ? enc.encode(bytes) : bytes), encoding: "base64" });
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (target.deployKey) headers["x-cresslet-deploy-key"] = target.deployKey;
    // Project source too, so the CLI (`cresslet pull`) or another browser can open it. Never local secrets.
    const sources = await projectSources(c);
    // Built from the commit recorded with it: the source uploaded must be what was committed (an edit, a branch switch
    // during the build: not deployed under that commit).
    if (prepared?.source !== undefined && sourceDigest(sources) !== prepared.source) throw new Error(`the workspace changed while building, so it isn't ${git!.branch} @ ${git!.sha.slice(0, 7)} any more: nothing was deployed, deploy again`);
    log(`uploading ${files.length} files…`);
    const payload = {
      ...(target.env ? {} : { app: target.app }),
      ...(target.create ? { create: true } : {}), // a new app only: never a deploy over one that took the name meanwhile
      files,
      server,
      config: { routes: cfg.routes, crons: cfg.crons },
      source: "studio",
      sources,
      ...(git ? { git } : {}),
    };
    const user = opts.user?.();
    if (user) headers["x-cresslet-user"] = user; // the account the tab shows (server/api.ts)
    const credentials: RequestCredentials = user ? "same-origin" : "omit";
    // An environment's deploy has its own route (a server without environments answers 404, never production).
    const to = target.env ? `/v1/apps/${encodeURIComponent(target.app!)}/envs/${encodeURIComponent(target.env)}/deploys` : "/v1/deploys";
    let res = await fetch(to, { method: "POST", headers, body: JSON.stringify(payload), signal, credentials });
    // An error from a proxy in front of the server may not be JSON: then the status says it.
    let body: DeployResult & { error?: string; message?: string } = await res.json().catch(() => ({}));
    if (res.status === 413 && body?.error === "body_too_large" && sources.length) {
      log("warning: project source omitted (request exceeded server upload limit)");
      res = await fetch(to, { method: "POST", headers, body: JSON.stringify({ ...payload, sources: undefined }), signal, credentials });
      body = await res.json().catch(() => ({}));
    }
    if (!res.ok) throw new Error(body.message ?? `deploy failed (${res.status})`);
    if (git) log(`built from ${git.repo} ${git.branch} @ ${git.sha.slice(0, 7)}`);
    // A new app's name into cresslet.json as it is now (it may have been edited since it was read); a name the user
    // removed meanwhile isn't put back.
    const now = await config().catch(() => null);
    if (!cfg.name && now && !now.name) await c.fs.writeFile(p("cresslet.json"), JSON.stringify({ ...now, name: body.app.name }, null, 2) + "\n");
    const envUrl = (body as { environment?: { url: string } }).environment?.url;
    log(target.env ? `deployed ${body.app.name} to ${target.env} → ${envUrl ?? "(private)"} (cresslet promote, or Promote in the dashboard, takes it to production)` : `deployed ${body.app.name} → ${body.app.url}`);
    if (body.deploy?.tag && git) log(`tagged ${git.sha.slice(0, 7)} as ${body.deploy.tag}`);
    if (body.deploy?.warning) log(`warning: ${body.deploy.warning}`);
    // An anonymous app from before every app needed an account: it expires, and can't be kept.
    if (!body.app.claimed && body.app.expiresAt) log(`no owner: expires ${new Date(body.app.expiresAt).toLocaleString()}`);
    // Zips uploaded to the AI builder were source material for what's now deployed: they go.
    if (await c.fs.exists(p(UPLOADS)).catch(() => false)) {
      await c.fs.rm(p(UPLOADS), { recursive: true }).then(() => log(`removed ${UPLOADS} (zips uploaded to the AI builder)`), () => {});
    }
    // (Production's deploy: the project's app and what's live. A staging deploy changes neither.)
    if (!target.env) opts.onDeployed?.(body);
    return body;
  }

  /** Each serving `cresslet dev`'s database runner (the workspace's Database view), in the order they started. */
  const devSql: { port: number; run: (sql: string) => Promise<SqlResult> }[] = [];
  /**
   * Runs a script on the database of the `cresslet dev` serving `port` (the preview's): the one its server worker has
   * open (studio/server-worker.ts). The latest started there serves the port.
   */
  async function sql(script: string, port: number): Promise<SqlResult> {
    const dev = devSql.findLast((d) => d.port === port);
    if (!dev) throw new Error("the dev server isn't running (it starts with the project; or run `cresslet dev` in the terminal)");
    return dev.run(script);
  }

  // ---- dev: container dev server for the client, a project Worker (on the preview origin) for the server handler.
  // TanStack Start apps: their production build (start-build.ts), rebuilt on save (the preview then reloads itself).
  async function dev(ctx: CommandContext, port: number) {
    const out = (s: string) => ctx.stdout.write(s.replace(/\n/g, "\r\n") + "\r\n");
    const cfg = await config();
    const routes = cfg.routes ?? ["/api/*"];
    const start = await startApp();
    const builder = start ? createStartBuilder(c, { sdkPlugin }) : null;
    let building: Promise<unknown> = Promise.resolve(); // one Start build at a time (each rewrites dist/)
    const serverCode = builder
      ? () => {
        const t = performance.now();
        // the serving worker's pages load its build's bundles: they stay until another worker serves
        const run = building.catch(() => {}).then(() => builder.build({ preview: true, keep: activeBundles }));
        building = run;
        return run.then((r) => (out(`\x1b[2mbuilt in ${Math.round(performance.now() - t)}ms\x1b[0m`), (lastBundles = r.bundles), r.server));
      }
      : bundleServer;
    let activeBundles = new Set<string>(); // Start: the bundles of the build the serving worker runs
    let lastBundles = new Set<string>();
    const hasServer = start ? async () => true : serverEntry;
    // Start apps have no HMR: their pages reload when a rebuild is ready (keeping the page they're on)
    const reloadChannel = `cresslet:${c.instanceId}:${port}`;
    const reloads = start ? c.previewChannel(reloadChannel) : null;
    const RELOAD_SCRIPT = `<script>new BroadcastChannel(${JSON.stringify(reloadChannel)}).onmessage = (e) => e.data?.type === "cresslet-start-reload" && location.reload();</script>`;
    const withReload = (html: string) => (html.includes("</head>") ? html.replace("</head>", `${RELOAD_SCRIPT}</head>`) : html + RELOAD_SCRIPT);
    const dbPath = p(".cresslet/dev/db.sqlite");
    const filesDir = p(".cresslet/dev/files");
    let worker: ProjectWorker | null = null;
    const initializing = new Set<ProjectWorker>(); // workers not ready yet (stopped with dev too)
    // (stopped while it started: the signal may have fired already)
    const aborted = new Promise<Event | void>((resolve) => (ctx.signal.aborted ? resolve() : ctx.signal.addEventListener("abort", resolve, { once: true })));
    let workerError: string | null = null;
    let reqId = 0;
    let starts = 0; // startWorker calls
    let readySeq = 0; // the start whose worker serves now
    let stopped = false; // `cresslet dev` ended
    /** A worker's response, or the 503 `retire` makes; `body` may be swapped for one made here. */
    type Res = Omit<ResponseMessage, "type" | "id" | "body"> & { body: ArrayBuffer | Uint8Array<ArrayBuffer> | null };
    const waiting = new Map<number, { w: ProjectWorker; done: (m: Res) => void }>(); // request id → { w, done }
    // Database view scripts sent to a worker, by id (the same counter as requests), until answered (and saved)
    // (`stale`: the starts that read the database while it still ran, and may serve without it)
    const scripts = new Map<number, { w: ProjectWorker; done: Promise<unknown>; stale?: number; resolve: (r: SqlResult) => void; reject: (e: Error) => void }>();
    // The workers' database snapshots, written in order; each step: the error if the last one wasn't written.
    let saved: Promise<Error | null> = Promise.resolve(null);
    // Workers loading the database, by start (from reading it until it serves, or fails, or a later one serves):
    // scripts wait for them, so none lands on the worker one replaces after it read the database.
    const loads = new Map<number, { done: Promise<void>; end: () => void }>();
    const endLoads = (upTo: number) => {
      for (const [s, l] of loads) if (s <= upTo) (l.end(), loads.delete(s));
    };
    /** `p`, or after `ms`: done then, or failed with `msg`. */
    const within = <T,>(p: Promise<T>, ms: number, msg?: string) => {
      let t: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([p, new Promise<void>((ok, fail) => (t = setTimeout(() => (msg ? fail(new Error(msg)) : ok()), ms)))]).finally(() => clearTimeout(t));
    };
    const runSql = async (script: string) => {
      // (a replacement stuck starting: not for ever)
      while (loads.size) await within(Promise.all([...loads.values()].map((l) => l.done)), 15_000, "the server is restarting: try again in a moment");
      if (stopped) throw new Error("the dev server stopped");
      const w = worker;
      if (!w) throw new Error(workerError ?? ((await hasServer()) ? "the server is starting" : "this project has no server (server/index.ts), so no database"));
      const id = ++reqId;
      let settle!: { resolve: (r: SqlResult) => void; reject: (e: Error) => void };
      const done = new Promise<SqlResult>((resolve, reject) => (settle = { resolve, reject }));
      scripts.set(id, { w, done: done.catch(() => {}), ...settle });
      w.postMessage({ type: "sql", id, sql: script } satisfies ToWorker);
      return done;
    };

    async function fileOp(m: FileOp & { key?: unknown }): Promise<FileResult> {
      const indexPath = `${filesDir}/index.json`;
      const index: Record<string, Omit<FileItem, "key">> = JSON.parse((await readText(".cresslet/dev/files/index.json")) ?? "{}");
      const key = String(m.key ?? "").replace(/^\/+/, "");
      if (m.op !== "list" && (!key || key.split("/").includes(".."))) throw new Error(`invalid file key: ${m.key}`);
      if (m.op === "put") {
        await c.fs.writeFile(`${filesDir}/blobs/${key}`, m.bytes);
        index[key] = { size: m.bytes.byteLength, contentType: m.contentType, updatedAt: Date.now() };
        await c.fs.writeFile(indexPath, JSON.stringify(index));
        return {} satisfies FileResults["put"];
      }
      if (m.op === "get") {
        if (!index[key]) return { found: false } satisfies FileResults["get"];
        // VFS bytes: on an ArrayBuffer (structured-cloned to the worker)
        const bytes = await c.fs.readFile(`${filesDir}/blobs/${key}`) as Uint8Array<ArrayBuffer>;
        // `||`: entries written before put() defaulted it stored `false`
        return { found: true, bytes, contentType: index[key].contentType || "application/octet-stream" } satisfies FileResults["get"];
      }
      if (m.op === "delete") {
        delete index[key];
        await c.fs.rm(`${filesDir}/blobs/${key}`, { force: true });
        await c.fs.writeFile(indexPath, JSON.stringify(index));
        return {} satisfies FileResults["delete"];
      }
      if (m.op === "list") {
        const prefix = m.prefix ?? "";
        return {
          items: Object.entries(index).filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => ({ key: k, ...v, contentType: v.contentType || "application/octet-stream" })),
        } satisfies FileResults["list"];
      }
      throw new Error(`unknown op ${(m as { op: unknown }).op}`);
    }

    // Preview WebSockets stay here, bridged to the worker over a channel, so they can be closed even when their
    // worker can't do it (restarted, crashed, stuck in app code): clients then reconnect as after a redeploy.
    // Protocol (cresslet-container's upgradeWebSocket): whoever sends `close` is done with the port; whoever gets it closes it.
    type End = (code?: number, reason?: string) => void;
    const sockets = new Map<ProjectWorker, Set<End>>(); // worker → Set of functions that close one of its sockets
    function bridge(w: ProjectWorker, socket: MessagePort) {
      const { port1, port2 } = new MessageChannel();
      const own = sockets.get(w) ?? sockets.set(w, new Set()).get(w)!; // just set
      const end: End = (code, reason) => {
        own.delete(end);
        port1.close();
        socket.postMessage({ type: "close", code, reason });
      };
      own.add(end);
      // Messages from the preview and the app are untrusted: pass on only well-formed ones.
      const pipe = (from: MessagePort, to: MessagePort) => (from.onmessage = ({ data: d }) => {
        if (d?.type === "message" && (typeof d.data === "string" || d.data instanceof ArrayBuffer)) {
          to.postMessage({ type: "message", data: d.data }, typeof d.data === "string" ? [] : [d.data]);
        } else if (d?.type === "close") {
          own.delete(end);
          from.close();
          to.postMessage({ type: "close", code: Number.isInteger(d.code) ? d.code : undefined, reason: typeof d.reason === "string" ? d.reason : undefined });
        }
      });
      pipe(socket, port1);
      pipe(port1, socket);
      return port2;
    }

    // Terminates a worker: its WebSockets get `close` and its unanswered requests a 503.
    function retire(w: ProjectWorker | null, code: number, reason: string, message: string) {
      if (!w) return;
      for (const end of sockets.get(w) ?? []) end(code, reason);
      sockets.delete(w);
      const body = () => new TextEncoder().encode(message).buffer;
      for (const [id, r] of waiting) {
        if (r.w === w) (waiting.delete(id), r.done({ status: 503, headers: [["content-type", "text/plain"]], body: body() }));
      }
      for (const [id, r] of scripts) {
        if (r.w === w) (scripts.delete(id), r.reject(new Error(message)));
      }
      w.terminate();
    }

    async function startWorker() {
      const seq = ++starts;
      let code;
      try {
        code = await serverCode();
      } catch (e) {
        workerError = `server build failed:\n${(e as Error).message}`;
        out(`\x1b[31m${workerError}\x1b[0m`);
        return;
      }
      if (!code) return;
      const bundles = lastBundles;
      if (stopped || seq < readySeq) return; // dev ended, or a later save's worker serves already
      let end!: () => void;
      loads.set(seq, { done: new Promise<void>((resolve) => (end = resolve)), end });
      const loaded = () => {
        loads.get(seq)?.end();
        loads.delete(seq);
      };
      // Scripts already sent (to the serving worker) first, then the latest snapshot: this one starts from them.
      // (One stuck in a long statement: not for ever; it's told its changes may be lost, unless this start doesn't
      // serve after all.)
      const sent = [...scripts.values()];
      await within(Promise.all(sent.map((s) => s.done)), 10_000);
      const marked = seq > readySeq ? sent.filter((s) => [...scripts.values()].includes(s)) : [];
      for (const s of marked) s.stale = (s.stale ?? 0) + 1;
      const unmark = () => marked.splice(0).forEach((s) => s.stale!--); // (once)
      await saved;
      let db: Uint8Array | null = null;
      try {
        db = await c.fs.readFile(dbPath);
      } catch { /* fresh db */ }
      const secrets = parseDotenv((await readText(".env.cresslet")) ?? "");
      // On the preview origin (cresslet-container runs project workers there), so server code can't open the
      // studio's IndexedDB (every local project's files).
      let w: ProjectWorker;
      try {
        w = await c.projectWorker(staticUrl("server-worker.js"), { name: "cresslet-server" });
        if (stopped) return (unmark(), loaded(), w.terminate()); // dev ended meanwhile
      } catch (e) {
        unmark();
        loaded();
        workerError = `server failed to start:\n${(e as Error).message}`;
        out(`\x1b[31m${workerError}\x1b[0m`);
        return;
      }
      const ready = new Promise<void>((resolve, reject) => {
        // The worker catches and logs its own errors (server-worker.ts): one that gets here means it's gone (e.g.
        // the preview relay restarted). Fail its requests and the next ones until a server file is saved or
        // `cresslet dev` is rerun (both start a new worker).
        w.onerror = (e) => {
          reject(new Error(e.message));
          if (worker !== w) return;
          worker = null;
          workerError = `server stopped: ${e.message} (save a server file or rerun \`cresslet dev\`)`;
          out(`\x1b[31m${workerError}\x1b[0m`);
          retire(w, 1011, "server stopped", workerError);
        };
        w.onmessage = async ({ data: m }: MessageEvent<FromWorker>) => {
          if (m.type === "ready") resolve();
          else if (m.type === "fatal") reject(new Error(m.message));
          else if (m.type === "log") out(`${m.level === "error" ? "\x1b[31m" : "\x1b[2m"}[server] ${m.msg}\x1b[0m`);
          else if (m.type === "db") {
            saved = saved.then(() => c.fs.writeFile(dbPath, m.bytes)).then(() => null, (e: Error) => {
              out(`\x1b[31mcouldn't save the preview's database (${dbPath}): ${e.message}\x1b[0m`);
              return e;
            });
            void saved.then(() => opts.dbChanged?.(port)); // e.g. the app made its tables: an open Database view lists them
          }
          else if (m.type === "response") {
            waiting.get(m.id)?.done(m);
            waiting.delete(m.id);
          } else if (m.type === "sql-result") {
            const r = scripts.get(m.id);
            scripts.delete(m.id);
            // After its writes are saved (posted just before the result), so a restart or stop now keeps them. The last
            // snapshot then is the script's own, if it posted one: it fails only such a script.
            void saved.then((e) => {
              if (!r) return;
              const unsaved = e && m.snapshot ? `not saved (a restart loses it): ${e.message}` : null;
              if ("error" in m) r.reject(new Error(unsaved ? `${m.error}; what ran before it was ${unsaved}` : m.error));
              else if (unsaved) r.reject(new Error(`done in the running preview, but ${unsaved}`));
              else if (r.stale && m.snapshot) r.reject(new Error("done, but the server restarted from the database as it was before it finished: its changes may be lost (check before running it again)"));
              else r.resolve(m.result);
            });
          } else if (m.type === "files") {
            try {
              const r = await fileOp(m);
              w.postMessage({ type: "files-result", id: m.id, ...r } satisfies ToWorker);
            } catch (e) {
              w.postMessage({ type: "files-result", id: m.id, error: (e as Error).message } satisfies ToWorker);
            }
          }
        };
      });
      initializing.add(w);
      w.postMessage({
        type: "init",
        code,
        serial: start, // Start keeps each request's state in AsyncLocalStorage: the preview's has one store at a time
        secrets,
        db,
        app: { id: "studio", name: cfg.name || "preview", url: location.origin, deployId: "dev" },
      } satisfies ToWorker);
      try {
        await ready.finally(() => initializing.delete(w));
        if (stopped || seq < readySeq) return (unmark(), w.terminate()); // dev ended, or a later save's worker got ready first
        readySeq = seq;
        endLoads(seq); // earlier starts (stuck, say) are moot now
        retire(worker, 1012, "server restarting", "server restarted");
        worker = w;
        activeBundles = bundles;
        workerError = null;
        out("\x1b[32m✔\x1b[0m server ready");
        reloads?.postMessage({ type: "cresslet-start-reload" }); // a new client build too
      } catch (e) {
        unmark(); // the worker it would replace still serves, with their changes
        w.terminate();
        if (seq < readySeq) return; // a later save's worker serves already
        workerError = `server failed to start:\n${(e as Error).message}`;
        out(`\x1b[31m${workerError}\x1b[0m`);
      } finally {
        loaded();
      }
    }

    // The preview's cookies (an app's session): responses made in its service worker can't set them and its requests
    // don't carry them, so they're kept here for this `cresslet dev` and sent with each request. One jar per preview:
    // name → { value, none: SameSite=None } (Path/Domain don't matter on one origin; Max-Age=0 or a past Expires
    // removes one).
    const jar = new Map<string, { value: string; none: boolean }>();
    function keepCookies(headers: HeaderList) {
      for (const [k, v] of headers) {
        if (k.toLowerCase() !== "set-cookie") continue;
        const [pair, ...attrs] = v.split(";");
        const i = pair.indexOf("=");
        if (i < 1) continue;
        const name = pair.slice(0, i).trim();
        const gone = attrs.some((a) => {
          const [ak, av = ""] = a.split("=").map((x) => x.trim());
          return (/^max-age$/i.test(ak) && /^-?\d+$/.test(av) && Number(av) <= 0) || (/^expires$/i.test(ak) && Date.parse(av) <= Date.now());
        });
        if (gone) jar.delete(name);
        else jar.set(name, { value: pair.slice(i + 1).trim(), none: attrs.some((a) => /^\s*samesite\s*=\s*none\s*$/i.test(a)) });
      }
      return headers.filter(([k]) => k.toLowerCase() !== "set-cookie");
    }

    // Preview URLs are prefixed (/__cresslet__/<id>/<port>/…); match on the app-relative path.
    const appPath = (url: URL) => url.pathname.replace(/^\/__cresslet__\/[^/]+\/\d+/, "") || "/";

    async function middleware(req: Request): Promise<Response | undefined> {
      const url = new URL(req.url);
      const path = appPath(url);
      if (!serverRoute(routes, path) || !(await hasServer())) return undefined;
      const id = ++reqId;
      const body = req.method === "GET" || req.method === "HEAD" ? null : await req.arrayBuffer();
      // after reading the body: the worker may have stopped meanwhile
      const w = worker;
      const unavailable = () => {
        const text = workerError ?? "server is starting";
        if (!start) return new Response(text, { status: 503, headers: { "content-type": "text/plain" } });
        const esc = text.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" } as Record<string, string>)[ch]);
        return new Response(withReload(`<!doctype html><pre>${esc}</pre>`), { status: 503, headers: { "content-type": "text/html; charset=utf-8" } });
      };
      if (!w) return unavailable();
      const appUrl = new URL(path + url.search, cfg.name ? `https://${cfg.name}.preview` : location.origin);
      // A WebSocket's `req.headers` (from cresslet-container) has Upgrade and the Sec-WebSocket-* headers.
      // The preview page's own Origin reads as the app's, as it does deployed, so `Origin === new URL(req.url).origin`
      // checks (against cross-site WebSocket hijacking) pass here too.
      const page = c.previewOrigin ?? location.origin; // where preview pages run
      const headers: HeaderList = [...req.headers].map(([k, v]) => (k.toLowerCase() === "origin" && v === page ? [k, appUrl.origin] : [k, v]));
      // Other requests reach this handler as a `Request` cresslet-container made on this page, which drops the
      // browser's Origin (and Sec-Fetch-Site, Referer). The preview's service worker takes fetches only from preview
      // pages, but also navigations: a page elsewhere (another app on this site, framing the preview's URL) can submit
      // a form here. So the page's own fetches get the app's Origin, as they have deployed, and CSRF checks (TanStack
      // Start's createCsrfMiddleware, `Origin === new URL(req.url).origin`) pass; navigations (Accept: text/html, as
      // browsers send them) that change state get no Origin and only SameSite=None cookies, as a cross-site one would.
      // (The preview's own HTML forms then fail such checks here: use fetch, as server functions do.)
      const unsafe = req.method !== "GET" && req.method !== "HEAD";
      const navigation = unsafe && /^\s*text\/html/i.test(req.headers.get("accept") ?? "");
      if (unsafe && !navigation && !req.headers.has("origin")) headers.push(["origin", appUrl.origin]);
      const cookies = [...jar].filter(([, c]) => !navigation || c.none);
      if (cookies.length && !req.headers.has("cookie")) headers.push(["cookie", cookies.map(([k, c]) => `${k}=${c.value}`).join("; ")]);
      const res = await new Promise<Res>((resolve) => {
        waiting.set(id, { w, done: resolve });
        w.postMessage(
          { type: "request", id, url: appUrl.href, method: req.method, headers, body } satisfies ToWorker,
          body ? [body] : [],
        );
      });
      out(`\x1b[2m${req.method} ${path} ${res.status}\x1b[0m`);
      if (navigation && res.status >= 400) out(`\x1b[33m${req.method} ${path}: a form submission; in this preview it has no Origin and only SameSite=None cookies (CSRF checks refuse it). Send it with fetch, as server functions do.\x1b[0m`);
      res.headers = keepCookies(res.headers);
      if (res.status === 101) {
        // The app accepted a WebSocket (WebSocketPair): connect the preview's socket to the worker that holds its end.
        if (w !== worker) {
          // replaced meanwhile: refuse, so the client reconnects to the new one
          w.postMessage({ type: "socket", id } satisfies ToWorker);
          return unavailable();
        }
        let upgrade;
        try {
          upgrade = c.upgradeWebSocket(req, { protocol: res.protocol });
        } catch (e) {
          w.postMessage({ type: "socket", id } satisfies ToWorker); // the preview gave up meanwhile: the app's end gets `close`
          throw e;
        }
        const port = bridge(w, upgrade.socket);
        w.postMessage({ type: "socket", id } satisfies ToWorker, [port]);
        return upgrade.response;
      }
      if (start && res.body && /^text\/html/i.test(new Headers(res.headers).get("content-type") ?? "")) {
        res.body = enc.encode(withReload(dec.decode(res.body)));
        res.headers = res.headers.filter(([k]) => k.toLowerCase() !== "content-length");
      }
      return new Response([204, 205, 304].includes(res.status) ? null : res.body, { status: res.status, headers: res.headers }); // null-body statuses
    }

    // Start apps: what isn't a server route is a file of the client build (or public/).
    async function staticFile(req: Request) {
      let rel;
      try {
        rel = decodeURIComponent(appPath(new URL(req.url)));
      } catch {
        return new Response("Bad request", { status: 400 });
      }
      if (rel.split("/").includes("..")) return new Response("Not found", { status: 404 });
      let bytes: Uint8Array<ArrayBuffer>; // VFS bytes: never on a SharedArrayBuffer
      try {
        bytes = await c.fs.readFile(p(`.cresslet/start/preview${rel}`)) as Uint8Array<ArrayBuffer>; // start-build.ts: the preview's build
      } catch {
        return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
      }
      const type = CONTENT_TYPES[rel.split(".").pop()!.toLowerCase()] ?? "application/octet-stream"; // split: ≥ 1 part
      return new Response(bytes, { headers: { "content-type": type, "cache-control": "no-cache" } });
    }

    await Promise.race([startWorker(), aborted]); // the first build and server (a stuck one doesn't hold up Ctrl+C)
    let timer: ReturnType<typeof setTimeout> | undefined;
    const rebuild = (_e: unknown, f: string) => {
      if (f && /(?:^|\/)routeTree\.gen\.ts$/.test(f)) return; // the build writes it
      clearTimeout(timer);
      timer = setTimeout(() => startWorker(), start ? 300 : 150);
    };
    const watchers: { close(): void }[] = [];
    for (const dir of start ? ["src", "public"] : ["server"]) {
      try {
        watchers.push(c.fs.watch(p(dir), { recursive: true }, rebuild));
      } catch { /* no such directory */ }
    }
    let server: { close(): void } | null = null;
    if (!ctx.signal.aborted) {
      server = start
        ? c.servePort(port, async (req) => (await middleware(req)) ?? staticFile(req))
        : await c.createDevServer({ root: wd, port, middleware });
      out(`\x1b[32m✔\x1b[0m dev server on port ${port}`);
    }
    const runner = { port, run: runSql };
    if (!ctx.signal.aborted) devSql.push(runner); // serving now (nothing below throws before it's taken out)
    await aborted;
    stopped = true;
    if (devSql.includes(runner)) devSql.splice(devSql.indexOf(runner), 1);
    clearTimeout(timer);
    for (const w of watchers) w.close();
    for (const w of initializing) w.terminate();
    endLoads(Infinity); // (terminated: they never get ready to end theirs)
    server?.close();
    builder?.close();
    reloads?.close();
    retire(worker, 1001, "server stopped", "server stopped");
    worker = null;
    return 0;
  }

  c.registerCommand("cresslet", async (ctx) => {
    const [sub, ...args] = ctx.args;
    const out = (s: string) => ctx.stdout.write(s.replace(/\n/g, "\r\n") + "\r\n");
    const err = (s: string) => ctx.stderr.write(`\x1b[31m${s.replace(/\n/g, "\r\n")}\x1b[0m\r\n`);
    try {
      if (sub === "dev") {
        const i = args.findIndex((a) => a === "--port" || a === "-p");
        try {
          return await dev(ctx, i >= 0 ? Number(args[i + 1]) : 3000);
        } catch (e) {
          opts.devFailed?.((e as Error).message ?? String(e));
          throw e;
        }
      }
      if (sub === "build") {
        await build(out);
        return 0;
      }
      if (sub === "deploy") {
        // Started by the AI builder (directly or through a script): the user approves each deploy.
        // (Its own running count, not just the env var: a command can unset that.) The app named is the one deployed
        // to: cresslet.json is read once, before asking.
        const cfg = await config();
        const ei = args.findIndex((a) => a === "--env" || a.startsWith("--env="));
        const env = ei < 0 ? undefined : args[ei].startsWith("--env=") ? args[ei].slice(6) : args[ei + 1];
        if (ei >= 0 && !env) throw new Error("--env needs an environment, e.g. --env staging");
        const target: Target = { ...targetOf(cfg), ...(env && env !== "production" ? { env } : {}) };
        const named = target.app && target.env ? `${target.app} (${target.env})` : target.app ?? null;
        const fromBuilder = opts.builderRunning?.() || !!ctx.env.CRESSLET_AI_BUILDER;
        if (fromBuilder && !(await opts.approveDeploy?.(named, ctx.signal))) {
          err("deploy not approved by the user");
          return 1;
        }
        // Anything else in the container (the user, or the project's own code: it runs as the project opens) asks too.
        if (!fromBuilder && opts.confirmDeploy && !(await opts.confirmDeploy(named))) {
          err("deploy not confirmed by the user");
          return 1;
        }
        await deploy(out, ctx.signal, cfg, target);
        return 0;
      }
      out("usage: cresslet dev [--port 3000] | build | deploy [--env staging]\r\n(other commands: use the real CLI: npx cresslet, or npm i -g cresslet)");
      return sub ? 1 : 0;
    } catch (e) {
      err((e as Error).message ?? String(e));
      return 1;
    }
  });

  return { build, deploy, config, sql, deploying: () => deploying > 0 };
}
