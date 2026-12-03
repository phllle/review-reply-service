import { test, expect } from "@playwright/test";
import { QA_WIDGET_TOKEN } from "./seed.js";

// The widget runs on OTHER people's websites, so its failure contract
// matters as much as its success path: with Google unreachable the
// payload request 404s, and the widget must no-op silently — empty
// container, zero page errors — rather than breaking the host page.
test("widget script loads (200) and no-ops gracefully when its payload is unavailable", async ({ page }) => {
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  await page.goto("/");

  const scriptResponse = page.waitForResponse((r) => r.url().includes(`/widget/${QA_WIDGET_TOKEN}.js`));
  await page.evaluate((token) => {
    const div = document.createElement("div");
    div.setAttribute("data-replyr-widget", "");
    div.id = "qa-widget-host";
    document.body.appendChild(div);
    const script = document.createElement("script");
    script.src = `/widget/${token}.js`;
    script.async = true;
    document.body.appendChild(script);
  }, QA_WIDGET_TOKEN);

  expect((await scriptResponse).status()).toBe(200);

  // Give the payload fetch time to fail and the widget to settle.
  await page.waitForTimeout(2000);
  const containerHtml = await page.evaluate(
    () => document.getElementById("qa-widget-host")?.innerHTML ?? "missing"
  );
  expect(containerHtml).toBe("");
  expect(pageErrors).toEqual([]);
});
