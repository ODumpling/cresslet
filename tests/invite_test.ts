// Invite links: a site admin invites by email, the invite gets a link (emailed through Resend, a local stub here) to
// set a password and log in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as httpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../server/main.ts";
import { type Config, loadConfig } from "../server/config.ts";

type Sent = { auth: string; body: { from: string; to: string[]; subject: string; text: string; html: string } };

async function setup(overrides: Partial<Config> = {}, opts: { mail?: boolean; resendStatus?: number } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "cresslet-invite-"));
  const sent: Sent[] = [];
  const stub = httpServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      sent.push({ auth: req.headers.authorization ?? "", body: JSON.parse(raw) });
      const status = opts.resendStatus ?? 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(status === 200 ? { id: "em_1" } : { message: "domain not verified" }));
    });
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const mail = opts.mail === false ? null : { apiKey: "re_test", from: "Cresslet <noreply@test.local>", baseUrl: `http://127.0.0.1:${(stub.address() as AddressInfo).port}` };
  const srv = await createServer(loadConfig({
    dataDir, domain: "test.local", publicPort: 80, adminToken: "adm", passwordLogin: true, clientIpHeader: "x-test-ip", mail, ...overrides,
  }));
  const json = async (path: string, init: RequestInit & { as?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("host", "test.local");
    headers.set("x-test-ip", "10.0.0.1");
    if (init.as) headers.set("authorization", `Bearer ${init.as}`);
    if (init.body) headers.set("content-type", "application/json");
    const r = await srv.handler(new Request(`http://test.local${path}`, { ...init, headers }));
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const post = (path: string, body: unknown, as?: string) => json(path, { method: "POST", body: JSON.stringify(body), as });
  const invite = (email: string, extra: Record<string, unknown> = {}) => post("/v1/admin/accounts", { email, ...extra }, "adm");
  const token = (url: string) => new URL(url).hash.replace(/^#token=/, "");
  return {
    sent, json, post, invite, token,
    dispose: async () => {
      await srv.close();
      stub.closeAllConnections();
      await new Promise((r) => stub.close(r));
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}
type T = Awaited<ReturnType<typeof setup>>;
const withServer = (fn: (t: T) => Promise<void>, overrides: Partial<Config> = {}, opts: Parameters<typeof setup>[1] = {}) => async () => {
  const t = await setup(overrides, opts);
  try {
    await fn(t);
  } finally {
    await t.dispose();
  }
};

test("config: mail is on with a Resend key", () => {
  assert.equal(loadConfig({}).mail, null);
  process.env.CRESSLET_RESEND_API_KEY = "re_x";
  try {
    const m = loadConfig({ domain: "ex.com" }).mail!;
    assert.equal(m.apiKey, "re_x");
    assert.equal(m.baseUrl, "https://api.resend.com");
  } finally {
    delete process.env.CRESSLET_RESEND_API_KEY;
  }
});

test("invite: emailed link sets a password, logs in, works once", withServer(async (t) => {
  const r = await t.invite("New@Ex.com");
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.email, { sent: true });
  assert.match(r.body.inviteUrl, /^http:\/\/test\.local\/invite#token=acct_[0-9a-f]+\.[0-9a-f]+$/);
  assert.equal(t.sent.length, 1);
  const mail = t.sent[0];
  assert.equal(mail.auth, "Bearer re_test");
  assert.deepEqual(mail.body.to, ["new@ex.com"]);
  assert.equal(mail.body.from, "Cresslet <noreply@test.local>");
  assert.ok(mail.body.text.includes(r.body.inviteUrl));
  assert.ok(mail.body.html.includes(r.body.inviteUrl));

  const tok = t.token(r.body.inviteUrl);
  const check = await t.post("/v1/auth/invite/check", { token: tok });
  assert.equal(check.status, 200);
  assert.equal(check.body.email, "new@ex.com");

  assert.equal((await t.post("/v1/auth/invite", { token: tok, password: "short" })).status, 400);
  const ok = await t.post("/v1/auth/invite", { token: tok, password: "hunter22!" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.account.email, "new@ex.com");
  assert.equal(ok.body.account.password, true);
  assert.equal((await t.json("/v1/me", { as: ok.body.token })).status, 200);

  // Used up; the password logs in; the account is active.
  assert.equal((await t.post("/v1/auth/invite", { token: tok, password: "another-one" })).status, 410);
  assert.equal((await t.post("/v1/auth/invite/check", { token: tok })).status, 410);
  assert.equal((await t.post("/v1/auth/password", { email: "new@ex.com", password: "hunter22!" })).status, 200);
  const list = await t.json("/v1/admin/accounts", { as: "adm" });
  assert.equal(list.body.accounts.find((a: { email: string }) => a.email === "new@ex.com").status, "active");
  assert.equal((await t.post(`/v1/admin/accounts/${ok.body.account.id}/invite`, {}, "adm")).status, 409);
}));

test("invite: wrong, tampered or withdrawn links are refused", withServer(async (t) => {
  const r = await t.invite("a@ex.com", { sendEmail: false });
  assert.equal(t.sent.length, 0);
  assert.deepEqual(r.body.email, { sent: false });
  const tok = t.token(r.body.inviteUrl);
  const [id, secret] = tok.split(".");
  for (const bad of ["", "nope", `${id}.${secret.replace(/.$/, (c) => (c === "0" ? "1" : "0"))}`, `${id}.`, `acct_0000.${secret}`]) {
    assert.equal((await t.post("/v1/auth/invite", { token: bad, password: "hunter22!" })).status, 410, bad);
  }
  assert.equal((await t.json(`/v1/admin/accounts/${id}`, { method: "DELETE", as: "adm" })).status, 200);
  assert.equal((await t.post("/v1/auth/invite", { token: tok, password: "hunter22!" })).status, 410);
}));

test("invite: copying the link again gives the same one; resend emails it", withServer(async (t) => {
  const r = await t.invite("b@ex.com", { sendEmail: false });
  const id = r.body.account.id;
  const again = await t.post(`/v1/admin/accounts/${id}/invite`, {}, "adm");
  assert.equal(again.status, 200);
  assert.equal(again.body.inviteUrl, r.body.inviteUrl);
  assert.equal(t.sent.length, 0);
  const resent = await t.post(`/v1/admin/accounts/${id}/invite`, { send: true }, "adm");
  assert.deepEqual(resent.body.email, { sent: true });
  assert.equal(t.sent.length, 1);
  assert.ok(t.sent[0].body.text.includes(r.body.inviteUrl));
}));

test("invite: Resend refusing it still invites; the link comes back", withServer(async (t) => {
  const r = await t.invite("c@ex.com");
  assert.equal(r.status, 201);
  assert.equal(r.body.email.sent, false);
  assert.match(r.body.email.error, /422: domain not verified/);
  assert.ok(r.body.inviteUrl);
}, {}, { resendStatus: 422 }));

test("invite: no mail set up: the link for the admin to send, and why no email", withServer(async (t) => {
  const r = await t.invite("d@ex.com");
  assert.equal(r.body.email.sent, false);
  assert.match(r.body.email.error, /CRESSLET_RESEND_API_KEY/);
  assert.ok(r.body.inviteUrl);
  const list = await t.json("/v1/admin/accounts", { as: "adm" });
  assert.equal(list.body.mail, false);
  assert.equal(list.body.passwordLogin, true);
}, {}, { mail: false }));

test("invite: password login off: no link; the email says to sign in with GitHub", withServer(async (t) => {
  const r = await t.invite("e@ex.com");
  assert.equal(r.body.inviteUrl, null);
  assert.deepEqual(r.body.email, { sent: true });
  assert.ok(t.sent[0].body.text.includes("http://test.local/login"));
  assert.equal((await t.post(`/v1/admin/accounts/${r.body.account.id}/invite`, {}, "adm")).status, 400);
  assert.equal((await t.post("/v1/auth/invite", { token: "x.y", password: "hunter22!" })).status, 404);
}, { passwordLogin: false }));
