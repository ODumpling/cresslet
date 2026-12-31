// Outgoing email through Resend's HTTP API (Config.mail): invite emails (server/admin.ts), and what apps send
// (server/app-mail.ts).
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "./config.ts";

export interface Mail {
  /** Default: Config.mail's sender. */
  from?: string;
  to: string | string[];
  replyTo?: string;
  subject: string;
  /** At least one of `text` and `html`. */
  text?: string;
  html?: string;
}

/** Why an email wasn't sent. `status`: Resend's answer (null: it couldn't be reached); `reason`: its error name. */
export class MailError extends Error {
  status: number | null;
  reason: string | null;
  constructor(message: string, status: number | null, reason: string | null = null) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

/** For the whole send, waits for Resend's rate limit included. */
const SEND_MS = 10_000;
const RATE_RETRIES = 3;

/**
 * Sends one email; resolves to Resend's id for it. Throws a MailError saying why Resend refused it (or couldn't be
 * reached). Resend's rate limit (requests per second, for the whole server) is waited out; its quotas aren't.
 */
export async function sendMail(mail: NonNullable<Config["mail"]>, m: Mail): Promise<string> {
  const signal = AbortSignal.timeout(SEND_MS);
  for (let attempt = 0;; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${mail.baseUrl}/emails`, {
        method: "POST",
        headers: { authorization: `Bearer ${mail.apiKey}`, "content-type": "application/json", "user-agent": "cresslet" },
        body: JSON.stringify({
          from: m.from ?? mail.from, to: [m.to].flat(), reply_to: m.replyTo, subject: m.subject, text: m.text, html: m.html,
        }),
        signal,
      });
    } catch (e) {
      throw new MailError(`couldn't reach Resend: ${(e as Error).message}`, null);
    }
    const j = await res.json().catch(() => null) as { id?: unknown; message?: unknown; name?: unknown } | null;
    if (res.ok) return typeof j?.id === "string" ? j.id : "";
    const err = new MailError(
      `Resend refused it (${res.status}${typeof j?.message === "string" ? `: ${j.message}` : ""})`,
      res.status, typeof j?.name === "string" ? j.name : null,
    );
    if (err.reason !== "rate_limit_exceeded" || attempt >= RATE_RETRIES) throw err;
    const after = Number(res.headers.get("retry-after"));
    try {
      await sleep(Math.min(after > 0 ? after * 1000 : 1000, 3000), undefined, { signal });
    } catch {
      throw err;
    }
  }
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The invite email: a link to set a password (`setUrl`, password login on), and GitHub login when the server has it. */
export function inviteMail(o: { to: string; by: string | null; server: string; setUrl: string | null; loginUrl: string; github: boolean; days: number }): Mail {
  const who = o.by ? `${o.by} invited you` : "You're invited";
  const lead = `${who} to Cresslet at ${o.server}.`;
  const set = o.setUrl
    ? `Set a password to log in (the link works once and expires in ${o.days} days):`
    : `Log in with GitHub, using a GitHub account with ${o.to} as a verified email:`;
  const link = o.setUrl ?? o.loginUrl;
  const alt = o.setUrl && o.github ? `Or log in with GitHub at ${o.loginUrl}, using a GitHub account with ${o.to} as a verified email.` : "";
  const text = [lead, "", set, link, ...(alt ? ["", alt] : []), "", "Not expecting this? Ignore it: nothing happens until the link is used."].join("\n");
  const p = (s: string) => `<p style="margin:0 0 16px">${s}</p>`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:#18181b">
<div style="max-width:480px;margin:0 auto">
${p(escape(lead))}
${p(escape(set))}
<p style="margin:0 0 24px"><a href="${escape(link)}" style="display:inline-block;padding:10px 18px;border-radius:8px;background:#6d4aff;color:#fff;text-decoration:none;font-weight:600">${o.setUrl ? "Set your password" : "Log in"}</a></p>
${p(`<span style="color:#52525b;font-size:13px">Or paste this link into your browser: ${escape(link)}</span>`)}
${alt ? p(escape(alt)) : ""}
<p style="margin:0;color:#71717a;font-size:13px">Not expecting this? Ignore it: nothing happens until the link is used.</p>
</div></body></html>`;
  return { to: o.to, subject: o.by ? `${o.by} invited you to Cresslet` : "You're invited to Cresslet", text, html };
}
