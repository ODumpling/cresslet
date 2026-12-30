// Browser e2e: the svelte and vue templates in the studio, side by side: New project → in-browser npm install → preview (the
// component compiled by the project's own package) → todos through /api → an edited component updates → Deploy → the live app.
// Run: start the server (CRESSLET_ADMIN_TOKEN=e2e-admin npm run dev), then:
//   cd tests/e2e && npm i && npx playwright install chromium && node templates.ts [screenshot dir]
import { chromium, type FrameLocator, type Page } from "@playwright/test";
import { studioMode } from "./studio-mode.ts";
import { newProject } from "./new-project.ts";
const base = process.env.CRESSLET_URL ?? "http://localhost:8787";
const shots = process.argv[2] ?? ".";
const browser = await chromium.launch();
studioMode(browser);

async function todos(f: Page | FrameLocator, text: string) {
  await f.getByPlaceholder("Add a todo").fill(text);
  await f.getByRole("button", { name: "Add" }).click();
  const box = f.getByRole("checkbox", { name: text });
  await box.waitFor({ timeout: 15000 });
  await box.check();
  await f.locator("li.done").waitFor({ timeout: 15000 });
}

async function run(template: string, file: string) {
  const acct = await (await fetch(base + "/v1/accounts", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.CRESSLET_ADMIN_TOKEN ?? "e2e-admin"}`, "content-type": "application/json" },
    body: JSON.stringify({ email: `e2e-${template}-${Date.now()}@example.com` }),
  })).json();
  const page = await browser.newPage();
  const logs: string[] = [];
  page.on("console", (m) => logs.push(`[${m.type()}] ${m.text()}`));
  page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
  await page.addInitScript((t) => localStorage.setItem("cresslet.token", t), acct.token);
  try {
    await page.goto(base + "/");
    await newProject(page, template);
    await page.waitForURL(/\/p\//);
    const frame = page.frameLocator("#preview");
    await frame.getByRole("heading", { name: "Todos" }).waitFor({ timeout: 120000 });
    await todos(frame, `from ${template}`);
    await page.screenshot({ path: `${shots}/${template}-preview.png` });
    console.log(`${template}: preview, todos through /api`);

    // An edit to the component, saved in the editor, shows in the preview.
    await page.getByRole("button", { name: /Code/ }).first().click();
    await page.locator(`#tree button[data-path="${file}"]`).click();
    await page.locator("#editor .view-lines").click();
    const source: { files: { path: string; data: string }[] } = await (await fetch(`${base}/v1/templates/${template}`)).json();
    const code = source.files.find((f) => f.path === file)!.data;
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.insertText(code.replace("<h1>Todos</h1>", "<h1>Edited todos</h1>"));
    await page.getByRole("button", { name: /Preview/ }).first().click();
    await frame.getByRole("heading", { name: "Edited todos" }).waitFor({ timeout: 30000 });
    await frame.getByText(`from ${template}`).waitFor({ timeout: 15000 });
    console.log(`${template}: edit shown`);

    await page.locator("#deploy-btn").click();
    await page.locator("#deploy-name-status", { hasText: "is available" }).waitFor({ timeout: 15000 });
    await page.locator("#deploy-confirm").click();
    await page.locator("#deploy-link").waitFor({ state: "visible", timeout: 120000 });
    const url = (await page.locator("#deploy-link").getAttribute("href"))!; // visible: it has one
    const live = await browser.newPage();
    live.on("pageerror", (e) => logs.push(`[deployed pageerror] ${e.message}`));
    await live.goto(url);
    await live.getByRole("heading", { name: "Edited todos" }).waitFor({ timeout: 30000 });
    await todos(live, "from the live app");
    await live.reload();
    await live.locator("li.done").waitFor({ timeout: 15000 });
    await live.screenshot({ path: `${shots}/${template}-live.png` });
    console.log(`${template}: deployed ${url}`);
  } catch (e) {
    process.exitCode = 1;
    console.log(`FAIL ${template}: ${(e as Error).message}\n${logs.slice(-25).join("\n")}`);
    await page.screenshot({ path: `${shots}/${template}-fail.png` }).catch(() => {});
  }
}
await Promise.all([run("svelte", "src/App.svelte"), run("vue", "src/App.vue")]);
await browser.close();
