import { test, expect } from "@playwright/test";

test("homepage loads with a visible heading and no page errors", async ({ page }) => {
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  await page.goto("/");
  await expect(page.locator("h1").first()).toBeVisible();
  expect(pageErrors).toEqual([]);
});
