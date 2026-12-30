// Browser e2e for local history (studio/checkpoints.ts) on a project not linked to GitHub: an AI builder request leaves a
// checkpoint, Restore goes back to where it started (the preview too), the restore is undone from History, a hand edit
// is discarded, and the checkpoints survive a reload. api.anthropic.com is replaced by a scripted stream (page.route).
// Run with the server up (CRESSLET_ADMIN_TOKEN=e2e-admin npm run dev): cd tests/e2e && npm i && node history.ts [outdir]
import { chromium } from "@playwright/test";
import { studioMode } from "./studio-mode.ts";
import { newProject } from "./new-project.ts";
const base = process.env.CRESSLET_URL ?? "http://localhost:8787";
const out = process.argv[2] ?? ".";
const acct = await (await fetch(base + "/v1/accounts", {
  method: "POST",
  headers: { authorization: `Bearer ${process.env.CRESSLET_ADMIN_TOKEN ?? "e2e-admin"}`, "content-type": "application/json" },
  body: JSON.stringify({ email: `e2e-${Date.now()}@example.com` }),
})).json();
const browser = await chromium.launch();
studioMode(browser);
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
await page.addInitScript((t) => localStorage.setItem("cresslet.token", t), acct.token);
const logs: string[] = [];
page.on("console", (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
page.on("dialog", (d) => void d.accept()); // Restore and Discard confirm first

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: object };
function sse(content: Block[], stopReason: string) {
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  let s = ev("message_start", { message: { id: `msg_${Math.random().toString(36).slice(2)}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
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
  return s + ev("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 20 } }) + ev("message_stop", {});
}
const replies: [Block[], string][] = [
  [[{ type: "tool_use", id: "t1", name: "edit_file", input: { path: "src/App.tsx", old_text: "<h1>Todos</h1>", new_text: "<h1>Tasks</h1>" } },
    { type: "tool_use", id: "t2", name: "write_file", input: { path: "src/extra.ts", content: "export const extra = 1;\n" } }], "tool_use"],
  [[{ type: "text", text: "Renamed the heading." }], "end_turn"],
];
const cors = { "access-control-allow-origin": base, "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
await page.route("https://api.anthropic.com/**", async (route) => {
  if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
  const r = replies.shift();
  if (!r) return route.fulfill({ status: 500, headers: cors, body: "{}" });
  return route.fulfill({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body: sse(...r) });
});

const fail = (m: string): never => { throw new Error(m); };
const titles = () => page.locator("#history-list .history-title").allInnerTexts();
try {
  await page.goto(base + "/");
  await newProject(page, "react");
  await page.waitForURL(/\/p\//);
  const frame = page.frameLocator("#preview");
  await frame.getByRole("heading", { name: "Todos" }).waitFor({ timeout: 120000 });
  // Opening it: where it starts.
  await page.locator("#history").waitFor({ timeout: 15000 });
  await page.locator("#history-toggle").click();
  if (JSON.stringify(await titles()) !== JSON.stringify(["Starting point"])) fail(`opened: ${await titles()}`);
  if (!(await page.locator("#history-discard").isDisabled())) fail("Discard enabled with nothing changed");
  console.log("starting point");

  await page.getByLabel("Anthropic API key").fill("sk-ant-e2e-test");
  await page.getByRole("button", { name: "Save key" }).click();
  // (History moves from the key form to the chat: open its list again.)
  if ((await page.locator("#history-toggle").getAttribute("aria-expanded")) !== "true") await page.locator("#history-toggle").click();
  const input = page.getByLabel("Message to Claude");
  await input.fill("Rename the heading to Tasks");
  await input.press("Enter");
  await page.locator(".msg.assistant", { hasText: "Renamed the heading." }).waitFor({ timeout: 90000 });
  await frame.getByRole("heading", { name: "Tasks" }).waitFor({ timeout: 30000 });
  await page.locator("#history-list .history-title", { hasText: "Rename the heading to Tasks" }).waitFor({ timeout: 10000 });
  if (JSON.stringify(await titles()) !== JSON.stringify(["Rename the heading to Tasks", "Starting point"])) fail(`after the turn: ${await titles()}`);
  console.log("turn checkpointed");
  await page.screenshot({ path: `${out}/history-turn.png` });

  // Undo the turn: Restore the starting point. The heading and the new file go.
  await page.getByRole("button", { name: "Restore Starting point" }).click();
  await frame.getByRole("heading", { name: "Todos" }).waitFor({ timeout: 30000 });
  await page.locator("#history-list .history-title", { hasText: "Restored “Starting point”" }).waitFor({ timeout: 10000 });
  await page.waitForTimeout(1000); // the tree follows the watcher
  if (await page.locator('#tree [data-path="src/extra.ts"]').count()) fail("src/extra.ts still in the tree after restoring");
  console.log("restored:", JSON.stringify(await titles()));

  // The restore is undone like any change: back to the turn.
  await page.getByRole("button", { name: "Restore Rename the heading to Tasks" }).click();
  await frame.getByRole("heading", { name: "Tasks" }).waitFor({ timeout: 30000 });
  console.log("restore undone");

  // A hand edit (the editor), then Discard changes.
  await page.locator("#view-code").click();
  await page.locator('#tree [data-path="src/App.tsx"]').click();
  await page.locator("#editor .view-lines").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("\n// hand edit\n");
  await page.locator("#history-discard:not([disabled])").waitFor({ timeout: 10000 });
  await page.locator("#history-discard").click();
  await page.locator("#history-list .history-title", { hasText: "Discarded changes" }).waitFor({ timeout: 10000 });
  await page.waitForTimeout(500);
  if ((await page.locator("#editor .view-lines").innerText()).replace(/\u00a0/g, " ").includes("hand edit")) fail("hand edit not discarded");
  if (!(await page.locator("#history-discard").isDisabled())) fail("Discard still enabled");
  console.log("discarded:", JSON.stringify(await titles()));
  await page.screenshot({ path: `${out}/history-discard.png` });

  // Kept across a reload.
  const before = await titles();
  await page.reload();
  await page.locator("#history-toggle").click({ timeout: 120000 });
  if (JSON.stringify(await titles()) !== JSON.stringify(before)) fail(`after reload: ${await titles()} (was ${before})`);
  console.log("PASS");
} catch (e) {
  process.exitCode = 1;
  console.log("FAIL", (e as Error).message);
  await page.screenshot({ path: `${out}/history-fail.png` });
  console.log(await page.locator("#history").innerText().catch(() => ""));
} finally {
  console.log(logs.slice(-20).join("\n"));
  await browser.close();
}
