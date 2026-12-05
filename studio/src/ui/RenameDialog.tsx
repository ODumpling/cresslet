// A new address for an app or artifact (PUT /v1/apps/:name/name): it moves at once, and the old address stops working
// and is free for anyone. Local projects deployed to a renamed app deploy to its new name (store.ts relink).
import { type Ref, useImperativeHandle, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { projects } from "../../store.ts";
import { api, errorMessage, json } from "../lib/api.ts";
import { projectsChanged } from "../lib/projects.ts";
import { SlugField, useSlug } from "./SlugField.tsx";

export interface Renamed {
  name: string;
  previousName: string;
  url: string;
}
export interface RenameDialogHandle {
  /** Asks for a new address for this app or artifact (`id`: only that one, not one given its name since). */
  open(target: { name: string; id: string }): void;
}

export function RenameDialog({ ref, kind, onRenamed }: { ref: Ref<RenameDialogHandle>; kind: "app" | "page"; onRenamed: (r: Renamed) => void }) {
  const dlg = useRef<HTMLDialogElement>(null);
  const [target, setTarget] = useState({ name: "", id: "" });
  const slug = useSlug(kind, target.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const what = kind === "page" ? "artifact" : "app";

  useImperativeHandle(ref, () => ({
    open(t) {
      const d = dlg.current;
      if (!d || d.open) return;
      flushSync(() => {
        setTarget(t);
        setError("");
        setBusy(false);
      });
      flushSync(() => slug.field.setValue(t.name)); // checked against the new target (its address now)
      d.showModal();
      slug.field.input.current?.select();
    },
  }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const d = dlg.current!; // mounted
    if (slug.field.value === target.name) return d.close(); // nothing to change
    setError("");
    flushSync(() => setBusy(true));
    try {
      const to = await slug.value();
      if (!d.open) return; // cancelled while checking
      if (!to) return; // the field says why (focus goes back to it below)
      const r = await api<Renamed>(`/v1/apps/${encodeURIComponent(target.name)}/name`, json("PUT", { name: to, id: target.id }));
      if (kind === "app") await projects.relink(r.previousName, r.name, r.url).then(projectsChanged, () => {});
      d.close();
      onRenamed(r);
    } catch (err) {
      if (d.open) setError(`Could not change the address: ${errorMessage(err)}`);
    } finally {
      flushSync(() => setBusy(false));
      if (d.open && !d.contains(document.activeElement)) slug.field.input.current?.focus(); // Change address was disabled meanwhile
    }
  }

  return (
    <dialog className="modal" id={`rename-${kind}`} ref={dlg} aria-labelledby={`rename-${kind}-title`} aria-describedby={`rename-${kind}-desc`}
      onCancel={(e) => busy && e.preventDefault()}>
      <form className="form" noValidate onSubmit={(e) => void submit(e)}>
        <div>
          <h2 id={`rename-${kind}-title`}>Change address</h2>
          <p className="muted" id={`rename-${kind}-desc`}>
            {`The ${what} moves to the new address right away. Its current address stops working, with no redirect, and anyone can take ${target.name} after.`}
          </p>
        </div>
        <SlugField slug={slug} id={`rename-${kind}-name`} label="New address"
          hint={kind === "app"
            ? "Projects in this browser deploy to the new address. Elsewhere, a CLI checkout with the app's deploy key follows it; change cresslet.json's name in other copies."
            : "Files and folders linked to it with the CLI keep deploying to it."} />
        <p className="error small" role="alert" hidden={!error}>{error}</p>
        <div className="row">
          <button className="btn" type="button" disabled={busy} onClick={() => dlg.current?.close()}>Cancel</button>
          <button className="btn primary" type="submit" id={`rename-${kind}-save`} disabled={busy}>Change address</button>
        </div>
      </form>
    </dialog>
  );
}
