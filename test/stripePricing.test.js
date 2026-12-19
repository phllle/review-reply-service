import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getProPriceIds,
  subscriptionHasProPrice,
  getProTierFromSubscription
} from "../src/stripePricing.js";

const env = {
  STRIPE_PRO_PRICE_ID: "price_legacy",
  STRIPE_PRO_STARTER_PRICE_ID: "price_starter",
  STRIPE_PRO_GROWTH_PRICE_ID: "price_growth",
  STRIPE_PRO_SCALE_PRICE_ID: "price_scale"
};
const priceIds = getProPriceIds(env);

function sub(...itemIds) {
  return { items: { data: itemIds.map((id) => ({ price: { id } })) } };
}

test("getProPriceIds trims and lists only configured ids", () => {
  const partial = getProPriceIds({
    STRIPE_PRO_STARTER_PRICE_ID: "  price_starter  ",
    STRIPE_PRO_GROWTH_PRICE_ID: ""
  });
  assert.equal(partial.starter, "price_starter");
  assert.deepEqual(partial.all, ["price_starter"]);
});

test("subscriptionHasProPrice: true when any item matches", () => {
  assert.equal(subscriptionHasProPrice(sub("price_starter"), priceIds), true);
  assert.equal(subscriptionHasProPrice(sub("price_other", "price_growth"), priceIds), true);
});

test("subscriptionHasProPrice: false for unrelated price", () => {
  assert.equal(subscriptionHasProPrice(sub("price_unknown"), priceIds), false);
});

test("subscriptionHasProPrice: false for malformed subscription", () => {
  assert.equal(subscriptionHasProPrice(null, priceIds), false);
  assert.equal(subscriptionHasProPrice({}, priceIds), false);
  assert.equal(subscriptionHasProPrice({ items: {} }, priceIds), false);
});

test("subscriptionHasProPrice: false when no Pro prices configured", () => {
  const empty = getProPriceIds({});
  assert.equal(subscriptionHasProPrice(sub("price_starter"), empty), false);
});

test("getProTierFromSubscription: prices map back to their actual tiers", () => {
  assert.equal(getProTierFromSubscription(sub("price_scale"), priceIds), "scale");
  assert.equal(getProTierFromSubscription(sub("price_growth"), priceIds), "growth");
  assert.equal(getProTierFromSubscription(sub("price_starter"), priceIds), "starter");
  assert.equal(getProTierFromSubscription(sub("price_legacy"), priceIds), "starter");
  // Highest matching tier wins when a subscription carries several prices.
  assert.equal(
    getProTierFromSubscription(sub("price_starter", "price_scale", "price_growth"), priceIds),
    "scale"
  );
  assert.equal(
    getProTierFromSubscription(sub("price_starter", "price_growth"), priceIds),
    "growth"
  );
});

test("getProTierFromSubscription: unknown subscription falls back to starter", () => {
  assert.equal(getProTierFromSubscription(sub("price_other"), priceIds), "starter");
  assert.equal(getProTierFromSubscription(null, priceIds), "starter");
});

test("subscriptionHasProPrice: legacy Growth/Scale prices still count as Pro", () => {
  assert.equal(subscriptionHasProPrice(sub("price_growth"), priceIds), true);
  assert.equal(subscriptionHasProPrice(sub("price_scale"), priceIds), true);
});
