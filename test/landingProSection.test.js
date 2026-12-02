import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verticalPageHtml } from "../src/views/verticalPages.js";

const VERTICAL_FLAVOR = {
  dentists: "keep the schedule full",
  restaurants: "fill tables",
  salons: "fill chairs"
};

for (const [key, flavor] of Object.entries(VERTICAL_FLAVOR)) {
  test(`vertical page /for/${key}: renders a Replyr Pro section`, () => {
    const html = verticalPageHtml(key);
    assert.ok(html.includes('<section class="pro"'), "Pro section present");
    assert.ok(html.includes("Take it further with <em>Replyr Pro</em>"));
    assert.ok(html.includes("Replyr Pro from <strong>$39/mo</strong>"), "Pro pricing shown");
    // The four Pro features the second-wave ads sell:
    assert.ok(html.includes("Campaigns, handled"));
    assert.ok(html.includes("Birthday, event, and one-off messages by SMS and email"));
    assert.ok(html.includes("Text your customers"));
    assert.ok(html.includes("Review requests by SMS"));
    assert.ok(html.includes("QR review cards"));
    assert.ok(html.includes("customers scan the code"));
    // Light vertical flavor, and the base offer stays the hero story:
    assert.ok(html.includes(flavor), `vertical flavor: ${flavor}`);
    assert.ok(html.includes("Free 30-day trial"), "base trial still in the subhead");
    assert.ok(html.includes("Free for 30 days, then $19/mo"), "base pricing still in the strip");
    // Pro section sits before the pricing strip, not in place of it:
    assert.ok(html.indexOf('<section class="pro"') < html.indexOf('<section class="pricing-strip">'));
  });
}

test("homepage: Pro section covers QR review cards alongside campaigns and review requests", () => {
  const html = readFileSync(new URL("../src/views/signup.html", import.meta.url), "utf8");
  assert.ok(html.includes('<section class="pro-section">'), "Pro section present");
  assert.ok(html.includes("Birthday messages"));
  assert.ok(html.includes("Event campaigns"));
  assert.ok(html.includes("One-off promos"));
  assert.ok(html.includes("Review requests"));
  assert.ok(html.includes("QR review cards"), "QR cards named in the Pro benefits");
  assert.ok(html.includes("customers scan the code and land on your Google review page"));
  assert.ok(html.includes("$39/month"), "Pro pricing shown");
  assert.ok(html.includes("$19/month"), "base pricing shown");
});
