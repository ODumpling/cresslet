// Restricted names (docs/api.md#names): names site admins keep new apps and artifacts from taking, besides the
// built-in reserved ones (server/deploys.ts). A rule is one exact name (`billing`), or a text no name may contain.
import { HttpError, NAME_RE } from "./deploys.ts";

export const RESTRICT_MODES = ["exact", "contains"] as const;
export type RestrictMode = (typeof RESTRICT_MODES)[number];
export interface RestrictedName {
  name: string;
  mode: RestrictMode;
  created_at: number;
}

/** Rules in all, and added in one request. */
export const MAX_RESTRICTED = 2000;
/** Shorter texts would refuse too much (`pg`: every generated artifact name). */
const MIN_CONTAINS = 3;

export const restricts = (r: Pick<RestrictedName, "name" | "mode">, name: string) =>
  r.mode === "contains" ? name.includes(r.name) : name === r.name;

/** Names a site admin typed: trimmed, lowercase, without this server's domain (`mail.<domain>` is `mail`), each once. */
export function parseRestricted(input: unknown, mode: RestrictMode, domain: string): string[] {
  if (!Array.isArray(input) || !input.length) throw new HttpError(400, "names required: a list of names to restrict");
  if (input.length > MAX_RESTRICTED) throw new HttpError(400, `at most ${MAX_RESTRICTED} names at a time`);
  const suffix = `.${domain.toLowerCase()}`;
  const names = input.map((x) => {
    if (typeof x !== "string") throw new HttpError(400, "names must be strings");
    const typed = x.trim().toLowerCase();
    const name = typed.endsWith(suffix) ? typed.slice(0, -suffix.length) : typed;
    const shown = JSON.stringify(x.trim().slice(0, 60));
    if (name.includes(".")) throw new HttpError(400, `${shown} isn't a name: use only the part before ${suffix}`, "invalid_name");
    if (!NAME_RE.test(name) || name.includes("--")) {
      throw new HttpError(400, `${shown} can't be in a name: use 1-40 chars of a-z, 0-9 and single dashes, not starting or ending with one`, "invalid_name");
    }
    if (mode === "contains" && name.length < MIN_CONTAINS) {
      throw new HttpError(400, `${shown} is too short to restrict every name containing it (at least ${MIN_CONTAINS} characters)`, "invalid_name");
    }
    return name;
  });
  return [...new Set(names)];
}
