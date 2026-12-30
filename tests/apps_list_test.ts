// The home page's list (studio/src/lib/apps.ts): local projects joined with deployed apps, searched, filtered, sorted.
import { test } from "node:test";
import assert from "node:assert/strict";
import "./studio-imports.ts"; // studio modules' ./x.js imports → x.ts
import { about, FILTERS, type LocalProject, matches, type Row, rowsOf, SORTS } from "../studio/src/lib/apps.ts";
import type { AppSummary } from "../studio/api-types.ts";

const project = (name: string, template: string, updatedAt: number, app?: string): LocalProject =>
  ({ id: `p-${name}`, name, template, updatedAt, deploy: app ? { name: app, url: `https://${app}.test` } : null });
const app = (name: string, at: number, more: Partial<AppSummary> = {}): AppSummary =>
  ({ id: `a-${name}`, name, url: `https://${name}.test`, access: "owner", org: null, currentDeployId: "dep", framework: null, sharedBy: null, updatedAt: new Date(at).toISOString(), ...more });
const names = (rows: Row[]) => rows.map((r) => r.name);

const local = [project("notes", "svelte", 50, "notes-live"), project("draft", "react", 40), project("copy", "deployed", 30, "team"), project("gone", "vue", 20, "deleted-app")];
const apps = [
  app("notes-live", 45, { framework: "svelte" }),
  app("team", 60, { framework: "astro", access: "admin", sharedBy: { email: "jo@b.co", github: "jo-r" } }),
  app("old", 10),
  app("reserved", 5, { currentDeployId: null }),
  app("acme-site", 70, { access: "admin", org: { name: "acme", title: "Acme Inc" }, framework: "tanstack-start" }),
];
const rows = rowsOf(local, apps), row = (n: string) => rows.find((r) => r.name === n)!;

test("a project and the app it deploys to are one row", () => {
  assert.deepEqual(names(rows), ["notes", "draft", "copy", "gone", "old", "reserved", "acme-site"]);
  assert.equal(row("notes").app?.name, "notes-live");
  assert.deepEqual(rows.map((r) => r.state), ["live", "draft", "live", "linked", "live", "draft", "live"]);
  assert.deepEqual(rows.map((r) => r.framework), ["svelte", "react", "astro", "vue", null, null, "tanstack-start"]);
  assert.equal(row("gone").url, "https://deleted-app.test");
  assert.equal(row("reserved").url, null);
});

test("apps not known (logged out, loading): a deployed project counts as live", () => {
  assert.deepEqual(rowsOf(local, undefined).map((r) => r.state), ["live", "draft", "live", "live"]);
  assert.deepEqual(rowsOf([], undefined), []);
});

test("what a row says; an organization's app isn't shared with you", () => {
  assert.equal(about(row("copy")), "Astro · Shared by jo-r");
  assert.equal(about(row("acme-site")), "TanStack Start · Acme Inc");
  assert.equal(about(row("old")), "App");
  assert.equal(about(rowsOf([], [app("x", 1, { access: "viewer" })])[0]!), "Shared with you");
  assert.deepEqual(names(rows.filter(FILTERS.shared.has)), ["copy"]);
  assert.deepEqual(names(rows.filter(FILTERS.here.has)), ["notes", "draft", "copy", "gone"]);
  assert.deepEqual(names(rows.filter(FILTERS.live.has)), ["notes", "copy", "old", "acme-site"]);
});

test("search: every word, in the name, address, framework, organization or person", () => {
  const find = (q: string) => names(rows.filter((r) => matches(r, q)));
  assert.deepEqual(find("SVELTE"), ["notes"]);
  assert.deepEqual(find("jo@b.co"), ["copy"]);
  assert.deepEqual(find("tanstack acme"), ["acme-site"]);
  assert.deepEqual(find("notes-live.test"), ["notes"]);
  assert.deepEqual(find("svelte acme"), []);
});

test("sorts; unknown frameworks last", () => {
  const by = (k: keyof typeof SORTS) => names([...rows].sort(SORTS[k].order));
  assert.deepEqual(by("newest"), ["acme-site", "notes", "draft", "copy", "gone", "old", "reserved"]);
  assert.deepEqual(by("oldest"), [...by("newest")].reverse());
  assert.deepEqual(by("name"), ["acme-site", "copy", "draft", "gone", "notes", "old", "reserved"]);
  assert.deepEqual(by("framework"), ["copy", "draft", "notes", "acme-site", "gone", "old", "reserved"]);
  assert.deepEqual(by("live"), ["acme-site", "copy", "notes", "old", "draft", "gone", "reserved"]);
});
