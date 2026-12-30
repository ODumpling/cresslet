// The home page's "What are you building?": pick a framework, see what a project of that kind is, name it, create it.
// A template the studio can't build (its template.json has `studio: false`) shows the command to run instead.
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import type * as API from "../../api-types.ts";
import { errorMessage, mustLogIn } from "../lib/api.ts";
import { framework, KINDS } from "../lib/frameworks.ts";
import { createProject } from "../lib/projects.ts";
import { logIn } from "../lib/session.ts";
import { toast } from "../lib/toast.tsx";
import { FrameworkMark, KindDiagram } from "./frameworks.tsx";
import { Icon, SrOnly } from "./icons.tsx";
import { copyCommand, loadTemplates } from "./templates.tsx";

/** `my-app`, or `my-app-2`… when that's taken. */
function freeName(taken: ReadonlySet<string>) {
  for (let i = 1; ; i++) {
    const name = i === 1 ? "my-app" : `my-app-${i}`;
    if (!taken.has(name)) return name;
  }
}
/** A project's name as the CLI (a directory) and an address take it. */
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-$/, "") || "my-app";

/** `taken`: names of the projects and apps already in the list (a new one's suggested name isn't one of them). */
export function Launcher({ taken }: { taken: ReadonlySet<string> }) {
  const navigate = useNavigate();
  const [list, setList] = useState<API.Template[] | null>(null);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState("react");
  const [typed, setTyped] = useState<string | null>(null); // null: the suggested name
  const [busy, setBusy] = useState(false);
  const cmdRef = useRef<HTMLElement>(null);
  useEffect(() => {
    let live = true;
    loadTemplates().then((t) => live && setList(t), (e) => live && setError(errorMessage(e)));
    return () => void (live = false);
  }, []);

  const template = list?.find((t) => t.name === picked) ?? list?.[0];
  if (error || !template) {
    return <div className="panel" id="launcher">{error ? <p className="error">Could not load templates: {error}</p> : <p className="muted">Loading templates…</p>}</div>;
  }
  const suggested = freeName(taken), name = typed ?? suggested;
  const fw = framework(template.name), kind = fw ? KINDS[fw.kind] : null;
  const cmd = `npx cresslet new ${slug(name)} --template ${template.name}`;

  async function create(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      if (await mustLogIn()) return void await logIn();
      navigate({ to: "/p/$id", params: { id: await createProject(template!.name, name.trim() || suggested) } });
    } catch (err) {
      toast(`Could not create the project: ${errorMessage(err)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="launcher" id="launcher" aria-label="New project">
      <fieldset className="launch-picks">
        <legend className="sr-only">Framework</legend>
        {list!.map((t) => {
          const f = framework(t.name);
          return (
            <label key={t.name}>
              <input type="radio" name="template" value={t.name} checked={t === template} onChange={() => setPicked(t.name)} />
              <FrameworkMark id={t.name} />
              <span>{f?.name ?? t.name}</span>
              {f ? <small><SrOnly>, </SrOnly>{KINDS[f.kind].name}</small> : null}
            </label>
          );
        })}
      </fieldset>
      <div className="launch-go">
        {fw ? <KindDiagram kind={fw.kind} /> : null}
        <div className="launch-about" id="launch-about">
          <h2>{fw?.name ?? template.name}</h2>
          {kind ? <p>{kind.text}</p> : null}
          <p className="muted">{fw ? `${fw.desc} Starts as ${fw.starts}.` : template.description}</p>
        </div>
        {template.studio === false ? (
          <div className="launch-act">
            <div className="cli-box">
              <code ref={cmdRef}>{cmd}</code>
              <button className="icon-btn" type="button" onClick={() => void copyCommand(cmd, cmdRef.current)}><Icon name="copy" /><SrOnly>Copy command</SrOnly></button>
            </div>
            <p className="muted small">{fw?.name ?? template.name} builds on your computer. The studio can't build it yet.</p>
          </div>
        ) : (
          <form className="launch-act" onSubmit={(e) => void create(e)}>
            <div className="launch-form">
              <label className="sr-only" htmlFor="new-name">Project name</label>
              <input className="input" id="new-name" value={name} maxLength={80} autoComplete="off" spellCheck={false} onChange={(e) => setTyped(e.currentTarget.value)} />
              <button className="btn primary" type="submit" id="new-create" aria-describedby="launch-about">{busy ? "Creating…" : "Create project"}</button>
            </div>
            <p className="muted small">Or <button className="link-btn" type="button" onClick={() => void copyCommand(cmd, null)}>copy the terminal command</button></p>
          </form>
        )}
      </div>
    </section>
  );
}
