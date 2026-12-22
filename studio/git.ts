// Source control in the studio (docs/architecture.md#source-control): a project whose app is linked to a GitHub
// repository works on a branch. The repository is only ever reached through this server's /v1/apps/:name/git/*
// (server/git.ts), as the signed-in user: no GitHub token is in this browser, and there's no git in the container.
// No DOM here: the workspace (src/views/workspace) wires it to the container, and tests/builder_test.ts runs it
// under node with a fake API.

/** A project's link to its repository, kept with the project (IndexedDB). No tokens. */
export interface ProjectGitState {
  provider: "github";
  owner: string;
  repo: string;
  /** The repository's page (links: commits, compare). */
  url: string;
  defaultBranch: string;
  /** The branch the workspace is on. */
  activeBranch: string;
  /** The default branch's commit the active branch was cut from (or the default branch's, on it). */
  baseSha: string;
  /** The active branch's commit the workspace matches (plus `dirty` changes). */
  headSha: string;
  /** Files changed here since `headSha`. */
  dirty: boolean;
  /**
   * Resolving a merge of the default branch into this one (its head then): committed as the second parent, and the
   * files that conflicted (they hold `<<<<<<<` markers until resolved).
   */
  mergeParent?: string;
  conflicts?: string[];
  /** Gone back to a change of the stack (the AI builder is told): it, and the later changes set aside. */
  back?: { position: number; title: string; setAside: string[] };
  /**
   * Undoing a change (the workspace holds the undo, not committed yet): the next change is titled `title`, and isn't
   * committed while a conflicted file still has its markers, or a dotenv file it puts back (`env`, its public entries)
   * isn't as it should be.
   */
  undo?: { title: string; conflicts: string[]; env?: { path: string; data: string }[] };
  /**
   * Update stack stopped at a conflict (this workspace holds that change's merge, `mergeParent` the change below's
   * commit or the default branch's): once it's committed, the update carries on, then the workspace goes back to
   * `returnTo`.
   */
  restack?: { stack: string; returnTo: string };
}

/** An open pull request (GET /v1/apps/:name/git/pulls). */
export interface PullRequest {
  number: number;
  url: string;
  title: string;
  review: "approved" | "changes_requested" | "pending";
  checks: "success" | "failure" | "pending" | "none" | "unknown";
  /** Its base branch. */
  base?: string;
  /** Whether GitHub would merge it now (server/git.ts PullInfo): `blocked`, `behind`, `dirty`, `draft`, `unknown`, or mergeable. */
  mergeable?: "clean" | "unstable" | "has_hooks" | "blocked" | "behind" | "dirty" | "draft" | "unknown";
}

/** A change of the app's stack (GET /v1/apps/:name/git/stack, server/stack.ts). */
export interface StackChange {
  id: string;
  position: number;
  branch: string;
  sha: string;
  baseSha: string;
  title: string;
  prompt: string;
  author: string | null;
  createdAt: string;
  /** Where its branch is on GitHub: at `sha`, somewhere else (`headSha`), or gone. */
  github: "ok" | "moved" | "gone";
  headSha?: string;
  /** Its pull request's number, once the stack was submitted. */
  pull: number | null;
}
/** A change's pull request GitHub wouldn't close (going back) or reopen (restoring). */
export interface PullError { change: string; position: number; error: string }
/** A change's pull request, as submitting the stack left it (`error`: GitHub refused it, or its description). */
export interface Submitted { change: string; position: number; number?: number; url?: string; created?: boolean; merged?: boolean; error?: string }
export interface Stack {
  id: string;
  name: string;
  baseSha: string;
  /** Bottom first. */
  changes: StackChange[];
  /** Changes gone back from (above the top, bottom first): restorable until a change is built on the top. */
  setAside: StackChange[];
  /** The default branch has commits the bottom change doesn't: Update stack brings them in. */
  behind?: boolean;
  /** Why the default branch takes no direct moves (the stack lands through its pull requests: Land next), or null. */
  guarded?: string | null;
}

/** Where Update stack got to: the changes it merged into, and where it stopped at a conflict (held in the workspace). */
export interface Restacked { updated: StackChange[]; stopped?: { change: StackChange; with: string; paths: string[] }; /** It didn't carry on: why. */ error?: string }

/** A file as the API takes and returns them (POST /v1/deploys's shape). */
export interface GitFile {
  path: string;
  data: string;
  encoding?: "utf8" | "base64";
}

/** The API, as the studio calls it (src/lib/api.ts), errors with `status` and the body's `error` code. */
export type GitApi = <T>(path: string, init?: { method?: string; body?: string }) => Promise<T>;
export type GitError = Error & { status?: number; code?: string; body?: Record<string, unknown> };
export const gitCode = (e: unknown) => (e as GitError | null)?.code;

/** Why GitHub wouldn't merge the bottom change's pull request yet (Land next disabled), or null. */
export function landBlocked(c: StackChange, p: PullRequest | undefined, defaultBranch: string): string | null {
  if (!c.pull) return "submit the stack first: it lands through its pull request";
  if (!p) return "its pull request isn't read yet";
  // GitHub's own decision says whether it's blocked; its review and checks only say why (guessed: which reviews or
  // checks are required isn't read).
  switch (p.mergeable) {
    case "draft": return "its pull request is a draft";
    case "dirty": return `it conflicts with ${defaultBranch}: resolve it on GitHub`;
    case "behind": return `it's behind ${defaultBranch}, which needs it up to date: Update first`;
    case "blocked":
      if (p.checks === "failure") return "checks failing";
      if (p.review === "changes_requested") return "changes requested";
      if (p.checks === "pending") return "checks running";
      // (Its checks not readable: whether a review is what's missing isn't known.)
      if (p.review === "pending") return p.checks === "unknown" ? "waiting for review or checks" : "waiting for review";
      return `${defaultBranch}'s rules on GitHub don't allow it yet`;
    default:
      // (Mergeable, or not worked out yet: GitHub decides, and says why if not.)
      return null;
  }
}

/** A branch name from a prompt or a file: `feat/add-a-dark-mode`, lowercase words, at most 40 characters. */
export function branchSlug(text: string, max = 40): string {
  const words = text.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, " ").split(/[\s_-]+/).filter(Boolean);
  let out = "";
  for (const w of words) {
    const next = out ? `${out}-${w}` : w;
    if (next.length > max) break;
    out = next;
  }
  return out || words[0]?.slice(0, max) || "change";
}

/** A one-line commit message from a prompt. */
export function commitMessage(text: string): string {
  const line = text.trim().split(/\r?\n/)[0]!.trim() || "Update"; // split always yields one
  return line.length > 72 ? line.slice(0, 71) + "…" : line;
}

export interface GitWorkspaceOptions {
  app: () => string | undefined;
  api: GitApi;
  state: () => ProjectGitState | undefined;
  /** Store the new state with the project. */
  save: (s: ProjectGitState | undefined) => Promise<void> | void;
  /** The workspace's project source, filtered as for a deploy (no local secrets). */
  files: () => Promise<GitFile[]>;
  /**
   * Make the workspace hold these files (a pull, or a merge that brought the default branch's commits). An error with
   * `filesWritten: true` means the files are in place and only a later step (npm install) failed.
   */
  hydrate: (files: GitFile[]) => Promise<void>;
  /** Counts the workspace's changes (each file change bumps it): a sync is clean only if none came in meanwhile. */
  revision?: () => number;
  log?: (line: string) => void;
}

/** What a deploy was built from (POST /v1/deploys `git`), and that commit's files (to check the upload against). */
export interface Provenance {
  sha: string;
  branch: string;
  repo: string;
  files: GitFile[];
}

/** The same files (paths and contents; text sent as base64 counts as that text). */
export function sameFiles(a: GitFile[], b: GitFile[]): boolean {
  if (a.length !== b.length) return false;
  const text = (f: GitFile) => {
    if (f.encoding !== "base64") return `t:${f.data}`;
    try {
      return `t:${new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(atob(f.data), (ch) => ch.charCodeAt(0)))}`;
    } catch {
      return `b:${f.data}`;
    }
  };
  const want = new Map(a.map((f) => [f.path, text(f)]));
  return b.every((f) => want.get(f.path) === text(f));
}

/**
 * One project's source control: changes (each builder turn's commit on a branch of its own, stacked: server/stack.ts),
 * sync (one commit of the workspace), pull, and merge-then-deploy. Steps run one at a time.
 */
export function createGitWorkspace(o: GitWorkspaceOptions) {
  let queue: Promise<unknown> = Promise.resolve();
  /** One step at a time (a sync and a branch switch never interleave). */
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn, fn);
    queue = p.catch(() => {});
    return p;
  };
  const path = (rest: string) => `/v1/apps/${encodeURIComponent(o.app() ?? "")}/git${rest}`;
  const post = <T>(rest: string, body: unknown) => o.api<T>(path(rest), { method: "POST", body: JSON.stringify(body) });
  const set = async (patch: Partial<ProjectGitState>) => {
    const s = o.state();
    if (s) await o.save({ ...s, ...patch });
  };

  const revision = () => o.revision?.() ?? 0;
  /** pullLatest: the commit and revision whose files were found to differ from that commit's (not read again). */
  let differs = "";

  /** Dotenv files whose public entries aren't `env`'s (as the workspace exports them). */
  const envKept = (env: { path: string; data: string }[], files: GitFile[]) => env.filter((e) => files.find((f) => f.path === e.path)?.data !== e.data).map((e) => e.path);
  /** Conflicted `paths` still holding their markers (text the workspace exports as base64 too). */
  const markersLeft = (paths: string[], files: GitFile[]) => paths.filter((p) => files.some((f) => {
    if (f.path !== p) return false;
    let t = f.data;
    if (f.encoding === "base64") {
      try {
        t = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(f.data), (ch) => ch.charCodeAt(0)));
      } catch {
        return false; // binary: never given markers
      }
    }
    return /^(?:<<<<<<<|>>>>>>>) /m.test(t);
  }));

  /** `snap`: files already read (and the revision before), to commit exactly those. */
  async function syncNow(message: string, snap?: { files: GitFile[]; rev: number }, signal?: AbortSignal): Promise<{ sha: string; changed: boolean; files: GitFile[]; restacked?: Restacked }> {
    signal?.throwIfAborted();
    const s = o.state();
    if (!s) throw new Error("not connected to a repository");
    // An undo being finished is a change of its own (its title, its markers checked), never a commit onto the top.
    if (s.undo && !s.mergeParent) {
      // (Landed or carried on from in another browser: no stack to put it on.)
      if (snap) throw Object.assign(new Error(`${s.activeBranch} isn't a stack's top any more, so the undo held here can't be committed: pull the branch to drop it`), { code: "stack_gone" });
      return changeNow(message, "", false, signal);
    }
    const rev = snap?.rev ?? revision(); // before the snapshot: a change after it keeps the workspace dirty
    const files = snap?.files ?? await o.files();
    signal?.throwIfAborted();
    // A merge being resolved: not committed while a conflicted file still has its markers.
    const left = markersLeft(s.conflicts ?? [], files);
    if (left.length) throw Object.assign(new Error(`resolve the merge conflicts first (markers left in ${left.join(", ")})`), { code: "conflicts_left" });
    let r: { sha: string; changed: boolean };
    try {
      r = await post<{ sha: string; changed: boolean }>("/sync", {
        branch: s.activeBranch, baseSha: s.headSha, files, message, ...(s.mergeParent ? { mergeParent: s.mergeParent } : {}),
      });
    } catch (e) {
      if (gitCode(e) === "branch_not_found") {
        throw Object.assign(new Error(`${s.activeBranch} is gone on GitHub (merged and deleted?). Switch to ${s.defaultBranch} in Source control, or push these changes to a new branch.`), { code: "branch_not_found" });
      }
      throw e;
    }
    await set({
      headSha: r.sha, dirty: revision() !== rev, mergeParent: undefined, conflicts: undefined, restack: undefined, ...(r.changed ? { back: undefined } : {}),
      // A merge of the default branch committed: the branch is on top of that now.
      ...(s.activeBranch === s.defaultBranch ? { baseSha: r.sha } : s.mergeParent ? { baseSha: s.mergeParent } : {}),
    });
    // An Update stack merge committed: it carries on with the changes above (an edit made meanwhile: not yet; Update
    // stack again carries on). Stopped again: held again (restackRun).
    // (Its failing isn't this commit's: that's made. Said apart; Update stack again carries on.)
    if (s.restack && s.mergeParent && !o.state()!.dirty) {
      const restacked = await restackRun(s.restack.stack, s.restack.returnTo, revision()).catch((e): Restacked => ({ updated: [], error: (e as Error).message }));
      return { ...r, files, restacked };
    }
    return { ...r, files };
  }

  /**
   * Update stack (server/stack.ts restack), from where it is: done, the workspace back on `returnTo` (its commit
   * loaded, the update having moved it); stopped at a conflict, that change and its merge loaded (markers in the
   * conflicted files), to be resolved and committed (then it carries on: syncNow).
   */
  /** `rev`: the workspace's revision before it started (an edit since isn't overwritten: it stops, said). */
  async function restackRun(stack: string, returnTo: string, rev: number): Promise<Restacked> {
    const r = await post<{ updated: StackChange[]; stopped?: { change: StackChange; with: string; withSha: string; paths: string[] }; base?: string; branches?: string[] }>("/stack/restack", { stack });
    if (!r.stopped) {
      await set({ restack: undefined });
      const s = o.state()!;
      if (s.activeBranch !== returnTo || r.updated.some((c) => c.branch === returnTo)) await pullNow(returnTo, returnTo, { rev });
      // (The default branch's head it brought in: what the workspace's branch sits on now.)
      // (Only on one of the stack's changes: another branch doesn't hold it.)
      if (r.base && r.branches?.includes(o.state()!.activeBranch)) await set({ baseSha: r.base });
      return r;
    }
    // The stopped change's merge, read first (refused: nothing here moved), then loaded once.
    const at = r.stopped.change;
    const m = await o.api<{ intoSha: string; headSha: string; conflicts: string[]; files: GitFile[] }>(path(`/conflicts?branch=${encodeURIComponent(at.branch)}&with=${encodeURIComponent(r.stopped.with)}`));
    unchangedSince(rev, "loading the merge");
    const merging = () => set({
      activeBranch: at.branch, headSha: m.headSha, mergeParent: m.intoSha, conflicts: m.conflicts, dirty: true, restack: { stack, returnTo },
      back: undefined, undo: undefined,
    });
    try {
      await o.hydrate(m.files);
    } catch (e) {
      if (!(e as { filesWritten?: boolean }).filesWritten) throw e;
      await merging();
      if (!m.conflicts.some((p) => /(?:^|\/)package(?:-lock)?\.json$/.test(p))) throw e;
      return { updated: r.updated, stopped: { change: at, with: r.stopped.with, paths: m.conflicts } };
    }
    await merging();
    return { updated: r.updated, stopped: { change: at, with: r.stopped.with, paths: m.conflicts } };
  }

  /**
   * The workspace committed as a new change (server/stack.ts): a branch of its own, cut from the commit it's on. On a
   * stack's top change it goes on top; on any other branch (the default one, a branch of its own) it starts a stack.
   * Finishing a merge, or on a top recorded at another commit than the workspace's, it's committed to the active branch
   * as before. Below a stack's top (409 `not_on_top`), or on a top pushed to on GitHub (409 `moved`): nothing committed,
   * the edits kept.
   */
  /** `submit: false`: a change made on the way somewhere (going back, deploying): the app's auto-submit skips it. */
  async function changeNow(title: string, prompt: string, submit = true, signal?: AbortSignal): Promise<{
    sha: string; changed: boolean; files: GitFile[]; change?: StackChange; stack?: { id: string; name: string };
    submitted?: { pulls: Submitted[]; error?: string }; joined?: boolean; restacked?: Restacked;
  }> {
    signal?.throwIfAborted();
    const s = o.state();
    if (!s) throw new Error("not connected to a repository");
    if (s.mergeParent) return syncNow(title, undefined, signal);
    const rev = revision();
    const files = await o.files();
    signal?.throwIfAborted();
    // An undo being finished: its title, and not while its conflicts have markers left.
    if (s.undo) {
      const left = markersLeft(s.undo.conflicts, files);
      if (left.length) throw Object.assign(new Error(`resolve the undo's conflicts first (markers left in ${left.join(", ")})`), { code: "conflicts_left" });
      const kept = envKept(s.undo.env ?? [], files);
      if (kept.length) throw Object.assign(new Error(`${kept.join(", ")} isn't put back yet (this workspace's own lines in it were in the way): give it the public entries the undo puts back first`), { code: "dotenv_kept" });
      title = s.undo.title;
    }
    let r: { changed: boolean; sha: string; branch?: string; change?: StackChange; stack?: { id: string; name: string }; submitted?: { pulls: Submitted[]; error?: string }; joined?: boolean };
    try {
      r = await post("/stack", { from: s.activeBranch, baseSha: s.headSha, files, title, prompt, ...(submit ? {} : { submit: false }) });
    } catch (e) {
      if (gitCode(e) !== "not_on_stack") throw e; // not_on_top: kept here (the stack has changes above this one)
      signal?.throwIfAborted();
      return syncNow(title, { files, rev }, signal); // what was read: an edit since stays here
    }
    if (!r.changed || !r.branch) {
      await set({ dirty: revision() !== rev, undo: undefined });
      return { sha: r.sha, changed: false, files };
    }
    await set({
      activeBranch: r.branch, headSha: r.sha, dirty: revision() !== rev, back: undefined, undo: undefined,
      ...(s.activeBranch === s.defaultBranch ? { baseSha: s.headSha } : {}),
    });
    o.log?.(`committed change ${r.change?.position ?? "?"} of ${r.stack?.name ?? "the stack"}: ${r.branch} @ ${r.sha.slice(0, 7)}`);
    return { sha: r.sha, changed: true, files, change: r.change, stack: r.stack, submitted: r.submitted, joined: r.joined };
  }

  /** The stack isn't as the caller saw it. */
  const stackChanged = () => Object.assign(new Error("the stack changed meanwhile: look at it again"), { code: "changed" });
  /** Changes made since `rev` would be overwritten: stop instead. */
  const unchangedSince = (rev: number, what: string) => {
    if (revision() !== rev) throw Object.assign(new Error(`the workspace changed while ${what}: nothing was overwritten, try again`), { code: "changed" });
  };

  /**
   * Loads `branch` (at its commit `ref`, when given) into the workspace. `rev`: the change count it must still be at
   * (default: as of now). `before`: run once its files are in hand and nothing changed here, before they're written
   * (a server step that goes with the load); resolves to more state for once it's on it.
   */
  async function pullNow(branch: string, ref = branch, opts: { rev?: number; before?: () => Promise<Partial<ProjectGitState> | void> } = {}) {
    const s = o.state();
    if (!s) throw new Error("not connected to a repository");
    const rev = opts.rev ?? revision();
    const t = await o.api<{ sha: string; files: GitFile[] }>(path(`/tree?ref=${encodeURIComponent(ref)}`));
    unchangedSince(rev, `loading ${branch}`);
    const extra = (await opts.before?.()) ?? {};
    unchangedSince(rev, `loading ${branch}`);
    // Edited while it loaded (npm install, say): those are changes, kept dirty.
    const done = () => set({ activeBranch: branch, headSha: t.sha, dirty: revision() !== rev, mergeParent: undefined, conflicts: undefined, back: undefined, undo: undefined, restack: undefined, ...extra, ...(branch === s.defaultBranch ? { baseSha: t.sha } : {}) });
    try {
      await o.hydrate(t.files);
    } catch (e) {
      if ((e as { filesWritten?: boolean }).filesWritten) await done(); // its files are in: the workspace is on it
      throw e;
    }
    await done();
    return t.sha;
  }

  /** A new branch from the workspace's commit, named after `hint` (`-2`, `-3`… if taken). */
  async function branchNow(prefix: string, hint: string): Promise<string> {
    const s = o.state()!;
    const base = `${prefix}/${branchSlug(hint)}`;
    for (let i = 1; i <= 20; i++) {
      const name = i === 1 ? base : `${base}-${i}`;
      try {
        await post("/branches", { name, from: s.headSha });
      } catch (e) {
        if (gitCode(e) === "branch_exists") continue;
        throw e;
      }
      await set({ activeBranch: name, baseSha: s.headSha, back: undefined });
      o.log?.(`working on branch ${name} (from ${s.activeBranch} @ ${s.headSha.slice(0, 7)})`);
      return name;
    }
    throw new Error(`couldn't find a free branch name like ${base}`);
  }

  return {
    get state() {
      return o.state();
    },
    get connected() {
      return !!o.state() && !!o.app();
    },
    /** Files changed in the workspace. */
    markDirty() {
      const s = o.state();
      if (s && !s.dirty) void set({ dirty: true });
    },
    /** Linked (the repository's state as the connect call answered), or unlinked (undefined). */
    attach: (st: ProjectGitState | undefined) => serial(async () => o.save(st)),
    /**
     * The app is linked (elsewhere: another browser, the CLI) but this workspace isn't: links it and loads the default
     * branch, replacing the files here.
     */
    adopt: (repo: { provider: "github"; owner: string; name: string; url: string; defaultBranch: string }) => serial(async () => {
      await o.save({
        provider: repo.provider, owner: repo.owner, repo: repo.name, url: repo.url, defaultBranch: repo.defaultBranch,
        activeBranch: repo.defaultBranch, baseSha: "", headSha: "", dirty: false,
      });
      try {
        return await pullNow(repo.defaultBranch);
      } catch (e) {
        if (!(e as { filesWritten?: boolean }).filesWritten) await o.save(undefined); // not loaded: not linked here either
        throw e;
      }
    }),
    /**
     * The default branch merged into this branch here, for its conflicts to be resolved (by hand or by the AI
     * builder): the merged files are loaded, conflicted ones with markers. The next sync commits the merge.
     * Resolves to the conflicted paths.
     */
    resolveConflicts: () => serial(async () => {
      const s = o.state()!;
      if (s.dirty) await syncNow(`Work in progress on ${s.activeBranch}`);
      if (o.state()!.dirty) throw Object.assign(new Error("the workspace changed while its changes were pushed: try again"), { code: "changed" });
      const rev = revision();
      // (Read again: an undo pushed is a change of its own, on a branch of its own.)
      const r = await o.api<{ intoSha: string; headSha: string; conflicts: string[]; files: GitFile[] }>(path(`/conflicts?branch=${encodeURIComponent(o.state()!.activeBranch)}`));
      unchangedSince(rev, "loading the merge"); // not over an edit made meanwhile
      const merging = () => set({ headSha: r.headSha, mergeParent: r.intoSha, conflicts: r.conflicts, dirty: true });
      try {
        await o.hydrate(r.files);
      } catch (e) {
        if (!(e as { filesWritten?: boolean }).filesWritten) throw e;
        await merging(); // its files are in: the merge is loaded either way
        // A conflicted package.json can't install until it's resolved: expected. Anything else is said.
        if (!r.conflicts.some((p) => /(?:^|\/)package(?:-lock)?\.json$/.test(p))) throw e;
        return r.conflicts;
      }
      await merging();
      return r.conflicts;
    }),
    /** The active branch's open pull request, if any. */
    pullRequest: () => o.api<{ pull: PullRequest | null }>(path(`/pulls?branch=${encodeURIComponent(o.state()!.activeBranch)}`)).then((r) => r.pull),
    /** Opens (or finds) the active branch's pull request, its changes pushed first. */
    openPullRequest: (title?: string) => serial(async () => {
      const s = o.state()!;
      if (s.dirty) await syncNow(`Update ${s.activeBranch}`);
      const r = await post<{ pull: PullRequest; stackErrors?: Submitted[] }>("/pulls", { branch: o.state()!.activeBranch, ...(title ? { title } : {}) });
      // A change of a stack: its stack was submitted; what GitHub refused for the rest of it comes along.
      return { ...r.pull, stackErrors: r.stackErrors };
    }),
    /** The workspace's change count (studio/src/views/workspace/engine.ts bumps it). */
    get revision() {
      return revision();
    },
    /** A new branch from the workspace's commit, whatever branch it's on (e.g. to keep changes GitHub moved past). */
    newBranch: (prefix: string, hint: string) => serial(() => branchNow(prefix, hint)),
    /** Commits the workspace to the active branch. 409 `conflict`: it moved on GitHub (pull first). */
    sync: (message: string) => serial(() => syncNow(message)),
    /**
     * Goes back to a change of the stack: changes here are committed first (as a change, set aside with the later
     * ones), the changes above it are set aside (server/stack.ts), and its files are loaded. The next change goes on it.
     */
    goBack: (change: StackChange, top?: StackChange) => serial(async () => {
      // `top`: the stack's top the caller saw (undoing it: nothing added on it since).
      const was = o.state()!;
      if (top && (was.activeBranch !== top.branch || was.headSha !== top.sha)) throw stackChanged();
      let expect = top && { top: top.id, topSha: top.sha };
      if (was.dirty) {
        const made = await changeNow("Edits made in the studio", "", false);
        if (expect && made.changed && made.change) expect = { top: made.change.id, topSha: made.sha };
      }
      if (o.state()!.dirty) throw Object.assign(new Error("the workspace changed while its changes were pushed: go back again"), { code: "changed" });
      // Its files first: the server sets the later changes aside only once they're in hand and nothing changed here.
      let r!: { change: StackChange; stack: { id: string }; now: string[]; setAside: StackChange[]; pullErrors?: PullError[] };
      const rev = revision();
      await pullNow(change.branch, change.sha, {
        rev,
        before: async () => {
          r = await post("/stack/back", { change: change.id, sha: change.sha, ...expect });
          // Edited while the server set them aside: put back the ones it did (nothing was built there), keep the edit.
          if (revision() !== rev && r.now.length) {
            await post("/stack/restore", { stack: r.stack.id, only: r.now }).catch(() => {
              throw Object.assign(new Error("the workspace changed while going back, and the changes set aside couldn't be put back: restore them from the stack"), { code: "changed" });
            });
          }
          return { back: { position: r.change.position, title: r.change.title, setAside: r.setAside.map((x) => x.title) } };
        },
      });
      return r;
    }),
    /**
     * Puts a stack's changes set aside back, and loads the top one (`top`, the last set aside). Changes here would be
     * lost: refused (`dirty`) unless `discard`.
     */
    restore: (stack: string, top: StackChange, discard = false) => serial(async () => {
      if (o.state()!.dirty && !discard) throw Object.assign(new Error("this workspace has changes not pushed yet: restoring would replace them"), { code: "dirty" });
      let r!: { change: StackChange; below: StackChange; restored: number; pullErrors?: PullError[] };
      const rev = revision();
      await pullNow(top.branch, top.sha, {
        rev,
        before: async () => {
          r = await post("/stack/restore", { stack, top: top.id, sha: top.sha });
          // Edited while the server restored them: set them aside again (the workspace is still below them), keep the edit.
          if (revision() !== rev) {
            await post("/stack/back", { change: r.below.id, sha: r.below.sha, top: r.change.id, topSha: r.change.sha }).catch(() => {
              throw Object.assign(new Error("the workspace changed while restoring, and the stack couldn't be put back: load its top change"), { code: "changed" });
            });
          }
        },
      });
      return r;
    }),
    /** Opens or updates a pull request per change of a stack, each on the branch below (server/stack.ts). */
    submitStack: (stack: string) => post<{ pulls: Submitted[] }>("/stack/submit", { stack }),
    /** The review and checks of a stack's pull requests, by change id. */
    stackPulls: (stack: string) => o.api<{ pulls: Record<string, PullRequest> }>(path(`/stack/pulls?stack=${encodeURIComponent(stack)}`)).then((r) => r.pulls),
    /**
     * A change whose branch was pushed to on GitHub (`change.headSha`): pulled in as the top of its stack (`pull-in`), or
     * carried on from as a branch of its own (`carry-on`); either way its branch is loaded as GitHub has it. Changes
     * here would be lost: refused (`dirty`) unless `discard`.
     */
    takeOutside: (how: "pull-in" | "carry-on", change: StackChange, discard = false) => serial(async () => {
      if (!change.headSha) throw new Error(`${change.branch} wasn't pushed to on GitHub`);
      if (o.state()!.dirty && !discard) throw Object.assign(new Error("this workspace has changes not pushed yet: loading the branch would replace them"), { code: "dirty" });
      const rev = revision();
      let r: { pullErrors?: PullError[] } = {};
      await pullNow(change.branch, change.headSha, { rev, before: async () => void (r = await post(`/stack/${how}`, { change: change.id, sha: change.headSha })) });
      return r;
    }),
    /**
     * Lands a change and the ones below it into the default branch (server/stack.ts landUpTo). When the change the
     * workspace is on landed, the workspace is on the default branch now (same files: it's at that commit).
     */
    land: (change: StackChange, top: string) => serial(async () => {
      const r = await post<{ landed: StackChange[]; sha: string; pullErrors?: PullError[] }>("/stack/land", { change: change.id });
      const s = o.state();
      if (s && r.landed.some((c) => c.branch === s.activeBranch) && s.headSha === r.sha) await set({ activeBranch: s.defaultBranch, baseSha: r.sha, headSha: r.sha, back: undefined });
      // On the stack's top, above what landed: the default branch's commit it sits on is the landed one now (not "moved
      // on GitHub").
      else if (s && s.activeBranch === top && !r.landed.some((c) => c.branch === top)) await set({ baseSha: r.sha });
      return r;
    }),
    /**
     * Update stack: the default branch brought into each change of `stack`, from the bottom up (restackRun). Changes
     * here not pushed yet: refused (the workspace moves to a stopped change, and back).
     */
    updateStack: (stack: string) => serial(async () => {
      const s = o.state()!;
      if (s.dirty) throw Object.assign(new Error("this workspace has changes not pushed yet: push them first"), { code: "dirty" });
      return restackRun(stack, s.restack?.returnTo ?? s.activeBranch, revision());
    }),
    /**
     * Lands the stack's bottom change through its pull request (server/stack.ts landNext), for a default branch that
     * needs one. The workspace on it: on the default branch now (its files loaded, unless it has changes not pushed);
     * on the top above it: the default branch it sits on is the merge.
     */
    landNext: (change: StackChange, top: string) => serial(async () => {
      // (Changes here on it would be left on a branch that goes.)
      if (o.state()?.activeBranch === change.branch && o.state()!.dirty) throw Object.assign(new Error("this workspace has changes not pushed yet on that change: push them first"), { code: "dirty" });
      const rev = revision();
      const r = await post<{ landed: StackChange; sha: string; next?: { change: string; pull: PullRequest | null }; pullErrors?: PullError[]; synced?: { branch: string; from: string; sha: string } }>("/stack/land-next", { change: change.id, sha: change.sha });
      const s = o.state();
      // Landed on GitHub whatever happens here: an edit made meanwhile isn't overwritten, a failed load is said as such.
      if (s && s.activeBranch === change.branch) {
        const landed = (why: string, e?: unknown) => Object.assign(new Error(`change ${change.position} landed in ${s.defaultBranch}, but ${why}`), { code: gitCode(e), landed: r });
        if (s.dirty || revision() !== rev) throw landed(`this workspace's edits made meanwhile are kept here, on ${change.branch} (${s.defaultBranch} isn't loaded): push them to a branch of their own`);
        await pullNow(s.defaultBranch, s.defaultBranch, { rev }).catch((e) => {
          throw (e as { filesWritten?: boolean }).filesWritten
            ? landed(`${s.defaultBranch} is loaded with a problem: ${(e as Error).message}`, e)
            : landed(`${s.defaultBranch} isn't loaded here: ${(e as Error).message}`, e);
        });
      } else if (s) {
        // On the change synced with the squash (the same files), wherever it is in the stack: its new commit.
        // (It holds the squash: the default branch it sits on is that.)
        const synced = r.synced?.branch === s.activeBranch && s.headSha === r.synced.from ? { headSha: r.synced.sha, baseSha: r.sha } : {};
        if (s.activeBranch === top && top !== change.branch) await set({ baseSha: r.sha, ...synced });
        else if ("headSha" in synced) await set(synced);
      }
      return r;
    }),
    /**
     * The default branch merged into the bottom change (server/stack.ts updateBottom), for a default branch that needs
     * pull requests up to date. The workspace on it loads the result (refused while it has changes not pushed).
     */
    updateBottom: (change: StackChange) => serial(async () => {
      const s = o.state();
      const on = s?.activeBranch === change.branch;
      if (on && s!.dirty) throw Object.assign(new Error("this workspace has changes not pushed yet on that change: push them first"), { code: "dirty" });
      const rev = revision();
      const r = await post<{ change: StackChange }>("/stack/update", { change: change.id, sha: change.sha });
      // (An edit made meanwhile isn't overwritten: updated on GitHub all the same, loaded with Pull.)
      if (on) {
        await pullNow(change.branch, r.change.sha, { rev }).catch((e) => {
          throw Object.assign(new Error(`change ${change.position} is up to date on GitHub, but not loaded here: ${(e as Error).message}`), { code: gitCode(e), updated: r.change });
        });
      }
      return r.change;
    }),
    /**
     * Undoes a change below the stack's top (`top`, where the workspace is), keeping the later ones: changes here are
     * committed first; the server's result is loaded; with no conflicts it's committed at once as a new change ("Undo:
     * <title>"), else the workspace holds it, conflicted files with markers, until they're resolved and it's committed
     * (the next commit: a request's, Push or Deploy). Resolves to the conflicts (none: committed).
     */
    undo: (change: StackChange, top: StackChange) => serial(async () => {
      if (o.state()!.activeBranch !== top.branch || o.state()!.headSha !== top.sha) throw stackChanged();
      // Edits here: committed first, as a change of their own (the new top).
      if (o.state()!.dirty) await changeNow("Edits made in the studio", "", false);
      if (o.state()!.dirty) throw Object.assign(new Error("the workspace changed while its changes were pushed: undo again"), { code: "changed" });
      const s = o.state()!;
      const rev = revision();
      const r = await o.api<{ title: string; top: { branch: string; sha: string }; conflicts: string[]; files: GitFile[]; restore?: string[] }>(path(`/stack/undo?change=${encodeURIComponent(change.id)}&sha=${change.sha}&base=${change.baseSha}`));
      if (r.top.branch !== s.activeBranch || r.top.sha !== s.headSha) throw stackChanged();
      unchangedSince(rev, "loading the undo");
      // The dotenv files it puts back (the server says which), their public entries: checked on every commit of it.
      let env = r.files.filter((f) => r.restore?.includes(f.path)).map((f) => ({ path: f.path, data: f.data }));
      const holding = () => set({ dirty: true, undo: { title: r.title, conflicts: r.conflicts, ...(env.length ? { env } : {}) } });
      // A dotenv file the workspace kept as it was (its own local lines in the way): not as planned, so not committed
      // until it is (one the undo puts back, or one the workspace already had otherwise than the top).
      const dotenvs = r.files.filter((f) => /(?:^|\/)\.env[^/]*$/i.test(f.path));
      let now: GitFile[] = [];
      const loaded = async () => {
        now = dotenvs.length ? await o.files() : [];
        env = [...env, ...dotenvs.filter((f) => !r.restore?.includes(f.path) && envKept([f], now).length).map((f) => ({ path: f.path, data: f.data }))];
        await holding();
      };
      try {
        await o.hydrate(r.files);
      } catch (e) {
        if (!(e as { filesWritten?: boolean }).filesWritten) throw e;
        await loaded(); // its files are in: the undo is loaded either way
        if (!r.conflicts.some((p) => /(?:^|\/)package(?:-lock)?\.json$/.test(p))) throw e;
        return { conflicts: r.conflicts, title: r.title, committed: false };
      }
      await loaded();
      if (env.length) {
        const kept = envKept(env, now);
        if (kept.length) {
          throw Object.assign(new Error(`${kept.join(", ")} couldn't be put back here (this workspace's own lines in it are in the way): give it the public entries it had in change ${change.position}`), { code: "dotenv_kept", held: true });
        }
      }
      // No conflicts: committed now (nothing to commit: later changes had undone it already).
      if (!r.conflicts.length) {
        try {
          return { conflicts: [], title: r.title, committed: (await changeNow(r.title, "")).changed };
        } catch (e) {
          throw Object.assign(e as object, { held: true }); // loaded, not committed: the next commit is it
        }
      }
      return { conflicts: r.conflicts, title: r.title, committed: false };
    }),
    /** Folds a change into the one below it (server/stack.ts fold). The workspace on it stays on it: same commit. */
    fold: (change: StackChange, into: StackChange) => post<{ change: StackChange; dropped: string; pullErrors?: PullError[] }>("/stack/fold", { change: change.id, into: into.id }),
    /** Every change set aside (Source control lists them), and deleting one (with the ones set aside above it). */
    setAside: () => o.api<{ changes: (StackChange & { stackName: string; restorable: boolean })[] }>(path("/stack/aside")).then((r) => r.changes),
    deleteSetAside: (change: string) => post<{ dropped: string[]; kept: PullError[] }>("/stack/aside/delete", { change }),
    /** Resolves once the steps queued so far have run (the AI builder sends a request on the workspace they leave). */
    idle: () => serial(async () => {}),
    /** Commits the workspace as a new change of the app's stack (see changeNow). */
    commitChange: (title: string, prompt = "", signal?: AbortSignal) => serial(() => changeNow(title, prompt, true, signal)),
    /** The app's open stacks, newest first, and the one the workspace is on (its active branch is one of its changes). */
    stacks: async () => {
      const r0 = await o.api<{ defaultBranch: string; protected?: string | null; stacks: Stack[] }>(path("/stack"));
      const r = { ...r0, stacks: r0.stacks.map((x) => ({ ...x, guarded: r0.protected ?? null })) };
      const b = o.state()?.activeBranch;
      return { ...r, current: r.stacks.find((x) => x.changes.some((c) => c.branch === b)) ?? null };
    },
    /** Loads a branch (default: the active one) into the workspace. Changes here are lost: sync first. */
    pull: (branch?: string) => serial(() => pullNow(branch ?? o.state()!.activeBranch)),
    /**
     * The active branch's new commits on GitHub (pushed from elsewhere: a teammate, another browser, CI), pulled in when
     * nothing here would be lost. Resolves to what it found: `pulled` (the workspace is on `sha` now), `held` (the branch
     * moved, but this workspace has changes, is mid-merge or undo, or the branch is a change below its stack's top, set
     * aside, or a top with changes set aside above it: said, not loaded), `current`, or `gone` (the branch isn't on GitHub). A stack's top pushed to is pulled in as
     * the top (its record follows the push), as **Pull it in** does.
     */
    /**
     * `busy`: why the workspace shouldn't be loaded into now (a deploy building, edits being made), asked again right
     * before it is; held then.
     */
    pullLatest: (busy: () => string | null = () => null) => serial(async (): Promise<{ status: "current" | "pulled" | "held" | "gone"; branch: string; sha?: string; reason?: string }> => {
      const s = o.state();
      if (!s?.headSha || !o.app()) return { status: "current", branch: s?.activeBranch ?? "" };
      const branch = s.activeBranch;
      const h = await o.api<{ sha: string | null; change: { id: string; sha: string; top: boolean; setAside: boolean; aside: number } | null }>(path(`/head?branch=${encodeURIComponent(branch)}`));
      const now = o.state()!; // (as of now: marked changed meanwhile, say)
      if (!h.sha) return { status: "gone", branch };
      if (h.sha === now.headSha) return { status: "current", branch };
      const held = (reason: string) => ({ status: "held" as const, branch, sha: h.sha!, reason });
      if (now.mergeParent || now.conflicts?.length) return held("a merge is being resolved here");
      if (now.undo) return held("an undo is being finished here");
      if (now.restack) return held("Update stack is waiting on this change");
      if (h.change?.setAside) return held(`${branch} is a change set aside`);
      const moved = h.change && h.change.sha !== h.sha;
      if (moved && !h.change!.top) return held(`${branch} is a change below its stack's top`);
      // (Pulling it in would set those aside for good: Restore or Pull it in in the stack is the user's call.)
      if (moved && h.change!.aside) return held(`${branch}'s stack has changes set aside that pulling it in would drop`);
      if (now.dirty) {
        // Marked changed, but maybe only by loading files (a deploy's merge, npm install): the workspace is compared with
        // the commit it's on, once per edit; the same files, nothing here would be lost.
        const rev = revision();
        const key = `${now.headSha}:${rev}`;
        if (differs === key) return held("this workspace has changes not pushed yet");
        const [base, files] = await Promise.all([o.api<{ files: GitFile[] }>(path(`/tree?ref=${encodeURIComponent(now.headSha)}`)), o.files()]);
        if (revision() !== rev || !sameFiles(base.files, files)) {
          differs = key;
          return held("this workspace has changes not pushed yet");
        }
      }
      const busyNow = busy();
      if (busyNow) return held(busyNow);
      const change = h.change;
      // Asked again once the files are in hand, before the stack's record or any file changes (the project closed, a
      // deploy started, an edit meanwhile: held, nothing changed).
      let why: string | null = null;
      try {
        await pullNow(branch, h.sha, { before: async () => {
          if ((why = busy())) throw new Error(why);
          // (`top`: refused unless it's still its stack's top with nothing set aside, so nothing is dropped by this.)
          if (moved && change) await post("/stack/pull-in", { change: change.id, sha: h.sha, top: true });
          // (Closed while that was recorded: its files aren't loaded into a workspace that's gone. The record follows
          // GitHub either way: opened again, the push is pulled as a plain one.)
          if ((why = busy())) throw new Error(why);
        } });
      } catch (e) {
        if (why) return held(why);
        throw e;
      }
      o.log?.(`pulled ${branch} @ ${h.sha.slice(0, 7)} (new on GitHub)`);
      return { status: "pulled", branch, sha: h.sha };
    }),
    /** Changes committed to the active branch (if any), then another branch loaded. */
    switchTo: (branch: string) => serial(async () => {
      // Edits on the default branch go on a branch of their own (it takes changes only through Deploy's merge).
      if (o.state()!.dirty && o.state()!.activeBranch === o.state()!.defaultBranch) await branchNow("edit", "changes");
      if (o.state()!.dirty) {
        try {
          await syncNow(`Work in progress on ${o.state()!.activeBranch}`);
        } catch (e) {
          // On a change below its stack's top (one was added in another browser), or set aside: they go on a branch of
          // their own.
          if (gitCode(e) !== "not_on_top" && gitCode(e) !== "set_aside") throw e;
          await branchNow("keep", o.state()!.activeBranch);
          await syncNow(`Work in progress on ${o.state()!.activeBranch}`);
        }
      }
      if (o.state()!.dirty) throw Object.assign(new Error("the workspace changed while its changes were pushed: switch again"), { code: "changed" });
      return pullNow(branch);
    }),
    /** Another branch loaded, this workspace's changes dropped (its branch is gone, say). */
    discardAndSwitch: (branch: string) => serial(() => pullNow(branch)),
    /**
     * Deploy = merge into the default branch, then deploy it: commits the workspace to its branch, merges that into
     * the default branch (on it already: just the commit), loads the merged files when the default branch had commits
     * of its own, and resolves to the commit to build and record. Throws, before anything is built, on a conflict
     * or a protected branch.
     */
    /** `builder.running`: the deploy was asked for by one of the AI builder's commands (as opposed to by hand). */
    /** `merge: false` (a staging deploy): the branch committed and built as it is, not merged (promoting merges it). */
    prepareDeploy: (log: (line: string) => void = () => {}, signal?: AbortSignal, builder?: { turn: () => { title: string; prompt: string } | null; running: () => boolean }, { merge = true } = {}) => serial(async (): Promise<Provenance> => {
      signal?.throwIfAborted();
      // The AI builder's request, as of now (this step may have waited for others): a deploy from one of its commands
      // commits it as its change; any other waits (deployed now, its edits would go into the change before).
      const turn = builder?.turn() ?? null;
      if (turn && !builder!.running()) throw new Error("the AI builder is working on a request: deploy once it's done");
      // Changes here that are a change of their own first, merged like any other: an AI builder turn's (it's deploying
      // mid-turn), or edits on the default branch (by hand).
      const was = o.state()!;
      if (was.restack && was.mergeParent) throw Object.assign(new Error("Update stack is waiting for this merge: resolve it and push it first (it carries on from there)"), { code: "restacking" });
      let synced: { sha: string; files: GitFile[] } | undefined;
      if (was.dirty && !was.mergeParent && (turn || was.undo || was.activeBranch === was.defaultBranch)) {
        log(`committing the changes here as a change…`);
        const rev0 = revision();
        synced = await changeNow(turn?.title ?? "Edits made in the studio", turn?.prompt ?? "", false);
        // An edit made meanwhile isn't in that change: it stays here, unpushed (not synced on its own, onto main).
        unchangedSince(rev0, "deploying");
        signal?.throwIfAborted();
      }
      const s = o.state()!;
      const repo = `${s.owner}/${s.repo}`;
      const rev = revision();
      if (!synced) {
        log(`syncing ${s.activeBranch} with ${repo}…`);
        synced = await syncNow(`Deploy from ${s.activeBranch}`);
      }
      // What's built must be what was committed: a change made since stops the deploy (it stays, unpushed).
      unchangedSince(rev, "deploying");
      if (s.activeBranch === s.defaultBranch || !merge) return { sha: synced.sha, branch: s.activeBranch, repo, files: synced.files };
      signal?.throwIfAborted(); // stopped: nothing merged
      log(`merging ${s.activeBranch} into ${s.defaultBranch}…`);
      let m: { mergedSha: string; fastForward: boolean; treeChanged: boolean; files?: GitFile[]; filesError?: string };
      try {
        // Exactly what was synced: a push to the branch since then is a conflict, not merged unseen.
        m = await post("/merge", { branch: s.activeBranch, headSha: synced.sha });
      } catch (e) {
        const code = gitCode(e);
        const compare = `${s.url}/compare/${encodeURIComponent(s.defaultBranch)}...${encodeURIComponent(s.activeBranch)}?expand=1`;
        if (code === "merge_conflict") {
          const paths = ((e as GitError).body?.paths as string[] | undefined) ?? [];
          throw Object.assign(new Error(`${s.activeBranch} doesn't merge cleanly into ${s.defaultBranch}${paths.length ? ` (${paths.join(", ")})` : ""}. Nothing was deployed. Resolve it in a pull request: ${compare}`), { code, compare, paths });
        }
        // A stack to land first (one change at a time, through their pull requests): what's left, as the server says.
        if (code === "branch_protected" && typeof (e as GitError).body?.left === "number") {
          throw Object.assign(new Error(`Nothing was deployed: ${(e as Error).message}`), { code: "land_next" });
        }
        if (code === "branch_protected" || (e as GitError).status === 403) {
          throw Object.assign(new Error(`${s.defaultBranch} is protected on GitHub (it needs a pull request or checks). Nothing was deployed. Open a pull request: ${compare}`), { code: "branch_protected", compare });
        }
        throw e;
      }
      if (m.treeChanged) {
        unchangedSince(rev, "deploying");
        // Merged, but its files didn't come back: this workspace isn't what was merged, so it isn't built (or
        // pushed over the default branch). It stays on the branch, which GitHub kept.
        if (!m.files) throw new Error(`Merged ${s.activeBranch} into ${s.defaultBranch}, but couldn't load the result (${m.filesError ?? "no files"}). Nothing was deployed.`);
        log(`${s.defaultBranch} had commits of its own: loading the merged files…`);
        try {
          await o.hydrate(m.files);
        } catch (e) {
          // The files are main's now (only installing failed): the workspace is on main, at the merge.
          if ((e as { filesWritten?: boolean }).filesWritten) await set({ activeBranch: s.defaultBranch, baseSha: m.mergedSha, headSha: m.mergedSha, dirty: revision() !== rev, back: undefined });
          throw e;
        }
      }
      await set({ activeBranch: s.defaultBranch, baseSha: m.mergedSha, headSha: m.mergedSha, dirty: revision() !== rev, back: undefined });
      log(`merged into ${s.defaultBranch} @ ${m.mergedSha.slice(0, 7)}${m.fastForward ? " (fast-forward)" : ""}`);
      // The files built must be the commit's (the plugin checks the upload): what was synced, or the merge's own. If
      // npm install rewrote its lockfile, they aren't: that deploy stops, and the change is pushed with the next one.
      const files = m.treeChanged ? m.files! : synced.files;
      unchangedSince(rev, "deploying");
      return { sha: m.mergedSha, branch: s.defaultBranch, repo, files };
    }),
  };
}
export type GitWorkspace = ReturnType<typeof createGitWorkspace>;
