// / with a session (or local projects on a server without login): the launcher, and your apps in one list: the projects
// in this browser and the deployed apps you can see, a project and the app it deploys to on one row.
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { projects, type StoredProject } from "../../store.ts";
import { checkpoints } from "../../checkpoints.ts";
import type * as API from "../../api-types.ts";
import { api, errorMessage } from "../lib/api.ts";
import { about, type Filter, FILTERS, type LocalProject, matches, type Row, rowsOf, type Sort, SORTS } from "../lib/apps.ts";
import { refocusId, viewShown } from "../lib/focus.ts";
import { ACCESS_LABEL, bareUrl, plural } from "../lib/format.ts";
import { useLoad, useView } from "../lib/hooks.ts";
import { onAppsChanged, onProjectsChanged, openDeployed, projectsChanged } from "../lib/projects.ts";
import { session, useSession } from "../lib/session.ts";
import { toast } from "../lib/toast.tsx";
import { EmptyState, Seg, StatusPill, TimeAgo } from "../ui/bits.tsx";
import { FrameworkMark } from "../ui/frameworks.tsx";
import { ExtLink, Icon, SrOnly } from "../ui/icons.tsx";
import { Launcher } from "../ui/Launcher.tsx";
import { RowMenu } from "../ui/RowMenu.tsx";

export function Home() {
  useView("home", "");
  useLayoutEffect(viewShown, []);
  const { user } = useSession();
  return <Dashboard key={user} user={user} />;
}

function Dashboard({ user }: { user: string | null }) {
  const local = useLoad(() => projects.list().catch((): StoredProject[] => []), [], { keep: true });
  const apps = useLoad(() => (user ? api<{ apps: API.AppSummary[] }>("/v1/apps").then((r) => r.apps) : Promise.resolve(undefined)), [user], { keep: true });
  useEffect(() => onProjectsChanged(() => void local.reload()), [local.reload]);
  useEffect(() => onAppsChanged(() => void apps.reload()), [apps.reload]);
  const rows = useMemo(() => rowsOf(local.data ?? [], apps.data), [local.data, apps.data]);
  const taken = useMemo(() => new Set(rows.flatMap((r) => [r.name, r.app?.name ?? r.name])), [rows]);
  const loading = !local.data || (!!user && !apps.data && !apps.error);
  return (
    <main id="home" className="page" aria-labelledby="home-title">
      <header className="page-head">
        <h1 id="home-title" tabIndex={-1}>What are you building?</h1>
      </header>
      <Launcher taken={taken} />
      <section className="block" aria-labelledby="apps-title">
        <Apps rows={rows} loading={loading} user={user} error={apps.error ? errorMessage(apps.error) : ""} reload={{ local: local.reload, apps: apps.reload }} />
      </section>
    </main>
  );
}

/** Load the list's halves again; each resolves once the new rows are in the page. */
interface Reload {
  local: () => Promise<boolean>;
  apps: () => Promise<boolean>;
}

function Apps({ rows, loading, user, error, reload }: { rows: Row[]; loading: boolean; user: string | null; error: string; reload: Reload }) {
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("name");
  const found = q.trim() ? rows.filter((r) => matches(r, q.trim())) : rows;
  const shown = found.filter(FILTERS[filter].has).sort(SORTS[sort].order);
  // Logged out, every row is a project in this browser.
  const filters = (Object.keys(FILTERS) as Filter[]).filter((k) => user || k === "all" || k === "live");
  const showAll = () => {
    setQ("");
    setFilter("all");
    document.getElementById("apps-search")?.focus();
  };
  return (
    <>
      <div className="block-head apps-head">
        <h2 id="apps-title" tabIndex={-1}>Your apps</h2>
        {rows.length ? (
          <Seg idPrefix="apps-" value={filter} onChange={setFilter}
            options={filters.map((k) => [k, <>{FILTERS[k].label} <span className="seg-n">{found.filter(FILTERS[k].has).length}</span></>])} />
        ) : null}
      </div>
      {rows.length ? (
        <div className="toolbar apps-tools">
          <div className="search">
            <Icon name="search" />
            <label className="sr-only" htmlFor="apps-search">Search your apps</label>
            <input className="input" id="apps-search" type="search" placeholder={user ? "Search by name, framework or person" : "Search by name or framework"} autoComplete="off" spellCheck={false}
              value={q} onChange={(e) => setQ(e.currentTarget.value)} />
          </div>
          <label className="apps-sort">Sort
            <select className="input" id="apps-sort" value={sort} onChange={(e) => setSort(e.currentTarget.value as Sort)}>
              {(Object.keys(SORTS) as Sort[]).map((k) => <option key={k} value={k}>{SORTS[k].label}</option>)}
            </select>
          </label>
        </div>
      ) : null}
      <p className="sr-only" role="status">{rows.length && (q.trim() || filter !== "all") ? `${plural(shown.length, "app")} shown` : ""}</p>
      {error ? <p className="error apps-error" role="alert">Could not load your deployed apps: {error}</p> : null}
      <div id="apps">
        {shown.length ? (
          <ul className="list" aria-labelledby="apps-title">{shown.map((r) => <AppRow key={r.key} r={r} reload={reload} />)}</ul>
        ) : rows.length ? (
          <div className="empty-state">
            <strong>No apps match</strong>
            <span>{q.trim() ? `Nothing for “${q.trim()}”${filter === "all" ? "" : ` in ${FILTERS[filter].label}`}.` : `Nothing in ${FILTERS[filter].label}.`}</span>
            <button className="btn sm" type="button" onClick={showAll}>Show all apps</button>
          </div>
        ) : loading || error ? null
          : <EmptyState title="No apps yet">Pick a framework above and create a project. It's saved in this browser as you edit.</EmptyState>}
      </div>
    </>
  );
}

function AppRow({ r, reload }: { r: Row; reload: Reload }) {
  const navigate = useNavigate();
  const { project: p, app: a } = r;

  async function remove(p: LocalProject) {
    if (!confirm(`Delete local project ${p.name}? Deployed apps are not affected.`)) return;
    await projects.delete(p.id);
    await checkpoints.clear(p.id).catch(() => {}); // its local history (studio/checkpoints.ts)
    toast(`Deleted ${p.name}`);
    projectsChanged(); // the sidebar's recent projects
    await reload.local();
    refocusId("apps-title");
  }

  async function leave(a: API.AppSummary) {
    if (!confirm(`Leave ${a.name}? You lose access to it until someone invites you again.`)) return;
    try {
      const id = session().accountId ?? (await api<{ account: API.Account }>("/v1/me")).account.id;
      await api(`/v1/apps/${encodeURIComponent(a.name)}/collaborators/${encodeURIComponent(id)}`, { method: "DELETE" });
    } catch (e) {
      toast(`Could not leave ${a.name}: ${errorMessage(e)}`);
      return;
    }
    toast(`You left ${a.name}`);
    await reload.apps();
    refocusId("apps-title");
  }

  async function openSource(a: API.AppSummary) {
    try {
      navigate({ to: "/p/$id", params: { id: await openDeployed(a) } });
    } catch (e) {
      alert(`Could not open ${a.name}: ${errorMessage(e)}`);
    }
  }

  const of = <SrOnly>{` ${r.name}`}</SrOnly>, ofApp = <SrOnly>{` ${a?.name}`}</SrOnly>;
  return (
    <li className="app-row" data-name={r.name}>
      <span className="file-ico"><FrameworkMark id={r.framework} other={p ? "code" : "globe"} /></span>
      <div className="app-name">
        {p ? <Link to="/p/$id" params={{ id: p.id }}>{r.name}</Link> : <Link to="/apps/$name" params={{ name: r.name }}>{r.name}</Link>}
        <span className="sub">{about(r)}</span>
      </div>
      <div className="app-state">
        {r.state === "live" ? <StatusPill s="live" text="Live" /> : r.state === "draft" ? <StatusPill s="draft" text="Not deployed" /> : null}
        {r.url ? <ExtLink href={r.url}><span className="truncate">{bareUrl(r.url)}</span></ExtLink> : null}
      </div>
      <div className="app-when muted small">
        <span>{p ? "Edited" : "Updated"} <TimeAgo iso={r.at} /></span>
        {a && a.access !== "owner" ? <span>{ACCESS_LABEL[a.access] ?? a.access}</span> : null}
      </div>
      <RowMenu id={`more-${r.key}`} label={r.name}>
        {p ? <Link className="menu-item" to="/p/$id" params={{ id: p.id }}><Icon name="code" />Open in studio{of}</Link>
          : <button className="menu-item" type="button" title="Open the app as a new project in the studio: its repository's default branch when it's linked, else its deployed source" onClick={() => void openSource(a!)}><Icon name="code" />Open in studio{of}</button>}
        {r.url ? <a className="menu-item" href={r.url} target="_blank" rel="noopener"><Icon name="external" />Visit{of}<SrOnly> (opens in a new tab)</SrOnly></a> : null}
        {a ? <Link className="menu-item" to="/apps/$name" params={{ name: a.name }}><Icon name="server" />App dashboard{ofApp}</Link> : null}
        {a && a.access !== "viewer" ? <Link className="menu-item" to="/share/$name" params={{ name: a.name }}><Icon name="users" />Share{ofApp}</Link> : null}
        {p || (a && r.shared) ? <hr className="menu-sep" /> : null}
        {a && r.shared /* org apps: leave the organization instead */
          ? <button className="menu-item danger" type="button" id={`leave-${a.id}`} onClick={() => void leave(a)}><Icon name="logout" />Leave{ofApp}</button> : null}
        {p ? <button className="menu-item danger" type="button" id={`delete-${p.id}`} onClick={() => void remove(p)}><Icon name="trash" />Delete local project{of}</button> : null}
      </RowMenu>
    </li>
  );
}
