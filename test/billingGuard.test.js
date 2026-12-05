import { test } from "node:test";
import assert from "node:assert/strict";
import {
  subscriptionPriceIds,
  findActiveSubscriptions,
  classifyCheckoutCompletion,
  cancelSubscriptionQuietly
} from "../src/billingGuard.js";

const silentLogger = { warn: () => {} };

function sub(id, priceIds, status = "active") {
  return { id, status, items: { data: priceIds.map((pid) => ({ price: { id: pid } })) } };
}

/**
 * Hand-rolled fake Stripe client. `pages` maps a list `status` param to the
 * subscriptions that call returns; `fixedPage` (when set) is returned for
 * every list call regardless of params, to simulate a mixed-status page.
 */
function fakeStripe({ pages = {}, fixedPage = null, listError = null, cancelError = null } = {}) {
  const calls = { list: [], cancel: [] };
  return {
    calls,
    subscriptions: {
      async list(params) {
        calls.list.push(params);
        if (listError) throw listError;
        return { data: fixedPage ?? pages[params.status] ?? [] };
      },
      async cancel(id) {
        calls.cancel.push(id);
        if (cancelError) throw cancelError;
        return { id, status: "canceled" };
      }
    }
  };
}

test("subscriptionPriceIds: extracts expanded price ids", () => {
  assert.deepEqual(subscriptionPriceIds(sub("sub_1", ["price_a", "price_b"])), ["price_a", "price_b"]);
});

test("subscriptionPriceIds: accepts a bare string price and skips malformed items", () => {
  const weird = { items: { data: [{ price: "price_x" }, { price: {} }, {}, { price: { id: "price_y" } }] } };
  assert.deepEqual(subscriptionPriceIds(weird), ["price_x", "price_y"]);
});

test("subscriptionPriceIds: [] for missing items or null subscription", () => {
  assert.deepEqual(subscriptionPriceIds(null), []);
  assert.deepEqual(subscriptionPriceIds({}), []);
  assert.deepEqual(subscriptionPriceIds({ items: { data: "nope" } }), []);
});

test("findActiveSubscriptions: [] and no API call when customerId is missing", async () => {
  const stripe = fakeStripe();
  assert.deepEqual(await findActiveSubscriptions(stripe, null, { logger: silentLogger }), []);
  assert.deepEqual(await findActiveSubscriptions(stripe, "", { logger: silentLogger }), []);
  assert.deepEqual(await findActiveSubscriptions(null, "cus_1", { logger: silentLogger }), []);
  assert.equal(stripe.calls.list.length, 0);
});

test("findActiveSubscriptions: [] when the Stripe call throws", async () => {
  const stripe = fakeStripe({ listError: new Error("stripe down") });
  assert.deepEqual(await findActiveSubscriptions(stripe, "cus_1", { logger: silentLogger }), []);
});

test("findActiveSubscriptions: queries active and trialing server-side, per status", async () => {
  const stripe = fakeStripe({
    pages: {
      active: [sub("sub_a", ["price_base"], "active")],
      trialing: [sub("sub_t", ["price_base"], "trialing")]
    }
  });
  const found = await findActiveSubscriptions(stripe, "cus_1", { logger: silentLogger });
  assert.deepEqual(found.map((s) => s.id), ["sub_a", "sub_t"]);
  assert.deepEqual(
    stripe.calls.list.map((c) => [c.customer, c.status]),
    [
      ["cus_1", "active"],
      ["cus_1", "trialing"]
    ]
  );
});

test("findActiveSubscriptions: mixed-status page is filtered client-side and deduped", async () => {
  const mixed = [
    sub("sub_a", ["price_base"], "active"),
    sub("sub_c", ["price_base"], "canceled"),
    sub("sub_p", ["price_base"], "past_due"),
    sub("sub_t", ["price_base"], "trialing")
  ];
  const stripe = fakeStripe({ fixedPage: mixed });
  const found = await findActiveSubscriptions(stripe, "cus_1", { logger: silentLogger });
  assert.deepEqual(found.map((s) => s.id), ["sub_a", "sub_t"]);
});

test("classifyCheckoutCompletion: no existing subs -> first", () => {
  const result = classifyCheckoutCompletion({ existingSubs: [], newSub: sub("sub_new", ["price_base"]) });
  assert.deepEqual(result, { kind: "first", cancelSubscriptionIds: [] });
});

test("classifyCheckoutCompletion: existing list containing only the new sub itself -> first", () => {
  const newSub = sub("sub_new", ["price_base"]);
  const result = classifyCheckoutCompletion({ existingSubs: [newSub], newSub });
  assert.deepEqual(result, { kind: "first", cancelSubscriptionIds: [] });
});

test("classifyCheckoutCompletion: existing sub with the same price -> duplicate, cancel the NEW sub", () => {
  const result = classifyCheckoutCompletion({
    existingSubs: [sub("sub_old", ["price_base"])],
    newSub: sub("sub_new", ["price_base"])
  });
  assert.deepEqual(result, { kind: "duplicate", cancelSubscriptionIds: ["sub_new"] });
});

test("classifyCheckoutCompletion: same-price match wins even alongside a different-price sub", () => {
  const result = classifyCheckoutCompletion({
    existingSubs: [sub("sub_pro", ["price_pro"]), sub("sub_old", ["price_base"])],
    newSub: sub("sub_new", ["price_base"])
  });
  assert.equal(result.kind, "duplicate");
  assert.deepEqual(result.cancelSubscriptionIds, ["sub_new"]);
});

test("classifyCheckoutCompletion: existing sub with a different price -> plan_change, cancel the OLD sub", () => {
  const result = classifyCheckoutCompletion({
    existingSubs: [sub("sub_old", ["price_base"])],
    newSub: sub("sub_new", ["price_pro"])
  });
  assert.deepEqual(result, { kind: "plan_change", cancelSubscriptionIds: ["sub_old"] });
});

test("classifyCheckoutCompletion: plan_change cancels every pre-existing sub", () => {
  const result = classifyCheckoutCompletion({
    existingSubs: [sub("sub_old1", ["price_base"]), sub("sub_old2", ["price_pro"])],
    newSub: sub("sub_new", ["price_pro_scale"])
  });
  assert.deepEqual(result, { kind: "plan_change", cancelSubscriptionIds: ["sub_old1", "sub_old2"] });
});

test("cancelSubscriptionQuietly: true on success, false (never throws) on failure or missing id", async () => {
  const ok = fakeStripe();
  assert.equal(await cancelSubscriptionQuietly(ok, "sub_1", { logger: silentLogger }), true);
  assert.deepEqual(ok.calls.cancel, ["sub_1"]);

  const failing = fakeStripe({ cancelError: new Error("nope") });
  assert.equal(await cancelSubscriptionQuietly(failing, "sub_1", { logger: silentLogger }), false);

  const unused = fakeStripe();
  assert.equal(await cancelSubscriptionQuietly(unused, null, { logger: silentLogger }), false);
  assert.equal(unused.calls.cancel.length, 0);
});
