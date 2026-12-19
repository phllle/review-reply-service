import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PRO_SMS_TIERS,
  INCLUDED_SMS_CREDITS,
  OVERAGE_CENTS_PER_CREDIT,
  normalizeProTier,
  getIncludedSmsForTier,
  getCurrentMonthKey
} from "../src/proPlan.js";

test("normalizeProTier: passthrough valid tiers", () => {
  assert.equal(normalizeProTier("starter"), "starter");
  assert.equal(normalizeProTier("growth"), "growth");
  assert.equal(normalizeProTier("scale"), "scale");
});

test("normalizeProTier: case-insensitive and trims", () => {
  assert.equal(normalizeProTier(" GROWTH "), "growth");
  assert.equal(normalizeProTier("Scale"), "scale");
});

test("normalizeProTier: unknown -> starter (safe default)", () => {
  assert.equal(normalizeProTier("enterprise"), "starter");
  assert.equal(normalizeProTier(""), "starter");
  assert.equal(normalizeProTier(null), "starter");
  assert.equal(normalizeProTier(undefined), "starter");
});

test("getIncludedSmsForTier: tier allowances count credits", () => {
  assert.equal(getIncludedSmsForTier("starter"), 500);
  assert.equal(getIncludedSmsForTier("growth"), 1500);
  assert.equal(getIncludedSmsForTier("scale"), 10000);
  assert.equal(getIncludedSmsForTier("bogus"), 500);
  assert.equal(getIncludedSmsForTier(undefined), 500);
});

test("approved pricing: three tiers kept, 3c/credit overage past included", () => {
  assert.equal(INCLUDED_SMS_CREDITS, 500);
  assert.equal(OVERAGE_CENTS_PER_CREDIT, 3);
  assert.equal(PRO_SMS_TIERS.starter.includedSms, 500);
  assert.equal(PRO_SMS_TIERS.growth.includedSms, 1500);
  assert.equal(PRO_SMS_TIERS.scale.includedSms, 10000);
});

test("getCurrentMonthKey: zero-pads month and uses UTC", () => {
  // Use UTC explicitly so this test is timezone-stable.
  const jan = new Date(Date.UTC(2026, 0, 15));
  assert.equal(getCurrentMonthKey(jan), "2026-01");
  const dec = new Date(Date.UTC(2026, 11, 31, 23, 59));
  assert.equal(getCurrentMonthKey(dec), "2026-12");
});

test("getCurrentMonthKey: late-PT crossing into next UTC month rolls month forward", () => {
  // 2026-01-31 23:30 PT == 2026-02-01 07:30 UTC. Function uses UTC -> "2026-02".
  // This test pins the contract: SMS quotas reset at UTC midnight, not Pacific.
  const ptLateMonth = new Date("2026-02-01T07:30:00Z");
  assert.equal(getCurrentMonthKey(ptLateMonth), "2026-02");
});

test("overageCreditsForSend: partitions at each tier's included allowance", async () => {
  const { overageCreditsForSend } = await import("../src/proPlan.js");
  // Starter: send crossing 500 — 2 of 3 credits are overage.
  assert.equal(overageCreditsForSend(502, 3, 500), 2);
  // Growth: fully inside 1,500 — no overage.
  assert.equal(overageCreditsForSend(1400, 2, 1500), 0);
  // Growth: crossing 1,500 — 1 of 2 credits is overage.
  assert.equal(overageCreditsForSend(1501, 2, 1500), 1);
  // Growth: fully past 1,500 — all credits overage.
  assert.equal(overageCreditsForSend(1600, 2, 1500), 2);
  // Scale (Castle-like): 1,971 used, next send well inside 10,000.
  assert.equal(overageCreditsForSend(1973, 2, 10000), 0);
});
