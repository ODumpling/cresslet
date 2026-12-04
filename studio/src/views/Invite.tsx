// /invite#token=…: the link in an invite email (or one a site admin copied). Sets the invite's password and logs in
// (POST /v1/auth/invite). The token stays in the hash: never sent in a request line, a log or a Referer.
import { Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type * as API from "../../api-types.ts";
import { api, errorMessage, json } from "../lib/api.ts";
import { useAlive, useView } from "../lib/hooks.ts";
import { setAccount } from "../lib/session.ts";
import { toast } from "../lib/toast.tsx";
import { FormError } from "../ui/bits.tsx";
import { Icon } from "../ui/icons.tsx";
import { SiteFoot, SiteNav } from "../ui/site.tsx";

const PASSWORD_MIN = 8; // server/passwords.ts

export function Invite() {
  useView("login", "Accept invite");
  const navigate = useNavigate();
  const alive = useAlive();
  const [token] = useState(() => new URLSearchParams(location.hash.slice(1)).get("token") ?? "");
  const [invite, setInvite] = useState<API.InviteCheck | null>(null);
  const [loadError, setLoadError] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const passwordInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!token) return void setLoadError("This link is missing its invite code. Open the link from your invite email again.");
    api<API.InviteCheck>("/v1/auth/invite/check", json("POST", { token }))
      .then((r) => alive.current && setInvite(r), (e) => alive.current && setLoadError(errorMessage(e)));
  }, [token, alive]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (password !== confirm) {
      setError("The passwords don't match.");
      return;
    }
    setBusy(true);
    try {
      // The answer sets the session cookie (credentials: kept although this tab may be logged out).
      const r = await api<{ account: API.Account }>("/v1/auth/invite", { ...json("POST", { token, password }), credentials: "same-origin" });
      if (!alive.current) return;
      setAccount(r.account);
      toast(`Welcome! You're logged in as ${r.account.email}.`);
      void navigate({ href: "/", replace: true });
    } catch (err) {
      if (!alive.current) return;
      flushSync(() => {
        setError(errorMessage(err));
        setBusy(false);
      });
      passwordInput.current?.select();
    }
  }

  return (
    <>
      <SiteNav actions={<Link className="btn" to="/login">Log in</Link>} />
      <main id="invite" className="login-wrap" aria-labelledby="invite-title">
        <section className="login-sheet invite-sheet">
          <header className="login-sheet-head">
            <h1 id="invite-title" tabIndex={-1}>Accept your invite</h1>
            <p className="muted" id="invite-text">
              {loadError ? loadError
                : invite ? <>Set a password for <strong>{invite.email}</strong>. You'll log in with this email and password.</>
                : "Checking your invite…"}
            </p>
          </header>
          {invite ? (
            <div className="login-sheet-body">
              <form id="invite-form" className="form" onSubmit={(e) => void submit(e)}>
                <FormError id="invite-error" text={error} />
                {/* For password managers: the account this password is for. */}
                <input type="email" autoComplete="username" value={invite.email} readOnly hidden />
                <div className="field">
                  <label htmlFor="invite-password">Password</label>
                  <input className="input" id="invite-password" type="password" required minLength={PASSWORD_MIN} ref={passwordInput} autoComplete="new-password"
                    aria-describedby="invite-password-hint invite-error" value={password} onChange={(e) => (setPassword(e.target.value), setError(""))} />
                  <p className="muted small" id="invite-password-hint">At least {PASSWORD_MIN} characters.</p>
                </div>
                <div className="field">
                  <label htmlFor="invite-confirm">Confirm password</label>
                  <input className="input" id="invite-confirm" type="password" required autoComplete="new-password" aria-describedby="invite-error"
                    value={confirm} onChange={(e) => (setConfirm(e.target.value), setError(""))} />
                </div>
                <button className="btn primary login-btn" id="invite-submit" type="submit" disabled={busy}>Set password and log in</button>
              </form>
              {invite.github ? (
                <>
                  <p className="login-or" aria-hidden="true">or</p>
                  <div id="invite-github">
                    <a className="btn login-btn" href="/v1/auth/github"><Icon name="github" />Log in with GitHub</a>
                    <p className="muted small">Use a GitHub account with {invite.email} as a verified email.</p>
                  </div>
                </>
              ) : null}
            </div>
          ) : null}
        </section>
      </main>
      <div className="login-foot"><SiteFoot /></div>
    </>
  );
}
