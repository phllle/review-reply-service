import { test, expect } from "@playwright/test";
import { businessContext } from "./auth.js";
import { QA_ACCOUNT_ID } from "./seed.js";

// THE regression test for the PR #113 bug: the Print button used an
// inline onclick, which the site's CSP silently blocks — it rendered,
// unit tests passed, and clicking did nothing. Only a real browser can
// catch that class of failure.
test("review card renders branded cards and Print actually invokes window.print", async ({ browser }) => {
  const context = await businessContext(browser, QA_ACCOUNT_ID);
  const page = await context.newPage();
  // Stub window.print before any page script runs and count invocations.
  await page.addInitScript(() => {
    window.__printCalls = 0;
    window.print = () => {
      window.__printCalls += 1;
    };
  });
  await page.goto(`/review-card?accountId=${QA_ACCOUNT_ID}`);

  const card = page.locator(".rc-card").first();
  await expect(card).toContainText("QA Nail Bar");
  await expect(card).toContainText("Enjoyed your visit?");
  await expect(card).toContainText("Powered by Replyr");

  const button = page.locator("#rcPrintBtn");
  await expect(button).toBeVisible();
  // The root cause, asserted directly: no inline handler attribute.
  expect(await button.evaluate((el) => el.getAttribute("onclick"))).toBeNull();

  await button.click();
  expect(await page.evaluate(() => window.__printCalls)).toBe(1);
  await context.close();
});
