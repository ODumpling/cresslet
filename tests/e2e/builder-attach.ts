// Browser e2e for files attached to an AI builder message: picked, dropped and pasted files show as chips (one removed,
// one refused with its reason), and go to Claude with the message as content blocks; the sent message shows them.
// api.anthropic.com is replaced by a scripted stream (page.route), so no key or network is needed.
// Run with the server up (CRESSLET_ADMIN_TOKEN=e2e-admin npm run dev): cd tests/e2e && npm i && node builder-attach.ts [outdir]
import { chromium } from "@playwright/test";
import { studioMode } from "./studio-mode.ts";
const base = process.env.CRESSLET_URL ?? "http://localhost:8787";
const out = process.argv[2] ?? ".";
const acct = await (await fetch(base + "/v1/accounts", {
  method: "POST",
  headers: { authorization: `Bearer ${process.env.CRESSLET_ADMIN_TOKEN ?? "e2e-admin"}`, "content-type": "application/json" },
  body: JSON.stringify({ email: `e2e-${Date.now()}@example.com` }),
})).json();
const browser = await chromium.launch();
studioMode(browser);
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await page.addInitScript((t) => localStorage.setItem("cresslet.token", t), acct.token);
const logs: string[] = [];
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));

type Block = { type: string; text?: string; title?: string; source?: { type: string; media_type: string; data: string } };
const requests: { messages: { role: string; content: string | Block[] }[] }[] = [];
const cors = { "access-control-allow-origin": base, "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const reply = ev("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }) +
  ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
  ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Read your files." } }) +
  ev("content_block_stop", { index: 0 }) +
  ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }) + ev("message_stop", {});
await page.route("https://api.anthropic.com/**", async (route) => {
  const req = route.request();
  if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
  requests.push(req.postDataJSON());
  return route.fulfill({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body: reply });
});

const fail = (m: string): never => { throw new Error(m); };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
try {
  await page.goto(base + "/");
  await page.getByRole("button", { name: /react/ }).click();
  await page.waitForURL(/\/p\//);
  await page.getByLabel("Anthropic API key").fill("sk-ant-e2e-test");
  await page.getByRole("button", { name: "Save key" }).click();
  const input = page.getByLabel("Message to Claude");
  await input.waitFor();

  // Picked: a spec, a CSV and a binary file (refused, saying why).
  await page.locator("#builder-file").setInputFiles([
    { name: "spec.md", mimeType: "text/markdown", buffer: Buffer.from("# Spec\nA todo list with due dates.") },
    { name: "data.csv", mimeType: "text/csv", buffer: Buffer.from("title,due\nMilk,2026-12-06\n") },
    { name: "report.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0]) },
  ]);
  const chips = page.locator("#builder-files .file-chip");
  await chips.nth(1).waitFor();
  if (!/report\.docx isn't an image, a PDF or a text file/.test(await page.locator("#builder-file-error").innerText())) fail("refused file not explained");
  // Dropped onto the composer: an image.
  const drop = await page.evaluateHandle((b64) => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], "mock.png", { type: "image/png" }));
    return dt;
  }, png.toString("base64"));
  await page.locator(".composer").dispatchEvent("dragover", { dataTransfer: drop });
  await page.locator(".composer").dispatchEvent("drop", { dataTransfer: drop });
  await chips.nth(2).waitFor();
  if (await page.locator("#builder-file-error").isVisible()) fail("error not cleared by a good file");
  // One removed again.
  await page.getByRole("button", { name: "Remove data.csv" }).click();
  if ((await chips.allInnerTexts()).join("|") !== "spec.md|mock.png") fail(`chips: ${await chips.allInnerTexts()}`);
  await input.fill("Build what the spec says, looking like the mock");
  await page.screenshot({ path: `${out}/builder-attach.png` });
  await input.press("Enter");
  await page.locator(".msg.assistant", { hasText: "Read your files." }).waitFor({ timeout: 30000 });
  if (await chips.count()) fail("chips not cleared after sending");
  if ((await page.locator(".turn .msg-files .file-chip").allInnerTexts()).join("|") !== "spec.md|mock.png") fail("sent message doesn't show its files");
  await page.screenshot({ path: `${out}/builder-attach-sent.png` });

  const sent = requests[0]?.messages[0]?.content ?? fail("no request");
  const content = typeof sent === "string" ? fail("plain text sent") : sent;
  const [doc, img, note, text] = content;
  if (doc.type !== "document" || doc.title !== "spec.md" || doc.source?.type !== "text" || !doc.source.data.includes("due dates")) fail(`doc: ${JSON.stringify(doc)}`);
  if (img.type !== "image" || img.source?.media_type !== "image/png" || img.source.data !== png.toString("base64")) fail(`image: ${JSON.stringify(img)}`);
  if (!/spec\.md, mock\.png/.test(note.text ?? "")) fail(`note: ${JSON.stringify(note)}`);
  if (text.text !== "Build what the spec says, looking like the mock") fail(`text: ${JSON.stringify(text)}`);
  if (logs.length) fail(logs.join("\n"));
  console.log("ok: attachments sent as", content.map((b) => b.type).join(", "));
} finally {
  await browser.close();
}
