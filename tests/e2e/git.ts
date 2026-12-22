// Browser e2e for source control (studio/git.ts, server/git.ts, server/stack.ts): connect GitHub, create a repository
// from the workspace, two AI builder requests (two changes, stacked, shown above the chat), a hand edit, Deploy (the
// top change is merged into main, main had a commit of its own so its files come in, main is built and deployed, the
// deploy records main @ the merge, the stack is landed), then a conflict that stops the deploy before anything goes
// live. GitHub is tests/fake_github.ts; the server runs in this process.
// Needs the studio built (npm run build). Run: cd tests/e2e && node git.ts [outdir]
import { chromium } from "@playwright/test";
import { studioMode } from "./studio-mode.ts";
import { serve } from "@hono/node-server";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../server/main.ts";
import { loadConfig } from "../../server/config.ts";
import { fakeGithub } from "../fake_github.ts";

const out = process.argv[2] ?? ".";
const PORT = Number(process.env.E2E_PORT ?? 8797);
const base = `http://localhost:${PORT}`;
const fail = (m: string): never => { throw new Error(m); };

const gh = await fakeGithub({ clientId: "cid", clientSecret: "csecret" });
const octo = gh.user("octo");
gh.authorizeAs(octo);
const dataDir = await mkdtemp(join(tmpdir(), "cresslet-e2e-git-"));
const defaults = loadConfig({ dataDir });
const srv = await createServer(loadConfig({
  dataDir, port: PORT, publicPort: PORT, domain: "localhost", adminToken: "adm",
  git: { ...defaults.git, githubApp: { appId: "1", clientId: "cid", clientSecret: "csecret", slug: "cresslet-e2e" }, webUrl: gh.base, apiUrl: gh.base, webhookSecret: "whsec" },
}));
const http = serve({ fetch: srv.handler, port: PORT });
http.on("upgrade", srv.upgrade);
const call = async (path: string, token: string, body?: object) => (await fetch(base + path, {
  method: body ? "POST" : "GET",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: body && JSON.stringify(body),
})).json();
const { token } = await call("/v1/accounts", "adm", { email: "octo@example.com" });

const browser = await chromium.launch();
studioMode(browser);
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
await page.addInitScript((t) => (localStorage.setItem("cresslet.token", t), localStorage.setItem("cresslet.anthropicKey", "sk-ant-e2e")), token);

// Claude, scripted (api.anthropic.com is replaced): resolves the conflict when asked to.
type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: object };
function sse(content: Block[], stopReason: string) {
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  let s = ev("message_start", { message: { id: "msg_e2e", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  content.forEach((b, index) => {
    if (b.type === "text") {
      s += ev("content_block_start", { index, content_block: { type: "text", text: "" } });
      s += ev("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
    } else {
      s += ev("content_block_start", { index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      s += ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    s += ev("content_block_stop", { index });
  });
  return s + ev("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } }) + ev("message_stop", {});
}
const RESOLVED = "export function App() {\n  return <h1>Both</h1>;\n}\n";
const replies: [Block[], string][] = [
  [[{ type: "tool_use", id: "d1", name: "write_file", input: { path: "src/due.ts", content: "export const due = true;\n" } }], "tool_use"],
  [[{ type: "text", text: "Added due dates." }], "end_turn"],
  [[{ type: "tool_use", id: "d2", name: "write_file", input: { path: "src/dark.css", content: "body { background: #111; }\n" } }], "tool_use"],
  [[{ type: "text", text: "Added dark mode." }], "end_turn"],
  [[{ type: "tool_use", id: "d3", name: "write_file", input: { path: "src/dark.css", content: "body { background: #000; }\n" } }], "tool_use"],
  [[{ type: "text", text: "Made it darker." }], "end_turn"],
  [[{ type: "tool_use", id: "r1", name: "write_file", input: { path: "src/App.tsx", content: RESOLVED } }], "tool_use"],
  [[{ type: "text", text: "Resolved the conflict." }], "end_turn"],
  [[{ type: "tool_use", id: "b1", name: "write_file", input: { path: "src/bluer.css", content: "h1 { color: navy; }\n" } }], "tool_use"],
  [[{ type: "text", text: "Made the heading bluer." }], "end_turn"],
  [[{ type: "tool_use", id: "f1", name: "write_file", input: { path: "src/footer.txt", content: "footer\n" } }], "tool_use"],
  [[{ type: "text", text: "Added a footer." }], "end_turn"],
];
const claudeAsked: string[] = [];
const cors = { "access-control-allow-origin": base, "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
await page.route("https://api.anthropic.com/**", async (route) => {
  const req = route.request();
  if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
  claudeAsked.push(JSON.stringify(req.postDataJSON()?.messages?.at(-1)?.content ?? ""));
  const r = replies.shift();
  if (!r) return route.fulfill({ status: 500, headers: cors, body: "{}" });
  return route.fulfill({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body: sse(...r) });
});
page.on("dialog", (d) => d.accept());
const logs: string[] = [];
page.on("console", (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
const toast = (text: string | RegExp, timeout = 120000) => page.locator("#toast", { hasText: text }).waitFor({ timeout });
const deployLog = () => page.locator("#deploy-log").textContent();

try {
  await page.goto(base + "/");
  await page.getByRole("button", { name: /react/ }).click();
  await page.waitForURL(/\/p\//);
  await page.frameLocator("#preview").getByRole("heading", { name: "Todos" }).waitFor({ timeout: 180000 });
  console.log("preview rendered");

  // First deploy: the app's address (a repository links to an app).
  await page.locator("#deploy-btn").click();
  await page.locator("#deploy-confirm").click();
  await toast("Deployed:", 180000);
  const app = (await page.locator("#deploy-link .deploy-url").textContent())!.split(".")[0]!; // shown once deployed
  console.log("deployed", app);

  // Connect Git → Connect GitHub → (GitHub approves) → back in the project, the dialog opens again.
  await page.locator("#git-btn", { hasText: "Connect Git" }).click();
  await page.locator("#git-connect-github").click();
  await page.waitForURL(/#cresslet_git=connected|\/p\/[^#]+$/, { timeout: 30000 });
  await page.locator("#git-link").waitFor({ timeout: 180000 });
  await page.screenshot({ path: `${out}/git-connect.png` });
  if ((await page.locator("#git-repo-name").inputValue()) !== app) fail("repository name isn't the app's");
  await page.locator("#git-link").click();
  await page.locator("#git-btn-branch", { hasText: "main" }).waitFor({ timeout: 60000 });
  await page.locator("#git-dialog").evaluate((d: HTMLDialogElement) => d.close());
  const full = `octo/${app}`;
  const pushed = gh.files(full);
  if (!pushed["src/App.tsx"]) fail(`not pushed: ${Object.keys(pushed)}`);
  if (Object.keys(pushed).some((p) => /^\.env\.cresslet$|node_modules|^dist\//.test(p))) fail(`local files pushed: ${Object.keys(pushed)}`);
  console.log("linked and pushed:", Object.keys(pushed).length, "files");

  // A teammate pushes to main, which the workspace is on and hasn't changed: pulled in by itself.
  if (await page.locator("#git-btn .git-dirty").count()) fail("the workspace has changes right after linking");
  const teammate = gh.write(gh.repo(full), "main", { "TEAM.md": "from a teammate\n" }, "Team notes", "teammate");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await toast(new RegExp(`Pulled main @ ${teammate.slice(0, 7)}: new commits on GitHub`), 60000);
  await page.locator('#tree button[data-path="TEAM.md"]').waitFor({ state: "attached", timeout: 30000 });
  await page.locator("#git-btn").screenshot({ path: `${out}/git-pulled-main.png` });
  console.log("pulled a teammate's push to main, by itself");


  // Two AI builder requests: two changes, each on a branch of its own cut from the one below, shown as a stack.
  const input = page.getByLabel("Message to Claude");
  const STACK = "feat/add-due-dates-to-tasks";
  await input.fill("Add due dates to tasks");
  await input.press("Enter");
  await page.locator("#builder-log .notice", { hasText: "Committed as change 1 of the stack" }).waitFor({ timeout: 60000 });
  await page.locator("#git-btn-branch", { hasText: `${STACK}/1-add-due-dates-to-tasks` }).waitFor();
  await input.fill("Dark mode");
  await input.press("Enter");
  await page.locator("#builder-log .notice", { hasText: "Committed as change 2 of the stack" }).waitFor({ timeout: 60000 });
  const c1 = gh.repo(full).refs.get(`${STACK}/1-add-due-dates-to-tasks`), c2 = gh.repo(full).refs.get(`${STACK}/2-dark-mode`);
  if (!c1 || !c2) fail(`no change branches: ${[...gh.repo(full).refs.keys()]}`);
  if (gh.commit(c2!).parents[0] !== c1 || gh.commit(c1!).parents[0] !== teammate) fail("the changes aren't a straight chain on main (at the teammate's commit, pulled in)");
  if (gh.files(full, `${STACK}/1-add-due-dates-to-tasks`)["src/dark.css"] || !gh.files(full, `${STACK}/2-dark-mode`)["src/due.ts"]) fail("a change holds the wrong turns");
  await page.locator("#stack-panel .stack-row[data-here]", { hasText: "2 · Dark mode" }).waitFor({ timeout: 30000 });
  await page.locator("#stack-panel .stack-row", { hasText: "1 · Add due dates to tasks" }).waitFor();
  await page.locator("#stack-panel").screenshot({ path: `${out}/git-stack.png` });
  await page.screenshot({ path: `${out}/git-stack-workspace.png` });
  console.log("two changes stacked:", `${STACK}/1…`, `${STACK}/2…`);

  // Go back to change 1: change 2 is set aside (struck through, its branch kept), the workspace holds change 1's files.
  const DARK = `${STACK}/2-dark-mode`;
  await page.locator("#stack-panel .stack-row", { hasText: "1 · Add due dates to tasks" }).getByRole("button", { name: /Go back/ }).click();
  await toast(/Back on change 1/, 60000);
  await page.locator("#stack-panel .stack-row[data-aside]", { hasText: "2 · Dark mode" }).waitFor();
  await page.locator("#stack-panel .stack-row[data-here]", { hasText: "1 · Add due dates to tasks" }).waitFor();
  await page.locator("#git-btn-branch", { hasText: `${STACK}/1-add-due-dates-to-tasks` }).waitFor();
  await page.locator('#tree button[data-path="src/dark.css"]').waitFor({ state: "detached", timeout: 30000 });
  if (gh.repo(full).refs.get(DARK) !== c2) fail("the change set aside lost its branch");
  await page.locator("#stack-panel").screenshot({ path: `${out}/git-stack-back.png` });
  console.log("went back to change 1; change 2 set aside");

  // Restore: change 2 is back, and the workspace on it.
  await page.locator("#stack-restore").click();
  await toast(/Restored 1 change/, 60000);
  await page.locator("#stack-panel .stack-row[data-here]", { hasText: "2 · Dark mode" }).waitFor();
  await page.locator('#tree button[data-path="src/dark.css"]').waitFor({ state: "attached", timeout: 30000 });
  console.log("restored change 2");

  // Submit stack: a pull request per change, change 2's on change 1's branch; the stack shows them.
  await page.locator("#stack-submit", { hasText: "Submit stack" }).click();
  await toast(/Submitted: 2 pull requests \(2 new\)/, 60000);
  const prs = gh.repo(full).pulls;
  if (prs.length !== 2 || prs[0].base !== "main" || prs[1].base !== `${STACK}/1-add-due-dates-to-tasks` || prs[1].head !== DARK) fail(`pull requests: ${JSON.stringify(prs.map((p) => [p.head, p.base]))}`);
  if (!prs[1].body.includes("| → | 2 · Dark mode | #2 |")) fail(`no stack table: ${prs[1].body}`);
  await page.locator("#stack-panel .stack-row", { hasText: "2 · Dark mode" }).getByRole("link", { name: /Pull request #2/ }).waitFor({ timeout: 30000 });
  await page.locator("#stack-submit", { hasText: "Update pull requests" }).waitFor();
  await page.locator("#stack-panel").screenshot({ path: `${out}/git-stack-pulls.png` });
  console.log("submitted the stack: #1 and #2");

  // Back again, and a new request: it's a new change 2 on change 1 (Claude is told where the workspace is), and the
  // one set aside is dropped.
  await page.locator("#stack-panel .stack-row", { hasText: "1 · Add due dates to tasks" }).getByRole("button", { name: /Go back/ }).click();
  await page.locator("#stack-panel .stack-row[data-aside]", { hasText: "2 · Dark mode" }).waitFor({ timeout: 60000 });
  await page.locator("#stack-panel .stack-row[data-here]", { hasText: "1 · Add due dates to tasks" }).waitFor();
  await input.fill("Dark mode, darker");
  await input.press("Enter");
  await page.locator("#builder-log .notice", { hasText: "Committed as change 2 of the stack" }).nth(1).waitFor({ timeout: 60000 });
  if (!claudeAsked.at(-2)?.includes("went back to change 1")) fail(`Claude wasn't told about going back: ${claudeAsked.at(-2)}`);
  const DARKER = `${STACK}/2-dark-mode-darker`;
  if (gh.commit(gh.repo(full).refs.get(DARKER)!).parents[0] !== c1) fail("the new change isn't on change 1");
  await page.locator("#stack-panel .stack-row[data-here]", { hasText: "2 · Dark mode, darker" }).waitFor({ timeout: 30000 });
  if (await page.locator("#stack-panel .stack-row[data-aside]").count()) fail("the change set aside is still shown");
  if (gh.repo(full).pulls[1].state !== "closed") fail("the pull request of the change set aside isn't closed");
  console.log("built a new change 2 on change 1");

  // Source control lists the change dropped from the stack; deleting it deletes its branch.
  await page.locator("#git-btn").click();
  const asideRow = page.locator("#git-aside li", { hasText: DARK });
  await asideRow.waitFor({ timeout: 60000 });
  await page.locator("#git-dialog").screenshot({ path: `${out}/git-aside.png` });
  await asideRow.getByRole("button", { name: `Delete ${DARK}` }).click();
  await toast(/Deleted 1 branch/, 30000);
  if (gh.repo(full).refs.has(DARK)) fail("the set-aside branch wasn't deleted");
  await page.locator("#git-dialog").evaluate((d: HTMLDialogElement) => d.close());
  console.log("deleted the set-aside branch");

  // Someone pushes to the top change on GitHub: the open studio notices (every 30 s, or when the tab is looked at
  // again) and, the workspace being clean, pulls it in as the top (its record follows; no Pull it in needed).
  const outside = gh.write(gh.repo(full), DARKER, { "OUTSIDE.md": "pushed on GitHub\n" }, "Outside", "teammate");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await toast(new RegExp(`Pulled ${DARKER} @ ${outside.slice(0, 7)}: new commits on GitHub`), 60000);
  await page.locator('#tree button[data-path="OUTSIDE.md"]').waitFor({ state: "attached", timeout: 30000 });
  const movedRow = page.locator("#stack-panel .stack-row", { hasText: "2 · Dark mode, darker" });
  await movedRow.waitFor();
  if (await movedRow.getByRole("button", { name: /Pull in change 2/ }).count()) fail("the stack still says change 2 moved");
  const stackNow = await call(`/v1/apps/${app}/git/stack`, token);
  if (stackNow.stacks[0].changes.at(-1).sha !== outside) fail(`change 2's record didn't follow the push: ${JSON.stringify(stackNow.stacks[0].changes.at(-1))}`);
  await page.locator("#stack-panel").screenshot({ path: `${out}/git-stack-pulled.png` });
  console.log("pulled in the push from outside, by itself");
  // Its pull request (Update pull requests), for the landing below.
  await page.locator("#stack-submit").click();
  await movedRow.getByRole("link", { name: /Pull request #3/ }).waitFor({ timeout: 60000 });

  // Land change 1: main moves to it (its pull request merged); change 2 is the bottom now, its pull request on main.
  await page.locator("#stack-panel .stack-row", { hasText: "1 · Add due dates to tasks" }).getByRole("button", { name: /Land change 1/ }).click();
  await toast(/Landed 1 change in main/, 60000);
  if (gh.repo(full).refs.get("main") !== c1) fail("main isn't at change 1");
  const pr1 = gh.repo(full).pulls[0], pr3 = gh.repo(full).pulls.find((p) => p.head === DARKER);
  if (!pr1.merged || pr3?.base !== "main" || pr3.state !== "open") fail(`pull requests after landing: ${JSON.stringify(gh.repo(full).pulls.map((p) => [p.number, p.base, p.state, p.merged]))}`);
  await page.locator("#stack-panel .stack-row", { hasText: "1 · Add due dates to tasks" }).waitFor({ state: "detached", timeout: 30000 });
  await page.locator("#stack-panel").screenshot({ path: `${out}/git-stack-landed.png` });
  console.log("landed change 1");

  // Someone commits to main on GitHub meanwhile.
  gh.write(gh.repo(full), "main", { "NOTES.md": "from GitHub\n" }, "Add notes", "teammate");

  // A hand edit after them: it goes into the top change (pushed with the deploy).
  await page.locator("#view-code").click();
  await page.locator('#tree button[data-path="src/App.tsx"]').click();
  await page.locator("#editor .view-lines").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("\n// edited in the studio\n");
  await page.locator("#git-btn .git-dirty").waitFor({ timeout: 30000 });
  await page.waitForTimeout(1500); // the save

  // Deploy = merge the top change into main, then deploy main: the stack is landed.
  const before = await call(`/v1/apps/${app}`, token);
  await page.locator("#deploy-btn").click();
  await toast("Deployed:", 180000);
  const log = (await deployLog())!;
  for (const want of [`merging ${DARKER} into main`, "main had commits of its own", `built from ${full} main @`]) {
    if (!log.includes(want)) fail(`deploy log lacks "${want}":\n${log}`);
  }
  if ([`${STACK}/1-add-due-dates-to-tasks`, DARKER].some((b) => gh.repo(full).refs.has(b))) fail(`landed stack's branches not deleted: ${[...gh.repo(full).refs.keys()]}`);
  if (!gh.files(full)["src/due.ts"] || gh.files(full)["src/dark.css"] !== "body { background: #000; }\n" || !gh.files(full)["OUTSIDE.md"]) fail("the stack's changes aren't on main");
  await page.locator("#stack-panel").waitFor({ state: "detached", timeout: 30000 });
  const mainSha = gh.repo(full).refs.get("main")!;
  const after = await call(`/v1/apps/${app}`, token);
  const dep = after.deploys[0];
  if (dep.id === before.app.currentDeployId || !dep.current) fail("no new live deploy");
  if (dep.git?.branch !== "main" || dep.git?.sha !== mainSha || dep.git?.repo !== full) fail(`deploy provenance: ${JSON.stringify(dep.git)}`);
  // The first deploy from the repository: main's commit is tagged v1 (as the user, on GitHub), and the log says so.
  if (dep.git?.tag !== "v1" || gh.repo(full).tags.get("v1") !== mainSha) fail(`version tag: ${JSON.stringify(dep.git)} ${JSON.stringify([...gh.repo(full).tags])}`);
  if (!log.includes(`tagged ${mainSha.slice(0, 7)} as v1`)) fail(`deploy log lacks the tag:\n${log}`);
  if (gh.commit(mainSha).parents.length !== 2) fail("not a merge commit");
  if (!gh.files(full)["src/App.tsx"].includes("// edited in the studio")) fail("edit not on main");
  await page.locator("#git-btn-branch", { hasText: /^main$/ }).waitFor();
  await page.locator('#tree button[data-path="NOTES.md"]').waitFor(); // main's own commit came in
  await page.screenshot({ path: `${out}/git-deployed.png` });
  console.log("merged and deployed main @", mainSha.slice(0, 7));

  // A conflict: the same file changed here (by hand, on main) and on GitHub. The push isn't pulled over the edit (the
  // branch pill says so); Deploy makes the edit a change of its own, which doesn't merge. Nothing goes live.
  const EDITS = "feat/edits-made-in-the-studio/1-edits-made-in-the-studio";
  await page.locator('#tree button[data-path="src/App.tsx"]').click();
  await page.locator("#editor .view-lines").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("// again\n");
  await page.locator("#git-btn .git-dirty").waitFor({ timeout: 30000 });
  await page.waitForTimeout(1500); // the save
  const rewrite = gh.write(gh.repo(full), "main", { "src/App.tsx": "export default () => null;\n" }, "Rewrite", "teammate");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.locator("#git-behind", { hasText: rewrite.slice(0, 7) }).waitFor({ timeout: 60000 });
  if (!(await page.locator("#editor .view-lines").innerText()).replace(/\u00a0/g, " ").includes("// again")) fail("the push was pulled over the edit");
  await page.locator("#git-btn").screenshot({ path: `${out}/git-behind.png` });
  console.log("held a push to main over an edit");
  await page.locator("#deploy-btn").click();
  await toast(/Not deployed: feat\/edits-made-in-the-studio\/1-edits-made-in-the-studio doesn't merge cleanly into main/, 60000);
  await page.locator("#git-btn-branch", { hasText: EDITS }).waitFor();
  if (!(await deployLog())!.includes("Nothing was deployed")) fail("conflict not in the deploy log");
  const still = await call(`/v1/apps/${app}`, token);
  if (still.app.currentDeployId !== dep.id) fail("the live deploy changed after a conflict");
  await page.screenshot({ path: `${out}/git-conflict.png` });
  console.log("conflict stopped the deploy");

  // Resolved with the AI builder: main's merge loaded with markers, Claude rewrites the file, the turn commits the
  // merge (main as a parent), and Deploy fast-forwards main to it.
  await page.locator("#toast").getByRole("button", { name: "Resolve with the AI builder" }).click();
  await page.waitForFunction(() => (document.getElementById("builder-input") as HTMLTextAreaElement | null)?.value.includes("<<<<<<<"), null, { timeout: 30000 });
  if (!(await page.locator("#editor .view-lines").innerText()).replace(/\u00a0/g, " ").includes(`<<<<<<< ${EDITS}`)) fail("markers not in the editor");
  await input.press("Enter");
  await page.locator(".msg.assistant", { hasText: "Resolved the conflict." }).waitFor({ timeout: 60000 });
  await page.locator("#builder-log .notice", { hasText: `Committed to ${EDITS}` }).waitFor({ timeout: 30000 });
  if (!claudeAsked[0]?.includes("Source control: this project is linked")) fail("no source control note to Claude");
  const resolvedHead = gh.repo(full).refs.get(EDITS)!;
  if (gh.commit(resolvedHead).parents[1] !== gh.repo(full).refs.get("main")) fail("not committed as a merge of main");
  await page.locator("#deploy-btn").click();
  await toast("Deployed:", 180000);
  if (gh.repo(full).refs.get("main") !== resolvedHead) fail("main didn't fast-forward to the resolution");
  if (gh.files(full)["src/App.tsx"] !== RESOLVED) fail("resolution not on main");
  await page.screenshot({ path: `${out}/git-resolved.png` });
  console.log("conflict resolved by the AI builder and deployed");

  // A protected main takes a pull request.
  gh.repo(full).protected.add("main");
  await page.locator("#view-code").click();
  await page.locator('#tree button[data-path="src/App.tsx"]').click();
  await page.locator("#editor .view-lines").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("// needs review\n");
  await page.locator("#git-btn .git-dirty").waitFor({ timeout: 30000 });
  await page.waitForTimeout(1500);
  await page.locator("#deploy-btn").click();
  // The edit is a change of its own (a stack): Deploy says it's left to land, through its pull request.
  await toast(/Nothing was deployed: main is protected .*change 1 is left to land, one at a time through its pull request/, 60000);
  await page.locator("#stack-submit").click();
  await toast(/Submitted: 1 pull request/, 30000);
  if (!gh.repo(full).pulls.some((p) => p.head === EDITS && p.state === "open")) fail(`no pull request from ${EDITS}`);
  await page.screenshot({ path: `${out}/git-pull-request.png` });
  console.log("protected main: deploy says what's left to land; pull request opened");

  // A small follow-up as a change of its own, folded into the one below: one change, one pull request.
  await input.fill("Make the heading bluer");
  await input.press("Enter");
  await page.locator("#builder-log .notice", { hasText: "Committed as change 2 of the stack" }).last().waitFor({ timeout: 60000 });
  const bluerRow = page.locator("#stack-panel .stack-row", { hasText: "2 · Make the heading bluer" });
  await bluerRow.getByRole("button", { name: /Fold change 2/ }).click({ timeout: 30000 });
  await toast(/Folded into one change: 1 · Edits made in the studio/, 60000);
  await page.locator("#stack-panel .stack-row", { hasText: "2 · Make the heading bluer" }).waitFor({ state: "detached", timeout: 30000 });
  const edPr = gh.repo(full).pulls.find((p) => p.head === EDITS)!, bluerPr = gh.repo(full).pulls.find((p) => p.head !== EDITS && p.state === "open" && p.base === "main");
  if (edPr.state !== "closed" || !edPr.comments?.[0]?.startsWith(`Folded into #${bluerPr?.number}`)) fail(`folded pull request: ${JSON.stringify(edPr)}`);
  if (gh.repo(full).refs.has(EDITS)) fail("the folded change's branch is still there");
  await page.locator("#stack-panel").screenshot({ path: `${out}/git-stack-folded.png` });
  console.log("folded change 2 into change 1: pull request", bluerPr?.number);

  // Undo change 1 with a later change kept: a new change on top reverses it (clean: committed at once).
  await input.fill("Add a footer");
  await input.press("Enter");
  await page.locator("#builder-log .notice", { hasText: "Committed as change 2 of the stack" }).last().waitFor({ timeout: 60000 });
  await page.locator("#stack-panel .stack-row", { hasText: "1 · Edits made in the studio" }).getByRole("button", { name: /Undo change 1/ }).click({ timeout: 30000 });
  await toast(/Committed "Undo: Edits made in the studio" as a new change/, 60000);
  await page.locator("#stack-panel .stack-row[data-here]", { hasText: "3 · Undo: Edits made in the studio" }).waitFor({ timeout: 30000 });
  await page.locator('#tree button[data-path="src/bluer.css"]').waitFor({ state: "detached", timeout: 30000 });
  await page.locator('#tree button[data-path="src/footer.txt"]').waitFor({ state: "attached" });
  const undone = gh.files(full, [...gh.repo(full).refs.keys()].find((b) => b.includes("/3-undo-"))!);
  if (undone["src/bluer.css"] || !undone["src/footer.txt"]) fail(`the undo change holds the wrong files: ${Object.keys(undone)}`);
  await page.locator("#stack-panel").screenshot({ path: `${out}/git-stack-undone.png` });
  console.log("undid change 1, keeping change 2");

  // Protected main needing a review: the stack lands from the bottom up. Land next waits for the bottom's approval,
  // then GitHub merges its pull request and the next one moves onto main.
  Object.assign(gh.repo(full), { requireReview: true, dismissStale: true });
  await page.locator("#stack-submit").click();
  await toast(/Submitted: 3 pull requests/, 60000);
  const bottomRow = page.locator("#stack-panel .stack-row", { hasText: "1 · Edits made in the studio" });
  await bottomRow.locator(".stack-why", { hasText: "Can't land yet: waiting for review." }).waitFor({ timeout: 30000 });
  if (!await bottomRow.getByRole("button", { name: /Land change 1 .* through its pull request/ }).isDisabled()) fail("Land next is enabled before the review");
  await page.locator("#stack-panel .stack-note", { hasText: "Reviewers: approve the bottom change first" }).waitFor();
  const bottomPr = gh.repo(full).pulls.find((p) => p.state === "open" && p.base === "main")!;
  bottomPr.reviews.push({ user: { login: "rev" }, state: "APPROVED" });
  await page.locator("#stack-submit").click(); // read again
  await bottomRow.locator(".stack-why").waitFor({ state: "detached", timeout: 30000 });
  await bottomRow.getByRole("button", { name: /Land change 1 .* through its pull request/ }).click();
  await toast(/Landed change 1 in main .* Change 2 is the bottom now, waiting for review/, 60000);
  const nextPr = gh.repo(full).pulls.find((p) => p.state === "open" && p.head.includes("/2-"))!;
  if (!bottomPr.merged || nextPr?.base !== "main") fail(`land next: ${JSON.stringify({ merged: bottomPr.merged, next: nextPr })}`);
  await page.locator("#stack-panel .stack-row", { hasText: "2 · Add a footer" }).locator(".stack-why", { hasText: "waiting for review" }).waitFor({ timeout: 30000 });
  await page.locator("#stack-panel").screenshot({ path: `${out}/git-stack-land-next.png` });
  console.log("protected main: landed change 1 through its pull request; change 2 is the bottom");

  // A webhook says main moved on GitHub: the branch pill shows it.
  const upstreamSha = gh.write(gh.repo(full), "main", { "CHANGELOG.md": "x\n" }, "Changelog", "teammate");
  const payload = JSON.stringify({ ref: "refs/heads/main", after: upstreamSha, repository: { id: gh.repo(full).id } });
  const hook = await fetch(`${base}/v1/webhooks/github`, {
    method: "POST", body: payload,
    headers: { "x-github-event": "push", "x-hub-signature-256": "sha256=" + createHmac("sha256", "whsec").update(payload).digest("hex") },
  });
  if (!hook.ok) fail(`webhook ${hook.status}`);
  await page.reload();
  await page.locator("#git-btn .git-upstream", { hasText: "main" }).waitFor({ timeout: 180000 });
  await page.screenshot({ path: `${out}/git-upstream.png` });
  console.log("webhook: upstream main shown");

  // main moved under the stack: Update stack merges it into each change (no conflict: another file).
  await page.locator("#stack-panel .stack-note", { hasText: "has commits this stack doesn't" }).waitFor({ timeout: 60000 });
  await page.locator("#stack-update").click();
  await toast(/Updated 2 changes with main/, 60000);
  await page.locator("#stack-update").waitFor({ state: "detached", timeout: 30000 });
  for (const b of [...gh.repo(full).refs.keys()].filter((x) => /\/[23]-/.test(x))) {
    if (!gh.files(full, b)["CHANGELOG.md"]) fail(`${b} doesn't hold main's commit after Update stack`);
  }
  await page.locator('#tree button[data-path="CHANGELOG.md"]').waitFor({ state: "attached", timeout: 30000 });
  console.log("updated the stack with main");

  // Open in studio, from the app's page: a new project on the repository's main (CHANGELOG.md is only on GitHub, not
  // in the live deploy's source), running at once: nothing to click before the preview shows the app.
  await page.goto(`${base}/apps/${app}`);
  await page.getByRole("button", { name: "Open in studio" }).click();
  await page.waitForURL(/\/p\//);
  await page.locator("#git-btn-branch", { hasText: /^main$/ }).waitFor({ timeout: 60000 });
  await page.locator('#tree button[data-path="CHANGELOG.md"]').waitFor({ state: "attached", timeout: 60000 });
  await page.locator("#view-preview").click();
  await page.frameLocator("#preview").locator("h1").waitFor({ timeout: 180000 });
  if (await page.locator("#git-btn .git-dirty").count()) fail("opened from the repository, but marked as changed");
  await page.screenshot({ path: `${out}/git-open-in-studio.png` });
  console.log("opened the app in the studio: on main, running");

  // A project never deployed: its address reserved (nothing live), then a repository linked.
  await page.goto(base + "/");
  await page.getByRole("button", { name: /vanilla/ }).click();
  await page.waitForURL(/\/p\//);
  await page.locator("#git-btn", { hasText: "Connect Git" }).click({ timeout: 180000 });
  await page.locator("#git-reserve").click();
  await page.locator("#deploy-dialog-title", { hasText: "Choose the app's address" }).waitFor();
  await page.locator("#deploy-confirm").click();
  await page.locator("#git-link").waitFor({ timeout: 30000 });
  const reserved = await page.locator("#git-repo-name").inputValue();
  const fresh = await call(`/v1/apps/${reserved}`, token);
  if (fresh.app.currentDeployId !== null || fresh.deploys.length) fail("reserving deployed something");
  await page.locator("#git-link").click();
  await page.locator("#git-btn-branch", { hasText: "main" }).waitFor({ timeout: 60000 });
  if (!gh.files(`octo/${reserved}`)["index.html"]) fail("reserved app's repository wasn't pushed");
  await page.screenshot({ path: `${out}/git-reserved.png` });
  console.log("reserved", reserved, "and linked before any deploy");

  // The app's Overview: the repository and the deploy's branch @ commit.
  await page.goto(`${base}/apps/${app}`);
  await page.locator("#app-repo", { hasText: full }).waitFor({ timeout: 30000 });
  await page.locator(".git-ref", { hasText: `main @ ${mainSha.slice(0, 7)}` }).waitFor();
  await page.locator("#app-commit", { hasText: resolvedHead.slice(0, 7) }).waitFor(); // the live deploy: main after the resolution
  await page.screenshot({ path: `${out}/git-overview.png`, fullPage: true });

  // Settings: connected as octo.
  await page.goto(`${base}/settings`);
  await page.locator("#set-git", { hasText: "Connected to GitHub as octo" }).waitFor({ timeout: 30000 });
  await page.screenshot({ path: `${out}/git-settings.png` });
  console.log("ok");
} catch (e) {
  console.error(logs.slice(-40).join("\n"));
  await page.screenshot({ path: `${out}/git-failure.png` }).catch(() => {});
  throw e;
} finally {
  await browser.close();
  http.close();
  await srv.close();
  await gh.close();
  await rm(dataDir, { recursive: true, force: true });
}
