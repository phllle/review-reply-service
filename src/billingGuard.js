/**
 * Duplicate-subscription guard for Stripe billing.
 *
 * Why this exists: POST /create-checkout-session used to open a brand-new
 * Stripe Checkout on every call without passing an existing customer and
 * without checking for an existing subscription. Stripe creates a NEW
 * customer record and a NEW subscription for every completed checkout, so
 * a customer who completed checkout more than once (a real customer did
 * it three times in ~6 minutes) ended up with several subscriptions that
 * all kept renewing — and the app only ever stored the latest customer
 * ID, so the duplicates were invisible.
 *
 * Replyr's data model is one subscription per business: a business record
 * carries a single subscribedAt / stripeCustomerId / isPro / proTier.
 * Base ($19) and Pro are alternative plans, never stackable add-ons, so a
 * second completed checkout is either an exact duplicate (same price —
 * cancel the new subscription, keep the original) or a plan change
 * (different price — cancel the old subscription, keep the new one).
 * It must never turn into double-billing.
 *
 * Like gaEvents.js / metaEvents.js, everything here is best-effort and
 * never throws: a Stripe outage must not break checkout or turn the
 * webhook into 500s. Callers treat an empty lookup result as "no
 * pre-existing subscription found" and fall back to the pre-guard
 * behaviour (fail open); stale records self-heal on the next event.
 */

const ACTIVE_STATUSES = ["active", "trialing"];

/**
 * Pure: the price IDs carried by a Stripe subscription object
 * (`items.data[].price.id`; a bare string price is also accepted, matching
 * src/stripePricing.js). Returns [] for anything malformed.
 */
export function subscriptionPriceIds(subscription) {
  const items = subscription?.items?.data;
  if (!Array.isArray(items)) return [];
  const ids = [];
  for (const item of items) {
    const id = item?.price?.id || (typeof item?.price === "string" ? item.price : null);
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * The customer's subscriptions that can still bill: status "active" or
 * "trialing". Filtering is done server-side via the list `status` param
 * (one call per status, since the Stripe API takes a single status) and
 * re-checked client-side so a mixed-status page can never slip a
 * cancelled/past_due subscription through.
 *
 * Never throws: returns [] when customerId is missing, the client is
 * unusable, or the Stripe call fails (the failure is logged). Callers
 * cannot distinguish "lookup failed" from "no subscriptions" — that is
 * deliberate: both fall back to the pre-guard behaviour.
 */
export async function findActiveSubscriptions(stripe, customerId, { logger = console } = {}) {
  try {
    if (!stripe?.subscriptions?.list || !customerId) return [];
    const subs = [];
    for (const status of ACTIVE_STATUSES) {
      const page = await stripe.subscriptions.list({ customer: customerId, status, limit: 100 });
      for (const sub of page?.data || []) {
        if (sub && ACTIVE_STATUSES.includes(sub.status) && !subs.some((s) => s.id === sub.id)) {
          subs.push(sub);
        }
      }
    }
    return subs;
  } catch (err) {
    logger?.warn?.({ err, customerId }, "Billing guard: could not list subscriptions");
    return [];
  }
}

/**
 * Pure: classify a completed checkout against the subscriptions that were
 * already active on the recorded customer.
 *
 * - "first":       no pre-existing active subscription with a different
 *                  id — record the new subscription normally. (The list
 *                  may contain the new subscription itself; that is not
 *                  a duplicate.)
 * - "duplicate":   a pre-existing active subscription carries the same
 *                  price as the new one — the new subscription is the
 *                  redundant one and goes in cancelSubscriptionIds.
 * - "plan_change": pre-existing active subscription(s) exist but none
 *                  shares the new subscription's price — the OLD
 *                  subscriptions go in cancelSubscriptionIds and the new
 *                  one is recorded as the business's plan.
 *
 * @returns {{ kind: "first"|"duplicate"|"plan_change", cancelSubscriptionIds: string[] }}
 */
export function classifyCheckoutCompletion({ existingSubs = [], newSub = null } = {}) {
  const newSubId = newSub?.id || null;
  const others = (Array.isArray(existingSubs) ? existingSubs : []).filter(
    (s) => s && s.id && s.id !== newSubId
  );
  if (!others.length) return { kind: "first", cancelSubscriptionIds: [] };
  const newPriceIds = subscriptionPriceIds(newSub);
  const isDuplicate = others.some((sub) =>
    subscriptionPriceIds(sub).some((id) => newPriceIds.includes(id))
  );
  if (isDuplicate) {
    return { kind: "duplicate", cancelSubscriptionIds: newSubId ? [newSubId] : [] };
  }
  return { kind: "plan_change", cancelSubscriptionIds: others.map((s) => s.id) };
}

/**
 * Cancel one subscription, swallowing (and logging) any failure.
 * Never throws. Returns true only when Stripe confirmed the cancel.
 */
export async function cancelSubscriptionQuietly(stripe, subscriptionId, { logger = console } = {}) {
  try {
    if (!stripe?.subscriptions?.cancel || !subscriptionId) return false;
    await stripe.subscriptions.cancel(subscriptionId);
    return true;
  } catch (err) {
    logger?.warn?.({ err, subscriptionId }, "Billing guard: subscription cancel failed");
    return false;
  }
}
