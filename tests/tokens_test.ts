import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "../server/main.ts";
import { loadConfig } from "../server/config.ts";
import { LOGIN_IDLE_MS, sha256, type TokenKind } from "../server/store.ts";

async function setup(dataDir?: string, adminToken = "adm") {
  dataDir ??= await mkdtemp(join(tmpdir(), "cresslet-tok-"));
  const srv = await createServer(loadConfig({ dataDir, domain: "test.local", publicPort: 80, adminToken, siteAdmins: ["boss@b.co"] }));
  const json = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("host", "test.local");
    if (init.body) headers.set("content-type", "application/json");
    const r = await srv.handler(new Request(`http://test.local${path}`, { ...init, headers }));
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const account = async (email: string) =>
    (await json("/v1/accounts", { method: "POST", headers: bearer(adminToken), body: JSON.stringify({ email }) })).body.token as string;
  const deploy = (token: string, app?: string) =>
    json("/v1/deploys", { method: "POST", headers: bearer(token), body: JSON.stringify({ app, files: [{ path: "index.html", data: "hi" }] }) });
  const mint = (token: string, input: unknown) =>
    json("/v1/me/tokens", { method: "POST", headers: bearer(token), body: JSON.stringify(input) });
  return { dataDir, srv, json, bearer, account, deploy, mint };
}

test("named tokens: create, list (no secrets), last used, revoke one", async () => {
  const t = await setup();
  try {
    const root = await t.account("a@b.co");
    const made = await t.mint(root, { name: "CI" });
    assert.equal(made.status, 201);
    assert.match(made.body.token, /^clv_acct_/);
    assert.deepEqual(
      { ...made.body.info, id: undefined, createdAt: undefined },
      { id: undefined, name: "CI", kind: null, role: "admin", apps: null, createdAt: undefined, lastUsedAt: null },
    );
    const ci = made.body.token;
    const me = (await t.json("/v1/me", { headers: t.bearer(ci) })).body;
    assert.equal(me.tokenInfo.name, "CI");
    assert.equal(me.token, undefined); // clients (studio setAccount) read `token` as a secret string

    const list = await t.json("/v1/me/tokens", { headers: t.bearer(root) });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.tokens.map((x: { name: string; current: boolean }) => [x.name, x.current]), [
      ["Operator-issued", true],
      ["CI", false],
    ]);
    assert.ok(list.body.tokens[1].lastUsedAt, "use recorded");
    assert.ok(!/clv_(acct|scoped)_/.test(JSON.stringify(list.body)), "secrets never listed");

    // Revoke one: it stops working, the others keep going.
    const ciId = made.body.info.id;
    assert.equal((await t.json(`/v1/me/tokens/${ciId}`, { method: "DELETE", headers: t.bearer(root) })).status, 200);
    assert.equal((await t.json("/v1/me", { headers: t.bearer(ci) })).status, 401);
    assert.equal((await t.json("/v1/me", { headers: t.bearer(root) })).status, 200);
    assert.equal((await t.json(`/v1/me/tokens/${ciId}`, { method: "DELETE", headers: t.bearer(root) })).status, 404);

    // Another account can't see or revoke them.
    const other = await t.account("o@b.co");
    const rootId = list.body.tokens[0].id;
    assert.equal((await t.json(`/v1/me/tokens/${rootId}`, { method: "DELETE", headers: t.bearer(other) })).status, 404);
    assert.equal((await t.json("/v1/me", { headers: t.bearer(root) })).status, 200);
    assert.equal((await t.json("/v1/me/tokens", { headers: t.bearer(other) })).body.tokens.length, 1);

    // A token revoked while its create request is still sending the body can't mint one.
    const doomed = (await t.mint(root, { name: "doomed" })).body;
    let reading!: () => void, send!: () => void;
    const started = new Promise<void>((r) => (reading = r)), go = new Promise<void>((r) => (send = r));
    const slow = t.srv.handler(new Request("http://test.local/v1/me/tokens", {
      method: "POST",
      headers: { host: "test.local", "content-type": "application/json", ...t.bearer(doomed.token) },
      body: new ReadableStream({
        async pull(ctrl) { // first pull = the handler (past auth) reads the body
          reading();
          await go;
          ctrl.enqueue(new TextEncoder().encode('{"name":"sneaky"}'));
          ctrl.close();
        },
      }, { highWaterMark: 0 }),
      duplex: "half",
    } as RequestInit));
    await started;
    assert.equal((await t.json(`/v1/me/tokens/${doomed.info.id}`, { method: "DELETE", headers: t.bearer(root) })).status, 200);
    send();
    assert.equal((await slow).status, 401);
    const names = (await t.json("/v1/me/tokens", { headers: t.bearer(root) })).body.tokens.map((x: { name: string }) => x.name);
    assert.ok(!names.includes("sneaky"), names.join());

    // Validation.
    assert.equal((await t.mint(root, { name: "" })).status, 400);
    assert.equal((await t.mint(root, { name: "x".repeat(65) })).status, 400);
    assert.equal((await t.mint(root, { name: "x", role: "owner" })).status, 400);
    assert.equal((await t.mint(root, { name: "x", apps: [] })).status, 400);
    assert.equal((await t.mint(root, { name: "x", apps: ["nope"] })).status, 400);
    const theirs = (await t.deploy(other)).body.app.name;
    assert.equal((await t.mint(root, { name: "x", apps: [theirs] })).status, 400);
  } finally {
    await t.srv.close();
    await rm(t.dataDir, { recursive: true, force: true });
  }
});

test("scoped tokens: roles and app limits are enforced", async () => {
  const t = await setup();
  try {
    const root = await t.account("a@b.co");
    const one = (await t.deploy(root)).body.app.name, two = (await t.deploy(root)).body.app.name;
    const tok = async (input: unknown) => (await t.mint(root, input)).body.token as string;
    const read = await tok({ name: "dash", role: "read" });
    const dep = await tok({ name: "ci", role: "deploy", apps: [one] });
    const depAll = await tok({ name: "ci all", role: "deploy" });
    // Scoped tokens don't look like full-access ones: a server from before scoped tokens ignores them.
    assert.match(read, /^clv_scoped_/);
    assert.match(dep, /^clv_scoped_/);
    assert.match(await tok({ name: "full", role: "admin" }), /^clv_acct_/);
    const adm1 = await tok({ name: "app admin", role: "admin", apps: [one] });
    const st = async (token: string, method: string, path: string, body?: unknown) =>
      (await t.json(path, { method, headers: t.bearer(token), body: body === undefined ? undefined : JSON.stringify(body) })).status;

    // read: look, don't touch.
    assert.equal(await st(read, "GET", `/v1/apps/${one}`), 200);
    assert.equal(await st(read, "GET", `/v1/apps/${two}/logs`), 200);
    assert.equal(await st(read, "GET", `/v1/apps/${one}/secrets`), 200);
    assert.equal(await st(read, "POST", `/v1/apps/${one}/db/query`, { sql: "select 1" }), 200);
    assert.equal((await t.deploy(read, one)).status, 403);
    assert.equal((await t.deploy(read)).status, 403); // no new apps either
    assert.equal(await st(read, "POST", `/v1/apps/${one}/rollback`, {}), 403);
    assert.equal(await st(read, "PUT", `/v1/apps/${one}/secrets`, { K: "v" }), 403);
    assert.equal(await st(read, "DELETE", `/v1/apps/${one}`), 403);
    assert.equal((await t.json("/v1/apps", { headers: t.bearer(read) })).body.apps.length, 2);

    // deploy, limited to one app: deploy/rollback there, nothing elsewhere, no new apps, no admin.
    assert.equal((await t.deploy(dep, one)).status, 201);
    assert.equal(await st(dep, "POST", `/v1/apps/${one}/rollback`, {}), 200);
    assert.equal(await st(dep, "GET", `/v1/apps/${one}/logs`), 200);
    assert.equal((await t.deploy(dep, two)).status, 403);
    assert.equal(await st(dep, "GET", `/v1/apps/${two}`), 403);
    assert.equal((await t.deploy(dep)).status, 403);
    assert.equal((await t.deploy(dep, "brand-new-app")).status, 403);
    assert.equal(await st(dep, "PUT", `/v1/apps/${one}/egress`, { allow: [] }), 403);
    assert.equal(await st(dep, "DELETE", `/v1/apps/${one}`), 403);
    assert.deepEqual((await t.json("/v1/apps", { headers: t.bearer(dep) })).body.apps.map((a: { name: string }) => a.name), [one]);
    assert.equal((await t.json("/v1/me", { headers: t.bearer(dep) })).status, 200); // `cresslet login --token` works

    // deploy over all apps: every existing app, but no new apps (they come with a full-control deploy key).
    assert.equal((await t.deploy(depAll, two)).status, 201);
    assert.equal((await t.deploy(depAll)).status, 403);
    assert.equal((await t.deploy(depAll, "brand-new-app")).status, 403);
    assert.equal(await st(depAll, "PUT", `/v1/apps/${two}/secrets`, { K: "v" }), 403);

    // admin limited to one app: manages it, but not the account (tokens, new apps) or other apps.
    assert.equal(await st(adm1, "PUT", `/v1/apps/${one}/secrets`, { K: "v" }), 200);
    assert.equal(await st(adm1, "PUT", `/v1/apps/${two}/secrets`, { K: "v" }), 403);
    assert.equal(await st(adm1, "GET", "/v1/me/tokens"), 403);
    assert.equal(await st(adm1, "POST", "/v1/me/tokens", { name: "escalate" }), 403);
    assert.equal(await st(adm1, "POST", "/v1/me/token", {}), 403);
    for (const x of [read, dep]) {
      assert.equal(await st(x, "GET", "/v1/me/tokens"), 403);
      assert.equal(await st(x, "POST", "/v1/me/tokens", { name: "escalate", role: "admin" }), 403);
    }
    assert.equal((await t.deploy(adm1)).status, 403);
    assert.equal(await st(adm1, "DELETE", `/v1/apps/${one}`), 200);

    // A deleted app doesn't come back into scope when its name is reused.
    assert.equal((await t.deploy(root, one)).status, 201);
    assert.equal((await t.deploy(dep, one)).status, 403);
    const listed = (await t.json("/v1/me/tokens", { headers: t.bearer(root) })).body.tokens;
    assert.deepEqual(listed.find((x: { name: string }) => x.name === "ci").apps, []);
  } finally {
    await t.srv.close();
    await rm(t.dataDir, { recursive: true, force: true });
  }
});

test("site admin routes need a full-access token", async () => {
  const t = await setup();
  try {
    const boss = await t.account("boss@b.co");
    const app = (await t.deploy(boss)).body.app.name;
    assert.equal((await t.json("/v1/admin/sites", { headers: t.bearer(boss) })).status, 200);
    for (const input of [{ name: "r", role: "read" }, { name: "d", role: "deploy" }, { name: "a1", role: "admin", apps: [app] }]) {
      const tok = (await t.mint(boss, input)).body.token;
      assert.equal((await t.json("/v1/admin/sites", { headers: t.bearer(tok) })).status, 403, input.name);
      assert.equal((await t.json(`/v1/admin/sites/${app}`, { method: "DELETE", headers: t.bearer(tok) })).status, 403, input.name);
    }
  } finally {
    await t.srv.close();
    await rm(t.dataDir, { recursive: true, force: true });
  }
  // An operator token that happens to look like an account token still works as the operator's.
  const op = await setup(undefined, "clv_scoped_operator");
  try {
    assert.ok(await op.account("x@b.co"));
    assert.equal((await op.json("/v1/admin/sites", { headers: op.bearer("clv_scoped_operator") })).status, 200);
  } finally {
    await op.srv.close();
    await rm(op.dataDir, { recursive: true, force: true });
  }
});

// Upgrading a SQLite database from an older release; a Postgres database starts at the current schema.
const onPostgres = process.env.CRESSLET_DATABASE_URL ? "SQLite upgrade path (CRESSLET_DATABASE_URL is set)" : false;

test("tokens from before named tokens keep full access", { skip: onPostgres }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cresslet-tok-mig-"));
  try {
    // The previous schema, with one account and one token.
    const legacy = "clv_acct_" + "ab".repeat(24);
    const db = new DatabaseSync(join(dataDir, "cresslet.db"));
    db.exec(`
      CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE tokens (hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL);
      INSERT INTO accounts VALUES ('acct_1', 'old@b.co', 1);
    `);
    db.prepare("INSERT INTO tokens VALUES (?, 'acct_1', 2)").run(await sha256(legacy));
    db.prepare("INSERT INTO tokens VALUES (?, 'acct_1', 3)").run(await sha256(legacy + "2"));
    db.close();

    const t = await setup(dataDir);
    try {
      const me = await t.json("/v1/me", { headers: t.bearer(legacy) });
      assert.equal(me.status, 200);
      assert.equal(me.body.account.email, "old@b.co");
      assert.equal(me.body.tokenInfo.role, "admin");
      assert.equal(me.body.tokenInfo.apps, null);
      const list = (await t.json("/v1/me/tokens", { headers: t.bearer(legacy) })).body.tokens;
      assert.equal(list.length, 2);
      assert.notEqual(list[0].id, list[1].id);
      assert.match(list[0].id, /^tok_/);
      assert.equal((await t.deploy(legacy)).status, 201);
      assert.equal((await t.mint(legacy, { name: "new" })).status, 201);
    } finally {
      await t.srv.close();
    }
    // Rolled back, the old server inserts a token without an id; upgrading again gives it one.
    const db2 = new DatabaseSync(join(dataDir, "cresslet.db"));
    db2.prepare("INSERT INTO tokens (hash, account_id, created_at) VALUES (?, 'acct_1', 4)").run(await sha256(legacy + "3"));
    db2.close();
    const t2 = await setup(dataDir);
    try {
      const ids = (await t2.json("/v1/me/tokens", { headers: t2.bearer(legacy) })).body.tokens.map((x: { id: string }) => x.id);
      assert.equal(ids.length, 4);
      assert.ok(ids.every((x: string) => /^tok_/.test(x)));
      assert.equal(new Set(ids).size, 4);
    } finally {
      await t2.srv.close();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("logins unused for too long end; named tokens stay", async () => {
  const t = await setup();
  try {
    const { store } = t.srv;
    const named = await t.account("a@b.co");
    const acct = (await t.json("/v1/me", { headers: t.bearer(named) })).body.account.id as string;
    const login = (kind: TokenKind, name: string) => store.issueToken(acct, { name, kind });
    const idle = async (tokenId: string, ms: number, used = true) => {
      const at = Date.now() - ms;
      await store.db.run("UPDATE tokens SET created_at = ?, last_used_at = ? WHERE id = ?", at, used ? at : null, tokenId);
    };
    const status = async (token: string) => (await t.json("/v1/me", { headers: t.bearer(token) })).status;
    const MIN = 60_000;

    for (const kind of ["session", "cli"] as const) {
      const old = await login(kind, `old ${kind}`), never = await login(kind, `never used ${kind}`), recent = await login(kind, `recent ${kind}`);
      await idle(old.info.id, LOGIN_IDLE_MS[kind] + MIN);
      await idle(never.info.id, LOGIN_IDLE_MS[kind] + MIN, false);
      await idle(recent.info.id, LOGIN_IDLE_MS[kind] - MIN);
      // Refused at once, before the pruning gets to it, and a try doesn't bring it back.
      assert.equal(await status(old.token), 401);
      assert.equal(await status(old.token), 401);
      assert.equal(await status(never.token), 401);
      assert.equal(await store.tokenLive(acct, old.info.id), false);
      assert.equal(await store.tokenLive(acct, recent.info.id), true);
      assert.equal(await status(recent.token), 200); // and its use keeps it going
    }
    const root = (await store.tokens(acct)).find((x) => x.name === "Operator-issued")!;
    await idle(root.id, 1000 * 86_400_000);

    const revoked: string[] = [];
    store.events.on("tokens-revoked", (_: string, ids: string[]) => revoked.push(...ids));
    await store.pruneLogins();
    assert.equal(revoked.length, 4); // Live Link closes their connections
    const left = await store.db.all<{ name: string }>("SELECT name FROM tokens WHERE account_id = ? ORDER BY name", acct);
    assert.deepEqual(left.map((x) => x.name), ["Operator-issued", "recent cli", "recent session"]);
    const list = (await t.json("/v1/me/tokens", { headers: t.bearer(named) })).body.tokens;
    assert.deepEqual(Object.fromEntries(list.map((x: { name: string; kind: string | null }) => [x.name, x.kind])),
      { "Operator-issued": null, "recent session": "session", "recent cli": "cli" });
  } finally {
    await t.srv.close();
    await rm(t.dataDir, { recursive: true, force: true });
  }
});
