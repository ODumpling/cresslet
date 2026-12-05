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
