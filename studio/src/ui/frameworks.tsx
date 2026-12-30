// How a framework looks: its logo, and the diagram of the kind of project it makes (lib/frameworks.ts).
import { framework, type Kind } from "../lib/frameworks.ts";
import { Icon } from "./icons.tsx";

/** A framework's logo in its color; `other` (an icon) when it isn't one of ours. */
export function FrameworkMark({ id, other = "code" }: { id: string | null | undefined; other?: string }) {
  const f = framework(id);
  return f ? <svg className="fw-mark" data-fw={id!} viewBox="0 0 24 24" aria-hidden="true"><path d={f.mark} /></svg> : <Icon name={other} />;
}

const Box = ({ x, y, w, on, children }: { x: number; y: number; w: number; on?: boolean; children: string }) => (
  <>
    <rect x={x} y={y} width={w} height="30" rx="6" className={on ? "on" : undefined} />
    <text x={x + w / 2} y={y + 19}>{children}</text>
  </>
);

/** What talks to what in a project of this kind (the framework's part highlighted). */
export function KindDiagram({ kind }: { kind: Kind }) {
  const [label, parts] = kind === "client" ? ["A browser app calls the API, which uses SQLite", <>
    <Box x={18} y={44} w={84} on>Browser app</Box><path d="M102 59h28m-6-4 6 4-6 4" />
    <Box x={132} y={44} w={62}>/api</Box><path d="M194 59h28m-6-4 6 4-6 4" />
    <Box x={224} y={44} w={58}>SQLite</Box>
  </>] : kind === "full" ? ["The server renders pages and handles sign-in, using SQLite", <>
    <Box x={18} y={44} w={62}>Browser</Box><path d="M108 59H82m6-4-6 4 6 4" />
    <Box x={110} y={20} w={84} on>Pages</Box><Box x={110} y={68} w={84} on>Sign-in</Box>
    <path d="M108 35v48" /><path d="M194 35h14v48h-14M208 59h14m-6-4 6 4-6 4" />
    <Box x={224} y={44} w={58}>SQLite</Box>
  </>] : ["Markdown and Astro pages are rendered by the server for the browser", <>
    <Box x={18} y={20} w={84}>about.md</Box><Box x={18} y={68} w={84}>index.astro</Box>
    <path d="M102 35h12v48h-12M114 59h14m-6-4 6 4-6 4" />
    <Box x={130} y={44} w={62} on>Server</Box><path d="M192 59h28m-6-4 6 4-6 4" />
    <Box x={222} y={44} w={60}>Browser</Box>
  </>];
  return <svg className="kind-diagram" viewBox="0 0 300 118" role="img" aria-label={label}>{parts}</svg>;
}
