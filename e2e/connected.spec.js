import { test, expect } from "@playwright/test";
import { businessContext } from "./auth.js";
import { QA_ACCOUNT_ID, QA_WIDGET_TOKEN } from "./seed.js";

test("settings page shows the Website widget card with the account's embed snippet", async ({ browser }) => {
  const context = await businessContext(browser, QA_ACCOUNT_ID);
  const page = await context.newPage();
  await page.goto(`/connected?accountId=${QA_ACCOUNT_ID}`);
  await expect(page.locator(".website-widget-section")).toBeVisible();
  await expect(page.locator(".website-widget-section")).toContainText("Website widget");
  await expect(page.locator('textarea[aria-label="Widget embed code"]')).toHaveValue(
    new RegExp(QA_WIDGET_TOKEN)
  );
  await context.close();
});
