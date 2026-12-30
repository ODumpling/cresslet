// The bell: invitations to other people's apps, on every page with the sidebar. However many wait, they stay in a list
// that opens over the page (a native popover: Escape and a click outside close it, focus returns to the bell).
import { useEffect, useRef } from "react";
import type * as API from "../../api-types.ts";
import { api, errorMessage } from "../lib/api.ts";
import { refocus } from "../lib/focus.ts";
import { ACCESS_LABEL, ownerText } from "../lib/format.ts";
import { useLoad } from "../lib/hooks.ts";
import { appsChanged } from "../lib/projects.ts";
import { toast } from "../lib/toast.tsx";
import { Icon } from "./icons.tsx";

/** `at`: where the user is; the invites load again when it changes, and when they come back to the tab. */
export function InvitesBell({ at }: { at: string | undefined }) {
  const { data, reload } = useLoad(() => api<{ invites: API.MyInvite[] }>("/v1/me/invites").then((r) => r.invites), [at], { keep: true });
  const title = useRef<HTMLHeadingElement>(null);
  const answering = useRef(false);
  useEffect(() => {
    const back = () => void (document.visibilityState === "visible" && reload());
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, [reload]);

  async function answer(i: API.MyInvite, accept: boolean) {
    if (answering.current) return; // one at a time: the list moves up under the pointer
    answering.current = true;
    try {
      const r = await api<{ app?: { access: string } }>(`/v1/me/invites/${encodeURIComponent(i.id)}${accept ? "/accept" : ""}`, accept ? { method: "POST", body: "{}" } : { method: "DELETE" });
      const as = r.app?.access ?? i.role;
      toast(accept ? `Joined ${i.app} as ${(ACCESS_LABEL[as] ?? as).toLowerCase()}` : `Declined the invite to ${i.app}`);
      if (accept) appsChanged();
    } catch (e) {
      // e.g. 404: cancelled, or re-sent with another role (a new invite): show the current ones.
      toast(`Could not ${accept ? "accept" : "decline"} the invite: ${errorMessage(e)}`);
    }
    await reload();
    answering.current = false;
    if (title.current?.closest(":popover-open")) refocus(title.current); // the answered invite took its buttons with it
  }

  const invites = data ?? [], n = invites.length;
  return (
    <div className="bell">
      <button className="icon-btn bell-btn" id="bell" type="button" title="Invitations" aria-label={n ? `Invitations, ${n} waiting` : "Invitations"} popoverTarget="inbox">
        <Icon name="bell" />
        {n ? <span className="bell-count" aria-hidden="true">{n > 99 ? "99+" : n}</span> : null}
      </button>
      <section className="inbox" id="inbox" popover="" aria-labelledby="invites-title" onToggle={(e) => e.newState === "open" && title.current?.focus()}>
        <div className="inbox-head">
          <h2 id="invites-title" tabIndex={-1} ref={title}>Invitations</h2>
          {n ? <span className="muted small">{n} waiting</span> : null}
        </div>
        {n ? (
          <ul id="invites" aria-labelledby="invites-title">
            {invites.map((i) => (
              <li key={i.id}>
                <div>
                  <strong>{i.app}</strong>
                  <span className="muted small">{i.invitedBy ? `${ownerText(i.invitedBy)}, as ${(ACCESS_LABEL[i.role] ?? i.role).toLowerCase()}` : ACCESS_LABEL[i.role] ?? i.role}</span>
                </div>
                <button className="btn sm primary" type="button" id={`accept-${i.id}`} aria-label={`Accept invite to ${i.app}`} onClick={() => void answer(i, true)}>Accept</button>
                <button className="btn sm" type="button" id={`decline-${i.id}`} aria-label={`Decline invite to ${i.app}`} onClick={() => void answer(i, false)}>Decline</button>
              </li>
            ))}
          </ul>
        ) : <p className="inbox-none muted">No invitations waiting. When someone shares an app with you, it shows up here.</p>}
      </section>
    </div>
  );
}
