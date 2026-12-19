import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Resend testing mode only delivers to the account owner; a missing
// ALERT_FROM_EMAIL must never silently fall back to the testing sender
// (Castle's campaign emails were rejected for weeks behind 0-email reports).
test("no source file defaults the from-address to the Resend testing sender", () => {
  const srcDir = new URL("../src/", import.meta.url).pathname;
  for (const name of readdirSync(srcDir)) {
    if (!name.endsWith(".js")) continue;
    const body = readFileSync(join(srcDir, name), "utf8");
    assert.doesNotMatch(body, /onboarding@resend\.dev/, `${name} still references the testing sender`);
  }
});

test("mailer modules default to hello@replyr.pro", () => {
  const srcDir = new URL("../src/", import.meta.url).pathname;
  for (const name of [
    "alert.js",
    "campaignEmail.js",
    "campaignReport.js",
    "billingLink.js",
    "lifecycleEmails.js",
    "onboardingEmails.js",
    "replyPreviewEmail.js",
    "signupNotify.js",
    "weeklyDigest.js"
  ]) {
    const body = readFileSync(join(srcDir, name), "utf8");
    assert.match(body, /Replyr <hello@replyr\.pro>/, `${name} missing hello@replyr.pro default`);
  }
});
