import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../server/main.ts";
import { loadConfig } from "../server/config.ts";

async function setup() {
  const dataDir = await mkdtemp(join(tmpdir(), "cresslet-names-"));
  const srv = await createServer(loadConfig({ dataDir, domain: "test.local", publicPort: 80, adminToken: "adm" }));
  const json = async (method: string, path: string, token?: string, input?: unknown) => {
    const headers = new Headers({ host: "test.local" });
    if (token) headers.set("authorization", `Bearer ${token}`);
    if (input !== undefined) headers.set("content-type", "application/json");
    const r = await srv.handler(new Request(`http://test.local${path}`, { method, headers, body: input === undefined ? undefined : JSON.stringify(input) }));
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const account = async (email: string) =>
    (await json("POST", "/v1/accounts", "adm", { email })).body.token as string;
  return { dataDir, srv, json, account };
}

test("names: suggest a free name, check one, and create apps and pages with a chosen name", async () => {
  const t = await setup();
  try {
    const tok = await t.account("a@b.co");

    // Suggestions: a readable name for an app, an unguessable one for a page. No login needed.
    const app = (await t.json("GET", "/v1/names")).body;
    assert.match(app.name, /^[a-z]+-[a-z]+-[0-9a-f]{4}$/);
    assert.equal(app.url, `http://${app.name}.test.local`);
    assert.match((await t.json("GET", "/v1/names?kind=page")).body.name, /^pg-[0-9a-f]{20}$/);
    assert.equal((await t.json("GET", "/v1/names?kind=x")).status, 400);

    // Checks: free, invalid (format, reserved), taken.
    assert.deepEqual((await t.json("GET", "/v1/names/my-shop")).body, { name: "my-shop", available: true, url: "http://my-shop.test.local" });
    for (const bad of ["My-Shop", "-shop", "shop-", "a--b", "x".repeat(41)]) {
      const r = (await t.json("GET", `/v1/names/${bad}`)).body;
      assert.equal(r.available, false, bad);
      assert.equal(r.reason, "invalid", bad);
    }
    assert.deepEqual((await t.json("GET", "/v1/names/api")).body, { name: "api", available: false, reason: "reserved", message: "api is reserved" });
    assert.equal((await t.json("GET", "/v1/names/suggest")).body.available, true); // a name like any other

    // An app deployed under the chosen name gets it; the name is then taken for apps and pages alike.
    const d = await t.json("POST", "/v1/deploys", tok, { app: "my-shop", files: [{ path: "index.html", data: "hi" }] });
    assert.equal(d.status, 201);
    assert.equal(d.body.app.name, "my-shop");
    assert.equal(d.body.app.url, "http://my-shop.test.local");
    const taken = (await t.json("GET", "/v1/names/my-shop")).body;
    assert.equal(taken.available, false);
    assert.equal(taken.reason, "taken");
    // Create-only (the studio's picker): a name taken since the check is a 409, not a deploy over that app.
    const again = await t.json("POST", "/v1/deploys", tok, { app: "my-shop", create: true, files: [{ path: "index.html", data: "over" }] });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, "conflict");
    // Someone else can't create (or deploy over) it.
    const other = await t.account("o@b.co");
    assert.equal((await t.json("POST", "/v1/deploys", other, { app: "my-shop", files: [{ path: "index.html", data: "x" }] })).status, 403);

    // Pages: a chosen name, or a generated one when left out.
    const p = await t.json("POST", "/v1/pages", tok, { name: "q3-report", html: "<h1>Q3</h1>" });
    assert.equal(p.status, 201);
    assert.equal(p.body.page.name, "q3-report");
    assert.equal(p.body.page.url, "http://q3-report.test.local");
    assert.match((await t.json("POST", "/v1/pages", tok, { html: "x" })).body.page.name, /^pg-[0-9a-f]{20}$/);
    assert.equal((await t.json("POST", "/v1/pages", tok, { name: "q3-report", html: "x" })).status, 409);
    assert.equal((await t.json("POST", "/v1/pages", tok, { name: "my-shop", html: "x" })).status, 409);
    assert.equal((await t.json("POST", "/v1/pages", tok, { name: "Bad Name", html: "x" })).body.error, "invalid_name");
    assert.equal((await t.json("POST", "/v1/pages", tok, { name: 7, html: "x" })).status, 400);
    assert.equal((await t.json("GET", "/v1/names/q3-report")).body.reason, "taken");
    // The chosen name is the page's (GET /v1/pages/:name).
    assert.equal((await t.json("GET", "/v1/pages/q3-report", tok)).body.page.name, "q3-report");
  } finally {
    await t.srv.close();
    await rm(t.dataDir, { recursive: true, force: true });
  }
});

test("names: renaming an app or artifact moves its address and frees the old name", async () => {
  const t = await setup();
  const visit = async (host: string) => {
    const r = await t.srv.handler(new Request(`http://${host}/`, { headers: { host } }));
    return { status: r.status, text: await r.text() };
  };
  try {
    const tok = await t.account("a@b.co");
    const other = await t.account("o@b.co");
    const d = await t.json("POST", "/v1/deploys", tok, { app: "old-shop", files: [{ path: "index.html", data: "shop" }] });
    assert.equal(d.status, 201);
    const { deployKey } = d.body;
    const id = d.body.app.id;
    assert.equal((await visit("old-shop.test.local")).text, "shop");

    // Only the owner and admins (or the deploy key); a valid, free name; the app the caller saw (`id`).
    assert.equal((await t.json("PUT", "/v1/apps/old-shop/name", other, { name: "new-shop" })).status, 403);
    assert.equal((await t.json("PUT", "/v1/apps/old-shop/name", tok, {})).status, 400);
    assert.equal((await t.json("PUT", "/v1/apps/old-shop/name", tok, { name: "Bad Name" })).body.error, "invalid_name");
    assert.equal((await t.json("PUT", "/v1/apps/old-shop/name", tok, { name: "api" })).body.error, "invalid_name");
    assert.equal((await t.json("PUT", "/v1/apps/old-shop/name", tok, { name: "new-shop", id: "app_other" })).status, 409);
    await t.json("POST", "/v1/deploys", other, { app: "elsewhere", files: [{ path: "index.html", data: "x" }] });
    const taken = await t.json("PUT", "/v1/apps/old-shop/name", tok, { name: "elsewhere" });
    assert.equal(taken.status, 409);
    assert.equal(taken.body.error, "conflict");
    // Its own name: nothing to do.
    assert.deepEqual((await t.json("PUT", "/v1/apps/old-shop/name", tok, { name: "old-shop" })).body,
      { name: "old-shop", previousName: "old-shop", url: "http://old-shop.test.local" });

    const r = await t.json("PUT", "/v1/apps/old-shop/name", tok, { name: "new-shop", id });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { name: "new-shop", previousName: "old-shop", url: "http://new-shop.test.local" });
    // Same app (id, deploys), new address; the old one is a 404 and free for anyone.
    const got = (await t.json("GET", "/v1/apps/new-shop", tok)).body;
    assert.equal(got.app.id, id);
    assert.equal(got.app.url, "http://new-shop.test.local");
    assert.equal((await visit("new-shop.test.local")).text, "shop");
    assert.equal((await visit("old-shop.test.local")).status, 404);
    assert.equal((await t.json("GET", "/v1/apps/old-shop", tok)).status, 404);
    assert.equal((await t.json("GET", "/v1/names/old-shop")).body.available, true);

    // A project still linked by the old name, with the app's deploy key: deployed to the renamed app, with a warning.
    const stale = await t.srv.handler(new Request("http://test.local/v1/deploys", {
      method: "POST",
      headers: { host: "test.local", "content-type": "application/json", "x-cresslet-deploy-key": deployKey },
      body: JSON.stringify({ app: "old-shop", files: [{ path: "index.html", data: "v2" }] }),
    }));
    const sb = await stale.json();
    assert.equal(stale.status, 201);
    assert.equal(sb.app.id, id);
    assert.equal(sb.app.name, "new-shop");
    assert.match(sb.deploy.warning, /old-shop is now new-shop/);
    assert.equal((await visit("new-shop.test.local")).text, "v2");
    // The deploy key renames it too; then the old name is someone else's to take.
    const byKey = await t.srv.handler(new Request("http://test.local/v1/apps/new-shop/name", {
      method: "PUT",
      headers: { host: "test.local", "content-type": "application/json", "x-cresslet-deploy-key": deployKey },
      body: JSON.stringify({ name: "shop-3" }),
    }));
    assert.equal(byKey.status, 200);
    assert.equal((await t.json("POST", "/v1/deploys", other, { app: "old-shop", files: [{ path: "index.html", data: "theirs" }] })).status, 201);
    assert.equal((await visit("old-shop.test.local")).text, "theirs");
    assert.equal((await visit("shop-3.test.local")).text, "v2");

    // Artifacts too.
    const p = await t.json("POST", "/v1/pages", tok, { name: "draft-report", html: "<h1>Q3</h1>", visibility: "public" });
    assert.equal(p.status, 201);
    assert.equal((await t.json("PUT", "/v1/apps/draft-report/name", tok, { name: "q3-report" })).status, 200);
    assert.equal((await t.json("GET", "/v1/pages/q3-report", tok)).body.page.url, "http://q3-report.test.local");
    assert.equal((await t.json("GET", "/v1/pages/draft-report", tok)).status, 404);
    assert.equal((await visit("q3-report.test.local")).text, "<h1>Q3</h1>");
  } finally {
    await t.srv.close();
    await rm(t.dataDir, { recursive: true, force: true });
  }
});

test("names: site admins restrict names, exact or containing a text, for new sites and renames", async () => {
  const t = await setup();
  try {
    const tok = await t.account("a@b.co");
    const deploy = (app: string, data = "x") => t.json("POST", "/v1/deploys", tok, { app, files: [{ path: "index.html", data }] });
    assert.equal((await deploy("billing")).status, 201); // from before it's restricted

    // Site admins only.
    for (const [method, path, input] of [["GET", "/v1/admin/names"], ["POST", "/v1/admin/names", { names: ["x"] }], ["DELETE", "/v1/admin/names/x"]] as const) {
      assert.equal((await t.json(method, path, undefined, input)).status, 401);
      assert.equal((await t.json(method, path, tok, input)).status, 403);
    }
    const empty = (await t.json("GET", "/v1/admin/names", "adm")).body;
    assert.deepEqual(empty.names, []);
    assert.equal(empty.domain, "test.local");
    for (const n of ["admin", "mail", "preview"]) assert.ok(empty.builtIn.includes(n), n);

    // As typed: any case, with this server's domain or not, twice. One bad name and none are added.
    const add = (names: unknown, mode?: string) => t.json("POST", "/v1/admin/names", "adm", { names, mode });
    const r = await add([" Billing ", "support.test.local", "billing"]);
    assert.equal(r.status, 201);
    assert.deepEqual(r.body, { names: ["billing", "support"], mode: "exact" });
    assert.equal((await add(["darn", "heck"], "contains")).status, 201);
    for (const bad of [["fine", "a b"], ["fine", "a--b"], ["fine", "shop.example.com"], ["fine", "x".repeat(41)], ["fine", ""]]) {
      assert.equal((await add(bad)).body.error, "invalid_name", bad[1]);
    }
    assert.equal((await add(["pg"], "contains")).body.error, "invalid_name"); // would refuse every generated artifact name
    for (const bad of [undefined, [], "billing", [7]]) assert.equal((await add(bad)).status, 400);
    assert.equal((await add(["fine"], "prefix")).status, 400);
    assert.equal((await add(Array.from({ length: 1997 }, (_, i) => `n${i}`))).body.error, "too_many");
    const list = (await t.json("GET", "/v1/admin/names", "adm")).body.names;
    assert.deepEqual(list.map((n: { name: string; mode: string; sites: string[] }) => [n.name, n.mode, n.sites]), [
      ["billing", "exact", ["billing"]], ["darn", "contains", []], ["heck", "contains", []], ["support", "exact", []],
    ]);

    // Refused everywhere a name is picked.
    const check = async (n: string) => (await t.json("GET", `/v1/names/${n}`)).body;
    assert.deepEqual(await check("support"), { name: "support", available: false, reason: "reserved", message: "support is reserved" });
    assert.equal((await check("my-support")).available, true); // exact only
    for (const n of ["darn", "darn-shop", "my-darned-shop"]) assert.equal((await check(n)).reason, "reserved", n);
    for (const n of ["support", "oh-darn"]) {
      for (const x of [
        await deploy(n),
        await t.json("POST", "/v1/apps", tok, { name: n }),
        await t.json("POST", "/v1/pages", tok, { name: n, html: "x" }),
        await t.json("PUT", "/v1/apps/billing/name", tok, { name: n }),
      ]) {
        assert.equal(x.status, 400);
        assert.equal(x.body.error, "invalid_name");
        assert.match(x.body.message, new RegExp(`^${n} is reserved`));
      }
    }
    // The site that has one keeps it.
    assert.equal((await deploy("billing", "v2")).status, 201);

    // Generated names steer clear of them.
    assert.equal((await add(["comet", "river", "ember"], "contains")).status, 201);
    for (let i = 0; i < 40; i++) assert.doesNotMatch((await t.json("GET", "/v1/names")).body.name, /comet|river|ember/);

    // Added again: its new mode. Removed: free again.
    assert.equal((await add(["support"], "contains")).status, 201);
    assert.equal((await check("my-support")).available, false);
    assert.equal((await t.json("DELETE", "/v1/admin/names/support", "adm")).status, 200);
    assert.equal((await t.json("DELETE", "/v1/admin/names/support", "adm")).status, 404);
    assert.equal((await deploy("support")).status, 201);
  } finally {
    await t.srv.close();
    await rm(t.dataDir, { recursive: true, force: true });
  }
});
