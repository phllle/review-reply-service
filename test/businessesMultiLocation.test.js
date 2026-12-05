import { test } from "node:test";
import assert from "node:assert/strict";
import {
  businessKey,
  mergeBusinessUpsert,
  selectEnabledBusinesses,
  canAutoReply,
  isTrialActive
} from "../src/businesses.js";

// Simulate the in-memory / file-store map that readBusinesses returns. Each
// upsert applies mergeBusinessUpsert and writes back at the composite key,
// mirroring src/businesses.js upsertBusiness.
function applyUpsert(map, config) {
  const merged = mergeBusinessUpsert(map, config, { now: "2026-01-01T00:00:00.000Z" });
  return { ...map, [businessKey(config.accountId, config.locationId)]: merged };
}

test("two locations under the same accountId both persist", () => {
  let map = {};
  map = applyUpsert(map, { accountId: "acct1", locationId: "locA", name: "Loc A" });
  map = applyUpsert(map, { accountId: "acct1", locationId: "locB", name: "Loc B" });
  const keys = Object.keys(map);
  assert.equal(keys.length, 2);
  assert.ok(map["acct1::locA"]);
  assert.ok(map["acct1::locB"]);
  assert.equal(map["acct1::locA"].name, "Loc A");
  assert.equal(map["acct1::locB"].name, "Loc B");
});

test("upserting location A does not clobber location B", () => {
  let map = {};
  map = applyUpsert(map, { accountId: "acct1", locationId: "locA", name: "A", contact: "call A" });
  map = applyUpsert(map, { accountId: "acct1", locationId: "locB", name: "B", contact: "call B" });
  // Update A only.
  map = applyUpsert(map, { accountId: "acct1", locationId: "locA", contact: "call A updated" });
  assert.equal(map["acct1::locA"].contact, "call A updated");
  assert.equal(map["acct1::locA"].name, "A"); // preserved
  // B untouched.
  assert.equal(map["acct1::locB"].name, "B");
  assert.equal(map["acct1::locB"].contact, "call B");
});

test("getEnabledBusinesses returns both locations when independently enabled and paid", () => {
  let map = {};
  map = applyUpsert(map, {
    accountId: "acct1",
    locationId: "locA",
    autoReplyEnabled: true,
    subscribedAt: "2026-01-01T00:00:00.000Z"
  });
  map = applyUpsert(map, { accountId: "acct1", locationId: "locB", autoReplyEnabled: true });
  const enabled = selectEnabledBusinesses(map, { isGratis: () => false });
  const locs = enabled.map((b) => b.locationId).sort();
  assert.deepEqual(locs, ["locA", "locB"]);
});

test("only the enabled location is returned when the other is disabled", () => {
  let map = {};
  map = applyUpsert(map, {
    accountId: "acct1",
    locationId: "locA",
    autoReplyEnabled: true,
    subscribedAt: "2026-01-01T00:00:00.000Z"
  });
  map = applyUpsert(map, { accountId: "acct1", locationId: "locB", autoReplyEnabled: false });
  const enabled = selectEnabledBusinesses(map, { isGratis: () => false });
  assert.equal(enabled.length, 1);
  assert.equal(enabled[0].locationId, "locA");
});

test("an unpaid trial is not auto-replied even if the toggle is on", () => {
  let map = {};
  map = applyUpsert(map, {
    accountId: "acct1",
    locationId: "locA",
    autoReplyEnabled: true,
    trialEndsAt: "2026-12-01T00:00:00.000Z"
  });
  const enabled = selectEnabledBusinesses(map, {
    isGratis: () => false,
    now: new Date("2026-06-01T00:00:00.000Z")
  });
  assert.equal(enabled.length, 0);
});

test("Pro or complimentary accounts still auto-reply without a subscription timestamp", () => {
  let map = {};
  map = applyUpsert(map, { accountId: "pro", locationId: "locP", autoReplyEnabled: true, isPro: true });
  map = applyUpsert(map, { accountId: "gift", locationId: "locG", autoReplyEnabled: true });
  const enabled = selectEnabledBusinesses(map, {
    isGratis: (id) => id === "gift"
  });
  const ids = enabled.map((b) => b.accountId).sort();
  assert.deepEqual(ids, ["gift", "pro"]);
});

test("a new sibling location inherits account-level billing (Pro/subscription/customer)", () => {
  let map = {};
  // First location subscribes to Pro.
  map = applyUpsert(map, { accountId: "acct1", locationId: "locA" });
  map = applyUpsert(map, {
    accountId: "acct1",
    locationId: "locA",
    subscribedAt: "2026-01-01T00:00:00.000Z",
    isPro: true,
    proTier: "growth",
    stripeCustomerId: "cus_123"
  });
  // Owner adds a second location — billing should carry over so the webhook
  // (which updates the primary row) keeps every location consistent.
  map = applyUpsert(map, { accountId: "acct1", locationId: "locB", name: "B" });
  const b = map["acct1::locB"];
  assert.equal(b.isPro, true);
  assert.equal(b.proTier, "growth");
  assert.equal(b.subscribedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(b.stripeCustomerId, "cus_123");
});

test("a brand-new account's first location starts a trial; per-location fields stay independent", () => {
  let map = {};
  map = applyUpsert(map, { accountId: "acct1", locationId: "locA" });
  assert.ok(map["acct1::locA"].trialEndsAt, "first location gets a trial end date");
  // A different account is fully independent.
  map = applyUpsert(map, { accountId: "acct2", locationId: "locZ", contact: "call Z" });
  assert.equal(map["acct2::locZ"].contact, "call Z");
  assert.equal(Object.keys(map).length, 2);
});

test("canAutoReply: per-business gratisAccess flag grants base eligibility without a subscription", () => {
  const noGratis = { isGratis: () => false };
  assert.equal(canAutoReply({ accountId: "a", gratisAccess: true }, noGratis), true);
  assert.equal(canAutoReply({ accountId: "a", gratisAccess: false }, noGratis), false);
  assert.equal(canAutoReply({ accountId: "a" }, noGratis), false);
  // Gratis is base-only: it must not leak into isPro.
  const b = { accountId: "a", gratisAccess: true };
  assert.equal(canAutoReply(b, noGratis), true);
  assert.equal(!!b.isPro, false);
});

test("selectEnabledBusinesses: gratisAccess business is served, plain trial is not", () => {
  let map = {};
  map = applyUpsert(map, { accountId: "gift", locationId: "locG", autoReplyEnabled: true, gratisAccess: true });
  map = applyUpsert(map, {
    accountId: "trial",
    locationId: "locT",
    autoReplyEnabled: true,
    trialEndsAt: "2026-12-01T00:00:00.000Z"
  });
  const enabled = selectEnabledBusinesses(map, {
    isGratis: () => false,
    now: new Date("2026-06-01T00:00:00.000Z")
  });
  assert.deepEqual(enabled.map((b) => b.accountId), ["gift"]);
});

test("gratisAccess persists through upserts and is inherited by a new sibling location", () => {
  let map = {};
  map = applyUpsert(map, { accountId: "acct1", locationId: "locA" });
  assert.equal(map["acct1::locA"].gratisAccess, false);
  map = applyUpsert(map, { accountId: "acct1", locationId: "locA", gratisAccess: true });
  assert.equal(map["acct1::locA"].gratisAccess, true);
  // A later unrelated upsert must not clear it.
  map = applyUpsert(map, { accountId: "acct1", locationId: "locA", contact: "call us" });
  assert.equal(map["acct1::locA"].gratisAccess, true);
  // New sibling location inherits the account-level flag.
  map = applyUpsert(map, { accountId: "acct1", locationId: "locB", name: "B" });
  assert.equal(map["acct1::locB"].gratisAccess, true);
  // stripeSubscriptionId rides along the same account-level path.
  map = applyUpsert(map, { accountId: "acct1", locationId: "locA", stripeSubscriptionId: "sub_123" });
  assert.equal(map["acct1::locA"].stripeSubscriptionId, "sub_123");
});

test("canAutoReply: subscription path enforces subAccessEndsAt; Pro and gratis are exempt", () => {
  const noGratis = { isGratis: () => false };
  const now = new Date("2026-12-05T00:00:00.000Z");
  const future = "2027-01-04T00:00:00.000Z";
  const past = "2026-12-04T00:00:00.000Z";
  const sub = { accountId: "a", subscribedAt: "2026-11-04T00:00:00.000Z" };
  // Cancel-at-period-end: still eligible until the paid-through date.
  assert.equal(canAutoReply({ ...sub, subAccessEndsAt: future }, { ...noGratis, now }), true);
  // Date passed (e.g. the subscription.deleted webhook was missed): the
  // scheduler itself stops serving, even though subscribedAt is still set.
  assert.equal(canAutoReply({ ...sub, subAccessEndsAt: past }, { ...noGratis, now }), false);
  assert.equal(canAutoReply({ ...sub, subAccessEndsAt: now.toISOString() }, { ...noGratis, now }), false);
  // No end date recorded: plain active subscription, eligible.
  assert.equal(canAutoReply({ ...sub, subAccessEndsAt: null }, { ...noGratis, now }), true);
  // Operator-granted paths ignore the date entirely.
  assert.equal(canAutoReply({ ...sub, subAccessEndsAt: past, isPro: true }, { ...noGratis, now }), true);
  assert.equal(canAutoReply({ ...sub, subAccessEndsAt: past, gratisAccess: true }, { ...noGratis, now }), true);
  assert.equal(
    canAutoReply({ ...sub, subAccessEndsAt: past }, { isGratis: () => true, now }),
    true
  );
});

test("selectEnabledBusinesses: a lapsed-access subscription is dropped, a period-end one is kept", () => {
  const base = { autoReplyEnabled: true, subscribedAt: "2026-11-04T00:00:00.000Z" };
  const map = {
    "lapsed::loc": { ...base, accountId: "lapsed", locationId: "loc", subAccessEndsAt: "2026-12-01T00:00:00.000Z" },
    "current::loc": { ...base, accountId: "current", locationId: "loc", subAccessEndsAt: "2027-01-04T00:00:00.000Z" }
  };
  const enabled = selectEnabledBusinesses(map, {
    isGratis: () => false,
    now: new Date("2026-12-05T00:00:00.000Z")
  });
  assert.deepEqual(enabled.map((b) => b.accountId), ["current"]);
});

test("isTrialActive: future date active, past date inactive, missing date active", () => {
  const now = new Date("2026-06-01T00:00:00.000Z");
  assert.equal(isTrialActive({ trialEndsAt: "2026-07-01T00:00:00.000Z" }, now), true);
  assert.equal(isTrialActive({ trialEndsAt: "2026-05-01T00:00:00.000Z" }, now), false);
  assert.equal(isTrialActive({ trialEndsAt: null }, now), true);
});
