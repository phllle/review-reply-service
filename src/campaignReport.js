/**
 * Post-campaign summary email to the business OWNER (transactional receipt for a
 * send they just triggered). Reports submitted stats — contacts reached, email
 * vs SMS counts, SMS segments used, monthly quota remaining — plus, when the
 * campaign send log has them, a breakdown of SMS failures by cause (invalid
 * numbers, opt-outs, quota, ...). Delivery/cost stats are still out of scope
 * (Twilio reports those asynchronously).
 *
 * Sent for discrete campaigns (event, one-off). Birthday is a continuous daily
 * automation, so its activity is summarized in the weekly digest instead.
 */

import * as db from "./db.js";
import { getBusiness } from "./businesses.js";
import { getCurrentMonthKey, getIncludedSmsForTier, normalizeProTier, OVERAGE_CENTS_PER_CREDIT } from "./proPlan.js";

const RESEND_API_KEY = process.env.RESEND_API_KEY?.trim();
const FROM_EMAIL = process.env.ALERT_FROM_EMAIL?.trim() || "Replyr <hello@replyr.pro>";
const BASE_URL = ((process.env.BASE_URL || "").trim() || "http://localhost:3000").replace(/\/$/, "");

function escapeHtml(s) {
  if (typeof s !== "string") return "";
  const d = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
  return s.replace(/[&<>"]/g, (c) => d[c]);
}

/**
 * Owner-friendly phrase for failure buckets from the campaign send log
 * (bucketSendFailures in campaignSendLog.js). Returns "" when there is
 * nothing to break down. Pure/testable.
 */
export function formatFailureBreakdown(b) {
  if (!b || !(b.total > 0)) return "";
  const parts = [];
  if (b.invalidOrLandline > 0) parts.push(`${b.invalidOrLandline} invalid or landline number${b.invalidOrLandline === 1 ? "" : "s"}`);
  if (b.optedOut > 0) parts.push(`${b.optedOut} opted out`);
  if (b.malformed > 0) parts.push(`${b.malformed} bad phone number${b.malformed === 1 ? "" : "s"} on file`);
  if (b.quota > 0) parts.push(`${b.quota} over the included SMS credits`);
  if (b.notPro > 0) parts.push(`${b.notPro} skipped (not on Replyr Pro)`);
  if (b.featureDisabled > 0) parts.push(`${b.featureDisabled} skipped (texting not enabled)`);
  const other = (b.otherPermanent || 0) + (b.transient || 0);
  if (other > 0) parts.push(`${other} other error${other === 1 ? "" : "s"}`);
  return parts.join(", ");
}

/**
 * Build the campaign report email. Pure/testable.
 * @param {object} opts - { businessName, campaignLabel, stats, quota, manageUrl, failureBreakdown }
 *   stats: { contactsTotal, emailSent, emailFailed?, smsSent, smsAttempted,
 *            smsFailed, smsCreditsUsed?, overageCredits? }
 *   quota: { included, used, remaining } in SMS credits | null (null when SMS not used/available)
 *   failureBreakdown: buckets from bucketSendFailures() | null (null → plain aggregate line)
 */
export function buildCampaignReportEmail({ businessName = "your business", campaignLabel = "Your campaign", stats, quota, manageUrl, failureBreakdown = null }) {
  const s = stats || {};
  const messagesOut = (s.emailSent || 0) + (s.smsSent || 0);
  const subject = `${campaignLabel} sent — ${messagesOut} message${messagesOut === 1 ? "" : "s"} out`;
  // When nothing went out but sends were attempted and failed, don't claim
  // the campaign "just went out" (Castle's 0-email campaigns hid exactly
  // this behind a success-sounding report).
  const nothingOut = messagesOut === 0 && ((s.emailFailed || 0) + (s.smsFailed || 0)) > 0;
  const breakdownText = formatFailureBreakdown(failureBreakdown);

  const lines = [
    nothingOut
      ? `${campaignLabel} did not go out for ${businessName} — every attempted send failed.`
      : `${campaignLabel} just went out for ${businessName}.`,
    ``,
    `• ${s.emailSent || 0} email${s.emailSent === 1 ? "" : "s"} sent`
  ];
  if (s.emailFailed > 0) {
    lines.push(`• ${s.emailFailed} email${s.emailFailed === 1 ? "" : "s"} failed to send`);
  }
  lines.push(`• ${s.smsSent || 0} SMS sent`);
  if (s.smsFailed > 0) {
    lines.push(
      breakdownText
        ? `• ${s.smsFailed} SMS not sent: ${breakdownText}`
        : `• ${s.smsFailed} SMS not sent (no quota left or send error)`
    );
  }
  lines.push(`• ${s.contactsTotal || 0} contacts in your list`);
  const overageCharge = ((s.overageCredits || 0) * OVERAGE_CENTS_PER_CREDIT) / 100;
  if (s.smsCreditsUsed > 0) {
    lines.push(
      `• ${s.smsCreditsUsed} SMS credit${s.smsCreditsUsed === 1 ? "" : "s"} used by this send (1 credit = 1 text segment)`
    );
  }
  if (s.overageCredits > 0) {
    lines.push(
      `• ${s.overageCredits} overage credit${s.overageCredits === 1 ? "" : "s"} beyond your included ${quota?.included ?? 500} — $${overageCharge.toFixed(2)} will be added to your next Replyr Pro invoice`
    );
  }
  if (quota) {
    lines.push(``, `SMS credits this month: ${quota.used} of ${quota.included} included used · ${quota.remaining} remaining`);
    if (quota.remaining <= 0) {
      lines.push(`Included credits are used up — further texts this month are billed at 3¢ per credit.`);
    }
  }
  lines.push(``, `Manage your account: ${manageUrl}`, ``, `— Replyr`);
  const text = lines.join("\n");

  const creditsHtml =
    s.smsCreditsUsed > 0
      ? `<li><strong>${s.smsCreditsUsed}</strong> SMS credit${s.smsCreditsUsed === 1 ? "" : "s"} used by this send (1 credit = 1 text segment)</li>`
      : "";
  const overageHtml =
    s.overageCredits > 0
      ? `<li><strong>${s.overageCredits}</strong> overage credit${s.overageCredits === 1 ? "" : "s"} beyond your included ${quota?.included ?? 500} — <strong>$${overageCharge.toFixed(2)}</strong> added to your next Replyr Pro invoice</li>`
      : "";
  const quotaHtml = quota
    ? `<p style="margin:16px 0 0;font-size:13px;color:#b8b6bf;">SMS credits this month: <strong style="color:#f0ede8;">${quota.used}</strong> of ${quota.included} included used · <strong style="color:#f0ede8;">${quota.remaining}</strong> remaining${
        quota.remaining <= 0 ? `<br><span style="color:#f5a55c;">Included credits used up — further texts this month are billed at 3¢ per credit.</span>` : ""
      }</p>`
    : "";
  const emailFailedHtml =
    s.emailFailed > 0
      ? `<li><strong>${s.emailFailed}</strong> email${s.emailFailed === 1 ? "" : "s"} failed to send</li>`
      : "";
  const smsFailedHtml =
    s.smsFailed > 0
      ? `<li><strong>${s.smsFailed}</strong> SMS not sent${breakdownText ? `: ${escapeHtml(breakdownText)}` : " (no quota left or send error)"}</li>`
      : "";
  const html = `
<div style="max-width:520px;margin:0 auto;font-family:-apple-system,system-ui,sans-serif;background:#0f0f11;color:#f0ede8;padding:28px 24px;border-radius:16px;">
  <div style="font-size:15px;font-weight:700;margin-bottom:18px;">💬 Replyr</div>
  <p style="margin:0 0 14px;font-size:15px;"><strong>${escapeHtml(campaignLabel)}</strong> ${nothingOut ? "did not go out" : "just went out"} for <strong>${escapeHtml(businessName)}</strong>.${nothingOut ? " Every attempted send failed." : ""}</p>
  <ul style="margin:0;padding-left:18px;color:#b8b6bf;line-height:1.8;font-size:14px;">
    <li><strong>${s.emailSent || 0}</strong> email${s.emailSent === 1 ? "" : "s"} sent</li>
    ${emailFailedHtml}
    <li><strong>${s.smsSent || 0}</strong> SMS sent</li>
    ${smsFailedHtml}
    <li>${s.contactsTotal || 0} contacts in your list</li>
    ${creditsHtml}
    ${overageHtml}
  </ul>
  ${quotaHtml}
  <p style="margin:22px 0 0;"><a href="${escapeHtml(manageUrl)}" style="display:inline-block;background:#4a9eff;color:#0f0f11;text-decoration:none;font-weight:700;padding:11px 20px;border-radius:10px;font-size:14px;">Manage your account</a></p>
  <p style="margin-top:20px;font-size:12px;color:#7a7880;">— Replyr</p>
</div>`;
  return { subject, text, html };
}

async function sendOwnerEmail({ to, subject, text, html }) {
  if (!RESEND_API_KEY) throw new Error("RESEND_API_KEY is not set");
  const email = (to || "").trim().toLowerCase();
  if (!email) throw new Error("Missing owner email");
  const { Resend } = await import("resend");
  const resend = new Resend(RESEND_API_KEY);
  const { error } = await resend.emails.send({ from: FROM_EMAIL, to: [email], subject, text, html });
  if (error) throw new Error(error.message);
  return { ok: true };
}

/**
 * Send a post-campaign report to the owner. Best-effort: logs and swallows on
 * failure so a report problem never breaks the campaign send path.
 * @param {object} opts - { business, campaignLabel, stats, failureBreakdown, logger }
 */
export async function sendCampaignReport({ business, campaignLabel, stats, failureBreakdown = null, logger = console }) {
  try {
    const ownerEmail = (business?.notificationEmail || "").trim();
    if (!ownerEmail || !RESEND_API_KEY) return { sent: false, reason: "no-email-or-resend" };

    // Only include a quota block if this campaign actually attempted SMS.
    let quota = null;
    if ((stats?.smsAttempted || 0) > 0 && db.useDb()) {
      const monthKey = getCurrentMonthKey();
      const included = getIncludedSmsForTier(normalizeProTier(business.proTier));
      const used = await db.getProSmsUsage(business.accountId, monthKey);
      quota = { included, used, remaining: Math.max(0, included - used) };
    }

    const manageUrl = `${BASE_URL}/connected?accountId=${encodeURIComponent(business.accountId)}`;
    const { subject, text, html } = buildCampaignReportEmail({
      businessName: business.name || "your business",
      campaignLabel,
      stats,
      quota,
      manageUrl,
      failureBreakdown
    });
    await sendOwnerEmail({ to: ownerEmail, subject, text, html });
    logger?.info?.({ accountId: business.accountId, campaignLabel }, "Campaign report sent");
    return { sent: true };
  } catch (err) {
    logger?.error?.({ err, accountId: business?.accountId }, "Campaign report failed (non-fatal)");
    return { sent: false, reason: "error" };
  }
}
