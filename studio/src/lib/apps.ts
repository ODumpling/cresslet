// The home page's list: the projects in this browser and the deployed apps the account can see, a project and the app it
// deploys to on one row; and how that list is searched, filtered and sorted.
import type * as API from "../../api-types.ts";
import { ACCESS_LABEL, bareUrl, ownerText } from "./format.ts";
import { framework } from "./frameworks.ts";

/** What the list needs of a project in this browser (store.ts StoredProject). */
export interface LocalProject {
  id: string;
  name: string;
  template: string;
  deploy: { name: string; url?: string } | null;
  updatedAt: number;
}

/** A row: a project in this browser, a deployed app, or both (the project deploys to that app). */
export interface Row {
  key: string;
  name: string;
  project?: LocalProject;
  app?: API.AppSummary;
  /** A template's name (lib/frameworks.ts), when known. */
  framework: string | null;
  /** Its address, once it's deployed. */
  url: string | null;
  /** `linked`: it was deployed, but isn't among the apps this account sees (another account's, or deleted). */
  state: "live" | "linked" | "draft";
  /** When it was last edited here, else updated on the server (ms). */
  at: number;
  shared: boolean;
}

/** `apps`: undefined when they aren't known (logged out, still loading, or they failed to load). */
export function rowsOf(local: LocalProject[], apps: API.AppSummary[] | undefined): Row[] {
  const appOf = new Map(apps?.map((a) => [a.name, a]));
  const known = (f: string | null | undefined) => (framework(f) ? f! : null);
  const deployed = (a: API.AppSummary) => a.currentDeployId !== null;
  const shared = (a: API.AppSummary | undefined) => !!a && !a.org && a.access !== "owner";
  const rows = local.map((p): Row => {
    const app = p.deploy ? appOf.get(p.deploy.name) : undefined;
    return {
      key: p.id, name: p.name, project: p, app,
      framework: known(p.template) ?? known(app?.framework), // "deployed": opened from its app
      url: app ? (deployed(app) ? app.url : null) : p.deploy?.url ?? null,
      state: app ? (deployed(app) ? "live" : "draft") : !p.deploy?.url ? "draft" : apps ? "linked" : "live",
      at: p.updatedAt,
      shared: shared(app),
    };
  });
  const here = new Set(rows.map((r) => r.app?.id));
  for (const a of apps ?? []) {
    if (here.has(a.id)) continue;
    rows.push({
      key: a.id, name: a.name, app: a, framework: known(a.framework), url: deployed(a) ? a.url : null,
      state: deployed(a) ? "live" : "draft", at: Date.parse(a.updatedAt), shared: shared(a),
    });
  }
  return rows;
}

const frameworkName = (r: Row) => (framework(r.framework)?.name ?? "");
const orgName = (a: API.AppSummary | undefined) => (a?.org ? a.org.title ?? a.org.name : "");
/** What a row says under its name. */
export const about = (r: Row) => [
  frameworkName(r),
  orgName(r.app),
  r.shared ? (r.app!.sharedBy ? `Shared by ${ownerText(r.app!.sharedBy)}` : "Shared with you") : "",
].filter(Boolean).join(" · ") || (r.project ? "Project" : "App");

/** Every word typed is somewhere in the row: its name, address, framework, organization, who shared it, your access. */
export function matches(r: Row, q: string) {
  const a = r.app;
  const text = [r.name, a?.name, r.url && bareUrl(r.url), frameworkName(r), r.framework, orgName(a), a?.org?.name, a?.sharedBy?.github, a?.sharedBy?.email, a && ACCESS_LABEL[a.access]]
    .filter(Boolean).join("\n").toLowerCase();
  return q.toLowerCase().split(/\s+/).every((w) => text.includes(w));
}

export type Filter = "all" | "here" | "live" | "shared";
export const FILTERS: Record<Filter, { label: string; has: (r: Row) => boolean }> = {
  all: { label: "All", has: () => true },
  here: { label: "In this browser", has: (r) => !!r.project },
  live: { label: "Live", has: (r) => r.state === "live" },
  shared: { label: "Shared with me", has: (r) => r.shared },
};
export type Sort = "name" | "newest" | "oldest" | "framework" | "live";
/** A–Z, whatever the case; numbers by value (`my-app-2` before `my-app-10`). */
export const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { numeric: true });
export const SORTS: Record<Sort, { label: string; order: (a: Row, b: Row) => number }> = {
  name: { label: "Name (A–Z)", order: byName },
  newest: { label: "Newest first", order: (a, b) => b.at - a.at },
  oldest: { label: "Oldest first", order: (a, b) => a.at - b.at },
  // Ones with no known framework last.
  framework: { label: "Framework", order: (a, b) => +!a.framework - +!b.framework || frameworkName(a).localeCompare(frameworkName(b)) || byName(a, b) },
  live: { label: "Live first", order: (a, b) => +(b.state === "live") - +(a.state === "live") || byName(a, b) },
};
