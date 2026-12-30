// Browser e2e for restricted names (/admin-names): restricting names, exact or containing a text, and removing one.
// Run the server with an admin token:
//   CRESSLET_ADMIN_TOKEN=e2e-admin npm run dev
// then: cd tests/e2e && npm i && node admin-names.ts [outdir]
import { chromium } from "@playwright/test";
const base = process.env.CRESSLET_URL ?? "http://localhost:8787";
const admin = process.env.CRESSLET_ADMIN_TOKEN ?? "e2e-admin";
const out = process.argv[2] ?? ".";
const fail = (m: string): never => { throw new Error(m); };

const call = async (path: string, token: string, body?: object, method = body ? "POST" : "GET") => {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  return r.json();
};
const stamp = Date.now().toString(36);
const bossEmail = `boss-${stamp}@example.com`;
const boss = await call("/v1/accounts", admin, { email: bossEmail });
const plain = await call("/v1/accounts", admin, { email: `dev-${stamp}@example.com` });
await call("/v1/admin/accounts/role", admin, { email: bossEmail, role: "SiteAdmin" }, "PUT");
const site = `kept-${stamp}`, exact = `mine-${stamp}`, word = `darn${stamp}`;
await call("/v1/deploys", plain.token, { app: site, files: [{ path: "index.html", data: "<h1>hi</h1>" }] });

const browser = await chromium.launch({ channel: process.env.E2E_CHANNEL });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const logs: string[] = [];
const open = async (token: string) => {
  const page = await ctx.newPage();
  page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
  await page.addInitScript((t) => localStorage.setItem("cresslet.token", t), token);
  return page;
};
try {
  const page = await open(boss.token);
  await page.goto(base + "/");
  await page.getByRole("link", { name: "Restricted names" }).click();
  await page.waitForURL(/\/admin-names$/);
  await page.getByRole("heading", { name: "Restricted names", level: 1 }).waitFor();
  const table = page.getByRole("region", { name: "Restricted names table" });
  const row = (n: string) => table.locator("tbody tr").filter({ has: page.getByRole("cell", { name: n, exact: true }) });
  const names = page.getByLabel("Names", { exact: true });

  // A name that can't be one: refused, what was typed kept.
  await names.fill("bad--name");
  await page.getByRole("button", { name: "Restrict", exact: true }).click();
  await page.getByText(/Could not restrict: "bad--name" can't be in a name/).waitFor();
  if (await names.inputValue() !== "bad--name") fail("the form lost what was typed");

  await names.fill(`${exact}, ${site}`);
  await page.getByRole("button", { name: "Restrict", exact: true }).click();
  await row(exact).getByText("This exact name").waitFor();
  await row(site).getByRole("link", { name: site }).waitFor(); // a site has it already
  if (await names.inputValue()) fail("the form wasn't cleared");
  await names.fill(word);
  await page.getByLabel("Restrict", { exact: true }).selectOption("contains");
  await page.getByRole("button", { name: "Restrict", exact: true }).click();
  await row(word).getByText("Any name containing it").waitFor();
  await page.screenshot({ path: `${out}/admin-names.png`, fullPage: true });
  for (const n of [exact, `my-${word}s`]) {
    if ((await call(`/v1/names/${n}`, plain.token)).reason !== "reserved") fail(`${n} isn't refused`);
  }

  await page.getByRole("button", { name: `Stop restricting ${exact}` }).click();
  await row(exact).waitFor({ state: "detached" });
  if (!(await call(`/v1/names/${exact}`, plain.token)).available) fail(`${exact} is still refused`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${out}/admin-names-phone.png`, fullPage: true });
  await page.close();

  // Not a site admin: no link, and the page says so.
  const p2 = await open(plain.token);
  await p2.goto(base + "/admin-names");
  await p2.getByText("Only site admins can see this page.").waitFor();
  if (await p2.getByRole("link", { name: "Restricted names" }).count()) fail("nav link shown to a plain account");
  if (logs.length) fail(logs.join("\n"));
  console.log("ok");
} catch (e) {
  console.error(logs.join("\n"));
  throw e;
} finally {
  await browser.close();
  for (const n of [exact, site, word]) await call(`/v1/admin/names/${n}`, admin, undefined, "DELETE").catch(() => {});
}
