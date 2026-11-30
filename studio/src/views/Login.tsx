// /login: email + password, and GitHub when the server has it too (session.ts logIn sends people here). Logged in
// already: back to where the login was for. Styled like the landing page (its header, no sidebar): a short pitch
// beside the login card.
import { Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type * as API from "../../api-types.ts";
import { type ApiError, api, errorMessage, json, meta } from "../lib/api.ts";
import { useAlive, useView } from "../lib/hooks.ts";
import { afterLoginPath, setAccount, useSession } from "../lib/session.ts";
import { toast } from "../lib/toast.tsx";
import { FormError } from "../ui/bits.tsx";
import { Icon } from "../ui/icons.tsx";
import { SiteFoot, SiteNav } from "../ui/site.tsx";

export function Login() {
  useView("login", "Log in");
  const navigate = useNavigate();
  const { user } = useSession();
  const alive = useAlive();
  const [m, setMeta] = useState<API.Meta | null>(null);
  useEffect(() => void meta().then(setMeta), []);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [wrong, setWrong] = useState(false); // the server refused the email and password (not, say, a network error)
  const [busy, setBusy] = useState(false);
  const passwordInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (user && !busy) void navigate({ href: afterLoginPath() ?? "/", replace: true });
  }, [user, busy, navigate]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      // The answer sets the session cookie (credentials: kept although this tab is logged out).
      const r = await api<{ account: API.Account }>("/v1/auth/password", { ...json("POST", { email, password }), credentials: "same-origin" });
      if (!alive.current) return;
      setAccount(r.account);
      const to = afterLoginPath();
      if (!to) toast(`Logged in as ${r.account.github ?? r.account.email}`);
      void navigate({ href: to ?? "/", replace: true });
    } catch (err) {
      if (!alive.current) return;
      flushSync(() => {
        setError(errorMessage(err));
        setWrong((err as Partial<ApiError>).code === "invalid_credentials");
        setBusy(false);
      });
      passwordInput.current?.select();
    }
  }

  const off = m && !m.auth?.password;
  const github = !!m?.auth?.github;
  const appHost = (m?.appUrlTemplate ?? "https://my-app.cresslet.dev").replace("{name}", "my-app").replace(/^https?:\/\//, "");
  return (
    <>
      <SiteNav actions={<Link className="btn primary site-start" to="/">Start building</Link>} />
      <main id="login" className="login-wrap" aria-labelledby="login-title">
        <div className="login-split">
          <div className="login-pitch">
            <p className="eyebrow"><span className="eyebrow-dot" aria-hidden="true" />Open source · self-hostable</p>
            <p className="login-headline">Pick up right where you <span className="accent-text">left off.</span></p>
            <p className="lede">Your projects, their databases and one-click deploys are waiting in the studio.</p>

            {/* A picture of the studio, drawn in HTML so it follows the theme (as on the landing page). */}
            <div className="login-mini" aria-hidden="true">
              <div className="mock-bar">
                <span className="mock-dots"><i /><i /><i /></span>
                <span className="mock-name"><Icon name="logo" className="brand-mark" />my-app</span>
                <span className="mock-status"><span className="dot" data-s="live" />Ready</span>
                <span className="spacer" />
                <span className="mock-deploy"><Icon name="rocket" />Deploy</span>
              </div>
              <pre className="mock-code">
                <span className="c">// server/index.ts: handles /api/*</span>{"\n"}
                <span className="k">import</span>{" { db } "}<span className="k">from</span> <span className="s">"cresslet"</span>{";\n"}
                <span className="k">export default</span>{" {\n  "}
                <span className="k">async</span> <span className="f">fetch</span>{"() {\n    "}
                <span className="k">const</span>{" todos = "}<span className="k">await</span>{" db."}<span className="f">sql</span><span className="s">`SELECT * FROM todos`</span>{";\n    "}
                <span className="k">return</span>{" Response."}<span className="f">json</span>{"(todos);\n  },\n};"}
              </pre>
              <div className="login-mini-foot">
                <span className="login-mini-live"><span className="dot" data-s="live" />Live on <span className="mono">{appHost}</span></span>
                <span className="login-mini-meta">sandbox · sqlite</span>
              </div>
            </div>
          </div>

          <section className="login-sheet">
            <header className="login-sheet-head">
              <h1 id="login-title" tabIndex={-1}>Log in</h1>
              {/* The rest once GET /v1 says which logins this server has (no jump from a guess). */}
              {m ? <p className="muted" id="login-text">{off ? "Email and password login isn't on for this server." : "Log in with your email and password."}</p> : null}
            </header>
            {m ? (
              <>
                <div className="login-sheet-body">
                  <form id="login-form" className="form" hidden={!!off} onSubmit={(e) => void submit(e)}>
                    <FormError id="login-error" text={error} />
                    <div className="field">
                      <label htmlFor="login-email">Email</label>
                      <input className="input" id="login-email" type="email" required autoComplete="username" spellCheck={false} aria-describedby="login-error"
                        aria-invalid={wrong || undefined} value={email} onChange={(e) => (setEmail(e.target.value), setError(""), setWrong(false))} />
                    </div>
                    <div className="field">
                      <label htmlFor="login-password">Password</label>
                      <input className="input" id="login-password" type="password" required ref={passwordInput} autoComplete="current-password" aria-describedby="login-error"
                        aria-invalid={wrong || undefined} value={password} onChange={(e) => (setPassword(e.target.value), setError(""), setWrong(false))} />
                    </div>
                    <button className="btn primary login-btn" id="login-submit" type="submit" disabled={busy}>Log in</button>
                  </form>
                  {github && !off ? <p className="login-or" aria-hidden="true">or</p> : null}
                  {github ? (
                    <div id="login-github">
                      <a className={`btn login-btn${off ? " primary" : ""}`} href="/v1/auth/github"><Icon name="github" />Log in with GitHub</a>
                    </div>
                  ) : null}
                </div>
                {off ? null : (
                  <div className="login-help" id="login-help">
                    <p><Icon name="key" /><span><strong>No password yet?</strong> Log in another way, then set one in Settings.</span></p>
                    <p><Icon name="server" /><span><strong>Forgot it?</strong> Ask this server's operator.</span></p>
                  </div>
                )}
              </>
            ) : null}
          </section>
        </div>
      </main>
      <div className="login-foot"><SiteFoot /></div>
    </>
  );
}
