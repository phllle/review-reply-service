import { test } from "node:test";
import assert from "node:assert/strict";

import { buildCampaignReportEmail } from "../src/campaignReport.js";

test("buildCampaignReportEmail: reports email + SMS counts and quota", () => {
  const { subject, text, html } = buildCampaignReportEmail({
    businessName: "Castle Nail Bar",
    campaignLabel: "Mothers Day campaign",
    stats: { contactsTotal: 150, emailSent: 148, smsSent: 92, smsAttempted: 95, smsFailed: 3 },
    quota: { included: 500, used: 300, remaining: 200 },
    manageUrl: "https://replyr.pro/connected?accountId=x"
  });
  assert.match(subject, /240 messages out/); // 148 + 92
  assert.match(text, /Castle Nail Bar/);
  assert.match(text, /148 emails sent/);
  assert.match(text, /92 SMS sent/);
  assert.match(text, /3 SMS not sent/);
  assert.match(text, /SMS credits this month: 300 of 500 included used · 200 remaining/);
  assert.match(html, /Manage your account/);
});

test("buildCampaignReportEmail: omits quota block when SMS not used", () => {
  const { text } = buildCampaignReportEmail({
    businessName: "X",
    campaignLabel: "Promo",
    stats: { contactsTotal: 40, emailSent: 40, smsSent: 0, smsAttempted: 0, smsFailed: 0 },
    quota: null,
    manageUrl: "https://replyr.pro/connected?accountId=x"
  });
  assert.doesNotMatch(text, /SMS credits this month/);
  assert.match(text, /40 emails sent/);
});

test("buildCampaignReportEmail: flags exhausted included credits", () => {
  const { text } = buildCampaignReportEmail({
    businessName: "X",
    campaignLabel: "Promo",
    stats: { contactsTotal: 600, emailSent: 600, smsSent: 500, smsAttempted: 600, smsFailed: 100 },
    quota: { included: 500, used: 500, remaining: 0 },
    manageUrl: "https://replyr.pro/connected?accountId=x"
  });
  assert.match(text, /100 SMS not sent/);
  assert.match(text, /Included credits are used up/);
});

test("buildCampaignReportEmail: singular grammar for one message", () => {
  const { subject, text } = buildCampaignReportEmail({
    businessName: "X",
    campaignLabel: "Promo",
    stats: { contactsTotal: 1, emailSent: 1, smsSent: 0, smsAttempted: 0, smsFailed: 0 },
    quota: null,
    manageUrl: "u"
  });
  assert.match(subject, /1 message out/);
  assert.match(text, /1 email sent/);
});

test("buildCampaignReportEmail: breaks down SMS failures when the send log has them", () => {
  const { text, html } = buildCampaignReportEmail({
    businessName: "Castle Nail Bar",
    campaignLabel: "Black Friday campaign",
    stats: { contactsTotal: 2380, emailSent: 0, smsSent: 1901, smsAttempted: 2150, smsFailed: 249 },
    quota: { included: 10000, used: 1987, remaining: 8013 },
    manageUrl: "https://replyr.pro/connected?accountId=x",
    failureBreakdown: {
      total: 249,
      invalidOrLandline: 180,
      optedOut: 41,
      malformed: 0,
      quota: 0,
      notPro: 0,
      featureDisabled: 0,
      otherPermanent: 0,
      transient: 28
    }
  });
  assert.match(text, /249 SMS not sent: 180 invalid or landline numbers, 41 opted out, 28 other errors/);
  assert.match(html, /249<\/strong> SMS not sent: 180 invalid or landline numbers, 41 opted out, 28 other errors/);
  assert.doesNotMatch(text, /no quota left or send error/);
});

test("buildCampaignReportEmail: keeps the aggregate line when no breakdown is available", () => {
  const { text } = buildCampaignReportEmail({
    businessName: "X",
    campaignLabel: "Promo",
    stats: { contactsTotal: 10, emailSent: 0, smsSent: 7, smsAttempted: 10, smsFailed: 3 },
    quota: null,
    manageUrl: "u",
    failureBreakdown: null
  });
  assert.match(text, /3 SMS not sent \(no quota left or send error\)/);
});

test("buildCampaignReportEmail: reports credits used and overage charge", () => {
  const { text, html } = buildCampaignReportEmail({
    businessName: "Castle Nail Bar",
    campaignLabel: "Christmas campaign",
    stats: {
      contactsTotal: 2411, emailSent: 0, smsSent: 1932, smsAttempted: 2181, smsFailed: 249,
      smsCreditsUsed: 3864, overageCredits: 3403
    },
    quota: { included: 500, used: 3903, remaining: 0 },
    manageUrl: "https://replyr.pro/connected?accountId=x"
  });
  assert.match(text, /3864 SMS credits used by this send/);
  assert.match(text, /3403 overage credits beyond your included 500 — \$102\.09 will be added to your next Replyr Pro invoice/);
  assert.match(html, /3403<\/strong> overage credits/);
  assert.match(html, /\$102\.09/);
});

test("buildCampaignReportEmail: surfaces email failures", () => {
  const { text, html } = buildCampaignReportEmail({
    businessName: "Castle Nail Bar",
    campaignLabel: "Christmas campaign",
    stats: { contactsTotal: 2385, emailSent: 0, emailFailed: 1200, smsSent: 1932, smsAttempted: 2181, smsFailed: 249 },
    quota: { included: 10000, used: 1971, remaining: 8029 },
    manageUrl: "https://replyr.pro/connected?accountId=x"
  });
  assert.match(text, /0 emails sent/);
  assert.match(text, /1200 emails failed to send/);
  assert.match(html, /1200<\/strong> emails failed to send/);
  assert.match(text, /just went out/);
});

test("buildCampaignReportEmail: all sends failed does not claim it went out", () => {
  const { subject, text, html } = buildCampaignReportEmail({
    businessName: "Castle Nail Bar",
    campaignLabel: 'Promo "Holiday Gift Card Deals"',
    stats: { contactsTotal: 2385, emailSent: 0, emailFailed: 1200, smsSent: 0, smsAttempted: 2155, smsFailed: 2155 },
    quota: { included: 10000, used: 1971, remaining: 8029 },
    manageUrl: "https://replyr.pro/connected?accountId=x"
  });
  assert.match(subject, /0 messages out/);
  assert.match(text, /did not go out/);
  assert.doesNotMatch(text, /just went out/);
  assert.match(html, /did not go out/);
});

test("buildCampaignReportEmail: no email-failure line when none failed", () => {
  const { text } = buildCampaignReportEmail({
    businessName: "X",
    campaignLabel: "Promo",
    stats: { contactsTotal: 40, emailSent: 40, emailFailed: 0, smsSent: 0, smsAttempted: 0, smsFailed: 0 },
    quota: null,
    manageUrl: "https://replyr.pro/connected?accountId=x"
  });
  assert.doesNotMatch(text, /failed to send/);
});
