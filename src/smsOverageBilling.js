/**
 * Bill accrued SMS overage credits (segments beyond the tier's included credits in
 * Replyr Pro) as a Stripe invoice item on the customer's next subscription
 * invoice — no immediate charge attempt.
 *
 * Called after each campaign batch. Failure never rolls back sends: on any
 * error the credits stay unbilled and the next batch retries. The Stripe
 * idempotency key is anchored on (account, month, billed-so-far, credits),
 * so if the invoice item was created but marking it billed failed, the
 * retry replays the same key and Stripe returns the original item instead
 * of double-billing.
 *
 * Env: SMS_OVERAGE_BILLING_ENABLED=false disables billing (credits still
 * accrue). Default: enabled when STRIPE_SECRET_KEY is present.
 */

import * as db from "./db.js";
import { getCurrentMonthKey, OVERAGE_CENTS_PER_CREDIT } from "./proPlan.js";

export function isSmsOverageBillingEnabled(env = process.env) {
  const flag = (env.SMS_OVERAGE_BILLING_ENABLED || "").trim().toLowerCase();
  if (flag === "false" || flag === "0" || flag === "no") return false;
  return !!(env.STRIPE_SECRET_KEY || "").trim();
}

/** "2026-12" -> "Dec 2026" for invoice descriptions. */
export function monthLabel(monthKey) {
  const m = /^(\d{4})-(\d{2})$/.exec(monthKey || "");
  if (!m) return monthKey || "";
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${names[Number(m[2]) - 1] || m[2]} ${m[1]}`;
}

export function overageIdempotencyKey(accountId, monthKey, billedBefore, credits) {
  return `sms-overage-${accountId}-${monthKey}-${billedBefore}-${credits}`;
}

/**
 * Create a Stripe invoice item for this month's unbilled overage credits.
 * @param {object} opts
 * @param {string} opts.accountId
 * @param {object} opts.business - needs stripeCustomerId to bill
 * @param {string} [opts.monthKey]
 * @param {object} [opts.logger]
 * @param {object} [opts.deps] - test injection: { getOverage, markBilled, createInvoiceItem, billingEnabled }
 * @returns {Promise<{status: string, credits?: number, amountCents?: number}>}
 */
export async function billSmsOverage({ accountId, business, monthKey, logger = console, deps = {} }) {
  const key = monthKey || getCurrentMonthKey();
  const getOverage = deps.getOverage || db.getProSmsOverage;
  const markBilled = deps.markBilled || db.markProSmsOverageBilled;
  const billingEnabled = deps.billingEnabled ?? isSmsOverageBillingEnabled();
  try {
    if (!db.useDb() && !deps.getOverage) return { status: "no-db" };
    const { unbilledCredits, billedCredits } = await getOverage(accountId, key);
    if (!unbilledCredits) return { status: "nothing-unbilled", credits: 0 };
    if (!business?.stripeCustomerId) {
      logger?.warn?.({ accountId, unbilledCredits }, "SMS overage accrued but business has no Stripe customer; not billed");
      return { status: "no-stripe-customer", credits: unbilledCredits };
    }
    if (!billingEnabled) return { status: "billing-disabled", credits: unbilledCredits };

    const credits = unbilledCredits;
    const amountCents = credits * OVERAGE_CENTS_PER_CREDIT;
    const createInvoiceItem =
      deps.createInvoiceItem ||
      (async (params, options) => {
        const Stripe = (await import("stripe")).default;
        const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "");
        return stripe.invoiceItems.create(params, options);
      });
    await createInvoiceItem(
      {
        customer: business.stripeCustomerId,
        amount: amountCents,
        currency: "usd",
        description: `Replyr Pro SMS overage — ${credits} credits (${monthLabel(key)})`
      },
      { idempotencyKey: overageIdempotencyKey(accountId, key, billedCredits, credits) }
    );
    const marked = await markBilled(accountId, key, credits);
    if (!marked) {
      // Invoice item exists but the ledger move was refused (concurrent
      // billing run). The idempotency key makes the next retry a replay,
      // not a second charge.
      logger?.warn?.({ accountId, credits }, "SMS overage invoice item created but ledger already moved");
      return { status: "already-marked", credits, amountCents };
    }
    logger?.info?.({ accountId, credits, amountCents }, "SMS overage invoice item created");
    return { status: "billed", credits, amountCents };
  } catch (err) {
    logger?.error?.({ err, accountId }, "SMS overage billing failed; credits stay unbilled for next run");
    return { status: "error" };
  }
}
