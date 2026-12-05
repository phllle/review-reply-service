import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveAccountForPayment,
  classifyBillingMismatches,
  buildUnlinkedPaymentEmail,
  buildBillingReconciliationEmail,
  runBillingReconciliation,
  _resetBillingReconciliationGate
} from "../src/billingLink.js";

const silentLogger = { warn: () => {}, error: () => {}, info: () => {} };

function biz(accountId, extra = {}) {
  return { accountId, locationId: `loc-${accountId}`, notificationEmail: null, stripeCustomerId: null, subscribedAt: null, ...extra };
}

function sub(id, customer, status = "active", email = null) {
  return {
    id,
    status,
    customer: email ? { id: customer, email } : customer
  };
}

// --- resolveAccountForPayment -------------------------------------------------

test("resolveAccountForPayment: client_reference_id wins over metadata and email", () => {
  const businesses = [biz("acct-email", { notificationEmail: "owner@example.com" })];
  const resolved = resolveAccountForPayment({
    clientReferenceId: "acct-ref",
    metadataAccountId: "acct-meta",
    customerEmail: "owner@example.com",
    businesses
  });
  assert.deepEqual(resolved, { accountId: "acct-ref", via: "reference" });
});

test("resolveAccountForPayment: metadata wins over email when no reference", () => {
  const businesses = [biz("acct-email", { notificationEmail: "owner@example.com" })];
  const resolved = resolveAccountForPayment({
    metadataAccountId: "acct-meta",
    customerEmail: "owner@example.com",
    businesses
  });
  assert.deepEqual(resolved, { accountId: "acct-meta", via: "metadata" });
});

test("resolveAccountForPayment: unique email match resolves (case-insensitive)", () => {
  const businesses = [
    biz("acct-1", { notificationEmail: "Owner@Example.com" }),
    biz("acct-2", { notificationEmail: "other@example.com" })
  ];
  const resolved = resolveAccountForPayment({ customerEmail: " owner@example.COM ", businesses });
  assert.deepEqual(resolved, { accountId: "acct-1", via: "email" });
});

test("resolveAccountForPayment: same email on several locations of ONE account still resolves", () => {
  const businesses = [
    biz("acct-1", { locationId: "loc-a", notificationEmail: "owner@example.com" }),
    biz("acct-1", { locationId: "loc-b", notificationEmail: "owner@example.com" })
  ];
  const resolved = resolveAccountForPayment({ customerEmail: "owner@example.com", businesses });
  assert.deepEqual(resolved, { accountId: "acct-1", via: "email" });
});

test("resolveAccountForPayment: email shared by two accounts is ambiguous", () => {
  const businesses = [
    biz("acct-1", { notificationEmail: "shared@example.com" }),
    biz("acct-2", { notificationEmail: "shared@example.com" })
  ];
  const resolved = resolveAccountForPayment({ customerEmail: "shared@example.com", businesses });
  assert.deepEqual(resolved, { accountId: null, reason: "ambiguous_email" });
});

test("resolveAccountForPayment: no match anywhere", () => {
  const businesses = [biz("acct-1", { notificationEmail: "a@example.com" })];
  assert.deepEqual(resolveAccountForPayment({ customerEmail: "nobody@example.com", businesses }), {
    accountId: null,
    reason: "no_match"
  });
  assert.deepEqual(resolveAccountForPayment({ businesses }), { accountId: null, reason: "no_match" });
  assert.deepEqual(resolveAccountForPayment({ customerEmail: "a@example.com" }), {
    accountId: null,
    reason: "no_match"
  });
});

test("resolveAccountForPayment: accepts the businesses map shape too", () => {
  const businesses = { "acct-1::loc-1": biz("acct-1", { notificationEmail: "a@example.com" }) };
  assert.deepEqual(resolveAccountForPayment({ customerEmail: "a@example.com", businesses }), {
    accountId: "acct-1",
    via: "email"
  });
});

// --- classifyBillingMismatches ------------------------------------------------

test("classifyBillingMismatches: orphan subscription (paying, never recorded)", () => {
  const findings = classifyBillingMismatches({
    stripeSubscriptions: [sub("sub_1", "cus_orphan", "active", "pep@example.com")],
    businesses: [biz("acct-1", { stripeCustomerId: "cus_known", subscribedAt: "2026-11-04T00:00:00.000Z" })]
  });
  // cus_known has no live sub in the list either, so it is stale as well;
  // the orphan finding is the one this test pins down.
  const orphan = findings.find((f) => f.kind === "orphan_subscription");
  assert.deepEqual(orphan, {
    kind: "orphan_subscription",
    customerId: "cus_orphan",
    subscriptionId: "sub_1",
    email: "pep@example.com"
  });
});

test("classifyBillingMismatches: trialing counts as live, cancelled does not", () => {
  const findings = classifyBillingMismatches({
    stripeSubscriptions: [sub("sub_t", "cus_trial", "trialing"), sub("sub_c", "cus_dead", "canceled")],
    businesses: []
  });
  assert.deepEqual(findings, [
    { kind: "orphan_subscription", customerId: "cus_trial", subscriptionId: "sub_t", email: null }
  ]);
});

test("classifyBillingMismatches: stale subscription (recorded subscribed, nothing live in Stripe)", () => {
  const findings = classifyBillingMismatches({
    stripeSubscriptions: [],
    businesses: [biz("acct-1", { stripeCustomerId: "cus_1", subscribedAt: "2026-11-04T00:00:00.000Z" })]
  });
  assert.deepEqual(findings, [{ kind: "stale_subscription", accountId: "acct-1", customerId: "cus_1" }]);
});

test("classifyBillingMismatches: paid_not_recorded (customer on file, subscribedAt null)", () => {
  const findings = classifyBillingMismatches({
    stripeSubscriptions: [sub("sub_1", "cus_1")],
    businesses: [biz("acct-1", { stripeCustomerId: "cus_1", subscribedAt: null })]
  });
  assert.deepEqual(findings, [{ kind: "paid_not_recorded", accountId: "acct-1" }]);
});

test("classifyBillingMismatches: clean books produce no findings", () => {
  const findings = classifyBillingMismatches({
    stripeSubscriptions: [sub("sub_1", "cus_1")],
    businesses: [
      biz("acct-1", { stripeCustomerId: "cus_1", subscribedAt: "2026-11-04T00:00:00.000Z" }),
      biz("acct-2") // plain trial, no Stripe footprint — not a mismatch
    ]
  });
  assert.deepEqual(findings, []);
});

test("classifyBillingMismatches: multi-location account is judged once", () => {
  const findings = classifyBillingMismatches({
    stripeSubscriptions: [],
    businesses: [
      biz("acct-1", { locationId: "loc-a", stripeCustomerId: "cus_1", subscribedAt: "2026-11-04T00:00:00.000Z" }),
      biz("acct-1", { locationId: "loc-b", stripeCustomerId: "cus_1", subscribedAt: "2026-11-04T00:00:00.000Z" })
    ]
  });
  assert.deepEqual(findings, [{ kind: "stale_subscription", accountId: "acct-1", customerId: "cus_1" }]);
});

test("classifyBillingMismatches: the RORO shape — three orphan subs, business still on trial", () => {
  const findings = classifyBillingMismatches({
    stripeSubscriptions: [
      sub("sub_a", "cus_a", "active", "pep@example.com"),
      sub("sub_b", "cus_b", "active", "pep@example.com"),
      sub("sub_c", "cus_c", "active", "pep@example.com")
    ],
    businesses: [biz("acct-roro", { notificationEmail: "pep@example.com" })]
  });
  assert.equal(findings.length, 3);
  assert.ok(findings.every((f) => f.kind === "orphan_subscription"));
});

// --- Email builders -----------------------------------------------------------

test("buildUnlinkedPaymentEmail: carries the ids the operator needs", () => {
  const { subject, text } = buildUnlinkedPaymentEmail({
    customerId: "cus_9",
    subscriptionId: "sub_9",
    customerEmail: "pep@example.com",
    reason: "no_match"
  });
  assert.match(subject, /unlinked/i);
  assert.match(text, /cus_9/);
  assert.match(text, /sub_9/);
  assert.match(text, /pep@example\.com/);
});

test("buildBillingReconciliationEmail: one line per finding", () => {
  const findings = classifyBillingMismatches({
    stripeSubscriptions: [sub("sub_1", "cus_orphan", "active", "pep@example.com")],
    businesses: [biz("acct-1", { stripeCustomerId: "cus_1", subscribedAt: null })]
  });
  const { subject, text } = buildBillingReconciliationEmail({ findings, now: new Date("2026-12-05T00:00:00.000Z") });
  assert.match(subject, /2 mismatches/);
  assert.match(text, /ORPHAN SUBSCRIPTION/);
  assert.match(text, /PAID, NOT RECORDED/);
});

// --- runBillingReconciliation -------------------------------------------------

function fakeStripeSubs(pages) {
  return {
    subscriptions: {
      async list(params) {
        return { data: pages[params.status] || [], has_more: false };
      }
    }
  };
}

test("runBillingReconciliation: clean books send no email", async () => {
  _resetBillingReconciliationGate();
  const sent = [];
  const result = await runBillingReconciliation(silentLogger, {
    deps: {
      force: true,
      stripe: fakeStripeSubs({ active: [sub("sub_1", "cus_1")], trialing: [] }),
      getAllBusinesses: async () => ({
        "acct-1::loc-1": biz("acct-1", { stripeCustomerId: "cus_1", subscribedAt: "2026-11-04T00:00:00.000Z" })
      }),
      env: { SIGNUP_NOTIFY_EMAIL: "ops@example.com", RESEND_API_KEY: "rk" },
      send: async (msg) => sent.push(msg)
    }
  });
  assert.equal(result.ran, true);
  assert.deepEqual(result.findings, []);
  assert.equal(sent.length, 0);
});

test("runBillingReconciliation: mismatches send exactly one digest email", async () => {
  _resetBillingReconciliationGate();
  const sent = [];
  const result = await runBillingReconciliation(silentLogger, {
    deps: {
      force: true,
      stripe: fakeStripeSubs({ active: [sub("sub_1", "cus_orphan", "active", "pep@example.com")], trialing: [] }),
      getAllBusinesses: async () => ({ "acct-1::loc-1": biz("acct-1") }),
      env: { SIGNUP_NOTIFY_EMAIL: "ops@example.com", RESEND_API_KEY: "rk" },
      send: async (msg) => sent.push(msg)
    }
  });
  assert.equal(result.ran, true);
  assert.equal(result.findings.length, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /billing check/i);
  assert.deepEqual(sent[0].to, ["ops@example.com"]);
});

test("runBillingReconciliation: never throws when Stripe is unusable", async () => {
  _resetBillingReconciliationGate();
  const result = await runBillingReconciliation(silentLogger, {
    deps: { force: true, stripe: { subscriptions: { list: async () => { throw new Error("stripe down"); } } },
      getAllBusinesses: async () => ({}), env: {}, send: async () => {} }
  });
  assert.equal(result.ran, false);
});
