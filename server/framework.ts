// Which framework an app is built with, from its source's package.json: shown in the studio's app list. The names are the
// templates' (templates/<name>).

/** Most specific first: a TanStack Start or Astro app has React (or Svelte, Vue) among its dependencies too. */
const BY_PACKAGE = [
  ["astro", "astro"],
  ["@tanstack/react-start", "tanstack-start"],
  ["svelte", "svelte"],
  ["vue", "vue"],
  ["react", "react"],
] as const;

/** Null: no package.json, not a readable one, or a framework that isn't listed here. "vanilla": no dependencies at all. */
export function frameworkOf(packageJson: string | Uint8Array | null | undefined): string | null {
  if (packageJson == null) return null;
  let pkg: { dependencies?: unknown; devDependencies?: unknown } | null;
  try {
    pkg = JSON.parse(typeof packageJson === "string" ? packageJson : new TextDecoder().decode(packageJson));
  } catch {
    return null;
  }
  const names = (d: unknown) => (d && typeof d === "object" ? Object.keys(d) : []);
  const runtime = names(pkg?.dependencies), all = new Set([...runtime, ...names(pkg?.devDependencies)]);
  const known = BY_PACKAGE.find(([dep]) => all.has(dep));
  if (known) return known[1];
  return pkg && typeof pkg === "object" && [...all].every((n) => n === "cresslet" || n === "typescript" || n.startsWith("@types/")) ? "vanilla" : null;
}
