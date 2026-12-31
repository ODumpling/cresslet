// Email from apps (server/app-mail.ts): `env.email.send` in a real sandbox, through Resend (a local stub here).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as httpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../server/main.ts";
import { type Config, loadConfig } from "../server/config.ts";
import { createBindings } from "../server/bindings.ts";
import { parseEmail, sendAppEmail } from "../server/app-mail.ts";
import { appSpec, envTarget } from "../server/envs.ts";
import { MailError, sendMail } from "../server/mail.ts";
import { ownerAuth } from "./owner.ts";

/** Sends the request's JSON body as an email; answers what the binding did. */
const APP = `
export default {
  async fetch(req, env) {
    try {
      return Response.json(await env.email.send(await req.json()));
    } catch (e) {
      return Response.json({ error: e.message });
    }
  },
};`;
const HELLO = { to: "ada@example.com", subject: "Hi", text: "Hello" };

type Answer = { status: number; body: unknown; headers?: Record<string, string> };
async function resend() {
  const sent: Record<string, unknown>[] = [];
  const keys: (string | undefined)[] = [];
  const answers: Answer[] = []; // the next ones; then 200s
  const server = httpServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      sent.push(JSON.parse(raw));
      keys.push(req.headers.authorization);
      const a = answers.shift() ?? { status: 200, body: { id: `em_${sent.length}` } };
      res.writeHead(a.status, { "content-type": "application/json", ...a.headers });
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    sent, keys, answers,
    mail: { apiKey: "re_test", from: "Cresslet <noreply@mail.test.local>", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    close: () => (server.closeAllConnections(), new Promise((r) => server.close(r))),
  };
}

async function setup(overrides: Partial<Config> = {}, emailsPerDay = 100) {
  const dataDir = await mkdtemp(join(tmpdir(), "cresslet-appmail-"));
  const stub = await resend();
  const cfg = loadConfig({ dataDir, domain: "test.local", publicPort: 80, mail: stub.mail, appMailDomain: "mail.test.local", ...overrides });
  cfg.limits.emailsPerDay = emailsPerDay;
  const srv = await createServer(cfg);
  const auth = await ownerAuth(srv.store);
  const call = async (path: string, body: unknown, host = "test.local", headers: Record<string, string> = auth) => {
    const r = await srv.handler(new Request(`http://${host}${path}`, {
      method: "POST", body: JSON.stringify(body), headers: { ...headers, host, "content-type": "application/json" },
    }));
    const text = await r.text();
    try {
      return { status: r.status, body: JSON.parse(text) };
    } catch {
      throw new Error(`${path}: ${r.status} ${text}`);
    }
  };
  const deploy = async (name: string) => {
    const d = await call("/v1/deploys", { app: name, files: [{ path: "index.html", data: "x" }], server: APP });
    assert.equal(d.status, 201, JSON.stringify(d.body));
    return (await srv.store.appByName(name))!;
  };
  return {
    srv, cfg, stub, call, deploy,
    send: async (name: string, message: unknown) => (await call("/api/send", message, `${name}.test.local`, {})).body,
    logs: (key: string) => srv.runtime.logs.recent(key, 1000).map((l) => l.msg).join("\n"),
    dispose: async () => {
      await srv.close();
      await stub.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}
type T = Awaited<ReturnType<typeof setup>>;
const withServer = (fn: (t: T) => Promise<void>, ...args: Parameters<typeof setup>) => async () => {
  const t = await setup(...args);
  try {
    await fn(t);
  } finally {
    await t.dispose();
  }
};

test("config: app email needs a bare domain and a Resend key; off by default", () => {
  const mail = { apiKey: "re_x", from: "x@ex.com", baseUrl: "http://x" };
  assert.equal(loadConfig({ mail }).appMailDomain, null);
  assert.equal(loadConfig({ mail, appMailDomain: "@Mail.Ex.com" }).appMailDomain, "mail.ex.com");
  assert.throws(() => loadConfig({ mail: null, appMailDomain: "mail.ex.com" }), /needs CRESSLET_RESEND_API_KEY/);
  for (const bad of ["localhost", "a b.com", "x@y.com", "https://mail.ex.com"]) {
    assert.throws(() => loadConfig({ mail, appMailDomain: bad }), /must be a bare domain/, bad);
  }
});

test("an app sends as <app>@<mail domain>; the key and recipients stay out of the sandbox and logs", withServer(async (t) => {
  const app = await t.deploy("shop");
  assert.deepEqual(await t.send("shop", HELLO), { id: "em_1", delivered: true });
  assert.deepEqual(t.stub.sent[0], { from: "shop <shop@mail.test.local>", to: ["ada@example.com"], subject: "Hi", text: "Hello" });
  assert.deepEqual(t.stub.keys, ["Bearer re_test"]);
  // Everything else a message may set; a sender of its own isn't one.
  await t.send("shop", { ...HELLO, to: ["a@b.co", "c@d.co"], html: "<b>Hi</b>", replyTo: "me@shop.co", fromName: "Ada's Shop, Inc.", from: "ceo@bank.com", bcc: "x@y.co" });
  assert.deepEqual(t.stub.sent[1], {
    from: "\"Ada's Shop, Inc.\" <shop@mail.test.local>", to: ["a@b.co", "c@d.co"], reply_to: "me@shop.co", subject: "Hi", text: "Hello", html: "<b>Hi</b>",
  });
  assert.match(t.logs(app.id), /email sent to 2 recipients \(em_2\)/);
  assert.doesNotMatch(t.logs(app.id), /a@b\.co|re_test/);
}));

test("bad messages are refused before anything is sent", withServer(async (t) => {
  await t.deploy("shop");
  assert.match((await t.send("shop", { ...HELLO, to: "x" })).error, /`to` must be an email address/);
  assert.match((await t.send("shop", { ...HELLO, text: "x".repeat(600 * 1024) })).error, /at most 512 KB/);
  assert.equal(t.stub.sent.length, 0);
}));

test("parseEmail: header injection, address lists, other senders' names", () => {
  assert.deepEqual(parseEmail({ ...HELLO, to: ["a@b.co", "a@b.co"] }).to, ["a@b.co"]);
  const bad: [Record<string, unknown> | null, RegExp][] = [
    [null, /a message is required/],
    [{ ...HELLO, to: [] }, /`to`/],
    [{ ...HELLO, to: "a@b.co,c@d.co" }, /`to`/],
    [{ ...HELLO, to: "Ann <a@b.co>" }, /`to`/],
    [{ ...HELLO, to: "a@b.co\nBcc: c@d.co" }, /`to`/],
    [{ ...HELLO, to: Array.from({ length: 11 }, (_, i) => `a${i}@b.co`) }, /at most 10/],
    [{ ...HELLO, subject: "a\r\nBcc: c@d.co" }, /`subject`/],
    [{ ...HELLO, subject: " " }, /`subject`/],
    [{ ...HELLO, text: "" }, /`text` or `html` is required/],
    [{ ...HELLO, html: 5 }, /must be strings/],
    [{ ...HELLO, replyTo: "x" }, /`replyTo`/],
    [{ ...HELLO, fromName: "ceo@bank.com" }, /`fromName`/],
    [{ ...HELLO, fromName: 'x" <ceo@bank.com>' }, /`fromName`/],
    [{ ...HELLO, fromName: "Cresslet Support" }, /can't contain "cresslet"/],
  ];
  for (const [m, why] of bad) assert.throws(() => parseEmail(m), why, JSON.stringify(m));
});

test("the daily limit counts recipients, across the account's apps", withServer(async (t) => {
  await t.deploy("shop");
  await t.deploy("blog");
  assert.equal((await t.send("shop", { ...HELLO, to: ["a@b.co", "c@d.co"] })).delivered, true);
  // Two more would go over: none is counted, so one still goes.
  assert.match((await t.send("blog", { ...HELLO, to: ["a@b.co", "c@d.co"] })).error, /daily limit reached \(3 recipients/);
  assert.equal((await t.send("blog", HELLO)).delivered, true);
  assert.match((await t.send("shop", HELLO)).error, /daily limit reached/);
  assert.equal(t.stub.sent.length, 2);
}, {}, 3));

test("staging logs the message instead of sending it", withServer(async (t) => {
  const app = await t.deploy("shop");
  const d = await t.call("/v1/apps/shop/envs/staging/deploys", { files: [{ path: "index.html", data: "x" }], server: APP });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  const [env] = await t.srv.store.environments(app.id);
  const spec = appSpec(t.cfg, t.srv.store, envTarget(app, env)); // (its host is private: asked directly)
  const r = await t.srv.runtime.fetch(spec, new Request(`${spec.appUrl}/api/send`, { method: "POST", body: JSON.stringify({ ...HELLO, text: "http://x/login?t=1" }) }));
  assert.deepEqual(await r.json(), { id: null, delivered: false });
  assert.match(t.logs(env.id), /not delivered \(staging\): to ada@example\.com, subject "Hi"\nhttp:\/\/x\/login\?t=1/);
  assert.equal(t.stub.sent.length, 0);
}));

test("names that look like the platform, disabled owners and deleted apps can't send", withServer(async (t) => {
  await t.deploy("support");
  assert.match((await t.send("support", HELLO)).error, /would look like the platform's own address/);
  const app = await t.deploy("shop");
  assert.equal((await t.send("shop", HELLO)).delivered, true);
  await t.srv.store.disableAccount(app.account_id!);
  assert.match((await t.send("shop", HELLO)).error, /this app can't send email/);
  const gone = await sendAppEmail(t.cfg, t.srv.store, "app_gone", null, HELLO);
  assert.equal(gone.ok, false);
  assert.equal(t.stub.sent.length, 1);
}));

test("the server's own sender isn't an app's to use", withServer(async (t) => {
  await t.deploy("hello");
  assert.match((await t.send("hello", HELLO)).error, /would look like the platform's own address/);
}, { mail: { apiKey: "re_x", from: "Cresslet <hello@mail.test.local>", baseUrl: "http://127.0.0.1:1" } }));

test("Resend's refusals: the message's fault is told, the operator's isn't", withServer(async (t) => {
  const app = await t.deploy("shop");
  t.stub.answers.push({ status: 422, body: { name: "validation_error", message: "Invalid `to` field" } });
  assert.match((await t.send("shop", HELLO)).error, /Resend refused it \(422: Invalid `to` field\)/);
  const { error } = console;
  const errors: string[] = [];
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    t.stub.answers.push({ status: 403, body: { name: "validation_error", message: "The mail.test.local domain is not verified" } });
    assert.equal((await t.send("shop", HELLO)).error, "email: couldn't be sent right now, try again later");
  } finally {
    console.error = error;
  }
  assert.match(errors.join("\n"), /couldn't send shop's email: .*not verified/);
  assert.doesNotMatch(t.logs(app.id), /not verified/);
}));

test("sendMail waits out Resend's rate limit, not its quotas", async () => {
  const stub = await resend();
  try {
    const limited = { status: 429, body: { name: "rate_limit_exceeded", message: "slow down" }, headers: { "retry-after": "0.01" } };
    stub.answers.push(limited, limited);
    assert.equal(await sendMail(stub.mail, HELLO), "em_3");
    stub.answers.push({ status: 429, body: { name: "daily_quota_exceeded", message: "quota" } });
    await assert.rejects(sendMail(stub.mail, HELLO), (e) => e instanceof MailError && e.status === 429 && e.reason === "daily_quota_exceeded");
    assert.equal(stub.sent.length, 4);
  } finally {
    await stub.close();
  }
});

test("a server that doesn't send email for apps says so", withServer(async (t) => {
  await t.deploy("shop");
  assert.match((await t.send("shop", HELLO)).error, /doesn't send email for apps/);
}, { appMailDomain: null }));

test("bindings: a few emails at once, some waiting, the rest refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cresslet-appmail-"));
  let active = 0, most = 0;
  const done: (() => void)[] = [];
  const b = createBindings(dir, {}, undefined, async () => {
    most = Math.max(most, ++active);
    await new Promise<void>((r) => done.push(r));
    active--;
    return { ok: true, result: {} };
  });
  try {
    const all = Array.from({ length: 60 }, () => b.fetch(new Request("http://host/email", { method: "POST", body: "{}" })).then((r) => r.status));
    let left = 60;
    for (const p of all) void p.then(() => left--);
    while (left) {
      await new Promise((r) => setImmediate(r));
      for (const f of done.splice(0)) f();
    }
    const statuses = await Promise.all(all);
    assert.equal(most, 4);
    assert.equal(statuses.filter((s) => s === 200).length, 54);
    assert.equal(statuses.filter((s) => s === 429).length, 6);
  } finally {
    await b.close();
    await rm(dir, { recursive: true, force: true });
  }
});
