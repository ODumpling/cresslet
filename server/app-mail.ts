// Email from apps: `env.email.send` / the SDK's `email.send` (docs/app-format.md#email). An app sends as
// `<app>@<CRESSLET_APP_MAIL_DOMAIN>` through the operator's Resend account; the key never reaches a sandbox. The app's
// bindings thread hands each message here, to the main thread (server/bindings.ts), and nothing in it is trusted: the
// sender is always the app's own address, and the recipients count toward the owner's daily allowance.
import type { Config } from "./config.ts";
import { RateLimit } from "./limits.ts";
import { type Mail, MailError, sendMail } from "./mail.ts";
import type { Store } from "./store.ts";

/** What `email.send` answers, or why not; `log`: a line for the app's log. */
export type EmailReply =
  | { ok: true; result: { id: string | null; delivered: boolean }; log: string }
  | { ok: false; status: number; message: string; log?: string };

const DAY = 24 * 3_600_000;
/** Same in cresslet-cli sdk/index.ts, so `cresslet dev` and the studio preview refuse what the platform would. */
const MAX_RECIPIENTS = 10;
const MAX_SUBJECT = 255;
const MAX_FROM_NAME = 64;

// One plain address, nothing a header or a list of addresses could be made of.
const ADDRESS = /^[^@\s<>()[\]\\,;:"\p{C}]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/iu;
const isAddress = (v: unknown): v is string => typeof v === "string" && v.length <= 254 && ADDRESS.test(v);
const CONTROL = /\p{C}/u;

/** Mailboxes people take for whoever runs the domain (RFC 2142 and the like): an app with such a name can't send. */
const PLATFORM_MAILBOXES = new Set([
  "abuse", "account", "accounts", "billing", "cresslet", "help", "hostmaster", "info", "mailer-daemon", "no-reply",
  "noreply", "postmaster", "root", "security", "support", "team", "webmaster",
]);

/** The address in `Name <a@b>` or `a@b`. */
const addressOf = (from: string) => (/<([^>]*)>\s*$/.exec(from)?.[1] ?? from).trim().toLowerCase();

/** The app's message, checked, without its sender. Throws an Error saying what's wrong with it. */
export function parseEmail(input: unknown): Omit<Mail, "from" | "to"> & { to: string[]; fromName?: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("email: a message is required: { to, subject, text }");
  const m = input as Record<string, unknown>;
  const opt = (k: string) => m[k] ?? undefined;
  const to = [m.to].flat();
  if (!to.length || !to.every(isAddress)) throw new Error("email: `to` must be an email address, or a list of them");
  if (to.length > MAX_RECIPIENTS) throw new Error(`email: at most ${MAX_RECIPIENTS} recipients per email`);
  const { subject } = m;
  if (typeof subject !== "string" || !subject.trim() || subject.length > MAX_SUBJECT || CONTROL.test(subject)) {
    throw new Error(`email: \`subject\` must be one line of 1-${MAX_SUBJECT} characters`);
  }
  const text = opt("text"), html = opt("html"), replyTo = opt("replyTo"), fromName = opt("fromName");
  if ((text !== undefined && typeof text !== "string") || (html !== undefined && typeof html !== "string")) {
    throw new Error("email: `text` and `html` must be strings");
  }
  if (!text && !html) throw new Error("email: `text` or `html` is required");
  if (replyTo !== undefined && !isAddress(replyTo)) throw new Error("email: `replyTo` must be an email address");
  // An `@` would show as another sender's address in clients that show only the name.
  if (fromName !== undefined && (typeof fromName !== "string" || !fromName.trim() || fromName.length > MAX_FROM_NAME || CONTROL.test(fromName) || /[<>"\\@]/.test(fromName))) {
    throw new Error(`email: \`fromName\` must be 1-${MAX_FROM_NAME} characters, without < > " \\ @`);
  }
  if (fromName && /cresslet/i.test(fromName)) throw new Error("email: `fromName` can't contain \"cresslet\"");
  return { to: [...new Set(to)], subject, text, html, replyTo, fromName: fromName?.trim() };
}

const no = (status: number, message: string, log?: string): EmailReply => ({ ok: false, status, message, log });

/** Sends an app's email. `env`: the environment sending it (null: production); only production's are delivered. */
export async function sendAppEmail(cfg: Config, store: Store, appId: string, env: string | null, input: unknown): Promise<EmailReply> {
  let m: ReturnType<typeof parseEmail>;
  try {
    m = parseEmail(input);
  } catch (e) {
    return no(400, (e as Error).message);
  }
  if (!cfg.mail || !cfg.appMailDomain) return no(501, "email: this Cresslet server doesn't send email for apps (its operator sets CRESSLET_APP_MAIL_DOMAIN)");
  // As they are now, not when the sandbox started: renamed, deleted, or its owner disabled meanwhile.
  const app = await store.appById(appId);
  const owner = app?.account_id ? await store.accountById(app.account_id) : undefined;
  if (!app || !owner || owner.disabled_at) return no(403, "email: this app can't send email");
  const from = `${app.name}@${cfg.appMailDomain}`;
  if (PLATFORM_MAILBOXES.has(app.name) || from === addressOf(cfg.mail.from)) {
    return no(403, `email: an app named "${app.name}" can't send email: ${from} would look like the platform's own address. Rename the app`);
  }
  if (env) {
    // Its data may be a copy of production's: real people's addresses.
    return { ok: true, result: { id: null, delivered: false }, log: `email not delivered (${env}): to ${m.to.join(", ")}, subject ${JSON.stringify(m.subject)}\n${m.text ?? m.html}` };
  }
  const perDay = new RateLimit(cfg.limits.emailsPerDay, DAY, { hits: store, bucket: "emails" });
  if (!await perDay.take(owner.id, Date.now(), m.to.length)) {
    const message = `email: daily limit reached (${cfg.limits.emailsPerDay} recipients per 24 hours, all your apps together)`;
    return no(429, message, message);
  }
  const name = m.fromName ?? app.name;
  try {
    const id = await sendMail(cfg.mail, {
      from: `${/^[\p{L}\p{N} _-]+$/u.test(name) ? name : `"${name}"`} <${from}>`,
      to: m.to, replyTo: m.replyTo, subject: m.subject, text: m.text, html: m.html,
    });
    return { ok: true, result: { id, delivered: true }, log: `email sent to ${m.to.length} recipient${m.to.length === 1 ? "" : "s"} (${id})` };
  } catch (e) {
    const err = e instanceof MailError ? e : new MailError((e as Error).message, null);
    // The message's own fault: say what Resend said. Anything else (key, domain, quota, outage) is the operator's.
    if (err.status === 400 || err.status === 422) return no(400, `email: ${err.message}`, `email not sent: ${err.message}`);
    console.error(`cresslet: couldn't send ${app.name}'s email: ${err.message}`);
    return no(502, "email: couldn't be sent right now, try again later", "email not sent: the server's mail provider didn't take it");
  }
}
