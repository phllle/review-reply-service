import { test, expect } from "@playwright/test";
import { adminContext } from "./auth.js";

// The seeded business has no Google token, so its coverage row carries a
// fetch error — exactly the situation that used to dump raw Google JSON
// into the admin page (fixed in PR #113 via coverageErrorLabel). Google
// is unreachable/invalid in this environment by design; the assertions
// pin the contract that matters: the business renders, and IF an error
// shows, it is the human label — never the raw API payload.
test("admin coverage renders the seeded business with no raw Google error JSON", async ({ browser }) => {
  test.setTimeout(60_000);
  const context = await adminContext(browser);
  const page = await context.newPage();
  await page.goto("/admin/coverage");
  await expect(page.locator("body")).toContainText("QA Nail Bar");

  const errorCells = page.locator(".cell-err");
  const count = await errorCells.count();
  for (let i = 0; i < count; i++) {
    const text = await errorCells.nth(i).innerText();
    expect(text).not.toContain('"error":');
    expect(text).not.toContain("Google API error");
    expect(text).not.toContain("{");
  }
  await context.close();
});
