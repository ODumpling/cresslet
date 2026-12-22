// Source control (server/git.ts) against a fake GitHub (tests/fake_github.ts).
import { createHmac } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../server/main.ts";
import { type Config, loadConfig } from "../server/config.ts";
import { SecretBox } from "../server/secretbox.ts";
import { blobSha } from "../server/git.ts";
import { fakeGithub, type GhUser } from "./fake_github.ts";
import { makeLegacyAnonymous } from "./owner.ts";

async function setup(over: Partial<Config["git"]> = {}, extra: Partial<Config> = {}) {
  const gh = await fakeGithub({ clientId: "app-cid", clientSecret: "app-secret" });
  const dataDir = await mkdtemp(join(tmpdir(), "cresslet-git-test-"));
  const base = loadConfig({ dataDir });
  const srv = await createServer(loadConfig({
    dataDir,
    domain: "test.local",
    publicPort: 80,
    adminToken: "adm",
    github: { clientId: "app-cid", clientSecret: "app-secret", webUrl: gh.base, apiUrl: gh.base },
    git: {
      ...base.git,
      githubApp: { appId: "1", clientId: "app-cid", clientSecret: "app-secret", slug: "cresslet-test" },
      webUrl: gh.base,
      apiUrl: gh.base,
      ...over,
    },
    ...extra,
  }));
  const call = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("host", "test.local");
    if (init.body) headers.set("content-type", "application/json");
    return srv.handler(new Request(`http://test.local${path}`, { ...init, headers }));
  };
  const send = async (method: string, path: string, token?: string, input?: unknown) => {
    const r = await call(path, {
      method,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const account = async (email: string) =>
    (await send("POST", "/v1/accounts", "adm", { email })).body.token as string;
  /** The studio's connect flow, start to finish; returns where the browser lands. */
  const connect = async (token: string, u: GhUser, tamper: { cookie?: string } = {}) => {
    const start = await call("/v1/git/github/connect", {
      method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ returnTo: "/apps/shop" }),
    });
    assert.equal(start.status, 200);
    const url = new URL((await start.json()).url);
    assert.equal(url.origin + url.pathname, `${gh.base}/login/oauth/authorize`);
    const cookie = start.headers.get("set-cookie")!.split(";")[0];
    const cbPath = new URL(url.searchParams.get("redirect_uri")!).pathname;
    const cb = await call(`${cbPath}?code=${gh.approve(u)}&state=${url.searchParams.get("state")}`, {
      headers: { cookie: tamper.cookie ?? cookie },
    });
    assert.equal(cb.status, 302);
    return new URL(cb.headers.get("location")!);
  };
  const deploy = (token: string, app: string, extra: Record<string, unknown> = {}) =>
    send("POST", "/v1/deploys", token, { app, files: [{ path: "index.html", data: "hi" }], ...extra });
  return {
    gh, srv, call, send, account, connect, deploy, dataDir,
    async dispose() {
      await srv.close();
      await gh.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}
type T = Awaited<ReturnType<typeof setup>>;
const withServer = (fn: (t: T) => Promise<void>, over: Partial<Config["git"]> = {}, extra: Partial<Config> = {}) => async () => {
  const t = await setup(over, extra);
  try {
    await fn(t);
  } finally {
    await t.dispose();
  }
};
const hash = (u: URL) => Object.fromEntries(new URLSearchParams(u.hash.slice(1)));

test("connect GitHub: tokens sealed server-side, status without them, disconnect", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  const octo = t.gh.user("octo");
  assert.deepEqual((await t.send("GET", "/v1", undefined)).body.git, { github: true });
  const start = new URL((await t.send("POST", "/v1/git/github/connect", tok, {})).body.url);
  assert.equal(start.searchParams.get("redirect_uri"), "http://test.local/v1/git/github/callback");
  assert.equal(start.searchParams.get("scope"), null); // a GitHub App's permissions are its own
  const before = await t.send("GET", "/v1/me/git", tok);
  assert.deepEqual(before.body, {
    provider: "github", available: true, kind: "app", connected: false, login: null, status: null,
    installUrl: `${t.gh.base}/apps/cresslet-test/installations/new`, installation: "unknown",
  });
  const back = await t.connect(tok, octo);
  assert.equal(back.origin + back.pathname, "http://test.local/apps/shop");
  assert.deepEqual(hash(back), { cresslet_git: "connected" });
  const me = await t.send("GET", "/v1/me/git", tok);
  assert.equal(me.body.connected, true);
  assert.equal(me.body.login, "octo");
  assert.equal(me.body.status, "active");
  assert.doesNotMatch(JSON.stringify(me.body), /gh[ur]_/);

  // At rest: sealed, not the token.
  const raw = await t.srv.store.db.all<{ access_token: Uint8Array }>("SELECT access_token FROM git_connections");
  assert.equal(raw.length, 1);
  assert.doesNotMatch(Buffer.from(raw[0].access_token).toString(), /ghu_/);

  assert.equal((await t.send("GET", "/v1/git/github/repos", tok)).status, 200);
  assert.equal((await t.send("DELETE", "/v1/me/git/github", tok)).status, 200);
  assert.equal((await t.send("GET", "/v1/me/git", tok)).body.connected, false);
  assert.equal((await t.send("GET", "/v1/git/github/repos", tok)).body.error, "git_not_connected");
}));

test("connect GitHub: state must come back to the browser and account that started it", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  const back = await t.connect(tok, t.gh.user("octo"), { cookie: "cresslet_git_state=gs_someone_else" });
  assert.match(hash(back).cresslet_git_error, /expired/);
  assert.equal((await t.send("GET", "/v1/me/git", tok)).body.connected, false);
  // A forged state with a matching cookie isn't one this server issued.
  const cb = await t.call("/v1/git/github/callback?code=x&state=gs_forged", { headers: { cookie: "cresslet_git_state=gs_forged" } });
  assert.match(hash(new URL(cb.headers.get("location")!)).cresslet_git_error, /expired/);
  // Starting needs the account's full-access token.
  assert.equal((await t.send("POST", "/v1/git/github/connect", undefined, {})).status, 401);
}));

test("over HTTPS the state cookie is __Host- (a subdomain can't plant one)", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  const start = await t.call("/v1/git/github/connect", { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: "{}" });
  const cookie = start.headers.get("set-cookie")!;
  assert.match(cookie, /^__Host-cresslet_git_state=gs_/);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /Secure/);
  assert.doesNotMatch(cookie, /Domain=/i);
  // A plain-named cookie (what a sibling subdomain could set) doesn't count.
  const state = new URL((await start.json()).url).searchParams.get("state");
  const cb = await t.call(`/v1/git/github/callback?code=${t.gh.approve(t.gh.user("octo"))}&state=${state}`, { headers: { cookie: `cresslet_git_state=${state}` } });
  assert.match(hash(new URL(cb.headers.get("location")!)).cresslet_git_error, /expired/);
  assert.equal((await t.send("GET", "/v1/me/git", tok)).body.connected, false);
}, {}, { scheme: "https" }));

test("tokens refresh before they expire (once, however many calls); a revoked refresh asks to reconnect", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  t.gh.setExpiresIn(60); // under the 5-minute margin: the next call refreshes first
  await t.connect(tok, t.gh.user("octo"));
  t.gh.setExpiresIn(8 * 3600);
  const all = await Promise.all([1, 2, 3].map(() => t.send("GET", "/v1/git/github/repos", tok)));
  assert.deepEqual(all.map((r) => r.status), [200, 200, 200]);
  assert.equal(t.gh.stats.refreshes, 1);
  assert.equal((await t.send("GET", "/v1/git/github/repos", tok)).status, 200);
  assert.equal(t.gh.stats.refreshes, 1); // good for 8h now

  // Revoked on GitHub: the access token fails → the connection is marked expired (no retry loop).
  t.gh.revokeAll();
  const r = await t.send("GET", "/v1/git/github/repos", tok);
  assert.equal(r.status, 401);
  assert.equal(r.body.error, "git_reauth_required");
  assert.equal((await t.send("GET", "/v1/me/git", tok)).body.status, "expired");
  assert.equal((await t.send("GET", "/v1/git/github/repos", tok)).body.error, "git_reauth_required");
  // The Cresslet token itself is fine.
  assert.equal((await t.send("GET", "/v1/me", tok)).status, 200);

  // Reconnecting makes it active again; then a bad refresh token also lands on git_reauth_required.
  t.gh.setExpiresIn(60);
  await t.connect(tok, t.gh.user("octo"));
  // (Its installation check refreshes the short-lived token: one more refresh.)
  assert.equal((await t.send("GET", "/v1/me/git", tok)).body.status, "active");
  assert.equal(t.gh.stats.refreshes, 2);
  t.gh.revokeAll();
  const r2 = await t.send("GET", "/v1/git/github/repos", tok);
  assert.equal(r2.body.error, "git_reauth_required");
  assert.equal(t.gh.stats.refreshes, 3);
  assert.equal((await t.send("GET", "/v1/me/git", tok)).body.status, "expired"); // kept (on Postgres too)
  assert.equal((await t.send("GET", "/v1/git/github/repos", tok)).body.error, "git_reauth_required");
  assert.equal(t.gh.stats.refreshes, 3); // not tried again
}));

test("sealed tokens are bound to their account: swapped between rows they don't decrypt", async () => {
  const box = new SecretBox([Buffer.alloc(32, 7)]);
  const sealed = box.seal("acct:acct_a", "git:github:access", "ghu_secret");
  assert.equal(box.open("acct:acct_a", "git:github:access", sealed).value, "ghu_secret");
  assert.throws(() => box.open("acct:acct_b", "git:github:access", sealed));
  assert.throws(() => box.open("acct:acct_a", "git:github:refresh", sealed));

  const t = await setup();
  try {
    const a = await t.account("a@b.co"), b = await t.account("b@b.co");
    await t.connect(a, t.gh.user("aa"));
    await t.connect(b, t.gh.user("bb"));
    const db = t.srv.store.db;
    const rows = await db.all<{ account_id: string; access_token: Uint8Array }>("SELECT account_id, access_token FROM git_connections ORDER BY login");
    await db.run("UPDATE git_connections SET access_token = ? WHERE account_id = ?", rows[1].access_token, rows[0].account_id);
    await assert.rejects(t.srv.store.getGitConnection(rows[0].account_id, "github"), /cannot decrypt/);
  } finally {
    await t.dispose();
  }
});

test("link a repository and push: secrets stripped, commits authored as the user", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  const octo = t.gh.user("octo");
  assert.equal((await t.deploy(tok, "shop")).status, 201);
  // Not connected yet.
  assert.equal((await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop" })).body.error, "git_not_connected");
  await t.connect(tok, octo);
  // The GitHub App not installed on the account (or only on some repositories): said how to fix it.
  assert.equal((await t.send("GET", "/v1/me/git", tok)).body.installation, "all");
  t.gh.uninstall("octo");
  assert.equal((await t.send("GET", "/v1/me/git", tok)).body.installation, "none");
  const refused = await t.send("POST", "/v1/git/github/repos", tok, { name: "shop" });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, "git_app_not_installed");
  t.gh.uninstall("octo", false);
  const created = await t.send("POST", "/v1/git/github/repos", tok, { name: "shop" });
  assert.equal(created.status, 201);
  assert.equal(created.body.repo.fullName, "octo/shop");
  assert.equal(created.body.repo.private, true);
  assert.equal((await t.send("POST", "/v1/git/github/repos", tok, { name: "shop" })).body.error, "repo_exists");

  const files = [
    { path: "src/app.ts", data: "export const x = 1;\n" },
    { path: "index.html", data: "<h1>hi</h1>" },
    { path: ".env", data: "VITE_TITLE=Shop\nSTRIPE_KEY=sk_live_123\n" },
    { path: ".env.local", data: "DB=secret" },
    { path: ".dev.vars", data: "TOKEN=x" },
    { path: ".envrc", data: "export A=1" },
    { path: "node_modules/x/index.js", data: "x" },
    { path: "img.png", data: Buffer.from([0, 255, 1]).toString("base64"), encoding: "base64" },
  ];
  const linked = await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop", initialSync: "push", files });
  assert.equal(linked.status, 201, JSON.stringify(linked.body));
  assert.equal(linked.body.repo.fullName, "octo/shop");
  assert.equal(linked.body.repo.defaultBranch, "main");
  const remote = t.gh.files("octo/shop");
  assert.deepEqual(Object.keys(remote).sort(), [".env", "img.png", "index.html", "src/app.ts"]); // README.md: not in the workspace
  assert.equal(remote[".env"], "VITE_TITLE=Shop\n");
  const c = t.gh.commit(linked.body.sha);
  assert.deepEqual(c.author, { name: "octo", email: "octo@users.example" });
  assert.equal(c.by, "octo");

  const app = await t.send("GET", "/v1/apps/shop", tok);
  assert.equal(app.body.repo.fullName, "octo/shop");
  assert.equal(app.body.repo.lastSyncedSha, linked.body.sha);

  // Pull it back: the same (sanitized) files.
  const tree = await t.send("GET", "/v1/apps/shop/git/tree", tok);
  assert.equal(tree.body.sha, linked.body.sha);
  assert.deepEqual(tree.body.files.map((f: { path: string }) => f.path), [".env", "img.png", "index.html", "src/app.ts"]);
  assert.equal(tree.body.files.find((f: { path: string }) => f.path === "img.png").encoding, "base64");

  // A repository the user can't push to.
  t.gh.addRepo("someone", "theirs", []);
  assert.equal((await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "someone", repo: "theirs" })).status, 404);
  // A token limited to the app can't choose which repository it reaches.
  const scoped = (await t.send("POST", "/v1/me/tokens", tok, { name: "shop only", apps: ["shop"] })).body.token;
  assert.equal((await t.send("POST", "/v1/apps/shop/git/connect", scoped, { owner: "octo", repo: "shop" })).status, 403);
  // Apps without an owner (anonymous, from before every app needed one) can't link.
  const anon = await t.send("POST", "/v1/deploys", tok, { files: [{ path: "index.html", data: "x" }] });
  await makeLegacyAnonymous(t.srv.store, anon.body.app.id);
  assert.equal((await t.send("POST", `/v1/apps/${anon.body.app.name}/git/connect`, tok, { owner: "octo", repo: "shop" })).status, 403);
}));

test("link an app that's already deployed: its live deploy's source is pushed, from the server", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  await t.connect(tok, t.gh.user("octo"));
  // Deployed before it had a repository (the CLI, another studio): built files plus the source uploaded with them.
  const sources = [
    { path: "src/main.ts", data: "console.log(1);\n" },
    { path: "index.html", data: "<h1>shop</h1>" },
    { path: ".env", data: "VITE_TITLE=Shop\nSTRIPE_KEY=sk_live_123\n" },
    { path: ".env.local", data: "DB=secret" },
    { path: "logo.png", data: Buffer.from([0, 255, 1]).toString("base64"), encoding: "base64" },
  ];
  assert.equal((await t.deploy(tok, "shop", { sources })).status, 201);
  assert.equal((await t.send("POST", "/v1/git/github/repos", tok, { name: "shop" })).status, 201);
  const linked = await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop", initialSync: "deploy" });
  assert.equal(linked.status, 201, JSON.stringify(linked.body));
  assert.equal(linked.body.files, undefined);
  const remote = t.gh.files("octo/shop");
  assert.deepEqual(Object.keys(remote).sort(), [".env", "index.html", "logo.png", "src/main.ts"]);
  assert.equal(remote[".env"], "VITE_TITLE=Shop\n"); // secrets never stored with the deploy, nor pushed
  assert.equal(remote["src/main.ts"], "console.log(1);\n");
  assert.equal(t.gh.commit(linked.body.sha).by, "octo");
  assert.equal((await t.send("GET", "/v1/apps/shop", tok)).body.repo.lastSyncedSha, linked.body.sha);
  // The studio then loads it like any linked app.
  const tree = await t.send("GET", "/v1/apps/shop/git/tree", tok);
  assert.deepEqual(tree.body.files.map((f: { path: string }) => f.path), [".env", "index.html", "logo.png", "src/main.ts"]);

  // Deployed without its source: nothing to push, nothing linked (and the studio is told).
  assert.equal((await t.deploy(tok, "bare")).status, 201);
  t.gh.addRepo("octo", "bare", ["octo"]);
  const bare = await t.send("POST", "/v1/apps/bare/git/connect", tok, { owner: "octo", repo: "bare", initialSync: "deploy" });
  assert.equal(bare.status, 409);
  assert.equal(bare.body.error, "no_source");
  assert.equal((await t.send("GET", "/v1/apps/bare", tok)).body.deploys[0].hasSource, false);
  assert.equal((await t.send("GET", "/v1/apps/shop", tok)).body.deploys[0].hasSource, true);
  assert.equal((await t.send("GET", "/v1/apps/bare", tok)).body.repo, null);
  assert.deepEqual(Object.keys(t.gh.files("octo/bare")), ["README.md"]);
  assert.equal((await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop", initialSync: "sideways" })).status, 400);
}));

test("sync: one commit for the workspace, refused when the branch moved; repo-only files kept", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  await t.deploy(tok, "shop");
  await t.connect(tok, t.gh.user("octo"));
  t.gh.addRepo("octo", "shop", ["octo"]);
  t.gh.write(t.gh.repo("octo/shop"), "main", {
    "app/index.html": "v1", "app/.env": "VITE_A=1\nSECRET=s\n", "app/.env.local": "KEY=k", "other/x.txt": "x",
  });
  const linked = await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop", subdir: "app", initialSync: "pull" });
  assert.equal(linked.status, 201);
  assert.deepEqual(linked.body.files.map((f: { path: string; data: string }) => [f.path, f.data]), [[".env", "VITE_A=1\n"], ["index.html", "v1"]]);
  const base = linked.body.sha;

  // Same files back: nothing to commit (the .env's secret line stays on GitHub).
  const same = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "main", baseSha: base, files: linked.body.files });
  assert.deepEqual(same.body, { branch: "main", sha: base, changed: false });

  const sync = await t.send("POST", "/v1/apps/shop/git/sync", tok, {
    branch: "main", baseSha: base, message: "Add about", files: [...linked.body.files, { path: "about.html", data: "about" }],
  });
  assert.equal(sync.status, 200, JSON.stringify(sync.body));
  assert.equal(sync.body.changed, true);
  const remote = t.gh.files("octo/shop");
  assert.equal(remote["app/about.html"], "about");
  assert.equal(remote["app/.env"], "VITE_A=1\nSECRET=s\n"); // untouched
  assert.equal(remote["app/.env.local"], "KEY=k"); // never sent, never deleted
  assert.equal(remote["other/x.txt"], "x"); // outside subdir
  assert.equal(t.gh.commit(sync.body.sha).message, "Add about");

  // Its public entry edited: the repository's copy keeps the secret line the studio never saw.
  const env = await t.send("POST", "/v1/apps/shop/git/sync", tok, {
    branch: "main", baseSha: sync.body.sha, files: [{ path: ".env", data: "VITE_A=2\n" }, { path: "index.html", data: "v1" }, { path: "about.html", data: "about" }],
  });
  assert.equal(env.status, 200, JSON.stringify(env.body));
  assert.equal(t.gh.files("octo/shop")["app/.env"], "VITE_A=2\nSECRET=s\n");

  // Deleting a file the workspace had.
  const del = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "main", baseSha: env.body.sha, files: [{ path: "index.html", data: "v1" }] });
  assert.equal(del.body.changed, true);
  assert.deepEqual(Object.keys(t.gh.files("octo/shop")).sort(), ["README.md", "app/.env.local", "app/index.html", "other/x.txt"]);

  // Someone pushed meanwhile: 409 with their head, nothing written.
  const theirs = t.gh.write(t.gh.repo("octo/shop"), "main", { "app/index.html": "v2" });
  const stale = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "main", baseSha: del.body.sha, files: [{ path: "index.html", data: "mine" }] });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, "conflict");
  assert.equal(stale.body.headSha, theirs);
  assert.equal(t.gh.files("octo/shop")["app/index.html"], "v2");
  assert.equal((await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "nope", baseSha: theirs, files: [] })).body.error, "branch_not_found");
  assert.equal((await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "main", baseSha: "abc", files: [] })).status, 400);
}));

test("branches and merges: fast-forward, three-way (main moved), conflict, protected", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  await t.deploy(tok, "shop");
  await t.connect(tok, t.gh.user("octo"));
  t.gh.addRepo("octo", "shop", ["octo"]);
  const linked = await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop", initialSync: "pull" });
  const main0 = linked.body.sha;

  const br = await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/about" });
  assert.equal(br.status, 201);
  assert.deepEqual(br.body.branch, { name: "feat/about", sha: main0 });
  assert.equal((await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/about" })).body.error, "branch_exists");
  assert.equal((await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "bad..name" })).status, 400);
  const status = await t.send("GET", "/v1/apps/shop/git/status", tok);
  assert.equal(status.body.mainSha, main0);
  assert.deepEqual(status.body.branches.map((b: { name: string }) => b.name).sort(), ["feat/about", "main"]);

  // Fast-forward: main didn't move.
  const s1 = await t.send("POST", "/v1/apps/shop/git/sync", tok, {
    branch: "feat/about", baseSha: main0, files: [...linked.body.files, { path: "about.html", data: "a" }],
  });
  const ff = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: "feat/about" });
  assert.equal(ff.status, 200, JSON.stringify(ff.body));
  assert.deepEqual(ff.body, { mergedSha: s1.body.sha, fastForward: true, treeChanged: false, branch: "main", deletedBranch: true });
  assert.equal(t.gh.repo("octo/shop").refs.get("main"), s1.body.sha);
  assert.equal(t.gh.repo("octo/shop").refs.has("feat/about"), false);
  assert.equal((await t.send("GET", "/v1/apps/shop", tok)).body.repo.lastSyncedSha, s1.body.sha);

  // Three-way: main got a commit on GitHub; the merge has both, and its files come back.
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/contact" });
  const s2 = await t.send("POST", "/v1/apps/shop/git/sync", tok, {
    branch: "feat/contact", baseSha: s1.body.sha,
    files: [...linked.body.files, { path: "about.html", data: "a" }, { path: "contact.html", data: "c" }],
  });
  assert.equal(s2.status, 200);
  t.gh.write(t.gh.repo("octo/shop"), "main", { "NOTES.md": "upstream" });
  const m = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: "feat/contact" });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.equal(m.body.fastForward, false);
  assert.equal(m.body.treeChanged, true);
  assert.deepEqual(m.body.files.map((f: { path: string }) => f.path), ["NOTES.md", "README.md", "about.html", "contact.html"]);
  assert.deepEqual(t.gh.commit(m.body.mergedSha).parents.length, 2);

  // Conflict: both sides changed about.html.
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/x" });
  await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "feat/x", baseSha: m.body.mergedSha, files: m.body.files.map((f: { path: string }) => f.path === "about.html" ? { ...f, data: "mine" } : f) });
  t.gh.write(t.gh.repo("octo/shop"), "main", { "about.html": "theirs" });
  const mainBefore = t.gh.repo("octo/shop").refs.get("main");
  const cf = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: "feat/x" });
  assert.equal(cf.status, 409);
  assert.equal(cf.body.error, "merge_conflict");
  assert.deepEqual(cf.body.paths, ["about.html"]);
  assert.equal(t.gh.repo("octo/shop").refs.get("main"), mainBefore);
  assert.equal(t.gh.repo("octo/shop").refs.has("feat/x"), true); // kept, to fix

  // Protected main: fast-forward and merge commits both refused.
  t.gh.repo("octo/shop").protected.add("main");
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/y" });
  const files = (await t.send("GET", "/v1/apps/shop/git/tree", tok)).body;
  await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "feat/y", baseSha: files.sha, files: [...files.files, { path: "y", data: "y" }] });
  const pr = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: "feat/y" });
  assert.equal(pr.status, 422);
  assert.equal(pr.body.error, "branch_protected");
  await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "feat/x", baseSha: t.gh.repo("octo/shop").refs.get("feat/x"), files: [{ path: "z", data: "z" }] });
  assert.equal((await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: "feat/x" })).body.error, "branch_protected");
  // A ruleset says it differently.
  t.gh.repo("octo/shop").protected.clear();
  t.gh.repo("octo/shop").rulesets = true;
  assert.equal((await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: "feat/y" })).body.error, "branch_protected");
}));

test("a linked repository is followed by its id: renamed, it's still the one; a new one under the old name is never touched", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  await t.deploy(tok, "shop");
  await t.connect(tok, t.gh.user("octo"));
  t.gh.addRepo("octo", "shop", ["octo"]);
  const linked = await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop", initialSync: "pull" });
  t.gh.rename("octo/shop", "store");
  t.gh.addRepo("octo", "shop", ["octo"]);
  const sync = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "main", baseSha: linked.body.sha, files: [{ path: "a", data: "1" }] });
  assert.equal(sync.status, 200, JSON.stringify(sync.body));
  assert.equal(t.gh.files("octo/store").a, "1");
  assert.equal(t.gh.files("octo/shop").a, undefined);
  assert.equal((await t.send("GET", "/v1/apps/shop", tok)).body.repo.fullName, "octo/store");
  // Opening it in the studio (the tree, no ref) names it as it is now, so its deploys record (and tag) that.
  const opened = await t.send("GET", "/v1/apps/shop/git/tree", tok);
  assert.equal(opened.body.ref, "main");
  assert.equal(opened.body.repo.fullName, "octo/store");
}));

test("a merge that worked is reported even if its files can't be loaded; the branch stays", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  await t.deploy(tok, "shop");
  await t.connect(tok, t.gh.user("octo"));
  t.gh.addRepo("octo", "shop", ["octo"]);
  const linked = await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop", initialSync: "pull" });
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/a" });
  await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "feat/a", baseSha: linked.body.sha, files: [...linked.body.files, { path: "a", data: "1" }] });
  // main gets more files than a deploy may hold: the merged tree is too big to load.
  t.gh.write(t.gh.repo("octo/shop"), "main", Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, "x"])));
  const m = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: "feat/a" });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.equal(m.body.treeChanged, true);
  assert.match(m.body.filesError, /more than 20 files/);
  assert.equal(m.body.deletedBranch, false);
  assert.equal(t.gh.repo("octo/shop").refs.has("feat/a"), true);
  assert.equal(t.gh.repo("octo/shop").refs.get("main"), m.body.mergedSha);
}, {}, { limits: { ...loadConfig().limits, deployFiles: 20 } }));

test("refresh and expiry only touch the tokens they were for; a stale 401's expiry doesn't outlive the refresh", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  await t.connect(tok, t.gh.user("octo"));
  const store = t.srv.store;
  const me = (await t.send("GET", "/v1/me", tok)).body.account.id;
  const old = (await store.getGitConnection(me, "github"))!;
  // Another server's 401 with the old token lands first; then its refresh's new tokens: active again.
  await store.expireGitConnection(me, "github", old.gen);
  assert.equal((await store.getGitConnection(me, "github"))!.status, "expired");
  assert.equal(await store.refreshGitConnection(me, "github", old.gen, { access_token: "ghu_new", refresh_token: "ghr_new", expires_at: null, scopes: null }), true);
  const now = (await store.getGitConnection(me, "github"))!;
  assert.deepEqual([now.status, now.access_token], ["active", "ghu_new"]);
  // Old tokens' refresh and expiry don't apply to newer ones, nor to a reconnect.
  assert.equal(await store.refreshGitConnection(me, "github", old.gen, { access_token: "ghu_x", refresh_token: null, expires_at: null, scopes: null }), false);
  await store.expireGitConnection(me, "github", old.gen);
  assert.equal((await store.getGitConnection(me, "github"))!.status, "active");
  await store.deleteGitConnection(me, "github");
  assert.equal(await store.refreshGitConnection(me, "github", now.gen, { access_token: "ghu_y", refresh_token: null, expires_at: null, scopes: null }), false);
  assert.equal(await store.getGitConnection(me, "github"), undefined); // a disconnect isn't undone
}));

test("a refresh GitHub refuses for the server's own reasons (wrong client secret) doesn't make the user reconnect", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  t.gh.setExpiresIn(60);
  await t.connect(tok, t.gh.user("octo"));
  t.gh.breakClientSecret(true);
  const r = await t.send("GET", "/v1/git/github/repos", tok);
  assert.equal(r.status, 502);
  assert.equal((await t.send("GET", "/v1/me/git", tok)).body.status, "active");
  t.gh.breakClientSecret(false);
  assert.equal((await t.send("GET", "/v1/git/github/repos", tok)).status, 200);
}));

test("an app's address can be reserved with nothing deployed, then linked; a merge refuses a branch that moved past what was synced", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  const r = await t.send("POST", "/v1/apps", tok, { name: "fresh" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.app.currentDeployId, null);
  assert.equal((await t.send("POST", "/v1/apps", tok, { name: "fresh" })).status, 409);
  assert.equal((await t.send("POST", "/v1/apps", tok, { name: "Bad Name" })).status, 400);
  assert.equal((await t.send("POST", "/v1/apps", undefined, { name: "anon" })).status, 401);
  await t.connect(tok, t.gh.user("octo"));
  t.gh.addRepo("octo", "fresh", ["octo"]);
  const linked = await t.send("POST", "/v1/apps/fresh/git/connect", tok, { owner: "octo", repo: "fresh", initialSync: "push", files: [{ path: "index.html", data: "x" }] });
  assert.equal(linked.status, 201);
  await t.send("POST", "/v1/apps/fresh/git/branches", tok, { name: "feat/a" });
  const s1 = await t.send("POST", "/v1/apps/fresh/git/sync", tok, { branch: "feat/a", baseSha: linked.body.sha, files: [{ path: "index.html", data: "y" }] });
  t.gh.write(t.gh.repo("octo/fresh"), "feat/a", { "late.txt": "pushed meanwhile" });
  const m = await t.send("POST", "/v1/apps/fresh/git/merge", tok, { branch: "feat/a", headSha: s1.body.sha });
  assert.equal(m.status, 409);
  assert.equal(m.body.error, "conflict");
  assert.equal(t.gh.repo("octo/fresh").refs.get("main"), linked.body.sha); // nothing merged
}));

test("collaborators act with their own GitHub token, never the owner's", withServer(async (t) => {
  const owner = await t.account("own@b.co");
  await t.deploy(owner, "shop");
  await t.connect(owner, t.gh.user("owner"));
  t.gh.addRepo("owner", "shop", ["owner", "collab"]);
  const linked = await t.send("POST", "/v1/apps/shop/git/connect", owner, { owner: "owner", repo: "shop", initialSync: "pull" });
  assert.equal(linked.status, 201);

  const collab = await t.account("c@b.co");
  const inv = await t.send("POST", "/v1/apps/shop/collaborators", owner, { email: "c@b.co", role: "admin" });
  assert.equal((await t.send("POST", `/v1/me/invites/${inv.body.invite.id}/accept`, collab)).status, 200);
  const viewer = await t.account("v@b.co");
  const vinv = await t.send("POST", "/v1/apps/shop/collaborators", owner, { email: "v@b.co", role: "viewer" });
  await t.send("POST", `/v1/me/invites/${vinv.body.invite.id}/accept`, viewer);

  // Not connected: refused, and the owner's token wasn't used.
  const calls = t.gh.stats.calls.length;
  const r = await t.send("POST", "/v1/apps/shop/git/sync", collab, { branch: "main", baseSha: linked.body.sha, files: [{ path: "a", data: "1" }] });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, "git_not_connected");
  assert.equal(t.gh.stats.calls.length, calls);

  await t.connect(collab, t.gh.user("collab"));
  const ok = await t.send("POST", "/v1/apps/shop/git/sync", collab, { branch: "main", baseSha: linked.body.sha, files: [{ path: "a", data: "1" }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(t.gh.commit(ok.body.sha).by, "collab");
  assert.equal(t.gh.commit(ok.body.sha).author?.name, "collab");
  assert.ok(t.gh.stats.calls.slice(calls).every((c) => c.login === "collab"));

  // A viewer can read the repository (as themselves) but not write; only admins link and unlink.
  await t.connect(viewer, t.gh.user("viewer"));
  t.gh.repo("owner/shop").push.add("viewer");
  assert.equal((await t.send("GET", "/v1/apps/shop/git/status", viewer)).status, 200);
  assert.equal((await t.send("POST", "/v1/apps/shop/git/branches", viewer, { name: "v" })).status, 403);
  assert.equal((await t.send("DELETE", "/v1/apps/shop/git", viewer)).status, 403);
  assert.equal((await t.send("DELETE", "/v1/apps/shop/git", collab)).status, 200);
  assert.equal((await t.send("GET", "/v1/apps/shop/git/status", owner)).body.error, "git_not_linked");
}));

test("deploys record the commit they were built from", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  const sha = blobSha(new TextEncoder().encode("x"));
  const d = await t.deploy(tok, "shop", { git: { sha, branch: "main", repo: "octo/shop" } });
  assert.equal(d.status, 201);
  await t.deploy(tok, "shop");
  const app = await t.send("GET", "/v1/apps/shop", tok);
  assert.deepEqual(app.body.deploys.map((x: { git: unknown }) => x.git), [null, { sha, branch: "main", repo: "octo/shop", tag: null, url: `${t.gh.base}/octo/shop/commit/${sha}` }]);
  assert.equal(app.body.repo, null);
  for (const git of [{ sha: "nope" }, { sha, branch: "a b" }, { sha, repo: "no-slash" }, "x"]) {
    assert.equal((await t.deploy(tok, "shop", { git })).status, 400, JSON.stringify(git));
  }
}));

test("OAuth App fallback: asks the login app for the repo scope, under its callback URL", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  const start = await t.send("POST", "/v1/git/github/connect", tok, {});
  const url = new URL(start.body.url);
  assert.equal(url.searchParams.get("client_id"), "app-cid");
  assert.equal(url.searchParams.get("scope"), "repo read:user user:email");
  assert.equal(url.searchParams.get("redirect_uri"), "http://test.local/v1/auth/github/callback");
  assert.equal((await t.send("GET", "/v1/me/git", tok)).body.kind, "oauth");
  // The login callback hands it to source control.
  assert.deepEqual(hash(await t.connect(tok, t.gh.user("octo"))), { cresslet_git: "connected" });
  assert.equal((await t.send("GET", "/v1/me/git", tok)).body.login, "octo");
}, { githubApp: null, oauthFallback: true }));

test("source control off: says so", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  assert.deepEqual((await t.send("GET", "/v1", undefined)).body.git, { github: false });
  assert.equal((await t.send("GET", "/v1/me/git", tok)).body.available, false);
  assert.equal((await t.send("POST", "/v1/git/github/connect", tok, {})).body.error, "git_unavailable");
}, { githubApp: null }));

test("migration 4 re-runs cleanly, and an older server's deploy rows (no git columns) still work", withServer(async (t) => {
  const { migrate } = await import("../server/migrations.ts");
  const db = t.srv.store.db;
  const tok = await t.account("octo@b.co");
  await t.deploy(tok, "shop");
  await db.run("DELETE FROM schema_migrations WHERE version = 4");
  assert.deepEqual((await migrate(db)).applied, [4]);
  const app = (await t.srv.store.appByName("shop"))!;
  // What a release before this one inserts.
  await db.run("INSERT INTO deploys (id, app_id, created_at, bytes, file_count, has_server, source) VALUES (?, ?, ?, 1, 1, 0, 'cli')", "dep_old", app.id, Date.now() + 1000);
  const r = await t.send("GET", "/v1/apps/shop", tok);
  assert.equal(r.body.deploys[0].id, "dep_old");
  assert.equal(r.body.deploys[0].git, null);
}));

// ---- pull requests, webhooks, conflicts (#104)

async function linkedShop(t: T) {
  const tok = await t.account("octo@b.co");
  const deployKey = (await t.deploy(tok, "shop")).body.deployKey as string;
  await t.connect(tok, t.gh.user("octo"));
  t.gh.addRepo("octo", "shop", ["octo"]);
  const linked = await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop", initialSync: "pull" });
  return { tok, deployKey, linked: linked.body as { sha: string; files: { path: string; data: string }[] } };
}

test("a deploy from the linked repository's default branch tags its commit with the next version (as the user)", withServer(async (t) => {
  const { tok, deployKey, linked } = await linkedShop(t);
  const repo = t.gh.repo("octo/shop");
  const git = (sha: string, branch = "main", name = "octo/shop") => ({ git: { sha, branch, repo: name } });
  const d1 = await t.deploy(tok, "shop", git(linked.sha));
  assert.equal(d1.status, 201);
  assert.equal(d1.body.deploy.tag, "v1");
  assert.equal(repo.tags.get("v1"), linked.sha);
  // The same commit again keeps its version.
  assert.equal((await t.deploy(tok, "shop", git(linked.sha))).body.deploy.tag, "v1");
  assert.equal(repo.tags.size, 1);
  // One more than the highest v<n> tag; other tags (semver, names) don't count.
  const next = t.gh.write(repo, "main", { "a.txt": "2" });
  repo.tags.set("v7", linked.sha).set("v1.2.3", linked.sha).set("v99-rc", linked.sha).set("release", linked.sha);
  const d2 = await t.deploy(tok, "shop", git(next));
  assert.equal(d2.body.deploy.tag, "v8");
  // Past what a float holds exactly: still one more, and read back (the same commit again keeps it).
  const big = new Map(repo.tags);
  repo.tags.set("v999999999999999999", linked.sha);
  const huge = t.gh.write(repo, "main", { "h.txt": "1" });
  assert.equal((await t.deploy(tok, "shop", git(huge))).body.deploy.tag, "v1000000000000000000");
  assert.equal((await t.deploy(tok, "shop", git(huge))).body.deploy.tag, "v1000000000000000000");
  repo.tags.clear();
  for (const [k, v] of big) repo.tags.set(k, v);
  assert.equal(repo.tags.get("v8"), next);
  // Not the default branch, another repository, no commit: nothing tagged.
  const branch = t.gh.write(repo, "main", { "b.txt": "3" });
  for (const extra of [git(branch, "feat/x"), git(branch, "main", "octo/other"), {}]) {
    const d = await t.deploy(tok, "shop", extra);
    assert.equal(d.status, 201);
    assert.equal(d.body.deploy.tag, undefined, JSON.stringify(extra));
  }
  assert.equal(repo.tags.size, 6);
  // A deploy key (no person, no GitHub of its own), and a collaborator who never connected GitHub: deployed, not
  // tagged, nothing said, GitHub not called.
  const collab = await t.account("collab@b.co");
  const inv = await t.send("POST", "/v1/apps/shop/collaborators", tok, { email: "collab@b.co", role: "admin" });
  assert.equal((await t.send("POST", `/v1/me/invites/${inv.body.invite.id}/accept`, collab)).status, 200);
  const calls = t.gh.stats.calls.length;
  for (const who of [deployKey, collab]) {
    const d = await t.deploy(who, "shop", git(branch));
    assert.equal(d.status, 201);
    assert.equal(d.body.deploy.tag, undefined);
    assert.equal(d.body.deploy.warning, undefined);
  }
  assert.equal(t.gh.stats.calls.length, calls);
  // A tag taken between the listing and the create (GitHub: 422 already exists): the next number.
  const listed = new Map(repo.tags);
  repo.tags.set("v9", linked.sha);
  const hidden = t.gh.hideTagsOnce(listed);
  assert.equal((await t.deploy(tok, "shop", git(branch))).body.deploy.tag, "v10");
  assert.ok(hidden());
  repo.tags.delete("v10");
  repo.tags.delete("v9");
  // A commit that isn't on the default branch, said to be: not a version.
  repo.refs.set("feat/y", branch);
  const off = t.gh.write(repo, "feat/y", { "c.txt": "4" });
  const offMain = await t.deploy(tok, "shop", git(off));
  assert.equal(offMain.status, 201);
  assert.equal(offMain.body.deploy.tag, undefined);
  assert.match(offMain.body.deploy.warning, /^commit not tagged: .* isn't on main/);
  // Another deploy takes the next number meanwhile (GitHub: 409): the one after it.
  repo.raceTag = linked.sha;
  assert.equal((await t.deploy(tok, "shop", git(branch))).body.deploy.tag, "v10");
  assert.equal(repo.tags.get("v9"), linked.sha);
  assert.equal(repo.tags.get("v10"), branch);
  // GitHub refusing the tag (a ruleset) doesn't stop the deploy: it says so.
  repo.lockTags = true;
  const locked = await t.deploy(tok, "shop", git(t.gh.write(repo, "main", { "d.txt": "5" })));
  assert.equal(locked.status, 201);
  assert.equal(locked.body.deploy.tag, undefined);
  assert.match(locked.body.deploy.warning, /^commit not tagged: /);
  // The app's deploys say which version each was.
  const app = await t.send("GET", "/v1/apps/shop", tok);
  assert.deepEqual(app.body.deploys.slice(0, 5).map((x: { git: { tag: string | null } | null }) => x.git?.tag ?? null), [null, "v10", null, "v10", null]);
}));

test("pull requests: opened once from a branch as the user, with its review and checks", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/a" });
  const s = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "feat/a", baseSha: linked.sha, files: [...linked.files, { path: "a", data: "1" }] });
  assert.deepEqual((await t.send("GET", "/v1/apps/shop/git/pulls?branch=feat/a", tok)).body, { pull: null });
  const opened = await t.send("POST", "/v1/apps/shop/git/pulls", tok, { branch: "feat/a" });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  assert.equal(opened.body.pull.number, 1);
  assert.equal(opened.body.pull.review, "pending");
  assert.equal(opened.body.pull.checks, "none");
  assert.equal(t.gh.repo("octo/shop").pulls[0].base, "main");
  // Asked again: the same one.
  assert.equal((await t.send("POST", "/v1/apps/shop/git/pulls", tok, { branch: "feat/a" })).status, 200);
  assert.equal(t.gh.repo("octo/shop").pulls.length, 1);
  t.gh.repo("octo/shop").pulls[0].reviews.push({ user: { login: "rev" }, state: "APPROVED" });
  t.gh.check(s.body.sha, "in_progress", null);
  let p = (await t.send("GET", "/v1/apps/shop/git/pulls?branch=feat/a", tok)).body.pull;
  assert.deepEqual([p.review, p.checks], ["approved", "pending"]);
  t.gh.repo("octo/shop").pulls[0].reviews.push({ user: { login: "rev" }, state: "CHANGES_REQUESTED" });
  t.gh.check(s.body.sha, "completed", "failure");
  p = (await t.send("GET", "/v1/apps/shop/git/pulls?branch=feat/a", tok)).body.pull;
  assert.deepEqual([p.review, p.checks], ["changes_requested", "failure"]);
  assert.equal((await t.send("POST", "/v1/apps/shop/git/pulls", tok, { branch: "main" })).status, 400);
}));

test("webhooks: signed pushes to a linked repository's default branch are noted; anything else isn't", withServer(async (t) => {
  const { tok } = await linkedShop(t);
  const repo = t.gh.repo("octo/shop");
  const hook = (payload: unknown, secret = "whsec", event = "push") => {
    const raw = JSON.stringify(payload);
    const sig = "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
    return t.call("/v1/webhooks/github", { method: "POST", headers: { "x-hub-signature-256": sig, "x-github-event": event }, body: raw });
  };
  const after = "f".repeat(40);
  assert.equal((await hook({ ref: "refs/heads/main", after, repository: { id: repo.id } }, "wrong")).status, 401);
  assert.equal((await t.send("GET", "/v1/apps/shop", tok)).body.repo.upstreamSha, null);
  assert.equal((await hook({ zen: "hi" }, "whsec", "ping")).status, 200);
  const other = await hook({ ref: "refs/heads/feat/x", after, repository: { id: repo.id } });
  assert.equal((await other.json()).apps, 0); // not the default branch
  const ok = await hook({ ref: "refs/heads/main", after, repository: { id: repo.id } });
  assert.deepEqual(await ok.json(), { ok: true, apps: 1 });
  assert.equal((await t.send("GET", "/v1/apps/shop", tok)).body.repo.upstreamSha, after);
}, { webhookSecret: "whsec" }));

test("webhooks off: 404", withServer(async (t) => {
  assert.equal((await t.call("/v1/webhooks/github", { method: "POST", body: "{}" })).status, 404);
}));

test("conflicts: a file the branch made of main's symlink is loaded for the merge, and an edit to it there is refused, not dropped", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const m0 = t.gh.write(t.gh.repo("octo/shop"), "main", { "x.js": "target", "app.txt": "hello\n" });
  t.gh.commit(m0).tree.set("x.js", { ...t.gh.commit(m0).tree.get("x.js")!, mode: "120000" });
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/s" });
  const mine = await t.send("POST", "/v1/apps/shop/git/sync", tok, {
    branch: "feat/s", baseSha: m0, files: [...linked.files, { path: "app.txt", data: "branch\n" }, { path: "x.js", data: "real\n" }],
  });
  assert.equal(t.gh.commit(mine.body.sha).tree.get("x.js")!.mode, "100644");
  const theirs = t.gh.write(t.gh.repo("octo/shop"), "main", { "app.txt": "main\n" });
  const cf = await t.send("GET", "/v1/apps/shop/git/conflicts?branch=feat/s", tok);
  assert.equal(cf.status, 200, JSON.stringify(cf.body));
  const files = cf.body.files.map((f: { path: string; data: string }) => (f.path === "app.txt" ? { ...f, data: "both\n" } : f));
  assert.equal(files.find((f: { path: string }) => f.path === "x.js")?.data, "real\n");
  const edited = files.map((f: { path: string; data: string }) => (f.path === "x.js" ? { ...f, data: "edited\n" } : f));
  const s = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "feat/s", baseSha: mine.body.sha, files: edited, mergeParent: theirs });
  assert.deepEqual([s.status, s.body.paths], [409, ["x.js"]]);
  const ok = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "feat/s", baseSha: mine.body.sha, files, mergeParent: theirs });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(t.gh.files("octo/shop", "feat/s")["x.js"], "real\n");
}));

test("conflicts: main merged into the branch with markers; resolved and committed with main as a parent, the deploy merge fast-forwards", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const base = [...linked.files, { path: "app.txt", data: "hello\n" }, { path: "keep.txt", data: "k\n" }];
  const m0 = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "main", baseSha: linked.sha, files: base });
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/c" });
  const mine = await t.send("POST", "/v1/apps/shop/git/sync", tok, {
    branch: "feat/c", baseSha: m0.body.sha, files: base.map((f) => (f.path === "app.txt" ? { ...f, data: "hello from the branch\n" } : f)).concat([{ path: "new.txt", data: "n\n" }]),
  });
  const theirs = t.gh.write(t.gh.repo("octo/shop"), "main", { "app.txt": "hello from main\n", "keep.txt": null, "upstream.txt": "u\n" });
  assert.equal((await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: "feat/c" })).body.error, "merge_conflict");

  const cf = await t.send("GET", "/v1/apps/shop/git/conflicts?branch=feat/c", tok);
  assert.equal(cf.status, 200, JSON.stringify(cf.body));
  assert.deepEqual(cf.body.conflicts, ["app.txt"]);
  assert.equal(cf.body.intoSha, theirs);
  assert.equal(cf.body.headSha, mine.body.sha);
  const files = Object.fromEntries(cf.body.files.map((f: { path: string; data: string }) => [f.path, f.data]));
  assert.equal(files["app.txt"], "<<<<<<< feat/c\nhello from the branch\n=======\nhello from main\n>>>>>>> main\n");
  assert.equal(files["new.txt"], "n\n"); // the branch's own
  assert.equal(files["upstream.txt"], "u\n"); // main's own
  assert.equal(files["keep.txt"], undefined); // main deleted it, the branch didn't touch it

  // Resolved, committed as a merge of main into the branch; then the deploy's merge is a fast-forward.
  const resolved = cf.body.files.map((f: { path: string; data: string }) => (f.path === "app.txt" ? { ...f, data: "hello from both\n" } : f));
  const s = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "feat/c", baseSha: mine.body.sha, files: resolved, mergeParent: theirs });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.deepEqual(t.gh.commit(s.body.sha).parents, [mine.body.sha, theirs]);
  const m = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: "feat/c" });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.equal(m.body.fastForward, true);
  assert.equal(t.gh.files("octo/shop")["app.txt"], "hello from both\n");
  assert.equal(t.gh.files("octo/shop")["upstream.txt"], "u\n");
}));

test("conflicts in a subfolder app: the resolved merge keeps the default branch's changes elsewhere; ones the studio can't resolve are refused", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  await t.deploy(tok, "shop");
  await t.connect(tok, t.gh.user("octo"));
  t.gh.addRepo("octo", "shop", ["octo"]);
  const repo = t.gh.repo("octo/shop");
  t.gh.write(repo, "main", { "app/app.txt": "hello\n", "app/.env": "VITE_A=1\n", "other/x.txt": "x\n" });
  const linked = await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop", subdir: "app", initialSync: "pull" });
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/c" });
  const mine = await t.send("POST", "/v1/apps/shop/git/sync", tok, {
    branch: "feat/c", baseSha: linked.body.sha, files: linked.body.files.map((f: { path: string }) => (f.path === "app.txt" ? { ...f, data: "mine\n" } : f)),
  });
  // main: the same file (a conflict to resolve), plus a file outside the app and its .env (merged by themselves).
  const theirs = t.gh.write(repo, "main", { "app/app.txt": "theirs\n", "other/x.txt": "x2\n", "app/.env": "VITE_A=2\nSECRET=s\n" });
  const cf = await t.send("GET", "/v1/apps/shop/git/conflicts?branch=feat/c", tok);
  assert.equal(cf.status, 200, JSON.stringify(cf.body));
  assert.deepEqual(cf.body.conflicts, ["app.txt"]);
  assert.equal(cf.body.files.find((f: { path: string }) => f.path === ".env").data, "VITE_A=2\n"); // main's, sanitized
  const resolved = cf.body.files.map((f: { path: string }) => (f.path === "app.txt" ? { ...f, data: "both\n" } : f));
  const s = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "feat/c", baseSha: mine.body.sha, files: resolved, mergeParent: theirs });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const m = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: "feat/c" });
  assert.equal(m.body.fastForward, true);
  const files = t.gh.files("octo/shop");
  assert.equal(files["app/app.txt"], "both\n");
  assert.equal(files["other/x.txt"], "x2\n"); // main's change outside the app kept
  assert.equal(files["app/.env"], "VITE_A=2\nSECRET=s\n"); // main's own .env, secret line and all

  // Both sides change a file outside the app: not resolvable here.
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/d" });
  await t.gh.write(repo, "feat/d", { "other/x.txt": "branch\n" });
  t.gh.write(repo, "main", { "other/x.txt": "main\n" });
  const un = await t.send("GET", "/v1/apps/shop/git/conflicts?branch=feat/d", tok);
  assert.equal(un.status, 409);
  assert.equal(un.body.error, "merge_unresolvable");
  assert.deepEqual(un.body.paths, ["other/x.txt"]);
  assert.equal((await t.send("GET", "/v1/apps/shop/git/conflicts?branch=main", tok)).status, 400);
}));

test("conflict resolution: a .env edited meanwhile, and binary files (NUL bytes) both sides changed, are refused", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  await t.deploy(tok, "shop");
  await t.connect(tok, t.gh.user("octo"));
  t.gh.addRepo("octo", "shop", ["octo"]);
  const repo = t.gh.repo("octo/shop");
  t.gh.write(repo, "main", { "a.txt": "a\n", ".env": "VITE_A=1\n", "img.bin": "x\u0000y" });
  const linked = await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop", initialSync: "pull" });
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/e" });
  const mine = await t.send("POST", "/v1/apps/shop/git/sync", tok, {
    branch: "feat/e", baseSha: linked.body.sha, files: linked.body.files.map((f: { path: string }) => (f.path === "a.txt" ? { ...f, data: "mine\n" } : f)),
  });
  const theirs = t.gh.write(repo, "main", { "a.txt": "theirs\n" });
  const cf = await t.send("GET", "/v1/apps/shop/git/conflicts?branch=feat/e", tok);
  assert.deepEqual(cf.body.conflicts, ["a.txt"]);
  const edited = cf.body.files.map((f: { path: string }) => (f.path === "a.txt" ? { ...f, data: "both\n" } : f.path === ".env" ? { ...f, data: "VITE_A=9\n" } : f));
  const s = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "feat/e", baseSha: mine.body.sha, files: edited, mergeParent: theirs });
  assert.equal(s.status, 409);
  assert.equal(s.body.error, "merge_dotenv_changed");

  // A binary file both sides changed: no markers, refused.
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/b" });
  t.gh.write(repo, "feat/b", { "img.bin": "x\u0000mine" });
  t.gh.write(repo, "main", { "img.bin": "x\u0000theirs" });
  const bin = await t.send("GET", "/v1/apps/shop/git/conflicts?branch=feat/b", tok);
  assert.equal(bin.body.error, "merge_unresolvable");
  assert.deepEqual(bin.body.paths, ["img.bin"]);
}));

test("conflict resolution: dotenv files deleted on one side are handled both ways", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  await t.deploy(tok, "shop");
  await t.connect(tok, t.gh.user("octo"));
  t.gh.addRepo("octo", "shop", ["octo"]);
  const repo = t.gh.repo("octo/shop");
  t.gh.write(repo, "main", { "a.txt": "a\n", ".env": "VITE_A=1\n" });
  const linked = await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop", initialSync: "pull" });
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/g" });
  const mine = await t.send("POST", "/v1/apps/shop/git/sync", tok, {
    branch: "feat/g", baseSha: linked.body.sha, files: linked.body.files.map((f: { path: string }) => (f.path === "a.txt" ? { ...f, data: "mine\n" } : f)),
  });
  // main deletes .env (and conflicts on a.txt): the workspace keeps an empty (private-only) one: fine.
  const theirs = t.gh.write(repo, "main", { "a.txt": "theirs\n", ".env": null });
  const cf = await t.send("GET", "/v1/apps/shop/git/conflicts?branch=feat/g", tok);
  assert.equal(cf.body.files.some((f: { path: string }) => f.path === ".env"), false);
  const files = [...cf.body.files.map((f: { path: string }) => (f.path === "a.txt" ? { ...f, data: "both\n" } : f)), { path: ".env", data: "" }];
  const s = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "feat/g", baseSha: mine.body.sha, files, mergeParent: theirs });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(t.gh.files("octo/shop", "feat/g")[".env"], undefined);
}));

test("conflict resolution: a .env deleted in the workspace while merging is refused", withServer(async (t) => {
  const tok = await t.account("octo@b.co");
  await t.deploy(tok, "shop");
  await t.connect(tok, t.gh.user("octo"));
  t.gh.addRepo("octo", "shop", ["octo"]);
  const repo = t.gh.repo("octo/shop");
  t.gh.write(repo, "main", { "a.txt": "a\n", ".env": "VITE_A=1\n" });
  const linked = await t.send("POST", "/v1/apps/shop/git/connect", tok, { owner: "octo", repo: "shop", initialSync: "pull" });
  await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "feat/h" });
  const mine = await t.send("POST", "/v1/apps/shop/git/sync", tok, {
    branch: "feat/h", baseSha: linked.body.sha, files: linked.body.files.map((f: { path: string }) => (f.path === "a.txt" ? { ...f, data: "mine\n" } : f)),
  });
  const theirs = t.gh.write(repo, "main", { "a.txt": "theirs\n" });
  const cf = await t.send("GET", "/v1/apps/shop/git/conflicts?branch=feat/h", tok);
  const files = cf.body.files.filter((f: { path: string }) => f.path !== ".env").map((f: { path: string }) => (f.path === "a.txt" ? { ...f, data: "both\n" } : f));
  const s = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: "feat/h", baseSha: mine.body.sha, files, mergeParent: theirs });
  assert.equal(s.body.error, "merge_dotenv_changed");
}));

// ---- stacked changes (#118)

test("stack: each change on its own branch, read by a collaborator too; a push onto the top follows it; merging the top lands the stack", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const files = (x: string) => [...linked.files, { path: "app.txt", data: x }];
  const c1 = await t.send("POST", "/v1/apps/shop/git/stack", tok, { from: "main", baseSha: linked.sha, files: files("1"), title: "Add due dates", prompt: "Add due dates to tasks" });
  assert.equal(c1.status, 201, JSON.stringify(c1.body));
  assert.equal(c1.body.branch, "feat/add-due-dates/1-add-due-dates");
  const c2 = await t.send("POST", "/v1/apps/shop/git/stack", tok, { from: c1.body.branch, baseSha: c1.body.sha, files: files("2"), title: "Dark mode" });
  assert.equal(c2.body.branch, "feat/add-due-dates/2-dark-mode");
  assert.deepEqual(t.gh.commit(c2.body.sha).parents, [c1.body.sha]);
  assert.equal(t.gh.commit(c2.body.sha).author?.name, "octo");
  // Nothing changed: no branch.
  const none = await t.send("POST", "/v1/apps/shop/git/stack", tok, { from: c2.body.branch, baseSha: c2.body.sha, files: files("2"), title: "Explain" });
  assert.deepEqual([none.status, none.body], [200, { changed: false, sha: c2.body.sha }]);
  assert.equal([...t.gh.repo("octo/shop").refs.keys()].filter((b) => b.startsWith("feat/")).length, 2);
  // Not from a stack's top: said, nothing written.
  const below = await t.send("POST", "/v1/apps/shop/git/stack", tok, { from: c1.body.branch, baseSha: c1.body.sha, files: files("3"), title: "Three" });
  assert.deepEqual([below.status, below.body.error], [409, "not_on_top"]);

  // Deploying a change below the top on its own: refused before anything merges (the top lands them all).
  const low = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: c1.body.branch });
  assert.deepEqual([low.status, low.body.error], [409, "not_on_top"]);
  assert.equal(t.gh.repo("octo/shop").refs.get("main"), linked.sha);
  // …or committed to (the changes above wouldn't hold it).
  const onto = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: c1.body.branch, baseSha: c1.body.sha, files: files("x") });
  assert.deepEqual([onto.status, onto.body.error], [409, "not_on_top"]);
  assert.equal(t.gh.repo("octo/shop").refs.get(c1.body.branch), c1.body.sha);

  // A collaborator (their own GitHub) sees the same stack.
  const bob = await t.account("bob@b.co");
  const inv = await t.send("POST", "/v1/apps/shop/collaborators", tok, { email: "bob@b.co", role: "viewer" });
  assert.equal((await t.send("POST", `/v1/me/invites/${inv.body.invite.id}/accept`, bob)).status, 200);
  await t.connect(bob, t.gh.user("bob"));
  t.gh.repo("octo/shop").push.add("bob");
  const read = await t.send("GET", "/v1/apps/shop/git/stack", bob);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.stacks.length, 1);
  assert.deepEqual(read.body.stacks[0].changes.map((c: { branch: string; github: string; title: string }) => [c.branch, c.title, c.github]), [
    ["feat/add-due-dates/1-add-due-dates", "Add due dates", "ok"], ["feat/add-due-dates/2-dark-mode", "Dark mode", "ok"],
  ]);
  assert.equal(read.body.stacks[0].changes[0].prompt, "Add due dates to tasks");

  // A hand edit pushed onto the top change: it follows.
  const s = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: c2.body.branch, baseSha: c2.body.sha, files: files("2b") });
  const top = (await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks[0].changes[1];
  assert.deepEqual([top.sha, top.github], [s.body.sha, "ok"]);
  // Pushed to on GitHub: moved.
  t.gh.write(t.gh.repo("octo/shop"), c1.body.branch, { "other.txt": "x" });
  assert.equal((await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks[0].changes[0].github, "moved");

  // Deploy's merge of the top change: the stack is landed and its branches go (the moved one stays).
  const m = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: c2.body.branch, headSha: s.body.sha });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.deepEqual(m.body.landed, { stack: "add-due-dates", changes: 2 });
  assert.equal(t.gh.files("octo/shop")["app.txt"], "2b");
  assert.deepEqual((await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks, []);
  assert.equal(t.gh.repo("octo/shop").refs.has(c2.body.branch), false);
  assert.equal(t.gh.repo("octo/shop").refs.has(c1.body.branch), true);
}));

test("stack: an older branch named like the stack (feat/<name>) moves it to the next name", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  t.gh.repo("octo/shop").refs.set("feat/dark-mode", linked.sha); // GitHub refuses feat/dark-mode/… ("Reference update failed")
  const c = await t.send("POST", "/v1/apps/shop/git/stack", tok, { from: "main", baseSha: linked.sha, files: [...linked.files, { path: "a", data: "1" }], title: "Dark mode" });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  assert.equal(c.body.branch, "feat/dark-mode-2/1-dark-mode");
  // …and one under the name (feat/x/… when making feat/x): taken too, not an error.
  t.gh.repo("octo/shop").refs.set("keep/x/old", linked.sha);
  const taken = await t.send("POST", "/v1/apps/shop/git/branches", tok, { name: "keep/x" });
  assert.deepEqual([taken.status, taken.body.error], [409, "branch_exists"]);
  // From a branch of its own: a stack starts there.
  const own = await t.send("POST", "/v1/apps/shop/git/stack", tok, { from: "feat/dark-mode", baseSha: linked.sha, files: [...linked.files, { path: "b", data: "1" }], title: "Go on" });
  assert.deepEqual([own.status, own.body.branch, own.body.change.baseSha], [201, "feat/go-on/1-go-on", linked.sha]);
}));

test("stack: go back to a change (later ones set aside, branches kept), restore them, or build on it", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const files = (x: string) => [...linked.files, { path: "app.txt", data: x }];
  const add = async (from: string, baseSha: string, title: string, x: string) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: files(x), title })).body;
  const c1 = await add("main", linked.sha, "One", "1");
  const c2 = await add(c1.branch, c1.sha, "Two", "2");
  const read = async () => (await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks[0];

  const back = await t.send("POST", "/v1/apps/shop/git/stack/back", tok, { change: c1.change.id });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.deepEqual([back.body.change.sha, back.body.setAside.map((c: { title: string }) => c.title)], [c1.sha, ["Two"]]);
  let s = await read();
  assert.deepEqual([s.changes.map((c: { title: string }) => c.title), s.setAside.map((c: { title: string; github: string }) => [c.title, c.github])], [["One"], [["Two", "ok"]]]);
  assert.equal(t.gh.repo("octo/shop").refs.get(c2.branch), c2.sha);
  // The change set aside takes no commit, sync or merge.
  for (const [path, input] of [["/git/stack", { from: c2.branch, baseSha: c2.sha, files: files("x"), title: "X" }], ["/git/sync", { branch: c2.branch, baseSha: c2.sha, files: files("x") }], ["/git/merge", { branch: c2.branch }]] as const) {
    const r = await t.send("POST", `/v1/apps/shop${path}`, tok, input);
    assert.deepEqual([r.status, r.body.error], [409, "set_aside"], path);
  }

  const restored = await t.send("POST", "/v1/apps/shop/git/stack/restore", tok, { stack: s.id });
  assert.deepEqual([restored.status, restored.body.change.branch, restored.body.restored], [200, c2.branch, 1]);
  s = await read();
  assert.deepEqual([s.changes.length, s.setAside.length], [2, 0]);

  // Back, then a hand edit pushed onto change 1: that's building on it too; nothing to restore.
  await t.send("POST", "/v1/apps/shop/git/stack/back", tok, { change: c1.change.id });
  const pushed = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: c1.branch, baseSha: c1.sha, files: files("1b") });
  assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
  assert.equal((await t.send("POST", "/v1/apps/shop/git/stack/restore", tok, { stack: s.id })).body.error, "nothing_set_aside");
  s = await read();
  assert.deepEqual([s.changes.map((c: { sha: string }) => c.sha), s.setAside], [[pushed.body.sha], []]);
  const c1b = { ...c1, sha: pushed.body.sha };

  // Back again and build on change 1: a new change 2 from it; the old one can't be restored.
  const n2 = await add(c1b.branch, c1b.sha, "Other two", "2b");
  assert.deepEqual(t.gh.commit(n2.sha).parents, [c1b.sha]);
  assert.equal((await t.send("POST", "/v1/apps/shop/git/stack/restore", tok, { stack: s.id })).body.error, "nothing_set_aside");
  s = await read();
  assert.deepEqual([s.changes.map((c: { title: string }) => c.title), s.setAside], [["One", "Other two"], []]);
  assert.equal((await t.send("POST", "/v1/apps/shop/git/stack/back", tok, { change: "chg_nope" })).status, 404);
}));

test("stack: submitted as a chain of pull requests (as the user), their review and checks read; submitted by itself after each change when the app says so", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const files = (x: string) => [...linked.files, { path: "app.txt", data: x }];
  const add = async (from: string, baseSha: string, title: string, x: string) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: files(x), title, prompt: `${title} please` })).body;
  const c1 = await add("main", linked.sha, "One", "1");
  const c2 = await add(c1.branch, c1.sha, "Two", "2");
  const sub = await t.send("POST", "/v1/apps/shop/git/stack/submit", tok, { stack: c1.stack.id });
  assert.equal(sub.status, 200, JSON.stringify(sub.body));
  assert.deepEqual(sub.body.pulls.map((p: { number: number; created: boolean }) => [p.number, p.created]), [[1, true], [2, true]]);
  const pulls = t.gh.repo("octo/shop").pulls;
  assert.deepEqual(pulls.map((p) => [p.head, p.base, p.title, p.state]), [[c1.branch, "main", "One", "open"], [c2.branch, c1.branch, "Two", "open"]]);
  assert.match(pulls[1].body, /^> Two please\n[^]*\| → \| 2 · Two \| #2 \|/);
  assert.ok(t.gh.stats.calls.filter((x) => x.path.endsWith("/pulls")).every((x) => x.login === "octo"));
  const stack = (await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks[0];
  assert.deepEqual(stack.changes.map((c: { pull: number }) => c.pull), [1, 2]);
  pulls[0].reviews.push({ user: { login: "rev" }, state: "APPROVED" });
  t.gh.check(c1.sha, "completed", "success");
  const st = (await t.send("GET", `/v1/apps/shop/git/stack/pulls?stack=${stack.id}`, tok)).body.pulls;
  assert.deepEqual([st[c1.change.id].review, st[c1.change.id].checks, st[c2.change.id].review], ["approved", "success", "pending"]);
  assert.equal((await t.send("POST", "/v1/apps/shop/git/stack/submit", tok, { stack: stack.id })).body.pulls.filter((p: { created: boolean }) => p.created).length, 0);

  // Going back closes change 2's pull request; restoring reopens it.
  await t.send("POST", "/v1/apps/shop/git/stack/back", tok, { change: c1.change.id });
  assert.equal(pulls[1].state, "closed");
  await t.send("POST", "/v1/apps/shop/git/stack/restore", tok, { stack: stack.id });
  assert.equal(pulls[1].state, "open");

  // The app's setting (owner or admin): after each change, the stack is submitted.
  assert.equal((await t.send("GET", "/v1/apps/shop", tok)).body.repo.stackAutoSubmit, false);
  const set = await t.send("PATCH", "/v1/apps/shop/git", tok, { stackAutoSubmit: true });
  assert.deepEqual([set.status, set.body.repo.stackAutoSubmit], [200, true]);
  assert.equal((await t.send("PATCH", "/v1/apps/shop/git", tok, { stackAutoSubmit: "yes" })).status, 400);
  const c3 = await add(c2.branch, c2.sha, "Three", "3");
  assert.deepEqual(c3.submitted.pulls.map((p: { number: number }) => p.number), [1, 2, 3]);
  assert.equal(pulls[2].base, c2.branch);
  // A change the studio makes on its way somewhere (submit: false) isn't submitted.
  const c4 = (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from: c3.branch, baseSha: c3.sha, files: files("4"), title: "Four", submit: false })).body;
  assert.equal(c4.submitted, undefined);
  assert.equal(pulls.length, 3);

  // Source control's pull request on a change: the stack's, never a second one into the default branch.
  assert.equal((await t.send("GET", `/v1/apps/shop/git/pulls?branch=${encodeURIComponent(c2.branch)}`, tok)).body.pull.number, 2);
  assert.equal((await t.send("GET", `/v1/apps/shop/git/pulls?branch=${encodeURIComponent(c4.branch)}`, tok)).body.pull, null);
  const opened = await t.send("POST", "/v1/apps/shop/git/pulls", tok, { branch: c4.branch });
  assert.deepEqual([opened.status, opened.body.pull.number], [201, 4]);
  assert.deepEqual([pulls.length, pulls[3].base], [4, c3.branch]);
  // Closed on GitHub: none open (Source control offers to open it again); a change set aside gets none.
  pulls[3].state = "closed";
  assert.equal((await t.send("GET", `/v1/apps/shop/git/pulls?branch=${encodeURIComponent(c4.branch)}`, tok)).body.pull, null);
  await t.send("POST", "/v1/apps/shop/git/stack/back", tok, { change: c3.change.id });
  const aside = await t.send("POST", "/v1/apps/shop/git/pulls", tok, { branch: c4.branch });
  assert.deepEqual([aside.status, aside.body.error], [409, "set_aside"]);
  assert.equal(pulls.length, 4);
}));

test("stack: a change pushed to on GitHub is pulled in or carried on from; changes set aside are listed and deleted", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const files = (x: string) => [...linked.files, { path: "app.txt", data: x }];
  const add = async (from: string, baseSha: string, title: string, x: string) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: files(x), title })).body;
  const c1 = await add("main", linked.sha, "One", "1");
  const c2 = await add(c1.branch, c1.sha, "Two", "2");
  const pushed = t.gh.write(t.gh.repo("octo/shop"), c1.branch, { "x.txt": "outside" });
  const moved = (await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks[0].changes[0];
  assert.deepEqual([moved.github, moved.headSha], ["moved", pushed]);
  const pull = await t.send("POST", "/v1/apps/shop/git/stack/pull-in", tok, { change: c1.change.id, sha: pushed });
  assert.deepEqual([pull.status, pull.body.change.sha, pull.body.dropped], [200, pushed, 1]);
  let s = (await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks[0];
  assert.deepEqual([s.changes.length, s.changes[0].github, s.setAside], [1, "ok", []]);
  // The change dropped from it is listed with the ones set aside (not restorable), and deleted.
  const aside = (await t.send("GET", "/v1/apps/shop/git/stack/aside", tok)).body.changes;
  assert.deepEqual(aside.map((c: { branch: string; restorable: boolean }) => [c.branch, c.restorable]), [[c2.branch, false]]);
  const del = await t.send("POST", "/v1/apps/shop/git/stack/aside/delete", tok, { change: c2.change.id });
  assert.deepEqual([del.status, del.body.dropped], [200, [c2.change.id]]);
  assert.equal(t.gh.repo("octo/shop").refs.has(c2.branch), false);
  // Carried on from: it leaves the stack, and the workspace commits to it as one branch.
  const again = t.gh.write(t.gh.repo("octo/shop"), c1.branch, { "y.txt": "outside again" });
  assert.equal((await t.send("POST", "/v1/apps/shop/git/stack/carry-on", tok, { change: c1.change.id, sha: again })).body.left, 1);
  assert.deepEqual((await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks, []);
  assert.equal((await t.send("POST", "/v1/apps/shop/git/stack", tok, { from: c1.branch, baseSha: again, files: files("3"), title: "Three" })).body.error, "not_on_stack");
  assert.equal((await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: c1.branch, baseSha: again, files: files("3") })).status, 200);
}));

test("head: where a branch is on GitHub now, and the stack change on it (for an open studio to pull new commits)", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const head = async (branch: string, token = tok) => t.send("GET", `/v1/apps/shop/git/head?branch=${encodeURIComponent(branch)}`, token);
  assert.deepEqual((await head("main")).body, { branch: "main", sha: linked.sha, change: null });
  const pushed = t.gh.write(t.gh.repo("octo/shop"), "main", { "x.txt": "from a teammate" });
  assert.equal((await head("main")).body.sha, pushed);
  assert.deepEqual((await head("nope")).body, { branch: "nope", sha: null, change: null });
  assert.equal((await head("../x")).status, 400);
  // Stack changes: which one, its recorded commit, whether it's the top, and how many its stack has set aside.
  const files = (x: string) => [...linked.files, { path: "app.txt", data: x }];
  const add = async (from: string, baseSha: string, title: string, x: string) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: files(x), title })).body;
  const c1 = await add("main", pushed, "One", "1");
  const c2 = await add(c1.branch, c1.sha, "Two", "2");
  assert.deepEqual((await head(c1.branch)).body.change, { id: c1.change.id, sha: c1.sha, top: false, setAside: false, aside: 0 });
  assert.deepEqual((await head(c2.branch)).body.change, { id: c2.change.id, sha: c2.sha, top: true, setAside: false, aside: 0 });
  const outside = t.gh.write(t.gh.repo("octo/shop"), c2.branch, { "y.txt": "outside" });
  assert.deepEqual([(await head(c2.branch)).body.sha, (await head(c2.branch)).body.change.sha], [outside, c2.sha]);
  // Gone back to change 1: it's the top, with one set aside; change 2 is set aside.
  assert.equal((await t.send("POST", "/v1/apps/shop/git/stack/back", tok, { change: c1.change.id })).status, 200);
  assert.deepEqual((await head(c1.branch)).body.change, { id: c1.change.id, sha: c1.sha, top: true, setAside: false, aside: 1 });
  assert.deepEqual((await head(c2.branch)).body.change, { id: c2.change.id, sha: c2.sha, top: false, setAside: true, aside: 0 });
  // Pulled in by the studio by itself (`top`): refused while its stack has changes set aside (they'd be dropped).
  const pushed1 = t.gh.write(t.gh.repo("octo/shop"), c1.branch, { "z.txt": "outside" });
  const refused = await t.send("POST", "/v1/apps/shop/git/stack/pull-in", tok, { change: c1.change.id, sha: pushed1, top: true });
  assert.deepEqual([refused.status, refused.body.error], [409, "conflict"]);
  assert.deepEqual((await head(c2.branch)).body.change.setAside, true); // nothing dropped
  // Read access is enough; without access to the app, nothing.
  const eve = await t.account("eve@b.co");
  assert.equal((await head("main", eve)).status, 403);
}));

test("stack: on a protected default branch, Land next merges each bottom pull request through GitHub (reviews, up to date), then the next is on it", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const files = (x: string) => [...linked.files, { path: "app.txt", data: x }];
  const add = async (from: string, baseSha: string, title: string, x: string) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: files(x), title })).body;
  const c1 = await add("main", linked.sha, "One", "1");
  const c2 = await add(c1.branch, c1.sha, "Two", "2");
  const c3 = await add(c2.branch, c2.sha, "Three", "3");
  await t.send("POST", "/v1/apps/shop/git/stack/submit", tok, { stack: c1.stack.id });
  const repo = t.gh.repo("octo/shop"), pulls = repo.pulls;
  repo.protected.add("main");
  Object.assign(repo, { requireReview: true, dismissStale: true, strict: true });
  const st = await t.send("GET", "/v1/apps/shop/git/stack", tok);
  assert.match(st.body.protected, /main is protected/);

  // Not approved: GitHub's reason, nothing changes; the stack's pull requests say why.
  const status = async () => (await t.send("GET", `/v1/apps/shop/git/stack/pulls?stack=${c1.stack.id}`, tok)).body.pulls;
  assert.deepEqual([(await status())[c1.change.id].mergeable, (await status())[c1.change.id].review], ["blocked", "pending"]);
  const refused = await t.send("POST", "/v1/apps/shop/git/stack/land-next", tok, { change: c1.change.id, sha: c1.sha });
  assert.deepEqual([refused.status, refused.body.error], [409, "merge_refused"]);
  assert.match(refused.body.message, /approving review/);
  assert.equal(repo.refs.get("main"), linked.sha);
  // Deploy says what's left to land.
  const deploy = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: c3.branch, headSha: c3.sha });
  assert.deepEqual([deploy.status, deploy.body.error, deploy.body.left], [422, "branch_protected", 3]);

  // Approved (change 2 too, while above the bottom): merged through GitHub as a merge commit.
  for (const pr of pulls.slice(0, 2)) pr.reviews.push({ user: { login: "rev" }, state: "APPROVED" });
  const l = await t.send("POST", "/v1/apps/shop/git/stack/land-next", tok, { change: c1.change.id, sha: c1.sha });
  assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.deepEqual([pulls[0].merged, repo.refs.get("main"), t.gh.commit(l.body.sha).parents], [true, l.body.sha, [linked.sha, c1.sha]]);
  // Pull request 2 on main, only its own turn; its approval dismissed by the retarget: waiting for review again.
  assert.equal(pulls[1].base, "main");
  assert.deepEqual(t.gh.commit(c2.sha).parents, [c1.sha]); // change 1's commit is in main: the pull request shows change 2's only
  assert.deepEqual([l.body.next.change, l.body.next.pull.review, l.body.deleted], [c2.change.id, "pending", [c1.branch]]);

  // Behind main (it must be up to date): Update merges main into change 2; then it lands once approved again.
  t.gh.write(repo, "main", { "other.txt": "o\n" });
  pulls[1].reviews.push({ user: { login: "rev" }, state: "APPROVED" });
  assert.equal((await status())[c2.change.id].mergeable, "behind");
  const u = await t.send("POST", "/v1/apps/shop/git/stack/update", tok, { change: c2.change.id, sha: c2.sha });
  assert.equal(u.status, 200, JSON.stringify(u.body));
  assert.equal(repo.refs.get(c2.branch), u.body.change.sha);
  assert.equal((await status())[c2.change.id].mergeable, "clean");
  const l2 = await t.send("POST", "/v1/apps/shop/git/stack/land-next", tok, { change: c2.change.id, sha: u.body.change.sha });
  assert.equal(l2.status, 200, JSON.stringify(l2.body));
  assert.deepEqual([pulls[1].merged, pulls[2].base], [true, "main"]);

  // Rebase-only: refused.
  repo.allow = { merge: false, squash: false, rebase: true };
  pulls[2].reviews.push({ user: { login: "rev" }, state: "APPROVED" });
  const sq = await t.send("POST", "/v1/apps/shop/git/stack/land-next", tok, { change: c3.change.id });
  assert.deepEqual([sq.status, sq.body.error], [422, "merge_method"]);
}));

test("stack: squash-only, Land next squashes the bottom; the next change's sync commit makes its pull request show only its own turn", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const with_ = (extra: Record<string, string>) => [...linked.files, ...Object.entries(extra).map(([path, data]) => ({ path, data }))];
  const add = async (from: string, baseSha: string, title: string, files: Record<string, string>) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: with_(files), title })).body;
  const c1 = await add("main", linked.sha, "A", { "a.txt": "a1\n" });
  const c2 = await add(c1.branch, c1.sha, "B", { "a.txt": "a1\n", "b.txt": "b2\n" });
  await t.send("POST", "/v1/apps/shop/git/stack/submit", tok, { stack: c1.stack.id });
  const repo = t.gh.repo("octo/shop");
  repo.protected.add("main");
  repo.allow = { merge: false, squash: true, rebase: false };
  const l = await t.send("POST", "/v1/apps/shop/git/stack/land-next", tok, { change: c1.change.id, sha: c1.sha });
  assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.deepEqual([repo.pulls[0].merged, t.gh.commit(l.body.sha).parents], [true, [linked.sha]]);
  // Change 2: a sync commit (its files as they were, main's squash as a second parent), on main, only its own turn.
  const head = repo.refs.get(c2.branch)!;
  assert.deepEqual(t.gh.commit(head).parents, [c2.sha, l.body.sha]);
  assert.deepEqual(l.body.synced, { branch: c2.branch, from: c2.sha, sha: head });
  assert.deepEqual([...t.gh.commit(head).tree], [...t.gh.commit(c2.sha).tree]);
  assert.equal(repo.pulls[1].base, "main");
  const files = (await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks[0].changes[0];
  assert.deepEqual([files.sha, files.github], [head, "ok"]);
  // (Its pull request's files, against main: change 2's turn only, since main's squash is in it now.)
  assert.deepEqual(Object.keys(t.gh.files("octo/shop", c2.branch)).filter((p) => t.gh.files("octo/shop", c2.branch)[p] !== t.gh.files("octo/shop")[p]), ["b.txt"]);
  // Lands too: squashed again, the stack done.
  const l2 = await t.send("POST", "/v1/apps/shop/git/stack/land-next", tok, { change: files.id, sha: head });
  assert.equal(l2.status, 200, JSON.stringify(l2.body));
  assert.equal(t.gh.files("octo/shop")["b.txt"], "b2\n");
  assert.deepEqual((await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks, []);
}));

test("stack: Update stack brings main's new commits into each change; a conflict is loaded against the change below and committed there", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const with_ = (extra: Record<string, string>) => [...linked.files, ...Object.entries(extra).map(([path, data]) => ({ path, data }))];
  const add = async (from: string, baseSha: string, title: string, files: Record<string, string>) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: with_(files), title })).body;
  const c1 = await add("main", linked.sha, "A", { "a.txt": "a1\n" });
  const c2 = await add(c1.branch, c1.sha, "B", { "a.txt": "a1\n", "b.txt": "b2\n" });
  const c3 = await add(c2.branch, c2.sha, "C", { "a.txt": "a1\n", "b.txt": "b2\n", "c.txt": "c3\n" });
  await t.send("POST", "/v1/apps/shop/git/stack/submit", tok, { stack: c1.stack.id });
  const repo = t.gh.repo("octo/shop");
  t.gh.write(repo, "main", { "b.txt": "b-main\n" });
  assert.equal((await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks[0].behind, true);

  const u = await t.send("POST", "/v1/apps/shop/git/stack/restack", tok, { stack: c1.stack.id });
  assert.equal(u.status, 200, JSON.stringify(u.body));
  assert.deepEqual([u.body.updated.map((x: { position: number }) => x.position), u.body.stopped.change.position, u.body.stopped.with, u.body.stopped.paths], [[1], 2, c1.branch, ["b.txt"]]);
  const c1b = u.body.updated[0];
  assert.deepEqual(t.gh.commit(c1b.sha).parents.length, 2);
  // Deploy merging the top as one meanwhile (main moved again): refused, the stack stopped part way.
  const mainWas = repo.refs.get("main")!;
  t.gh.write(repo, "main", { "z.txt": "z\n" });
  const dep = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: c3.branch, headSha: c3.sha });
  assert.deepEqual([dep.status, dep.body.error], [409, "stack_behind"]);
  repo.refs.set("main", mainWas);
  // The conflict, against change 1 (not main): change 2's lines and change 1's (which holds main's).
  const cf = await t.send("GET", `/v1/apps/shop/git/conflicts?branch=${encodeURIComponent(c2.branch)}&with=${encodeURIComponent(c1.branch)}`, tok);
  assert.equal(cf.status, 200, JSON.stringify(cf.body));
  assert.deepEqual([cf.body.into, cf.body.intoSha, cf.body.conflicts], [c1.branch, c1b.sha, ["b.txt"]]);
  // Committed onto change 2, below the top, as that merge only; its record follows.
  const resolved = cf.body.files.map((f: { path: string; data: string }) => (f.path === "b.txt" ? { ...f, data: "b-both\n" } : f));
  const other = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: c2.branch, baseSha: c2.sha, files: resolved });
  assert.equal(other.body.error, "not_on_top");
  // (Not from another commit than the one recorded: a push since isn't merged in unseen.)
  const pushed = t.gh.write(repo, c2.branch, { "x.txt": "x\n" });
  const stale = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: c2.branch, baseSha: pushed, files: resolved, mergeParent: c1b.sha });
  assert.equal(stale.body.error, "moved");
  repo.refs.set(c2.branch, c2.sha);
  const sy = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: c2.branch, baseSha: c2.sha, files: resolved, mergeParent: c1b.sha, message: `Merge ${c1.branch} into ${c2.branch}` });
  assert.equal(sy.status, 200, JSON.stringify(sy.body));
  let st = (await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks[0];
  assert.deepEqual([st.changes[1].sha, st.changes[1].github], [sy.body.sha, "ok"]);
  // Run again: change 3 follows; nothing behind.
  const w = await t.send("POST", "/v1/apps/shop/git/stack/restack", tok, { stack: c1.stack.id });
  assert.deepEqual([w.body.updated.map((x: { position: number }) => x.position), w.body.stopped], [[3], undefined]);
  st = (await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks[0];
  assert.equal(st.behind, undefined);
  assert.equal(t.gh.files("octo/shop", c3.branch)["b.txt"], "b-both\n");
  // Undo on an updated change: its turn reversed, main's commit (merged in) kept.
  const un = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c1.change.id}`, tok);
  assert.equal(un.status, 200, JSON.stringify(un.body));
  const unFiles = Object.fromEntries(un.body.files.map((f: { path: string; data: string }) => [f.path, f.data]));
  assert.deepEqual([unFiles["a.txt"], unFiles["b.txt"]], [undefined, "b-both\n"]);
  // Landing then fast-forwards main, each pull request merged.
  const l = await t.send("POST", "/v1/apps/shop/git/stack/land", tok, { change: c3.change.id });
  assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.equal(repo.refs.get("main"), st.changes[2].sha);
  assert.ok(repo.pulls.every((x) => x.merged));
}));

test("stack: land up to a change (each pull request merged with its own turn); deploy lands the rest the same way", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const files = (x: string) => [...linked.files, { path: "app.txt", data: x }];
  const add = async (from: string, baseSha: string, title: string, x: string) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: files(x), title })).body;
  const c1 = await add("main", linked.sha, "One", "1");
  const c2 = await add(c1.branch, c1.sha, "Two", "2");
  const c3 = await add(c2.branch, c2.sha, "Three", "3");
  await t.send("POST", "/v1/apps/shop/git/stack/submit", tok, { stack: c1.stack.id });
  const repo = t.gh.repo("octo/shop"), pulls = repo.pulls;

  // Protected: refused, nothing moved (Land, and Deploy's merge of the top too).
  repo.protected.add("main");
  const refused = await t.send("POST", "/v1/apps/shop/git/stack/land", tok, { change: c2.change.id });
  assert.deepEqual([refused.status, refused.body.error], [422, "branch_protected"]);
  const deploy = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: c3.branch, headSha: c3.sha });
  assert.deepEqual([deploy.status, deploy.body.error], [422, "branch_protected"]);
  assert.equal(repo.refs.get("main"), linked.sha);
  repo.protected.delete("main");

  const l = await t.send("POST", "/v1/apps/shop/git/stack/land", tok, { change: c2.change.id });
  assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.deepEqual([l.body.sha, repo.refs.get("main")], [c2.sha, c2.sha]);
  assert.deepEqual(pulls.map((p) => [p.state, !!p.merged, p.base]), [["closed", true, "main"], ["closed", true, "main"], ["open", false, "main"]]);
  assert.equal(repo.refs.has(c1.branch) || repo.refs.has(c2.branch), false);
  assert.equal((await t.send("GET", "/v1/apps/shop", tok)).body.repo.upstreamSha, c2.sha);

  // Deploy's merge of the top: landed the same way, its pull request merged too.
  const m = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: c3.branch, headSha: c3.sha });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.deepEqual([m.body.mergedSha, m.body.fastForward, m.body.landed, m.body.deletedBranch], [c3.sha, true, { stack: "one", changes: 1 }, true]);
  assert.equal(pulls[2].merged, true);
  assert.deepEqual((await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks, []);

  // main moved to a top outside Cresslet, its pull request still open: Deploy lands it on record but keeps its branch.
  const o1 = await add("main", c3.sha, "Outside", "o1");
  await t.send("POST", "/v1/apps/shop/git/stack/submit", tok, { stack: o1.stack.id });
  repo.refs.set("main", o1.sha);
  const out = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: o1.branch, headSha: o1.sha });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual([out.body.deletedBranch, out.body.landed.pullErrors.length, repo.refs.get(o1.branch)], [false, 1, o1.sha]);
  const o1pr = pulls.find((p) => p.head === o1.branch)!;
  assert.equal(o1pr.state, "open");
  o1pr.state = "closed";

  // A change's branch gone on GitHub: Deploy doesn't merge past it either.
  const g1 = await add("main", o1.sha, "Gone", "g1");
  const g2 = await add(g1.branch, g1.sha, "Gone 2", "g2");
  repo.refs.delete(g1.branch);
  const gone = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: g2.branch, headSha: g2.sha });
  assert.deepEqual([gone.status, gone.body.error, repo.refs.get("main")], [404, "branch_not_found", o1.sha]);

  // A default branch that moved: nothing landed (deploy still merges, as before).
  const d1 = await add("main", o1.sha, "Four", "4");
  t.gh.write(repo, "main", { "TEAM.md": "teammate" });
  const moved = await t.send("POST", "/v1/apps/shop/git/stack/land", tok, { change: d1.change.id });
  assert.deepEqual([moved.status, moved.body.error], [409, "default_moved"]);
  const merged = await t.send("POST", "/v1/apps/shop/git/merge", tok, { branch: d1.branch, headSha: d1.sha });
  assert.deepEqual([merged.status, merged.body.fastForward, merged.body.landed], [200, false, { stack: "four", changes: 1 }]);
}));

test("stack: fold a change into the one below (its pull request on that one's base, that one's closed with a note)", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const files = (x: string) => [...linked.files, { path: "app.txt", data: x }];
  const add = async (from: string, baseSha: string, title: string, x: string) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: files(x), title, prompt: `${title}!` })).body;
  const c1 = await add("main", linked.sha, "One", "1");
  const c2 = await add(c1.branch, c1.sha, "Two", "2");
  await t.send("POST", "/v1/apps/shop/git/stack/submit", tok, { stack: c1.stack.id });
  const repo = t.gh.repo("octo/shop"), pulls = repo.pulls;
  assert.equal((await t.send("POST", "/v1/apps/shop/git/stack/fold", tok, { change: c2.change.id })).status, 400); // which one below: required
  const f = await t.send("POST", "/v1/apps/shop/git/stack/fold", tok, { change: c2.change.id, into: c1.change.id });
  assert.equal(f.status, 200, JSON.stringify(f.body));
  assert.deepEqual([f.body.change.position, f.body.change.title, f.body.change.prompt], [1, "One", "One!\n\nTwo!"]);
  assert.deepEqual(pulls.map((p) => [p.state, p.base, p.title]), [["closed", "main", "One"], ["open", "main", "One"]]);
  assert.match(pulls[0].comments?.[0] ?? "", /^Folded into #2 /);
  assert.equal(repo.refs.has(c1.branch), false);
  const s = (await t.send("GET", "/v1/apps/shop/git/stack", tok)).body.stacks[0];
  assert.deepEqual(s.changes.map((c: { branch: string; pull: number }) => [c.branch, c.pull]), [[c2.branch, 2]]);
}));

test("stack: undo a change below the top (the real three-way merge): clean, conflicting, and what can't be undone here", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const base = linked.files;
  const with_ = (extra: Record<string, string>) => [...base, ...Object.entries(extra).map(([path, data]) => ({ path, data }))];
  const add = async (from: string, baseSha: string, title: string, files: Record<string, string>) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: with_(files), title })).body;
  const c1 = await add("main", linked.sha, "Add a", { "a.txt": "a1\n" });
  const c2 = await add(c1.branch, c1.sha, "Add b", { "a.txt": "a1\n", "b.txt": "b\n" });
  const u = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c1.change.id}`, tok);
  assert.equal(u.status, 200, JSON.stringify(u.body));
  assert.deepEqual([u.body.title, u.body.top.sha, u.body.conflicts], ["Undo: Add a", c2.sha, []]);
  const paths = u.body.files.map((f: { path: string }) => f.path);
  assert.equal(paths.includes("a.txt"), false);
  assert.ok(paths.includes("b.txt"));
  assert.equal((await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c2.change.id}`, tok)).body.error, "top");

  // A later change touched the same lines: markers.
  const c3 = await add(c2.branch, c2.sha, "Edit a", { "a.txt": "a2\n", "b.txt": "b\n" });
  const v = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c1.change.id}`, tok);
  assert.deepEqual(v.body.conflicts, ["a.txt"]);
  assert.equal(v.body.files.find((f: { path: string }) => f.path === "a.txt").data, "<<<<<<< now\na2\n=======\n>>>>>>> undo change 1\n");

  // Binary on both sides: refused with its path.
  const bin = Buffer.from([0, 1, 2]).toString("base64"), bin2 = Buffer.from([0, 1, 3]).toString("base64");
  const d1 = (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from: c3.branch, baseSha: c3.sha, title: "Logo", files: [...with_({ "a.txt": "a2\n", "b.txt": "b\n" }), { path: "logo.bin", data: bin, encoding: "base64" }] })).body;
  await t.send("POST", "/v1/apps/shop/git/stack", tok, { from: d1.branch, baseSha: d1.sha, title: "Logo 2", files: [...with_({ "a.txt": "a2\n", "b.txt": "b\n" }), { path: "logo.bin", data: bin2, encoding: "base64" }] });
  const w = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${d1.change.id}`, tok);
  assert.deepEqual([w.status, w.body.error, w.body.paths], [409, "merge_unresolvable", ["logo.bin"]]);
}));

test("stack: undo refuses a change with a merge in it, and a result holding a file where a folder is", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const with_ = (extra: Record<string, string>) => [...linked.files, ...Object.entries(extra).map(([path, data]) => ({ path, data }))];
  const add = async (from: string, baseSha: string, title: string, files: Record<string, string>) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: with_(files), title })).body;
  // Change 1 took in another branch (a merge not of what it's based on): undoing it would undo that work too.
  const c1 = await add("main", linked.sha, "Add a", { "a.txt": "a\n" });
  const repo = t.gh.repo("octo/shop");
  repo.refs.set("other", linked.sha);
  const theirs = t.gh.write(repo, "other", { "m.txt": "m\n" });
  const m = await t.send("POST", "/v1/apps/shop/git/sync", tok, { branch: c1.branch, baseSha: c1.sha, files: with_({ "a.txt": "a\n", "m.txt": "m\n" }), mergeParent: theirs });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  const c2 = await add(c1.branch, m.body.sha, "Add b", { "a.txt": "a\n", "m.txt": "m\n", "b.txt": "b\n" });
  const u = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c1.change.id}`, tok);
  assert.deepEqual([u.status, u.body.error], [409, "undo_merge"]);

  // Change 3 deleted the file `dir`, change 4 added `dir/x`: undoing 3 would hold both.
  const c3 = await add(c2.branch, c2.sha, "Add dir", { "a.txt": "a\n", "m.txt": "m\n", "b.txt": "b\n", dir: "d\n" });
  const c4 = await add(c3.branch, c3.sha, "Drop dir", { "a.txt": "a\n", "m.txt": "m\n", "b.txt": "b\n" });
  await add(c4.branch, c4.sha, "Add dir/x", { "a.txt": "a\n", "m.txt": "m\n", "b.txt": "b\n", "dir/x": "x\n" });
  const v = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c4.change.id}`, tok);
  assert.deepEqual([v.status, v.body.error, v.body.paths], [409, "merge_unresolvable", ["dir"]]);
}));

test("stack: undo refuses bringing back an executable, and a folder's dotenv file where the result has a file", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const with_ = (extra: Record<string, string>) => [...linked.files, ...Object.entries(extra).map(([path, data]) => ({ path, data }))];
  const add = async (from: string, baseSha: string, title: string, files: Record<string, string>) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: with_(files), title })).body;
  const main = t.gh.write(t.gh.repo("octo/shop"), "main", { "run.sh": "#!/bin/sh\n" });
  t.gh.commit(main).tree.set("run.sh", { ...t.gh.commit(main).tree.get("run.sh")!, mode: "100755" });
  // Change 1 deleted the executable run.sh: undone, the studio's commit would bring it back as a plain file.
  const c1 = await add("main", main, "Drop run.sh", {});
  const c2 = await add(c1.branch, c1.sha, "Add b", { "b.txt": "b\n" });
  const u = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c1.change.id}`, tok);
  assert.deepEqual([u.status, u.body.error, u.body.paths], [409, "merge_unresolvable", ["run.sh"]]);

  // Change 4 deleted the file `config`, change 5 added `config/.env`: undoing 4 would hold both.
  const c3 = await add(c2.branch, c2.sha, "Add config", { "b.txt": "b\n", config: "c\n" });
  const c4 = await add(c3.branch, c3.sha, "Drop config", { "b.txt": "b\n" });
  const c5 = await add(c4.branch, c4.sha, "Add config/.env", { "b.txt": "b\n", "config/.env": "A=1\n" });
  assert.ok(c5.branch, JSON.stringify(c5));
  const v = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c4.change.id}`, tok);
  assert.deepEqual([v.status, v.body.error, v.body.paths], [409, "merge_unresolvable", ["config"]]);
  // The change as the studio saw it: since folded into (another base), refused.
  const w = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c4.change.id}&sha=${c4.sha}&base=${c2.sha}`, tok);
  assert.deepEqual([w.status, w.body.error], [409, "conflict"]);
}));

test("stack: undo keeps a file a later change made of a symlink, and refuses undoing a change that only made a file executable", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const with_ = (extra: Record<string, string>) => [...linked.files, ...Object.entries(extra).map(([path, data]) => ({ path, data }))];
  const add = async (from: string, baseSha: string, title: string, files: Record<string, string>) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: with_(files), title })).body;
  const main = t.gh.write(t.gh.repo("octo/shop"), "main", { asset: "target", "run.sh": "#!/bin/sh\n" });
  t.gh.commit(main).tree.set("asset", { ...t.gh.commit(main).tree.get("asset")!, mode: "120000" });
  // Change 1 left the symlink alone; change 2 made it a file: undoing 1 keeps that file.
  const c1 = await add("main", main, "Add a", { "run.sh": "#!/bin/sh\n", "a.txt": "a\n" });
  const c2 = await add(c1.branch, c1.sha, "Asset file", { "run.sh": "#!/bin/sh\n", "a.txt": "a\n", asset: "real\n" });
  assert.equal(t.gh.commit(c2.sha).tree.get("asset")!.mode, "100644");
  const u = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c1.change.id}`, tok);
  assert.equal(u.status, 200, JSON.stringify(u.body));
  const files = Object.fromEntries(u.body.files.map((f: { path: string; data: string }) => [f.path, f.data]));
  assert.deepEqual([files.asset, files["a.txt"]], ["real\n", undefined]);

  // Change 3 only made run.sh executable (on GitHub, pulled in as the top), change 4 touched another file.
  const c3 = await add(c2.branch, c2.sha, "Add b", { "run.sh": "#!/bin/sh\n", "a.txt": "a\n", asset: "real\n", "b.txt": "b\n" });
  t.gh.commit(c3.sha).tree.set("run.sh", { ...t.gh.commit(c3.sha).tree.get("run.sh")!, mode: "100755" });
  await add(c3.branch, c3.sha, "Add c", { "run.sh": "#!/bin/sh\n", "a.txt": "a\n", asset: "real\n", "b.txt": "b\n", "c.txt": "c\n" });
  const v = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c3.change.id}`, tok);
  assert.deepEqual([v.status, v.body.error, v.body.paths], [409, "merge_unresolvable", ["run.sh"]]);
}));

test("stack: undo puts back a dotenv file's public entries (its private lines kept), and refuses dropping a file a later change made executable", withServer(async (t) => {
  const { tok, linked } = await linkedShop(t);
  const with_ = (extra: Record<string, string>) => [...linked.files, ...Object.entries(extra).map(([path, data]) => ({ path, data }))];
  const add = async (from: string, baseSha: string, title: string, files: Record<string, string>) =>
    (await t.send("POST", "/v1/apps/shop/git/stack", tok, { from, baseSha, files: with_(files), title })).body;
  const main = t.gh.write(t.gh.repo("octo/shop"), "main", { ".env": "VITE_THEME=light\nSECRET=s\n" });
  // Change 1 switched the theme (the studio sends public entries only); change 2 touched another file.
  const c1 = await add("main", main, "Dark theme", { ".env": "VITE_THEME=dark\n" });
  assert.match(t.gh.files("octo/shop", c1.branch)[".env"], /VITE_THEME=dark[\s\S]*SECRET=s/);
  const c2 = await add(c1.branch, c1.sha, "Add b", { ".env": "VITE_THEME=dark\n", "b.txt": "b\n" });
  const u = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c1.change.id}`, tok);
  assert.equal(u.status, 200, JSON.stringify(u.body));
  const env = u.body.files.find((f: { path: string }) => f.path === ".env");
  assert.deepEqual([env?.data, u.body.conflicts, u.body.restore], ["VITE_THEME=light\n", [], [".env"]]);
  // Committed as the studio would: the parent's file exactly.
  const c3 = await add(c2.branch, c2.sha, u.body.title, { ".env": env.data, "b.txt": "b\n" });
  assert.equal(t.gh.files("octo/shop", c3.branch)[".env"], "VITE_THEME=light\nSECRET=s\n");

  // Change 4 added deploy.sh, change 5 only made it executable: undoing 4 would delete what 5 changed.
  const c4 = await add(c3.branch, c3.sha, "Add deploy.sh", { ".env": env.data, "b.txt": "b\n", "deploy.sh": "#!/bin/sh\n" });
  const c5 = await add(c4.branch, c4.sha, "Add c", { ".env": env.data, "b.txt": "b\n", "deploy.sh": "#!/bin/sh\n", "c.txt": "c\n" });
  t.gh.commit(c5.sha).tree.set("deploy.sh", { ...t.gh.commit(c5.sha).tree.get("deploy.sh")!, mode: "100755" });
  const v = await t.send("GET", `/v1/apps/shop/git/stack/undo?change=${c4.change.id}`, tok);
  assert.deepEqual([v.status, v.body.error, v.body.paths], [409, "merge_unresolvable", ["deploy.sh"]]);
}));

// ---- environments: promote a staging deploy of a branch (docs/architecture.md#environments)

test("promote: staging deploys a stack's top unmerged; promote lands it on the default branch (fast-forward) and tags it", withServer(async (t) => {
  const { tok, deployKey, linked } = await linkedShop(t);
  const repo = t.gh.repo("octo/shop");
  const files = (x: string) => [...linked.files, { path: "app.txt", data: x }];
  const c1 = await t.send("POST", "/v1/apps/shop/git/stack", tok, { from: "main", baseSha: linked.sha, files: files("1"), title: "One" });
  const c2 = await t.send("POST", "/v1/apps/shop/git/stack", tok, { from: c1.body.branch, baseSha: c1.body.sha, files: files("2"), title: "Two" });
  const stage = (sha: string, branch: string, who = tok) => t.send("POST", "/v1/apps/shop/envs/staging/deploys", who, {
    files: [{ path: "index.html", data: sha }], git: { sha, branch, repo: "octo/shop" },
  });
  const s1 = await stage(c2.body.sha, c2.body.branch);
  assert.equal(s1.status, 201, JSON.stringify(s1.body));
  // Not merged, not a version.
  assert.equal(s1.body.deploy.tag, undefined);
  assert.equal(repo.refs.get("main"), linked.sha);
  assert.equal(repo.tags.size, 0);
  const promote = (deployId: string, who = tok) => t.send("POST", "/v1/apps/shop/promote", who, { deployId });
  // A deploy key can't merge on GitHub: refused, nothing moved.
  assert.equal((await promote(s1.body.deploy.id, deployKey)).status, 401);
  assert.equal(repo.refs.get("main"), linked.sha);
  const p = await promote(s1.body.deploy.id);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.app.currentDeployId, s1.body.deploy.id);
  assert.equal(p.body.deploy.tag, "v1");
  assert.equal(repo.refs.get("main"), c2.body.sha);
  assert.equal(repo.tags.get("v1"), c2.body.sha);
  // The stack landed with it.
  assert.deepEqual((await t.srv.store.openStackChanges(p.body.app.id)).length, 0);

  // The default branch moved on GitHub since: refused, production unchanged, nothing merged.
  repo.refs.set("feat/x", c2.body.sha);
  const x = t.gh.write(repo, "feat/x", { "x.txt": "x" });
  const moved = t.gh.write(repo, "main", { "m.txt": "elsewhere" });
  const s2 = await stage(x, "feat/x");
  const r2 = await promote(s2.body.deploy.id);
  assert.equal(r2.status, 409);
  assert.equal(r2.body.error, "default_moved");
  assert.equal(repo.refs.get("main"), moved);
  assert.equal((await t.send("GET", "/v1/apps/shop", tok)).body.app.currentDeployId, s1.body.deploy.id);

  // A branch pushed to since its staging deploy: refused (the commit promoted would differ from the branch's).
  repo.refs.set("feat/y", moved);
  const y = t.gh.write(repo, "feat/y", { "y.txt": "y" });
  const s3 = await stage(y, "feat/y");
  t.gh.write(repo, "feat/y", { "y.txt": "y2" });
  assert.equal((await promote(s3.body.deploy.id)).body.error, "moved");
  assert.equal(repo.refs.get("main"), moved);

  // A protected default branch takes no direct move: refused.
  const s4 = await stage(t.gh.write(repo, "feat/y", { "y.txt": "y3" }), "feat/y");
  repo.protected.add("main");
  const r4 = await promote(s4.body.deploy.id);
  assert.equal(r4.status, 422);
  assert.equal(r4.body.error, "branch_protected");
  repo.protected.delete("main");
  // A staging deploy that records no commit (uncommitted changes): not promoted on a linked app.
  const bare = await t.send("POST", "/v1/apps/shop/envs/staging/deploys", tok, { files: [{ path: "index.html", data: "dirty" }] });
  assert.equal((await promote(bare.body.deploy.id)).body.error, "no_commit");
  const s4b = await stage(t.gh.repo("octo/shop").refs.get("feat/y")!, "feat/y");
  assert.equal(s4b.body.deploy.id !== s4.body.deploy.id, true);
  // Then it goes: main fast-forwarded to exactly that commit.
  const r5 = await promote(s4b.body.deploy.id);
  assert.equal(r5.status, 200, JSON.stringify(r5.body));
  assert.equal(repo.refs.get("main"), t.gh.repo("octo/shop").refs.get("feat/y"));
  assert.equal(r5.body.deploy.tag, "v2");
}));
