# Cresslet app (Astro)

Website on [Astro](https://astro.build): `.astro` and Markdown pages, rendered on request in the app's sandbox (workerd) with its
own SQLite `db`, `kv` store, `files` and `secrets`; built assets are served statically. Ships with a small guestbook.

## Layout
- `src/pages/` — every file is a page or an endpoint. `index.astro` (the guestbook: reads and writes the database in its
  frontmatter), `about.md` (Markdown), `404.astro`, `api/health.ts` (an API route: `export const GET: APIRoute`).
- `src/layouts/Layout.astro` — the HTML shell and the site's global styles. Markdown pages name it in their frontmatter (`layout:`).
- `src/lib/` — code pages share. `guestbook.ts` holds the database queries.
- `public/` — copied as-is to the site root. Add each top-level file to the `!` routes in `cresslet.json`.
- `adapter/` — Astro's adapter for Cresslet (the server entry with `{ fetch }`). You shouldn't need to change it.
- `astro.config.ts` — `output: "server"`, the adapter, and `cresslet()` (the bindings under `astro dev`).
- `cresslet.json` — `name` (subdomain), `routes` (`/*` to the server except `!/_astro/*` and public files), `build` (how
  `cresslet build`/`dev` run Astro; `dist/client` is served, `dist/server/entry.mjs` is the server).

## Commands
- `npm run dev` — Astro's dev server on http://localhost:3000 (data in `.cresslet/dev/`, secrets in `.env.cresslet`).
- `npx cresslet build` — `astro build` + bundles the server into `.cresslet/build/server.js`.
- `npx cresslet deploy` — build + deploy, prints the URL. First deploy creates the app and stores a deploy key in
  `.cresslet/app.json` (gitignored; keep it).
- `npx cresslet logs [-f]`, `npx cresslet db [sql]`, `npx cresslet secrets set KEY=value`, `npx cresslet open`.
- Cresslet Studio (the browser editor) can't build Astro apps: use these commands.

## Pages
- Pages render on every request, so they can read the database, cookies and form posts. A page that never changes can be built
  once: `export const prerender = true` in it, **and** its path as a `!` route in `cresslet.json` (`"!/pricing"`), since prerendered
  pages are static files the server doesn't have.
- `<script>` tags in `.astro` files are bundled for the browser. For interactive components add an integration
  (`npx astro add react|svelte|vue`) and a `client:*` directive.
- Images: `<Image>` from `astro:assets` works but isn't resized (`passthroughImageService`; sharp is native code).
- Astro sessions need a driver, which isn't set up: use `kv` with a cookie.
- Form posts from other sites are refused (Astro's `security.checkOrigin`).

## Server code
- Bindings: `import { db, kv, files, email, secrets, app } from "cresslet"`, used while a request is handled (page frontmatter, API routes,
  functions they call), never at module top level and never in a client `<script>`.
  - `db` (SQLite): ``db.sql`… ${value}` `` (values are parameters), `db.query/first/run`, `db.batch([...])` (one transaction, all or
    none).
  - `kv` (kept in the same database): `get(key)`, `set(key, value, { ttl })` (seconds), `delete`, `incr`, `list(prefix)`.
  - `email.send({ to, subject, text, html?, replyTo?, fromName? })` (cresslet ≥ 0.7.0: `npm i cresslet@latest` if it's
    missing): no keys or setup, so don't add another email service. Only the deployed app delivers; dev, preview and
    staging log the message. Throws if it isn't sent. 100 recipients a day: rate-limit forms that email a typed address.
  - `files.put/get/delete/list`, `secrets.get("KEY")`, `app.name/url`.
- Web-standard APIs (`fetch`, `crypto.subtle`, streams). npm packages are bundled; pure-JS only. 30s per request, 256MB memory. Keep
  state in db/kv/files, not globals.
- Deploying needs `npx cresslet login`: every app belongs to an account.

## Database tables: Drizzle
The example table in `src/lib/guestbook.ts` is a placeholder. When the app needs tables of its own, use Drizzle through
`cresslet/drizzle`; don't write migration SQL by hand, and don't add `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE` to request code.
Full guide: `node_modules/cresslet/README.md` ("Database schema: Drizzle").
1. `npm i drizzle-orm && npm i -D drizzle-kit`
2. `drizzle.config.ts`: `defineConfig({ dialect: "sqlite", driver: "durable-sqlite", schema: "./src/lib/schema.ts", out: "./drizzle" })`
3. Tables in `src/lib/schema.ts` (`sqliteTable` from `drizzle-orm/sqlite-core`). Add `drizzle/migrations.d.ts` once:
   `declare const migrations: import("cresslet/drizzle").Migrations; export default migrations;`
4. `npx drizzle-kit generate` after every schema change (and before the first deploy); commit all of `drizzle/`. Never edit or
   delete a migration that has been deployed: generate a new one.
5. `const orm = drizzle(db, { schema })`, and `await migrate(db, migrations)` in `src/middleware.ts` (`onRequest`), which every
   request passes first.

## Verify
After deploy: `curl <url>/api/health` and `npx cresslet logs`.
