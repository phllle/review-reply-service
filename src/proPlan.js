/**
 * Replyr Pro plans: three tiers, kept as-is (decided Dec 19, 2026; see
 * replyr-pro-sms-pricing-model.md) — Starter $39/mo, Growth $89/mo,
 * Scale $179/mo. What changed: the included SMS allowance counts credits
 * (1 credit = 1 SMS segment, see smsSegments.js), and sends past the
 * included amount bill at 3¢ per credit on every tier.
 */

export const PRO_SMS_TIERS = {
  starter: { includedSms: 500 },
  growth: { includedSms: 1500 },
  scale: { includedSms: 10000 }
};

export const OVERAGE_CENTS_PER_CREDIT = 3;

// Starter-tier included credits; kept for callers that need a default.
export const INCLUDED_SMS_CREDITS = PRO_SMS_TIERS.starter.includedSms;

/** Normalize a stored tier value; unknown values fall back to starter. */
export function normalizeProTier(value) {
  const tier = String(value || "starter").trim().toLowerCase();
  return PRO_SMS_TIERS[tier] ? tier : "starter";
}

/** Included SMS credits per month for a tier. */
export function getIncludedSmsForTier(tier) {
  return PRO_SMS_TIERS[normalizeProTier(tier)].includedSms;
}

export function getCurrentMonthKey(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

/**
 * Overage portion of one send, derived from the atomic usage counter:
 * credits landing beyond the tier's included allowance. Concurrent sends
 * partition exactly because each derives from its own post-increment count.
 */
export function overageCreditsForSend(newCount, credits, includedCredits) {
  return (
    Math.max(0, newCount - includedCredits) -
    Math.max(0, newCount - credits - includedCredits)
  );
}
