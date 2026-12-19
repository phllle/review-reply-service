import { test } from "node:test";
import assert from "node:assert/strict";
import {
  billSmsOverage,
  isSmsOverageBillingEnabled,
  monthLabel,
  overageIdempotencyKey
} from "../src/smsOverageBilling.js";

const business = { accountId: "acct1", stripeCustomerId: "cus_123", isPro: true };
const silent = { info() {}, warn() {}, error() {} };

function fakeDeps({ unbilled = 0, billed = 0, failCreate = false, markResult = true } = {}) {
  const calls = { created: [], marked: [] };
  return {
    calls,
    deps: {
      billingEnabled: true,
      getOverage: async () => ({ unbilledCredits: unbilled, billedCredits: billed }),
      markBilled: async (accountId, monthKey, credits) => {
        calls.marked.push({ accountId, monthKey, credits });
        return markResult;
      },
      createInvoiceItem: async (params, options) => {
        if (failCreate) throw new Error("stripe down");
        calls.created.push({ params, options });
        return { id: "ii_1" };
      }
    }
  };
}

test("billSmsOverage: creates invoice item at 3c/credit and marks billed", async () => {
  const { calls, deps } = fakeDeps({ unbilled: 3403, billed: 0 });
  const r = await billSmsOverage({ accountId: "acct1", business, monthKey: "2026-12", logger: silent, deps });
  assert.equal(r.status, "billed");
  assert.equal(r.credits, 3403);
  assert.equal(r.amountCents, 10209);
  assert.equal(calls.created.length, 1);
  assert.equal(calls.created[0].params.customer, "cus_123");
  assert.equal(calls.created[0].params.amount, 10209);
  assert.equal(calls.created[0].params.currency, "usd");
  assert.match(calls.created[0].params.description, /3403 credits \(Dec 2026\)/);
  assert.equal(calls.created[0].options.idempotencyKey, "sms-overage-acct1-2026-12-0-3403");
  assert.deepEqual(calls.marked, [{ accountId: "acct1", monthKey: "2026-12", credits: 3403 }]);
});

test("billSmsOverage: nothing unbilled -> no Stripe call", async () => {
  const { calls, deps } = fakeDeps({ unbilled: 0 });
  const r = await billSmsOverage({ accountId: "acct1", business, monthKey: "2026-12", logger: silent, deps });
  assert.equal(r.status, "nothing-unbilled");
  assert.equal(calls.created.length, 0);
});

test("billSmsOverage: no Stripe customer -> accrues, never bills", async () => {
  const { calls, deps } = fakeDeps({ unbilled: 100 });
  const r = await billSmsOverage({
    accountId: "acct1",
    business: { accountId: "acct1", stripeCustomerId: null },
    monthKey: "2026-12",
    logger: silent,
    deps
  });
  assert.equal(r.status, "no-stripe-customer");
  assert.equal(calls.created.length, 0);
  assert.equal(calls.marked.length, 0);
});

test("billSmsOverage: billing disabled -> credits stay unbilled", async () => {
  const { calls, deps } = fakeDeps({ unbilled: 100 });
  deps.billingEnabled = false;
  const r = await billSmsOverage({ accountId: "acct1", business, monthKey: "2026-12", logger: silent, deps });
  assert.equal(r.status, "billing-disabled");
  assert.equal(calls.created.length, 0);
});

test("billSmsOverage: Stripe failure leaves credits unbilled (retry next batch)", async () => {
  const { calls, deps } = fakeDeps({ unbilled: 100, failCreate: true });
  const r = await billSmsOverage({ accountId: "acct1", business, monthKey: "2026-12", logger: silent, deps });
  assert.equal(r.status, "error");
  assert.equal(calls.marked.length, 0);
});

test("billSmsOverage: idempotency key anchors on billed-so-far so retries replay", async () => {
  // First attempt billed 100 (billed=100). A later batch of 50 uses a new key;
  // a retry of that same batch (billed still 100, unbilled still 50) reuses it.
  assert.equal(overageIdempotencyKey("a", "2026-12", 100, 50), "sms-overage-a-2026-12-100-50");
  const { calls, deps } = fakeDeps({ unbilled: 50, billed: 100 });
  await billSmsOverage({ accountId: "a", business, monthKey: "2026-12", logger: silent, deps });
  assert.equal(calls.created[0].options.idempotencyKey, "sms-overage-a-2026-12-100-50");
});

test("isSmsOverageBillingEnabled: default on with Stripe key, explicit false wins", () => {
  assert.equal(isSmsOverageBillingEnabled({ STRIPE_SECRET_KEY: "sk_x" }), true);
  assert.equal(isSmsOverageBillingEnabled({}), false);
  assert.equal(isSmsOverageBillingEnabled({ STRIPE_SECRET_KEY: "sk_x", SMS_OVERAGE_BILLING_ENABLED: "false" }), false);
  assert.equal(isSmsOverageBillingEnabled({ STRIPE_SECRET_KEY: "sk_x", SMS_OVERAGE_BILLING_ENABLED: "true" }), true);
});

test("monthLabel formats YYYY-MM", () => {
  assert.equal(monthLabel("2026-12"), "Dec 2026");
  assert.equal(monthLabel("2027-01"), "Jan 2027");
});
