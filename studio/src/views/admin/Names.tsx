// /admin-names (site admins): names no new app or artifact can take; restrict more, or allow one again.
import { Link } from "@tanstack/react-router";
import { type FormEvent, Fragment, useState } from "react";
import { flushSync } from "react-dom";
import type * as API from "../../../api-types.ts";
import { api, errorMessage, json } from "../../lib/api.ts";
import { useAlive, useView } from "../../lib/hooks.ts";
import { toast } from "../../lib/toast.tsx";
import { DataTable, Field, FormError, TimeAgo } from "../../ui/bits.tsx";
import { Icon } from "../../ui/icons.tsx";
import { AdminView, RefreshButton, RowAction, useAdminLoad, useAgain } from "./AdminPage.tsx";

export function AdminNames() {
  useView("admin", "Restricted names · Admin", "admin-names");
  const loaded = useAdminLoad(() => api<API.AdminNames>("/v1/admin/names"));
  return (
    <AdminView loaded={loaded} title="Restricted names" sub="Addresses nobody can give a new site" actions={() => <RefreshButton reload={loaded.reload} />}>
      {(d) => <Names d={d} reload={loaded.reload} />}
    </AdminView>
  );
}

function Names({ d, reload }: { d: API.AdminNames; reload: () => Promise<boolean> }) {
  const again = useAgain(reload);
  const [formKey, setFormKey] = useState(0);
  return (
    <div className="detail-grid">
      <div className="stack">
        <div className="panel">
          <h2>How restricted names work</h2>
          <p className="muted small">No new app or artifact can take a restricted name, and none can be renamed to one. That goes for site admins too. A site that already has the name keeps it: delete it on the Sites page if it has to go.</p>
          <p className="muted small">Always restricted: {d.builtIn.map((n, i) => <Fragment key={n}>{i ? ", " : ""}<code>{n}</code></Fragment>)}.</p>
        </div>
        <DataTable label="Restricted names table" caption="Restricted names"
          heads={[["Name"], ["Restricts"], ["Sites using it"], ["Added"], ["Actions", undefined, true]]}>
          {d.names.length ? d.names.map((n) => (
            <tr key={n.name}>
              <td className="mono">{n.name}</td>
              <td>{n.mode === "contains" ? "Any name containing it" : "This exact name"}</td>
              <td><Sites names={n.sites} /></td>
              <td><TimeAgo iso={n.createdAt} /></td>
              <td className="actions">
                <RowAction label="Remove" aria={`Stop restricting ${n.name}`} danger done={`${n.name} is no longer restricted`} after={() => void again()}
                  run={() => api(`/v1/admin/names/${encodeURIComponent(n.name)}`, { method: "DELETE" })} />
              </td>
            </tr>
          )) : <tr><td colSpan={5} className="empty">You haven't restricted any names yet.</td></tr>}
        </DataTable>
      </div>
      <RestrictForm key={formKey} domain={d.domain} done={() => {
        flushSync(() => setFormKey((k) => k + 1)); // a fresh form
        void again(() => document.getElementById("restrict-names"));
      }} />
    </div>
  );
}

const SHOWN = 3;
/** Sites that already have a restricted name (the first few, linked). */
function Sites({ names }: { names: string[] }) {
  if (!names.length) return <span className="muted">None</span>;
  return (
    <>
      {names.slice(0, SHOWN).map((n, i) => <Fragment key={n}>{i ? ", " : ""}<Link to="/admin/$name" params={{ name: n }}>{n}</Link></Fragment>)}
      {names.length > SHOWN ? ` and ${names.length - SHOWN} more` : null}
    </>
  );
}

function RestrictForm({ domain, done }: { domain: string; done: () => void }) {
  const alive = useAlive();
  const [text, setText] = useState("");
  const [mode, setMode] = useState<API.RestrictMode>("exact");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    const names = text.split(/[\s,]+/).filter(Boolean);
    const failed = (why: string) => {
      flushSync(() => {
        setErr(why);
        setBusy(false);
      });
      document.getElementById("restrict-names")?.focus();
    };
    if (!names.length) return failed("Enter at least one name.");
    setErr("");
    setBusy(true);
    try {
      const r = await api<{ names: string[] }>("/v1/admin/names", json("POST", { names, mode }));
      toast(r.names.length === 1 ? `Restricted ${r.names[0]}` : `Restricted ${r.names.length} names`);
      if (alive.current) done();
    } catch (x) {
      if (alive.current) failed(`Could not restrict: ${errorMessage(x)}`);
    }
  }
  return (
    <form className="panel form grant-form" aria-label="Restrict names" onInput={() => setErr("")} onSubmit={(e) => void submit(e)}>
      <h2>Restrict names</h2>
      <Field label="Names" htmlFor="restrict-names" hint={`One per line, or separated by commas or spaces. To restrict billing.${domain}, enter billing.`}>
        <textarea className="input mono" id="restrict-names" required rows={5} autoComplete="off" autoCapitalize="off" spellCheck={false} placeholder={"billing\nsupport"}
          aria-describedby="restrict-names-hint" value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
      <Field label="Restrict" htmlFor="restrict-mode" hint={mode === "contains"
        ? "For profanity, say. It also catches longer words with it inside, so be careful with short ones."
        : "Only that address; my-billing would still be allowed."}>
        <select className="input" id="restrict-mode" aria-describedby="restrict-mode-hint" value={mode} onChange={(e) => setMode(e.target.value as API.RestrictMode)}>
          <option value="exact">This exact name</option>
          <option value="contains">Any name containing it</option>
        </select>
      </Field>
      <FormError text={err} />
      <div className="row start">
        <button className="btn primary" type="submit" disabled={busy}><Icon name="plus" />Restrict</button>
      </div>
    </form>
  );
}
