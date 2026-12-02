import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  getMetaPixelId,
  isMetaPixelEnabled,
  metaPixelHeadHtml
} from "../src/metaPixel.js";

const ENV = { META_PIXEL_ID: "123456789012345" };

test("getMetaPixelId: valid numeric ID passes, whitespace trimmed", () => {
  assert.equal(getMetaPixelId(ENV), "123456789012345");
  assert.equal(getMetaPixelId({ META_PIXEL_ID: "  123456789012345  " }), "123456789012345");
});

test("getMetaPixelId: unset, empty, or malformed -> null", () => {
  assert.equal(getMetaPixelId({}), null);
  assert.equal(getMetaPixelId({ META_PIXEL_ID: "" }), null);
  assert.equal(getMetaPixelId({ META_PIXEL_ID: "   " }), null);
  assert.equal(getMetaPixelId({ META_PIXEL_ID: "G-TEST1234" }), null);
  assert.equal(getMetaPixelId({ META_PIXEL_ID: "1234" }), null);
  // An env var must never be able to break out of the script context.
  assert.equal(getMetaPixelId({ META_PIXEL_ID: "12345';alert(1)//" }), null);
});

test("isMetaPixelEnabled: mirrors getMetaPixelId", () => {
  assert.equal(isMetaPixelEnabled(ENV), true);
  assert.equal(isMetaPixelEnabled({}), false);
  assert.equal(isMetaPixelEnabled({ META_PIXEL_ID: "not-a-pixel" }), false);
});

test("metaPixelHeadHtml: nothing renders when the pixel is not configured", () => {
  assert.equal(metaPixelHeadHtml({}), "");
  assert.equal(metaPixelHeadHtml({ META_PIXEL_ID: "" }), "");
  assert.equal(metaPixelHeadHtml({ META_PIXEL_ID: "bogus" }), "");
});

test("metaPixelHeadHtml: base code loads paused — consent revoked before init", () => {
  const html = metaPixelHeadHtml(ENV);
  assert.ok(html.includes("window.REPLYR_META_PIXEL_ID = '123456789012345'"));
  assert.ok(html.includes("https://connect.facebook.net/en_US/fbevents.js"));
  assert.ok(html.includes("fbq('init', '123456789012345')"));
  const revokeAt = html.indexOf("fbq('consent', 'revoke')");
  const initAt = html.indexOf("fbq('init'");
  assert.ok(revokeAt !== -1, "consent revoke call present");
  assert.ok(revokeAt < initAt, "revoke must run before init so no fire precedes consent");
});

test("metaPixelHeadHtml: no event fires from the head snippet itself", () => {
  const html = metaPixelHeadHtml(ENV);
  // PageView is fired by public/analytics.js after the consent grant, and
  // the stock <noscript> image pixel is omitted — it would fire with no
  // consent at all.
  assert.ok(!html.includes("fbq('track'"));
  assert.ok(!html.includes("<noscript"));
  assert.ok(!html.includes("facebook.com/tr"));
});

test("metaPixelHeadHtml: shared client script loads only when GA does not provide it", () => {
  // GA off: the Meta snippet must load /analytics.js itself, or the
  // consent banner and the grant that un-pauses the pixel never run.
  assert.ok(metaPixelHeadHtml(ENV).includes('<script src="/analytics.js" defer></script>'));
  // GA on: googleTagHeadHtml already loads it; a second tag would
  // double-fire the banner and click handlers.
  const both = metaPixelHeadHtml({ ...ENV, GA_MEASUREMENT_ID: "G-TEST1234" });
  assert.ok(!both.includes("/analytics.js"));
});

// The client side (public/analytics.js) is a plain browser script with no
// module surface, and this repo has no DOM test harness — so consent
// gating and event wiring are asserted on the shipped source, the same
// strings the browser runs.
const clientSource = fs.readFileSync(new URL("../public/analytics.js", import.meta.url), "utf8");
const indexSource = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");

test("consent gating: the banner choice grants/revokes the pixel in applyConsent", () => {
  assert.ok(clientSource.includes("applyMetaConsent(granted)"));
  assert.ok(clientSource.includes('window.fbq("consent", granted ? "grant" : "revoke")'));
  // Guarded on the pixel being configured, so GA-only deploys are untouched.
  assert.ok(clientSource.includes('if (!META_PIXEL_ID || typeof window.fbq !== "function") return;'));
});

test("events: PageView fires only on the grant path, once", () => {
  assert.ok(clientSource.includes('window.fbq("track", "PageView")'));
  assert.ok(clientSource.includes("if (!granted) return;"));
  assert.ok(clientSource.includes("metaPageViewSent"));
});

test("events: StartTrial is consumed from the post-connect page's flag", () => {
  assert.ok(clientSource.includes("window.REPLYR_META_START_TRIAL"));
  assert.ok(clientSource.includes('window.fbq("track", "StartTrial", params, { eventID: trial.eventID })'));
  assert.ok(clientSource.includes("metaTrialStartSent"));
});

test("trial wiring: /welcome flags StartTrial at parity with the GA backup event", () => {
  assert.ok(
    indexSource.includes(
      'window.REPLYR_META_START_TRIAL = { value: 19, currency: "USD", eventID: ${JSON.stringify(accountId)} };'
    )
  );
  // The GA client-side backup event stays exactly as it was.
  assert.ok(
    indexSource.includes(
      'window.gtag("event", "trial_start", { event_id: ${JSON.stringify(accountId)}, value: 19, currency: "USD" });'
    )
  );
});
