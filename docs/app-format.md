# App format

A Cresslet app = static client + optional server fetch handler.

```
cresslet.json          { "name": "my-app", "routes": ["/api/*"], "crons": ["*/15 * * * *"] }
index.html           entry; local <script type="module" src> / <link rel="stylesheet"> get bundled
src/                 client code (TS/TSX/JSX/CSS/JSON/images)
public/              copied as-is to site root
server/index.ts      export default { fetch(req, env, ctx) }; bindings: import { db, files, email, secrets, app } from "cresslet"
.env                 CRESSLET_PUBLIC_* / VITE_* → import.meta.env (client, build time)
.env.cresslet          local dev secrets (not deployed)
.cresslet/             build output + app.json (deploy key). Gitignored.
```

## Routing

1. Path matches a `routes` pattern (default `/api/*`) and a server exists → server.
2. Static file in deploy (`/x` also tries `/x.html`, `/x/index.html`).
3. Extension-less path → `index.html` (SPA fallback).
4. `404.html` if present, else 404.

Patterns: exact (`/hook`), prefix (`/api/*` matches `/api` and `/api/...`), or `/*` (everything → server; static is then never served).
A pattern starting with `!` excludes: a path matching any `!pattern` never goes to the server, so `["/*", "!/assets/*", "!/favicon.svg"]`
sends everything but built assets and public files to the server (what SSR frameworks need).

## Framework apps (Vite: TanStack Start, Astro, …)

Instead of `index.html` + `server/index.ts`, a project can build with its framework (templates: `tanstack-start`, `astro`;
needs cresslet ≥ 0.3.0):

```json
{
  "routes": ["/*", "!/assets/*", "!/favicon.svg"],
  "build": { "command": "vite build", "static": "dist/client", "server": "dist/server/server.js", "dev": "vite dev" }
}
```

`cresslet build`/`deploy` run `command`, serve `static` as the deploy's static files, and bundle `server` (a module whose
default export is `{ fetch }`, here TanStack Start's server entry) with all its imports into the one `server.js` the
sandbox runs. `cresslet dev` runs `dev`; `cresslet/vite`'s `cresslet()` plugin gives server code under `vite dev` the same
bindings (`.cresslet/dev/` data, `.env.cresslet` secrets). The studio doesn't run
`build.command`: it has its own build for TanStack Start, and none for Astro (a CLI-only template).

Astro's server entry comes from an adapter; the template carries a small one (`adapter/`) that exports `{ fetch }`.

## Vue and Svelte

A client can be written in Vue or Svelte (templates: `vue`, `svelte`): `.vue`, `.svelte` and `.svelte.ts` files are compiled
with the project's own `vue` / `svelte` package, the same in the studio and the CLI (cresslet ≥ 0.6.0). There is no Vite, so
`vite.config.*` and `svelte.config.js` aren't read.

## Server Env

```ts
import { db, secrets, type Env, type ExecutionContext } from "cresslet"; // the cresslet npm package (SDK + CLI), bundled into server.js

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const id = Number(new URL(req.url).searchParams.get("id"));
    const todo = await db.first(db.sql`SELECT * FROM todos WHERE id = ${id}`);
    const res = await fetch("https://api.stripe.com/v1/balance", {
      headers: { authorization: `Bearer ${secrets.get("STRIPE_KEY")}` }, // server-side only
    });
    return Response.json({ todo, stripeOk: res.ok });
  },
};
```

The bindings come from the `cresslet` package's imports, or from the `env` argument (the same bindings; `env` keeps working
for apps deployed before the SDK). Types (`Env`, `ScheduledEvent`, `WebSocketPair`, …) ship in the package: a project
made before 0.2.0 deletes its `server/cresslet.d.ts` when it starts importing from `"cresslet"` (its globals would be
declared twice). `lastInsertRowid` is SQLite's; `INSERT … RETURNING id` works on any provider. Awaiting a ``db.sql`…` ``
runs it, so return one from an `async` function only to run it.

WebSockets: requests with `Upgrade: websocket` on a server route reach `fetch`; answer with a `WebSocketPair` (Workers API). Open sockets keep the sandbox running; a redeploy closes them, and so does the server after 10 minutes without traffic or an hour in all by default (`CRESSLET_WS_IDLE_MS` / `CRESSLET_WS_MAX_MS`; clients should reconnect). Each app has a cap on open sockets (`CRESSLET_MAX_WEBSOCKETS_PER_APP`); past it, upgrades get 503. Works on the platform, in `cresslet dev` (not in a framework app's own dev server, e.g. `vite dev`) and in the studio preview (there, saving a server file restarts the server and closes its sockets with 1012). On the platform only the request that opened a socket may use it (workerd: "Cannot perform I/O on behalf of a different request"; `cresslet dev` and the preview don't enforce this): to broadcast, queue the message for each socket and wake a loop started by the request that opened it, which does the sending.

```ts
if (req.headers.get("upgrade") === "websocket") {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.addEventListener("message", (e) => server.send(`echo ${e.data}`));
  return new Response(null, { status: 101, webSocket: client });
}
```

Cron triggers: each `crons` entry in `cresslet.json` (standard 5-field expression incl. `MON-FRI`/`JAN` names, UTC, ≤ 5; one run at a time per app) calls the server's `scheduled` export; the result is logged (`cresslet logs`). The studio's Crons tab shows each one's next runs and recent results, and pauses, resumes or runs one now.

```ts
export default {
  fetch(req, env, ctx) { … },
  async scheduled(event: ScheduledEvent, env: Env, ctx) { /* event.cron, event.scheduledTime */ },
}
```

| Binding | API |
|---|---|
| `db` | ``sql`…${v}` `` → a statement whose values are parameters (a nested `db.sql` is spliced in); `query(q)` → rows (or `await q`), `first(q)` → row \| null, `run(q)` → `{changes, lastInsertRowid}`; each also takes `(sql, ...params)` with `?`. `exec(sql)` (DDL, no params). `batch([q, "sql", {sql, params}, …])` → `{rows, changes, lastInsertRowid}[]`: one transaction (a savepoint), all or none, with no other statement in between; transaction control (`BEGIN`, `COMMIT`, `SAVEPOINT`, …) isn't allowed in it, nor are `PRAGMA`, `ATTACH` and `DETACH` (a rollback doesn't undo them). Each item is one statement: as with `query`/`run`, SQL after its first statement isn't run (use `exec` for scripts). `raw(q)` (contract 2) → the rows as arrays of values in column order (same-named columns, a join's `id`s, each keep theirs), and a `{sql, params, raw: true}` statement in a batch answers its rows so too: what query builders use (`cresslet/drizzle`). Inside a transaction the app opened with `exec("BEGIN")`, a batch is part of it, and SQLite's `OR ROLLBACK` conflict clause rolls back that whole transaction. Per-app SQLite, SQLite SQL (`ATTACH`/`VACUUM INTO`, temp tables, `temp_store_directory`, `fts3_tokenizer` and the size/journal pragmas are refused; plain `VACUUM` works) |
| `kv` | SDK only (cresslet ≥ 0.3.0, contract 1): `get(key)` → JSON value \| null, `set(key, value, { ttl })` (seconds), `delete(key)`, `incr(key, by = 1, { ttl })` (atomic; ttl applies when the counter starts), `list(prefix, { limit })` → `{key, value, expiresAt}[]`. Kept in the app's database (table `_cresslet_kv`), so it counts toward its size and moves with it |
| `files` | `put(key, body, {contentType})`, `get(key) → Response \| null`, `delete(key)`, `list(prefix) → {key,size,contentType,updatedAt}[]` |
| `email` | `send({ to, subject, text, html, replyTo, fromName })` → `{ id, delivered }` (cresslet ≥ 0.7.0, contract 3): see [Email](#email) |
| `secrets` | `get(name)` (throws, naming it, if unset), `optional(name) → string \| undefined`, record access (`secrets.NAME`, `Object.keys(secrets)`). Set via `cresslet secrets set`; `.env.cresslet` locally |
| `app` | `{ id, name, url, deployId, env }`: `env` is `"production"`, or `"staging"` on the app's private staging host ([environments](api.md#environments)), whose `url` is `<app>--staging.<domain>` |

`env` has the same `db` (minus `sql`; `query/first/run/raw/exec` take SQL strings, `batch` takes `{sql, params, raw?}[]`), `files`, `email`,
`secrets` (a plain record) and `app`.

Same API in three runtimes: platform sandbox (workerd), `cresslet dev` (Node), studio preview (browser worker, sql.js).
The studio preview runs SQLite as sql.js, which binds whole numbers that fit in 32 bits as INTEGER (so `${3} / 2` is `1` there, `1.5` on the platform, where JS numbers bind as REAL; write `CAST(${x} AS REAL)` when it matters), reads TEXT only up to an embedded NUL, binds integers beyond 32 bits as REAL (exact up to 2^53: stored as
INTEGER in an `INTEGER` column, but integer division and `typeof()` on the parameter itself differ) and refuses
bigints past ±2^53; the platform and `cresslet dev` bind 64-bit integers. It also saves the database by reopening it (300 ms after a write), so connection state such as SQL's own `last_insert_rowid()` starts over after a save there (`lastInsertRowid` in results is kept). Studio builds resolve `"cresslet"` to the SDK the studio ships (`studio/vendor/cresslet-sdk.js`), not the project's
`node_modules/cresslet`.

Bindings exist once a handler runs: in the sandbox they load on the first request or cron run. Using the SDK at module
top level throws a `CressletError` that says so.

### Email

An app sends email with one call: no keys, no DNS, nothing to set up.

```ts
import { email } from "cresslet";

await email.send({
  to: "ada@example.com",            // or up to 10 addresses (they see each other)
  subject: "Your booking is confirmed",
  text: "See you on Friday.",       // text, html or both
  html: "<p>See you on <b>Friday</b>.</p>",
  replyTo: "bookings@example.com",  // optional: nobody reads the sending address
  fromName: "Ada's Bookings",       // optional: default, the app's name
});
```

- **Sender**: always `<app name>@<mail domain>` (`shop@mail.cresslet.dev` on cresslet.dev); renaming the app changes it. An app can't pick another address, and one named like a platform mailbox (`support`, `security`, `billing`, …) can't send.
- **Only production delivers.** `cresslet dev`, the studio preview and [staging](api.md#environments) (whose data may be a copy of production's) log the message, its text too, and answer `{ id: null, delivered: false }`.
- **Limit**: 100 recipients per 24 hours for all of an account's apps together (`CRESSLET_EMAILS_PER_DAY`); each address counts, whether or not the mail provider then takes the email. A message is at most 512 KB. No attachments, cc or bcc.
- **It throws** when the email isn't taken: a bad message, the daily limit, no email on this server. `delivered: true` means the provider took it, not that it arrived. Catch it where the email isn't the point of the request.
- Send only what people asked for (sign-in links, receipts, notices): everyone's apps share the domain's reputation. A form that emails any address typed into it needs a limit of its own (`kv.incr`), or strangers can spend the allowance.

### SDK runtime contract

Each runtime publishes the env on `globalThis[Symbol.for("cresslet.runtime")]` as
`{ contract, runtime, paramStyle, env }` (`env` null while the app's module evaluates): `runtime/cresslet-runtime.ts` in
the sandbox, `cresslet dev`, `studio/server-worker.ts`. The SDK is bundled into the app while the platform is updated
on its own, so `contract` is versioned: it grows by one with each addition the SDK relies on, and nothing a contract had
is removed. The SDK knows which contract each feature needs and throws a `CressletError` naming what to update when a
runtime is older (or publishes nothing: a platform, studio or `cresslet dev` from before the SDK). `paramStyle` (`?`
here) is how `db.sql` writes placeholders, so a provider with `$1`-style parameters can sit behind the same `db.sql`.

| Contract | Adds | cresslet (SDK) |
|---|---|---|
| 1 | env published for the SDK, `env.db.batch` (host `POST /db/batch {statements}`), `paramStyle` | 0.2.0 |
| 2 | `env.db.raw` (host `POST /db/raw {sql, params}`: rows as arrays), `raw` batch statements | 0.6.0 (`db.raw`, `cresslet/drizzle`) |
| 3 | `env.email` (host `POST /email {to, subject, …}`) | 0.7.0 (`email`) |

### Database tables

An app that needs tables defines them with Drizzle and lets drizzle-kit write its migrations: `cresslet/drizzle` gives
`drizzle(db, { schema })` (Drizzle on `db.raw` and `db.batch`) and `migrate(db, migrations)` (drizzle-kit's
`drizzle/migrations.js` with `driver: "durable-sqlite"`; each migration in one batch, `__drizzle_migrations` as Drizzle
keeps it, table rebuilds with foreign keys off). Builds load `.sql` imports as text for it (cresslet-cli's build and
`cresslet/vite`, the studio's builds). The guide is in the [cresslet package's README](https://github.com/ODumpling/cresslet-cli#database-schema-drizzle-cressletdrizzle);
the templates' AGENTS.md tell agents the same.

Runtime: Web-standard APIs (fetch, Request/Response, URL, crypto, streams, TextEncoder). npm deps are bundled by esbuild (`platform: neutral`, conditions `worker`/`browser`). No filesystem, env vars, or subprocesses. `node:` built-ins work on the platform (workerd Node compat) but not necessarily in the studio preview, so prefer Web APIs.

## Limits (defaults, configurable by operator)

| | |
|---|---|
| Deploy size | 25 MB, 2000 files |
| Server bundle | 5 MB |
| Request | 30 s (runaway handler → sandbox killed, restarted on next request) |
| Memory | 256 MB per app |
| Idle | sandbox stopped after 5 min, cold start ~70 ms |
| Outbound network | any public host, or only an allowlist (`PUT /v1/apps/:name/egress`) |
| Deploy history | last 5 (rollback) |
| Database | 512 MB per app (writes past it fail with "database or disk is full") |
| Files | 1 GB per app in all, 25 MB per file (`put` past it fails with "storage quota exceeded") |
| Apps | 50 per account |
| Email | 100 recipients per account per 24 hours, all its apps together; 512 KB per message |
| Deploys | 120 per app per hour (429 past it) |
