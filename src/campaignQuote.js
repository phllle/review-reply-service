/**
 * Pre-send SMS quote for Pro campaigns: recipients × segments = credits,
 * minus included credits remaining, priced at the overage rate.
 *
 * Segments are computed on the rendered SMS body using the longest first
 * name among reachable recipients, so the quote is a safe upper bound —
 * the actual send can only come in at or under it (shorter names, failed
 * sends, and opt-outs all reduce the real charge).
 */

import { INCLUDED_SMS_CREDITS, OVERAGE_CENTS_PER_CREDIT } from "./proPlan.js";
import { countSmsSegments } from "./smsSegments.js";
import { normalizePhone } from "./campaignSms.js";
import { buildCampaignSmsBody, personalizeCampaignMessage } from "./proCampaigns.js";

/** Contacts that would actually receive an SMS: valid phone, not opted out
 *  (getProContactsForSending already excludes unsubscribed). */
export function reachableSmsRecipients(contacts) {
  return (contacts || []).filter((c) => c?.phone && normalizePhone(c.phone));
}

/**
 * @param {object} opts
 * @param {string} opts.messageText - campaign copy with {{first_name}}/{{offer}}
 * @param {string} [opts.offerText]
 * @param {object[]} opts.contacts - from db.getProContactsForSending
 * @param {number} opts.usedCredits - credits already used this month
 * @param {number} [opts.includedCredits] - tier's included credits (default Starter 500)
 * @param {boolean} opts.billable - Stripe customer on file (overage allowed)
 */
export function computeCampaignQuote({ messageText, offerText = "", contacts, usedCredits = 0, includedCredits = INCLUDED_SMS_CREDITS, billable = false }) {
  const recipients = reachableSmsRecipients(contacts);
  const longestFirstName = recipients.reduce(
    (longest, c) => ((c.firstName || "").length > longest.length ? c.firstName : longest),
    ""
  );
  const rendered = buildCampaignSmsBody(
    personalizeCampaignMessage(messageText, offerText, longestFirstName || "there")
  );
  const { segments, encoding } = countSmsSegments(rendered);
  const segmentsPerMessage = Math.max(1, segments);
  const totalCredits = recipients.length * segmentsPerMessage;
  const includedRemaining = Math.max(0, includedCredits - Math.max(0, usedCredits || 0));
  const overageCredits = Math.max(0, totalCredits - includedRemaining);
  const overageCents = overageCredits * OVERAGE_CENTS_PER_CREDIT;
  return {
    recipientCount: recipients.length,
    segmentsPerMessage,
    encoding,
    totalCredits,
    includedCredits,
    usedCredits: Math.max(0, usedCredits || 0),
    includedRemaining,
    overageCredits,
    overageCentsPerCredit: OVERAGE_CENTS_PER_CREDIT,
    overageCents,
    overageDollars: overageCents / 100,
    billable: !!billable,
    // Non-billable accounts hard-stop at the included credits: texts past
    // that point in the send will be skipped, not charged.
    willSkipBeyondIncluded: !billable && overageCredits > 0
  };
}
