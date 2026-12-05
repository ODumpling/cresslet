// The local history of a project not linked to GitHub (studio/checkpoints.ts), at the foot of the AI builder: Discard
// goes back to the latest checkpoint, and the list (newest first) restores any of them. Nothing is lost either way:
// what's replaced is kept as a checkpoint first.
import { useState } from "react";
import type { Checkpoint } from "../../../checkpoints.ts";
import { TimeAgo } from "../../ui/bits.tsx";
import { Icon } from "../../ui/icons.tsx";

export function HistoryPanel({ list, changed, busy, onRestore, onDiscard }: {
  /** Oldest first. */
  list: Checkpoint[];
  /** The workspace changed since the latest checkpoint (as far as the file watcher knows). */
  changed: boolean;
  busy: boolean;
  onRestore: (c: Checkpoint) => void;
  onDiscard: () => void;
}) {
  const [open, setOpen] = useState(false);
  const latest = list.at(-1);
  if (!latest) return null;
  return (
    <div className="history" id="history" role="group" aria-label="History">
      <div className="history-bar small">
        <button className="btn sm" type="button" id="history-toggle" aria-expanded={open} aria-controls="history-list" onClick={() => setOpen((v) => !v)}>
          <Icon name="clock" />{`History · ${list.length}`}
        </button>
        <span className="history-latest muted" title={latest.title}>
          {changed ? "Changed since " : "At "}<span className="history-title">{latest.title}</span>
        </span>
        <button className="btn sm" type="button" id="history-discard" disabled={busy || !changed} onClick={onDiscard}
          title={`Go back to “${latest.title}” (the changes since are kept in History)`}>Discard changes</button>
      </div>
      <ol className="history-list" id="history-list" hidden={!open} aria-label="Checkpoints, newest first">
        {[...list].reverse().map((c) => {
          const here = c === latest && !changed;
          return (
            <li key={c.id} className="history-row" data-here={here ? "" : undefined}>
              <span className="history-title" title={c.title}>{c.title}</span>
              <span className="muted"><TimeAgo iso={c.at} /></span>
              {here ? <span className="pill" data-s="here">workspace</span> : (
                <button className="btn sm" type="button" disabled={busy} onClick={() => onRestore(c)} aria-label={`Restore ${c.title}`}>Restore</button>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
