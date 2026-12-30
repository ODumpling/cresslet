// Browser e2e: the home page. The launcher (what each framework is, a name, Create; Astro's command), your apps (a project
// and its deployed app on one row; search, sort, filters, a row's menu), and the invitations bell with a dozen waiting.
// Run with the server up (CRESSLET_ADMIN_TOKEN=e2e-admin npm run dev): cd tests/e2e && node home.ts [screenshot dir]
import { chromium, type Page } from "@playwright/test";
const base = process.env.CRESSLET_URL ?? "http://localhost:8787";
const admin = process.env.CRESSLET_ADMIN_TOKEN ?? "e2e-admin";
const shots = process.argv[2];
const assert = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };
const same = (a: unknown, b: unknown, msg: string) => assert(JSON.stringify(a) === JSON.stringify(b), `${msg}: ${JSON.stringify(a)}, not ${JSON.stringify(b)}`);
const call = async (path: string, token: string, body?: object) => {
  const r = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r.json();
};
const run = Date.now().toString(36);
const [me, jo, sam] = await Promise.all(["me", "jo", "sam"].map((n) => call("/v1/accounts", admin, { email: `${n}-${run}@example.com` })));
const deploy = (token: string, app: string, dep?: string) => call("/v1/deploys", token, {
  app, files: [{ path: "index.html", data: app }], ...(dep ? { sources: [{ path: "package.json", data: JSON.stringify({ dependencies: { [dep]: "*" } }) }] } : {}),
});
const mine = [`zeta-${run}`, `alpha-${run}`] as const;
await deploy(me.token, mine[0], "vue");
await deploy(me.token, mine[1], "astro");
const invited = Array.from({ length: 12 }, (_, i) => `inv${String(i).padStart(2, "0")}-${run}`);
for (const [i, app] of invited.entries()) {
  const by = i % 2 ? sam : jo;
  await deploy(by.token, app, i ? undefined : "svelte");
  await call(`/v1/apps/${app}/collaborators`, by.token, { email: me.account.email, role: i % 2 ? "viewer" : "admin" });
}

const browser = await chromium.launch();
const errors: string[] = [];
const open = async (viewport: { width: number; height: number }, colorScheme: "dark" | "light" = "dark") => {
  const page = await browser.newPage({ viewport, colorScheme });
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", (d) => d.accept());
  await page.addInitScript((t) => localStorage.setItem("cresslet.token", t), me.token);
  await page.goto(base + "/");
  await page.locator("#launcher form").waitFor();
  await page.locator(".bell-count").waitFor();
  return page;
};
const names = (page: Page) => page.locator("#apps .app-row").evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.name));
const focusedId = (page: Page) => page.evaluate(() => document.activeElement?.id);
const width = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth);
try {
  const page = await open({ width: 1440, height: 900 });
  const inbox = page.locator("#inbox"), bell = page.locator("#bell");

  // The launcher describes each framework.
  for (const [id, title, starts] of [["react", "React", "a todo app"], ["svelte", "Svelte", "a todo app"], ["vue", "Vue", "a todo app"], ["vanilla", "Vanilla", "a visit counter"], ["tanstack-start", "TanStack Start", "private todos"]] as const) {
    await page.locator(`#launcher input[value="${id}"]`).check();
    await page.locator("#launch-about").getByRole("heading", { name: title, exact: true }).waitFor();
    assert((await page.locator("#launch-about").innerText()).includes(starts), `${id}: what it starts as`);
    assert(await page.locator("#launcher .kind-diagram").count() === 1 && await page.locator("#new-create").isVisible(), `${id}: diagram and Create`);
  }
  await page.locator("#new-name").fill("My Site!");
  await page.getByRole("radio", { name: "Astro" }).check();
  await page.locator("#launcher").getByText("npx cresslet new my-site --template astro").waitFor();
  assert(!(await page.locator("#new-create").count()), "Astro has no Create in the studio");
  console.log("launcher ok");

  // The bell: a dozen invitations don't move the page; answering keeps it open.
  assert(await page.locator(".bell-count").innerText() === "12", "12 on the bell");
  const before = (await page.locator("#launcher").boundingBox())!.y;
  await bell.click();
  await inbox.getByRole("heading", { name: "Invitations" }).waitFor();
  assert((await inbox.boundingBox())!.height < 460, "the list of invitations scrolls instead of growing");
  same((await page.locator("#launcher").boundingBox())!.y, before, "the bell's list moved the page");
  assert(await focusedId(page) === "invites-title", "focus in the list");
  if (shots) await page.screenshot({ path: `${shots}/home-bell.png` });
  await page.getByRole("button", { name: `Accept invite to ${invited[0]}` }).click();
  await page.locator(".bell-count", { hasText: "11" }).waitFor();
  await page.locator(`.app-row[data-name="${invited[0]}"]`).waitFor();
  assert(await inbox.isVisible() && await focusedId(page) === "invites-title", "the list stays open, with focus");
  await page.getByRole("button", { name: `Decline invite to ${invited[1]}` }).click();
  await page.locator(".bell-count", { hasText: "10" }).waitFor();
  await page.keyboard.press("Escape");
  assert(await inbox.isHidden() && await focusedId(page) === "bell", "Escape closes it, back to the bell");
  await page.goto(base + "/artifacts");
  await page.getByRole("button", { name: "Invitations, 10 waiting" }).waitFor();
  assert((await bell.boundingBox())!.y + (await bell.boundingBox())!.height <= (await page.locator("#page-new").boundingBox())!.y, "the bell overlaps a page's own button");
  await page.goto(base + "/");
  console.log("bell ok");

  // A project of my own, named; back home it's a row of its own.
  await page.locator('#launcher input[value="vanilla"]').check();
  await page.locator("#new-name").fill("Counter thing");
  await page.locator("#new-name").press("Enter");
  await page.waitForURL(/\/p\//);
  await page.goto(base + "/");
  await page.locator('.app-row[data-name="Counter thing"]').waitFor();
  await page.locator(`.app-row[data-name="${invited[0]}"]`).waitFor();

  // Sort and search.
  const sort = page.locator("#apps-sort"), search = page.getByRole("searchbox", { name: "Search your apps" });
  same(await names(page), [mine[1], "Counter thing", invited[0], mine[0]], "alphabetical to start with");
  await sort.selectOption("newest");
  same((await names(page))[0], "Counter thing", "newest first");
  await sort.selectOption("framework");
  same(await names(page), [mine[1], invited[0], "Counter thing", mine[0]], "by framework: Astro, Svelte, Vanilla, Vue");
  await sort.selectOption("live");
  same((await names(page)).at(-1), "Counter thing", "live first");
  await search.fill("svelte");
  same(await names(page), [invited[0]], "search by framework");
  await search.fill(`jo-${run}`);
  same(await names(page), [invited[0]], "search by person");
  await search.fill("nothing like this");
  await page.getByText("No apps match").waitFor();
  await page.getByRole("button", { name: "Show all apps" }).click();
  same([(await names(page)).length, await focusedId(page)], [4, "apps-search"], "everything back, focus in the search");
  await page.getByRole("button", { name: /^Shared with me/ }).click();
  same(await names(page), [invited[0]], "shared with me");
  await page.getByRole("button", { name: /^In this browser/ }).click();
  same(await names(page), ["Counter thing"], "in this browser");
  await page.getByRole("button", { name: /^All/ }).click();
  if (shots) await page.screenshot({ path: `${shots}/home-apps.png`, fullPage: true });
  console.log("search, sort, filters ok");

  // A row's menu: delete the project.
  await page.getByRole("button", { name: "More actions for Counter thing" }).click();
  if (shots) await page.screenshot({ path: `${shots}/home-menu.png` });
  await page.getByRole("button", { name: "Delete local project Counter thing" }).click();
  await page.locator('.app-row[data-name="Counter thing"]').waitFor({ state: "detached" });
  await page.waitForFunction(() => document.activeElement?.id === "apps-title");
  console.log("row menu ok");

  // Every size, both themes: no sideways scroll, with the bell's list open too.
  for (const [w, scheme] of [[1024, "light"], [768, "dark"], [390, "light"], [320, "dark"]] as const) {
    const p = await open({ width: w, height: 800 }, scheme);
    assert(await width(p) <= w, `home is ${await width(p)}px wide at ${w}px`);
    if (shots) await p.screenshot({ path: `${shots}/home-${w}.png`, fullPage: true });
    await p.locator("#bell").click();
    const box = (await p.locator("#inbox").boundingBox())!;
    assert(box.x >= 0 && box.x + box.width <= w && await width(p) <= w, `the bell's list doesn't fit at ${w}px`);
    if (shots) await p.screenshot({ path: `${shots}/home-bell-${w}.png` });
    await p.close();
  }
  same(errors, [], "page errors");
  console.log("reflow ok\nPASS");
} catch (e) {
  process.exitCode = 1;
  console.log("FAIL", (e as Error).message, errors);
} finally {
  await browser.close();
}
