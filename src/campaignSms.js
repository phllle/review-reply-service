/**
 * Replyr Pro: send campaign SMS (birthday, events, one-off) via Twilio.
 * CAMPAIGN_SMS_ENABLED must be true (plus Twilio env) for customer-facing campaign SMS.
 */

import * as db from "./db.js";
import { getBusiness } from "./businesses.js";
import { getCurrentMonthKey, getIncludedSmsForTier, normalizeProTier, overageCreditsForSend } from "./proPlan.js";
import { countSmsSegments, normalizeForSms } from "./smsSegments.js";
import { recordCampaignSmsSend, categorizeSmsFailure, FAILURE_CATEGORIES } from "./campaignSendLog.js";

function getTwilioEnv() {
  return {
    accountSid: process.env.TWILIO_ACCOUNT_SID?.trim() || "",
    authToken: process.env.TWILIO_AUTH_TOKEN?.trim() || "",
    fromNumber: process.env.TWILIO_FROM_NUMBER?.trim() || ""
  };
}

function isTwilioEnvComplete() {
  const { accountSid, authToken, fromNumber } = getTwilioEnv();
  return !!accountSid && !!authToken && !!fromNumber;
}

/** Campaign SMS to customers: requires explicit opt-in env flag + Twilio. */
export function isCampaignSmsFeatureEnabled() {
  const flag = (process.env.CAMPAIGN_SMS_ENABLED || "false").trim().toLowerCase();
  const enabled = flag === "true" || flag === "1" || flag === "yes";
  return enabled && isTwilioEnvComplete();
}

/**
 * @deprecated use isCampaignSmsFeatureEnabled for Pro campaigns; use isTwilioEnvComplete for diagnostics
 */
function isSmsConfigured() {
  return isTwilioEnvComplete();
}

/**
 * Non-secret snapshot for debugging Railway env (use with TEST_ALERT_SECRET on the route).
 */
export function getCampaignSmsDiagnostics() {
  const { accountSid, authToken, fromNumber } = getTwilioEnv();
  const flag = (process.env.CAMPAIGN_SMS_ENABLED || "false").trim().toLowerCase();
  return {
    campaignSmsEnabledFlag: flag,
    campaignSmsFeatureEnabled: isCampaignSmsFeatureEnabled(),
    twilioAccountSidSet: accountSid.length > 0,
    twilioAuthTokenSet: authToken.length > 0,
    twilioFromNumberSet: fromNumber.length > 0,
    twilioFromLooksE164: /^\+\d{10,15}$/.test(fromNumber),
    isSmsConfigured: isSmsConfigured()
  };
}

/** Normalize US phone to E.164 (+1XXXXXXXXXX). Returns null if not valid. */
export function normalizePhone(phone) {
  if (!phone || typeof phone !== "string") return null;
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

/**
 * Low-level Twilio send (no quota). Use for operator /test-sms only.
 * @param {object} [options]
 * @param {boolean} [options.bypassCampaignSmsEnabled] - allow send when CAMPAIGN_SMS_ENABLED is false (tests, alerts path if shared)
 */
export async function sendCampaignSms(toPhone, body, options = {}) {
  const bypass = !!options.bypassCampaignSmsEnabled;
  if (!bypass && !isCampaignSmsFeatureEnabled()) return;
  if (!isTwilioEnvComplete()) return;
  const { accountSid, authToken, fromNumber } = getTwilioEnv();
  const to = normalizePhone(toPhone);
  if (!to) throw new Error("Invalid or unsupported phone number (need 10 or 11 digits)");
  const twilio = (await import("twilio")).default;
  const client = twilio(accountSid, authToken);
  return client.messages.create({
    body: (body || "").slice(0, 1600),
    from: fromNumber,
    to
  });
}

/**
 * Pro campaign SMS: checks feature flag, reserves the message's SMS credits
 * (segments) atomically, sends, rolls the reservation back on Twilio failure.
 *
 * Metering: each Pro tier includes monthly SMS credits (Starter 500 /
 * Growth 1,500 / Scale 10,000). Sends beyond that accrue
 * overage credits (billed 3¢/credit, see smsOverageBilling.js) — but only
 * for billable businesses (Stripe customer on file). A non-billable
 * business hard-stops at its included credits so unbilled sends can't happen.
 *
 * When logContext ({ campaignKind, campaignId?, contactId?, stats? }) is
 * given, every attempt — sent, rejected by Twilio, or skipped locally — is
 * recorded in the campaign send log (best-effort; logging never affects the
 * send outcome). If logContext.stats is an object, smsCreditsUsed and
 * overageCredits are accumulated onto it for the campaign report.
 * @returns {Promise<boolean>} true if sent
 */
export async function sendProCampaignSms(accountId, toPhone, body, logger = console, logContext = null) {
  const record = (fields) =>
    logContext
      ? recordCampaignSmsSend(
          {
            accountId,
            campaignKind: logContext.campaignKind,
            campaignId: logContext.campaignId ?? null,
            contactId: logContext.contactId ?? null,
            phone: toPhone || null,
            ...fields
          },
          logger
        )
      : Promise.resolve(false);
  const recordSkip = (failureCategory, errorMessage) =>
    record({ status: "failed", failureCategory, errorMessage });

  if (!db.useDb()) {
    logger?.warn?.({ accountId }, "Campaign SMS skipped: database required for quota");
    await recordSkip(FAILURE_CATEGORIES.FEATURE_DISABLED, "Database required for campaign SMS quota");
    return false;
  }
  if (!isCampaignSmsFeatureEnabled()) {
    logger?.warn?.({ accountId }, "Campaign SMS skipped: set CAMPAIGN_SMS_ENABLED=true and Twilio env vars");
    await recordSkip(FAILURE_CATEGORIES.FEATURE_DISABLED, "Campaign SMS feature not enabled");
    return false;
  }
  const business = await getBusiness(accountId);
  if (!business?.isPro) {
    await recordSkip(FAILURE_CATEGORIES.NOT_PRO, "Business is not on Replyr Pro");
    return false;
  }
  const monthKey = getCurrentMonthKey();
  // Normalize typographic characters so copy stays GSM-7 where possible,
  // then meter by actual segment count (1 credit = 1 segment).
  const smsBody = normalizeForSms(body);
  const credits = Math.max(1, countSmsSegments(smsBody).segments);
  const billable = !!business.stripeCustomerId;
  const includedCredits = getIncludedSmsForTier(normalizeProTier(business.proTier));
  const cap = billable ? Infinity : includedCredits;

  const newCount = await db.incrementProSmsUsageIfUnderCap(accountId, monthKey, cap, credits);
  if (newCount == null) {
    logger?.warn?.({ accountId, cap }, "Campaign SMS skipped: included SMS credits exhausted (not billable for overage)");
    await recordSkip(FAILURE_CATEGORIES.QUOTA, "Included SMS credits exhausted");
    return false;
  }
  // Overage portion of this send: credits landing beyond the tier's
  // included allowance. Derived from the atomic counter so concurrent
  // sends partition exactly.
  const overageCredits = overageCreditsForSend(newCount, credits, includedCredits);

  try {
    const message = await sendCampaignSms(toPhone, smsBody, { bypassCampaignSmsEnabled: true });
    if (overageCredits > 0) {
      try {
        await db.accrueProSmsOverage(accountId, monthKey, overageCredits);
      } catch (accrueErr) {
        // The SMS went out; a ledger write failure must not turn it into a
        // "failed" send. Usage count still shows the overage for reconcile.
        logger?.error?.({ err: accrueErr, accountId, overageCredits }, "SMS overage accrual failed after send");
      }
    }
    if (logContext?.stats) {
      logContext.stats.smsCreditsUsed = (logContext.stats.smsCreditsUsed || 0) + credits;
      logContext.stats.overageCredits = (logContext.stats.overageCredits || 0) + overageCredits;
    }
    await record({ status: "sent", twilioSid: message?.sid || null });
    return true;
  } catch (err) {
    await db.decrementProSmsUsage(accountId, monthKey, credits);
    const { category, errorCode, errorMessage } = categorizeSmsFailure(err, toPhone);
    await record({ status: "failed", failureCategory: category, errorCode, errorMessage });
    throw err;
  }
}

export { isSmsConfigured };
