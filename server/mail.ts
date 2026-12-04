// Outgoing email through Resend's HTTP API (Config.mail): invite emails (server/admin.ts).
import type { Config } from "./config.ts";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Sends one email. Throws an Error saying why Resend refused it (or couldn't be reached). */
export async function sendMail(mail: NonNullable<Config["mail"]>, m: Mail): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${mail.baseUrl}/emails`, {
      method: "POST",
      headers: { authorization: `Bearer ${mail.apiKey}`, "content-type": "application/json", "user-agent": "cresslet" },
      body: JSON.stringify({ from: mail.from, to: [m.to], subject: m.subject, text: m.text, html: m.html }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw new Error(`couldn't reach Resend: ${(e as Error).message}`);
  }
  if (!res.ok) {
    const j = await res.json().catch(() => null) as { message?: unknown } | null;
    throw new Error(`Resend refused it (${res.status}${typeof j?.message === "string" ? `: ${j.message}` : ""})`);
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
