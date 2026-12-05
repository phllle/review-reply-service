/**
 * Billing linkage: tie Stripe payments back to Replyr accounts — and shout
 * when that is impossible instead of dropping the payment silently.
 *
 * Why this exists: the Stripe webhook used to record a subscription ONLY
 * when the Checkout Session carried client_reference_id (the accountId).
 * A completed checkout without it (e.g. a Stripe Payment Link) created a
 * paying customer the app never activated: no subscribedAt, no
 * stripeCustomerId, the business stayed on trial until it expired, and the
 * auto-reply scheduler (subscribed / Pro / gratis only) never served them.
 * A real customer paid for a month and got nothing, invisibly.
 *
 * This module is the safety net, in three parts:
 * - resolveAccountForPayment (pure): who does this payment belong to?
 *   client_reference_id → session/subscription metadata → a UNIQUE
 *   notification-email match. Ambiguous or absent matches resolve to null
 *   with a reason — never a guess.
 * - classifyBillingMismatches (pure): diff Stripe's active subscriptions
 *   against the business records (orphan subscriptions, stale records,
 *   paid-but-not-recorded) for the daily reconciliation digest.
 * - classifySilentBusinesses (pure): the service-side twin — a business
 *   can be perfectly recorded as subscribed and still receive nothing
 *   (dead Google token, scheduler skipping it). Flags subscribed,
 *   auto-reply-enabled businesses whose unreplied reviews have sat
 *   unanswered past the threshold, judged from coverage rows.
 * - Operator email + runBillingReconciliation: the IO shell. Everything is
 *   best-effort and never throws, following billingGuard.js /
 *   signupNotify.js: a billing safety net must never break a webhook or
 *   the scheduler tick that hosts it.
 */

import Stripe from "stripe";
import { getAllBusinesses } from "./businesses.js";
import { buildCoverageRow } from "./coverage.js";
import { listReviews } from "./google.js";

const oneLine = (s) => String(s ?? "").replace(/[\r\n]+/g, " ").trim();
const normEmail = (s) => String(s ?? "").trim().toLowerCase() || null;

function businessList(businesses) {
  if (!businesses) return [];
  const list = Array.isArray(businesses) ? businesses : Object.values(businesses);
  return list.filter((b) => b && typeof b === "object");
}

/**
 * Pure: resolve the Replyr account a Stripe payment belongs to.
 *
 * Precedence: client_reference_id ("reference") → metadata accountId
 * ("metadata") → customer email matched against businesses'
 * notificationEmail ("email"). The email match is case-insensitive and
 * only resolves when exactly ONE account uses that email; several
 * location rows of the same account sharing the email still count as one.
 *
 * @returns {{ accountId: string, via: "reference"|"metadata"|"email" } |
 *           { accountId: null, reason: "no_match"|"ambiguous_email" }}
 */
export function resolveAccountForPayment({ clientReferenceId, metadataAccountId, customerEmail, businesses } = {}) {
  const ref = String(clientReferenceId || "").trim();
  if (ref) return { accountId: ref, via: "reference" };
  const meta = String(metadataAccountId || "").trim();
  if (meta) return { accountId: meta, via: "metadata" };
  const email = normEmail(customerEmail);
  if (!email) return { accountId: null, reason: "no_match" };
  const matches = new Set();
  for (const b of businessList(businesses)) {
    if (b.accountId && normEmail(b.notificationEmail) === email) matches.add(b.accountId);
  }
  if (matches.size === 1) return { accountId: [...matches][0], via: "email" };
  if (matches.size > 1) return { accountId: null, reason: "ambiguous_email" };
  return { accountId: null, reason: "no_match" };
}

const ACTIVE_STATUSES = new Set(["active", "trialing"]);

function customerIdOf(sub) {
  const c = sub?.customer;
  if (typeof c === "string") return c || null;
  return c?.id || null;
}

function customerEmailOf(sub) {
  if (!sub) return null;
  if (typeof sub.customer === "object" && sub.customer) return normEmail(sub.customer.email);
  return normEmail(sub.customerEmail ?? sub.customer_email ?? sub.email);
}

/**
 * Pure: diff Stripe subscriptions against business records. Billing fields
 * are account-level, so multi-location accounts are judged once, by their
 * first row. Only active/trialing subscriptions count as "live".
 *
 * Findings (deterministic order — by kind, then ids):
 * - orphan_subscription: a live Stripe subscription whose customer is no
 *   business's recorded stripeCustomerId (someone is paying; the app has
 *   never heard of them).
 * - stale_subscription: a business recorded as subscribed whose customer
 *   has no live subscription anymore.
 * - paid_not_recorded: a business with a recorded Stripe customer but
 *   subscribedAt null (a payment was linked to the customer, never to a
 *   subscription state).
 */
export function classifyBillingMismatches({ stripeSubscriptions, businesses } = {}) {
  const subs = Array.isArray(stripeSubscriptions) ? stripeSubscriptions : [];
  const byAccount = new Map();
  for (const b of businessList(businesses)) {
    if (b.accountId && !byAccount.has(b.accountId)) byAccount.set(b.accountId, b);
  }
  const recordedCustomers = new Set();
  for (const b of byAccount.values()) {
    if (b.stripeCustomerId) recordedCustomers.add(b.stripeCustomerId);
  }
  const liveByCustomer = new Map();
  for (const sub of subs) {
    if (!sub || !ACTIVE_STATUSES.has(sub.status)) continue;
    const customerId = customerIdOf(sub);
    if (!customerId) continue;
    if (!liveByCustomer.has(customerId)) liveByCustomer.set(customerId, []);
    liveByCustomer.get(customerId).push(sub);
  }
  const findings = [];
  for (const [customerId, customerSubs] of liveByCustomer) {
    if (recordedCustomers.has(customerId)) continue;
    for (const sub of customerSubs) {
      findings.push({
        kind: "orphan_subscription",
        customerId,
        subscriptionId: sub.id || null,
        email: customerEmailOf(sub)
      });
    }
  }
  for (const b of byAccount.values()) {
    if (!b.stripeCustomerId) continue;
    if (!b.subscribedAt) {
      findings.push({ kind: "paid_not_recorded", accountId: b.accountId });
    } else if (!liveByCustomer.has(b.stripeCustomerId)) {
      findings.push({ kind: "stale_subscription", accountId: b.accountId, customerId: b.stripeCustomerId });
    }
  }
  const key = (f) => [f.kind, f.customerId || "", f.accountId || "", f.subscriptionId || ""].join("::");
  findings.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return findings;
}

/**
 * Pure: flag subscribed businesses that are paying but receiving no
 * service. Judged per location row (auto-reply is per location): the
 * business record must have subscribedAt set and autoReplyEnabled on, the
 * coverage row must have fetched successfully (an errored row proves
 * nothing — the business is skipped, never flagged), and at least one
 * unreplied review must be older than thresholdHours. unrepliedCount
 * counts only those stale unreplied reviews — the evidence of silence —
 * and oldestUnrepliedAt is the oldest one's creation time.
 *
 * @returns {Array<{ kind: "paid_but_silent", accountId, businessName,
 *                   unrepliedCount, oldestUnrepliedAt }>}
 */
export function classifySilentBusinesses(coverageRows, businesses, { now = new Date(), thresholdHours = 48 } = {}) {
  const rows = Array.isArray(coverageRows) ? coverageRows : [];
  const byLocation = new Map();
  for (const b of businessList(businesses)) {
    if (b.accountId && b.locationId) byLocation.set(`${b.accountId}::${b.locationId}`, b);
  }
  const thresholdMs = thresholdHours * 60 * 60 * 1000;
  const findings = [];
  for (const row of rows) {
    if (!row || row.error) continue;
    const business = byLocation.get(`${row.accountId}::${row.locationId}`);
    if (!business || !business.subscribedAt || business.autoReplyEnabled !== true) continue;
    let staleCount = 0;
    let oldest = null;
    for (const review of row.unreplied || []) {
      const created = review?.createTime ? new Date(review.createTime) : null;
      if (!created || Number.isNaN(created.getTime())) continue;
      if (now.getTime() - created.getTime() > thresholdMs) {
        staleCount += 1;
        if (!oldest || created < oldest) oldest = created;
      }
    }
    if (staleCount > 0) {
      findings.push({
        kind: "paid_but_silent",
        accountId: business.accountId,
        businessName: business.name || row.name || null,
        unrepliedCount: staleCount,
        oldestUnrepliedAt: oldest.toISOString()
      });
    }
  }
  findings.sort((a, b) =>
    a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : String(a.businessName || "").localeCompare(String(b.businessName || ""))
  );
  return findings;
}

// --- Operator email (same Resend pattern as signupNotify.js) ----------------

const ADMIN_LINE = "Admin: https://replyr.pro/admin";

/** Pure: the "payment arrived with no account link" operator alert. */
export function buildUnlinkedPaymentEmail({ customerId = null, subscriptionId = null, customerEmail = null, reason = null } = {}) {
  const subject = "Replyr billing: unlinked Stripe payment needs manual linking";
  const lines = [
    "A Stripe checkout completed, but Replyr could not match the payment to any account, so NO subscription was recorded. The customer is paying and receiving nothing until this is linked by hand.",
    "",
    `Stripe customer:     ${oneLine(customerId) || "—"}`,
    `Stripe subscription: ${oneLine(subscriptionId) || "—"}`,
    `Customer email:      ${oneLine(customerEmail) || "—"}`,
    `Match result:        ${oneLine(reason) || "—"}`,
    "",
    "To fix: find the business in Admin, confirm the customer's email, and record the Stripe customer on their account (or refund the payment in Stripe if it is not a real customer).",
    "",
    ADMIN_LINE
  ];
  return { subject, text: lines.join("\n") };
}

/** Pure: the "payment linked by email fallback" operator notice. */
export function buildFallbackLinkEmail({ accountId = null, businessName = null, customerId = null, subscriptionId = null, customerEmail = null } = {}) {
  const subject = `Replyr billing: payment linked by email fallback (${oneLine(businessName) || oneLine(accountId) || "unknown business"})`;
  const lines = [
    "A Stripe checkout completed WITHOUT an account reference, so Replyr linked it to an account by matching the customer's email to the business's notification email. The subscription was recorded normally.",
    "",
    `Business:            ${oneLine(businessName) || "—"}`,
    `Account ID:          ${oneLine(accountId) || "—"}`,
    `Stripe customer:     ${oneLine(customerId) || "—"}`,
    `Stripe subscription: ${oneLine(subscriptionId) || "—"}`,
    `Customer email:      ${oneLine(customerEmail) || "—"}`,
    "",
    "No action is needed unless the match looks wrong — the email match is only ever used when it is unique.",
    "",
    ADMIN_LINE
  ];
  return { subject, text: lines.join("\n") };
}

/** Pure: the daily reconciliation digest (one email, all findings). */
export function buildBillingReconciliationEmail({ findings = [], now = new Date() } = {}) {
  const subject = `Replyr billing check: ${findings.length} mismatch${findings.length === 1 ? "" : "es"} between Stripe and Replyr records`;
  const lines = [
    `The daily billing reconciliation compared Stripe's live subscriptions with Replyr's business records on ${now.toISOString()} and found ${findings.length} mismatch${findings.length === 1 ? "" : "es"}:`,
    ""
  ];
  for (const f of findings) {
    if (f.kind === "orphan_subscription") {
      lines.push(`- ORPHAN SUBSCRIPTION: Stripe customer ${f.customerId} (subscription ${f.subscriptionId || "—"}${f.email ? `, ${f.email}` : ""}) is paying but no Replyr business records this customer.`);
    } else if (f.kind === "stale_subscription") {
      lines.push(`- STALE RECORD: account ${f.accountId} is recorded as subscribed (Stripe customer ${f.customerId}) but that customer has no active subscription in Stripe.`);
    } else if (f.kind === "paid_not_recorded") {
      lines.push(`- PAID, NOT RECORDED: account ${f.accountId} has a Stripe customer on file but no subscription recorded — check whether they are paying without being served.`);
    } else if (f.kind === "paid_but_silent") {
      lines.push(`- PAID BUT SILENT: ${oneLine(f.businessName) || "unknown business"} (account ${oneLine(f.accountId)}) is subscribed with auto-reply on, but ${f.unrepliedCount} review${f.unrepliedCount === 1 ? " has" : "s have"} sat unreplied for over 48 hours (oldest ${oneLine(f.oldestUnrepliedAt) || "—"}). They are paying and not being served — check their Google connection and scheduler eligibility.`);
    } else {
      lines.push(`- ${oneLine(f.kind)}: account ${oneLine(f.accountId) || "—"}, customer ${oneLine(f.customerId) || "—"}`);
    }
  }
  lines.push("", ADMIN_LINE);
  return { subject, text: lines.join("\n") };
}

/**
 * Resolve the billing operator inbox. BILLING_ALERT_EMAIL wins when set;
 * when it is unset, billing mail defaults to hello@replyr.pro. Setting
 * BILLING_ALERT_EMAIL=off disables billing mail. Billing mail never falls
 * back to the signup-notification recipients (SIGNUP_NOTIFY_EMAIL /
 * ALERT_EMAIL).
 */
export function billingAlertRecipient(env = process.env) {
  const raw = (env.BILLING_ALERT_EMAIL ?? "").trim();
  if (/^off$/i.test(raw)) return null;
  return raw || "hello@replyr.pro";
}

/**
 * Send one billing operator email to the Replyr business inbox resolved by
 * billingAlertRecipient. Returns { sent, reason }. Never throws.
 */
export async function sendBillingOperatorEmail({ subject, text, logger = console, env = process.env, send } = {}) {
  try {
    const to = billingAlertRecipient(env);
    if (!to) return { sent: false, reason: "no-recipient" };
    const apiKey = (env.RESEND_API_KEY ?? "").trim();
    if (!apiKey && !send) return { sent: false, reason: "no-resend-key" };
    const from = (env.ALERT_FROM_EMAIL ?? "").trim() || "Replyr <onboarding@resend.dev>";
    const message = { from, to: [to], subject, text };
    if (send) {
      await send(message);
    } else {
      const { Resend } = await import("resend");
      const { error } = await new Resend(apiKey).emails.send(message);
      if (error) throw new Error(error.message);
    }
    return { sent: true };
  } catch (err) {
    logger?.warn?.({ err }, "Billing operator email failed");
    return { sent: false, reason: "error" };
  }
}

// --- Daily reconciliation ----------------------------------------------------

/** List every subscription with the given status, following pagination. */
async function listSubscriptionsByStatus(stripe, status, { logger = console } = {}) {
  const out = [];
  let startingAfter = null;
  for (let page = 0; page < 50; page += 1) {
    const params = { status, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) };
    let res;
    try {
      // Expand the customer so orphan findings can carry the payer's email.
      res = await stripe.subscriptions.list({ ...params, expand: ["data.customer"] });
    } catch (err) {
      logger?.warn?.({ err, status }, "Billing reconciliation: expanded subscription list failed, retrying without expand");
      res = await stripe.subscriptions.list(params);
    }
    const data = Array.isArray(res?.data) ? res.data : [];
    out.push(...data);
    if (!res?.has_more || !data.length) break;
    startingAfter = data[data.length - 1].id;
  }
  return out;
}

// The host tick is hourly; gate the real work to roughly once a day.
// In-memory only — a restart simply allows one extra run, which is fine.
const RECONCILIATION_INTERVAL_MS = 20 * 60 * 60 * 1000;
let lastReconciliationAtMs = 0;

/** Test-only: reset the daily gate. */
export function _resetBillingReconciliationGate() {
  lastReconciliationAtMs = 0;
}

/**
 * IO shell for the silent-business check: build coverage rows ONLY for
 * subscribed, auto-reply-enabled businesses (bounding the Google fetches
 * to the accounts that should be receiving service), then judge them with
 * the pure classifier. A failed fetch lands in the row's `error` field and
 * the classifier skips it. Never throws.
 */
async function collectSilentFindings(businessesObj, { now, logger, deps }) {
  const eligible = businessList(businessesObj).filter(
    (b) => b.subscribedAt && b.autoReplyEnabled === true && b.accountId && b.locationId
  );
  if (!eligible.length) return [];
  const fetchReviews = deps.listReviews || listReviews;
  const rows = [];
  for (const business of eligible) {
    let reviews = [];
    let error = null;
    try {
      reviews = (await fetchReviews(business.accountId, business.locationId)) || [];
    } catch (err) {
      error = err?.message || String(err);
      logger?.warn?.({ err, accountId: business.accountId }, "Billing reconciliation: could not list reviews for silent check");
    }
    rows.push(buildCoverageRow({ business, reviews, error, now }));
  }
  return classifySilentBusinesses(rows, businessesObj, { now });
}

/**
 * Daily reconciliation entry point (called from the hourly campaign
 * scheduler tick in index.js; self-gates to ~daily). Lists Stripe's
 * active + trialing subscriptions, diffs them against the business
 * records, checks subscribed businesses for silent non-service, and sends
 * ONE operator digest email when anything is found. Clean = silent.
 * Never throws.
 *
 * `deps` is injectable for tests: { stripe, getAllBusinesses, send, env,
 * force, listReviews }.
 */
export async function runBillingReconciliation(logger = console, { now = new Date(), deps = {} } = {}) {
  try {
    if (!deps.force && now.getTime() - lastReconciliationAtMs < RECONCILIATION_INTERVAL_MS) {
      return { ran: false, reason: "gated" };
    }
    lastReconciliationAtMs = now.getTime();
    const env = deps.env || process.env;
    const stripe =
      deps.stripe || (env.STRIPE_SECRET_KEY ? new Stripe(env.STRIPE_SECRET_KEY) : null);
    if (!stripe?.subscriptions?.list) return { ran: false, reason: "no-stripe" };
    const subs = [];
    for (const status of ACTIVE_STATUSES) {
      subs.push(...(await listSubscriptionsByStatus(stripe, status, { logger })));
    }
    const loadAll = deps.getAllBusinesses || getAllBusinesses;
    const businessesObj = await loadAll();
    const findings = classifyBillingMismatches({ stripeSubscriptions: subs, businesses: businessesObj });
    // Service-side check, kept failure-isolated: a broken Google fetch
    // must never suppress the billing diff (or vice versa).
    try {
      findings.push(...(await collectSilentFindings(businessesObj, { now, logger, deps })));
    } catch (err) {
      logger?.warn?.({ err }, "Billing reconciliation: silent-business check failed");
    }
    if (!findings.length) {
      logger?.info?.("Billing reconciliation: Stripe and Replyr records agree");
      return { ran: true, findings: [], emailed: false };
    }
    const { subject, text } = buildBillingReconciliationEmail({ findings, now });
    const result = await sendBillingOperatorEmail({ subject, text, logger, env, send: deps.send });
    logger?.warn?.({ count: findings.length, emailed: result.sent }, "Billing reconciliation found mismatches");
    return { ran: true, findings, emailed: result.sent };
  } catch (err) {
    logger?.error?.({ err }, "Billing reconciliation failed");
    return { ran: false, reason: "error" };
  }
}
