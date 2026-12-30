// Starts a project from a template, from the page `/` shows: the home page's launcher (logged in, or with projects in this
// browser) or the landing page's cards. The studio opens on it.
import type { Page } from "@playwright/test";

export async function newProject(page: Page, template: string) {
  const option = page.locator(`#launcher input[name="template"][value="${template}"]`), card = page.locator(`#landing-templates [data-template="${template}"]`);
  await option.or(card).waitFor({ state: "attached" });
  if (await card.count()) return card.click();
  await option.check();
  await page.getByRole("button", { name: "Create project" }).click();
}
