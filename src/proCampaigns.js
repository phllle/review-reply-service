/**
 * Replyr Pro: campaign logic – events calendar, birthday-today filter, send helpers.
 * Requires DB (db.useDb()).
 */

import * as db from "./db.js";
import { sendCampaignEmail } from "./campaignEmail.js";
import { sendCampaignSms, sendProCampaignSms, isCampaignSmsFeatureEnabled, isSmsConfigured } from "./campaignSms.js";
import { getCampaignFailureBreakdown } from "./campaignSendLog.js";
import { getBusiness } from "./businesses.js";
import { sendCampaignReport } from "./campaignReport.js";
import { normalizeForSms } from "./smsSegments.js";
import { billSmsOverage } from "./smsOverageBilling.js";

export const SMS_STOP_FOOTER = " Reply STOP to opt out.";

// Major US events: key, name, and a function (year) -> send date (YYYY-MM-DD)
const EVENT_RULES = [
  { key: "valentines_day", name: "Valentine's Day", getDate: (y) => `${y}-02-14` },
  { key: "presidents_day", name: "Presidents Day", getDate: (y) => getNthWeekdayInMonth(y, 2, 1, 1) }, // 3rd Mon Feb
  { key: "lunar_new_year", name: "Lunar New Year", getDate: (y) => lunarNewYear(y) },
  { key: "easter", name: "Easter", getDate: (y) => easter(y) },
  { key: "mothers_day", name: "Mothers Day", getDate: (y) => getNthWeekdayInMonth(y, 5, 0, 2) }, // 2nd Sun May
  { key: "memorial_day", name: "Memorial Day", getDate: (y) => getLastWeekdayInMonth(y, 5, 1) },
  { key: "fathers_day", name: "Fathers Day", getDate: (y) => getNthWeekdayInMonth(y, 6, 0, 3) },
  { key: "independence_day", name: "Independence Day", getDate: (y) => `${y}-07-04` },
  { key: "labor_day", name: "Labor Day", getDate: (y) => getNthWeekdayInMonth(y, 9, 1, 1) },
  { key: "halloween", name: "Halloween", getDate: (y) => `${y}-10-31` },
  { key: "thanksgiving", name: "Thanksgiving", getDate: (y) => getNthWeekdayInMonth(y, 11, 4, 4) },
  { key: "black_friday", name: "Black Friday", getDate: (y) => dayAfterThanksgiving(y) },
  { key: "christmas", name: "Christmas", getDate: (y) => `${y}-12-25` },
  { key: "new_year", name: "New Year", getDate: (y) => `${y}-01-01` }
];

function getNthWeekdayInMonth(year, month, dayOfWeek, n) {
  // dayOfWeek 0=Sun, 1=Mon, ...
  let d = new Date(year, month - 1, 1);
  let count = 0;
  while (d.getMonth() === month - 1) {
    if (d.getDay() === dayOfWeek) {
      count++;
      if (count === n) return d.toISOString().slice(0, 10);
    }
    d.setDate(d.getDate() + 1);
  }
  return null;
}

function getLastWeekdayInMonth(year, month, dayOfWeek) {
  let d = new Date(year, month, 0);
  while (d.getDay() !== dayOfWeek) d.setDate(d.getDate() - 1);
  return d.toISOString().slice(0, 10);
}

function dayAfterThanksgiving(year) {
  const th = getNthWeekdayInMonth(year, 11, 4, 4);
  if (!th) return null;
  const d = new Date(th);
  d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
}

function easter(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  const d2 = new Date(year, month - 1, day);
  return d2.toISOString().slice(0, 10);
}

function lunarNewYear(year) {
  // Approximate: usually late Jan / early Feb
  const approx = new Date(year, 0, 21);
  const day = approx.getDate() + ((year - 2024) % 12) * 2;
  approx.setDate(Math.min(28, day));
  return approx.toISOString().slice(0, 10);
}

/** Get send date (YYYY-MM-DD) for an event in a given year. */
export function getEventSendDate(eventKey, eventYear) {
  const rule = EVENT_RULES.find((e) => e.key === eventKey);
  return rule ? rule.getDate(eventYear) : null;
}

/** Get upcoming events with send date and prompt date (2 weeks before). */
export function getUpcomingEvents(withinDays = 90) {
  const today = new Date();
  const end = new Date(today);
  end.setDate(end.getDate() + withinDays);
  const year = today.getFullYear();
  const out = [];
  for (const rule of EVENT_RULES) {
    const sendDate = rule.getDate(year);
    if (!sendDate) continue;
    const d = new Date(sendDate);
    if (d < today) {
      const nextYear = rule.getDate(year + 1);
      if (nextYear) out.push({ key: rule.key, name: rule.name, sendDate: nextYear, promptDate: addDays(nextYear, -14) });
    } else if (d <= end) {
      out.push({ key: rule.key, name: rule.name, sendDate, promptDate: addDays(sendDate, -14) });
    }
  }
  out.sort((a, b) => a.sendDate.localeCompare(b.sendDate));
  return out;
}

function addDays(isoDate, days) {
  const d = new Date(isoDate);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Given event date (YYYY-MM-DD) and send_days_before, return the date we should send (event date minus days). */
export function getSendDateForEvent(eventDateIso, sendDaysBefore = 14) {
  return addDays(eventDateIso, -Number(sendDaysBefore));
}

/** Parse birthday string (YYYY-MM-DD, MM-DD, MM/DD, or MM/DD/YY) to { month, day }. */
function parseBirthday(birthday) {
  if (!birthday || typeof birthday !== "string") return null;
  const s = birthday.trim().replace(/\//g, "-");
  const parts = s.split("-").map((p) => parseInt(p, 10)).filter((n) => !Number.isNaN(n));
  if (parts.length >= 2) {
    let month, day;
    if (parts.length === 2) {
      month = parts[0];
      day = parts[1];
    } else {
      if (parts[0] > 31) {
        month = parts[1];
        day = parts[2];
      } else {
        month = parts[0];
        day = parts[1];
      }
    }
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return { month, day };
  }
  return null;
}

/** Check if birthday (month, day) is today. */
function isBirthdayToday(month, day) {
  const t = new Date();
  return t.getMonth() + 1 === month && t.getDate() === day;
}

/** Get contacts whose birthday is today (month/day match). */
export function filterContactsWithBirthdayToday(contacts) {
  return contacts.filter((c) => {
    const b = parseBirthday(c.birthday);
    return b && isBirthdayToday(b.month, b.day);
  });
}

/** Get contacts whose birthday matches the given date (month/day). asOfDate: YYYY-MM-DD string. */
export function filterContactsByBirthdayDate(contacts, asOfDate) {
  if (!asOfDate || typeof asOfDate !== "string") return filterContactsWithBirthdayToday(contacts);
  const [y, m, d] = asOfDate.trim().split(/[-/]/).map((n) => parseInt(n, 10));
  const month = m >= 1 && m <= 12 ? m : null;
  const day = d >= 1 && d <= 31 ? d : null;
  if (month == null || day == null) return filterContactsWithBirthdayToday(contacts);
  return contacts.filter((c) => {
    const b = parseBirthday(c.birthday);
    return b && b.month === month && b.day === day;
  });
}

/** Personalize message: replace {{first_name}} and {{offer}}. */
export function personalizeBirthdayMessage(messageText, offerText, firstName) {
  let s = (messageText || "").replace(/\{\{first_name\}\}/gi, firstName || "there").replace(/\{\{name\}\}/gi, firstName || "there");
  s = s.replace(/\{\{offer\}\}/gi, offerText || "");
  return s;
}

/**
 * Format saved campaign copy for SMS: keep paragraph breaks (blank lines), collapse
 * spaces within a line. SMS has no subject line — drop a leading "Subject: …" line
 * when the draft was written like an email.
 */
function formatBodyForSms(text) {
  const lines = (text || "").replace(/\r\n/g, "\n").split("\n");
  if (lines.length && /^\s*subject\s*:/i.test(lines[0])) {
    lines.shift();
    while (lines.length && !lines[0].trim()) lines.shift();
  }
  const paragraphs = [];
  let current = [];
  for (const line of lines) {
    if (!line.trim()) {
      if (current.length) {
        paragraphs.push(current.join(" "));
        current = [];
      }
    } else {
      current.push(line.replace(/\s+/g, " ").trim());
    }
  }
  if (current.length) paragraphs.push(current.join(" "));
  return paragraphs.map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n\n");
}

/**
 * Turn long message into SMS-friendly text: single line, max length.
 * Normalizes typographic characters first (smart quotes, dashes, ellipsis)
 * so the copy stays GSM-7; truncation uses "..." — a literal "…" would
 * force UCS-2 encoding and triple the segment count.
 */
function toSmsFriendly(longText, maxChars = 280) {
  if (!longText || typeof longText !== "string") return "";
  const oneLine = normalizeForSms(longText).replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxChars) return oneLine;
  const cut = oneLine.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  const truncated = lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut;
  return truncated.replace(/\s+$/, "") + "...";
}

/** Personalize campaign copy for one recipient ({{offer}}, then {{first_name}}/{{name}}). */
export function personalizeCampaignMessage(messageText, offerText, firstName) {
  return (messageText || "")
    .replace(/\{\{offer\}\}/gi, offerText || "")
    .replace(/\{\{first_name\}\}/gi, firstName || "there")
    .replace(/\{\{name\}\}/gi, firstName || "there");
}

/**
 * Render the exact SMS body a campaign send uses for already-personalized
 * copy: formatted, normalized, truncated to 160 chars, STOP footer appended.
 * The pre-send quote renders through this same path so quote == send.
 */
export function buildCampaignSmsBody(personalizedText) {
  return toSmsFriendly(formatBodyForSms(personalizedText), 160) + SMS_STOP_FOOTER;
}

/** Send birthday emails for one business (called by scheduler). Optional asOfDate (YYYY-MM-DD) for testing. */
export async function sendBirthdayCampaignsForAccount(accountId, logger = console, asOfDate = null) {
  if (!db.useDb()) return { sent: 0 };
  const settings = await db.getProBirthdaySettings(accountId);
  if (!settings || !settings.enabled || !settings.messageText) return { sent: 0 };
  const business = await getBusiness(accountId);
  if (!business?.isPro) return { sent: 0 };
  const contacts = await db.getProContactsForSending(accountId);
  const birthdayContacts = asOfDate
    ? filterContactsByBirthdayDate(contacts, asOfDate)
    : filterContactsWithBirthdayToday(contacts);
  if (!birthdayContacts.length) return { sent: 0 };
  const businessName = business.name || "This business";
  const replyTo = business.contact?.match(/\S+@\S+/) ? business.contact : undefined;
  let sent = 0;
  const sendEmail = settings.sendEmail !== false;
  const sendSms = settings.sendSms !== false && isCampaignSmsFeatureEnabled();
  for (const c of birthdayContacts) {
    try {
      const body = personalizeBirthdayMessage(settings.messageText, settings.offerText, c.firstName);
      if (sendEmail && c.email) {
        await sendCampaignEmail({
          to: c.email,
          subject: `${businessName} – Happy Birthday!`,
          bodyContent: body,
          businessName,
          accountId,
          replyTo
        });
        sent++;
        logger?.info?.({ accountId, email: c.email }, "Birthday email sent");
      }
      if (sendSms && c.phone && isSmsConfigured()) {
        const fullSmsBody = buildCampaignSmsBody(body);
        try {
          const ok = await sendProCampaignSms(accountId, c.phone, fullSmsBody, logger, {
            campaignKind: "birthday",
            campaignId: null,
            contactId: c.id ?? null
          });
          if (ok) {
            sent++;
            logger?.info?.({ accountId, phone: c.phone }, "Birthday SMS sent");
          }
        } catch (smsErr) {
          logger?.error?.({ err: smsErr, accountId, phone: c.phone }, "Birthday SMS failed");
        }
      }
    } catch (err) {
      logger?.error?.({ err, accountId, email: c.email }, "Birthday email failed");
    }
  }
  await billSmsOverage({ accountId, business, logger });
  return { sent };
}

/** Send event campaign for one business (called by scheduler when send_date is today). */
export async function sendEventCampaignForAccount(accountId, eventKey, eventYear, logger = console) {
  if (!db.useDb()) return { sent: 0 };
  const campaign = await db.getProEventCampaign(accountId, eventKey, eventYear);
  if (!campaign || campaign.status !== "confirmed" || campaign.sentAt) return { sent: 0 };
  const business = await getBusiness(accountId);
  if (!business?.isPro) return { sent: 0 };
  const contacts = await db.getProContactsForSending(accountId);
  if (!contacts.length) {
    await db.markProEventCampaignSent(accountId, eventKey, eventYear);
    return { sent: 0 };
  }
  const eventRule = EVENT_RULES.find((e) => e.key === eventKey);
  const eventName = eventRule ? eventRule.name : eventKey.replace(/_/g, " ");
  const businessName = business.name || "This business";
  const replyTo = business.contact?.match(/\S+@\S+/) ? business.contact : undefined;
  const subject = `${businessName} – ${eventName}`;
  const campaignId = `${eventKey}:${eventYear}`;
  const runStartedAt = new Date();
  let sent = 0;
  const stats = { contactsTotal: contacts.length, emailSent: 0, emailFailed: 0, smsSent: 0, smsAttempted: 0, smsFailed: 0, smsCreditsUsed: 0, overageCredits: 0 };
  const sendEmail = campaign.sendEmail !== false;
  const sendSms = campaign.sendSms !== false && isCampaignSmsFeatureEnabled();
  for (const c of contacts) {
    try {
      const personalized = personalizeCampaignMessage(campaign.messageText, campaign.offerText, c.firstName);
      if (sendEmail && c.email) {
        try {
          await sendCampaignEmail({ to: c.email, subject, bodyContent: personalized, businessName, accountId, replyTo });
          sent++;
          stats.emailSent++;
        } catch (emailErr) {
          // Counted for the campaign report; an email failure must not
          // skip this contact's SMS (previously it did, via the outer catch).
          stats.emailFailed++;
          logger?.error?.({ err: emailErr, accountId, email: c.email }, "Campaign email failed");
        }
      }
      if (sendSms && c.phone && isSmsConfigured()) {
        stats.smsAttempted++;
        const smsBody = buildCampaignSmsBody(personalized);
        try {
          const ok = await sendProCampaignSms(accountId, c.phone, smsBody, logger, {
            campaignKind: "event",
            campaignId,
            contactId: c.id ?? null,
            stats
          });
          if (ok) {
            sent++;
            stats.smsSent++;
            logger?.info?.({ accountId, phone: c.phone }, "Event SMS sent");
          } else {
            stats.smsFailed++;
          }
        } catch (smsErr) {
          stats.smsFailed++;
          logger?.error?.({ err: smsErr, accountId, phone: c.phone }, "Event SMS failed");
        }
      }
    } catch (err) {
      logger?.error?.({ err, accountId, email: c.email }, "Event email failed");
    }
  }
  await db.markProEventCampaignSent(accountId, eventKey, eventYear);
  logger?.info?.({ accountId, eventKey, sent }, "Event campaign sent");
  await billSmsOverage({ accountId, business, logger });
  const failureBreakdown = stats.smsFailed > 0
    ? await getCampaignFailureBreakdown({ accountId, campaignKind: "event", campaignId, since: runStartedAt }, logger)
    : null;
  await sendCampaignReport({ business, campaignLabel: `${eventName} campaign`, stats, failureBreakdown, logger });
  return { sent };
}

/**
 * Send one test email and/or SMS using saved event campaign copy (does not mark the campaign sent).
 * Recipients must be passed explicitly or fall back to env ALERT_EMAIL / ALERT_PHONE from the route.
 */
export async function sendProEventCampaignTest(accountId, eventKey, eventYear, opts = {}) {
  const { testEmail, testPhone, firstName = "Test", logger = console } = opts;
  if (!db.useDb()) throw new Error("Database required");
  const business = await getBusiness(accountId);
  if (!business?.isPro) throw new Error("Replyr Pro required");
  const campaign = await db.getProEventCampaign(accountId, eventKey, eventYear);
  if (!campaign || !String(campaign.messageText || "").trim()) {
    throw new Error("Save the event message first (confirm or save so the campaign body exists in the database).");
  }
  const eventRule = EVENT_RULES.find((e) => e.key === eventKey);
  const eventName = eventRule ? eventRule.name : eventKey.replace(/_/g, " ");
  const businessName = business.name || "This business";
  const replyTo = business.contact?.match(/\S+@\S+/) ? business.contact : undefined;
  const rawBody = (campaign.messageText || "").replace(/\{\{offer\}\}/gi, campaign.offerText || "");
  const personalized = rawBody.replace(/\{\{first_name\}\}/gi, firstName || "there");
  const subject = `[TEST] ${businessName} – ${eventName}`;
  const emailIntro = "This is a test send from Replyr — your customer list was not messaged.\n\n";
  const emailBody = emailIntro + personalized;
  const sendEmail = campaign.sendEmail !== false;
  const sendSms = campaign.sendSms !== false;
  let emailSent = false;
  let smsSent = false;
  const emailTo = (testEmail || "").trim();
  const phoneTo = (testPhone || "").trim();
  if (sendEmail && emailTo) {
    try {
      await sendCampaignEmail({
        to: emailTo,
        subject,
        bodyContent: emailBody,
        businessName,
        accountId,
        replyTo
      });
      emailSent = true;
      logger?.info?.({ accountId, eventKey, emailTo }, "Event test email sent");
    } catch (err) {
      logger?.error?.({ err, accountId }, "Event test email failed");
      throw err;
    }
  }
  if (sendSms && phoneTo) {
    if (!isSmsConfigured()) {
      if (!emailSent) {
        throw new Error(
          "SMS test requested but Twilio is not configured (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER), or add email= for an email-only test."
        );
      }
    } else {
      const smsBody = buildCampaignSmsBody("(TEST)\n\n" + personalized);
      try {
        await sendCampaignSms(phoneTo, smsBody, { bypassCampaignSmsEnabled: true });
        smsSent = true;
        logger?.info?.({ accountId, eventKey, phoneTo }, "Event test SMS sent");
      } catch (err) {
        logger?.error?.({ err, accountId }, "Event test SMS failed");
        throw err;
      }
    }
  }
  if (!emailSent && !smsSent) {
    throw new Error(
      "No test sent: turn on Send email and/or SMS on the event, save message text, and pass email=… and/or to=… (or set ALERT_EMAIL / ALERT_PHONE defaults)."
    );
  }
  return { emailSent, smsSent, subject };
}

/** Send one-off campaign (called by scheduler). campaignRow may include send_email, send_sms. */
export async function sendOneOffCampaign(id, accountId, subject, body, logger = console, campaignRow = {}) {
  const business = await getBusiness(accountId);
  if (!business?.isPro) return { sent: 0 };
  const contacts = await db.getProContactsForSending(accountId);
  const businessName = business.name || "This business";
  const replyTo = business.contact?.match(/\S+@\S+/) ? business.contact : undefined;
  const sendEmail = campaignRow.send_email !== false;
  const sendSms = campaignRow.send_sms !== false && isCampaignSmsFeatureEnabled();
  const campaignId = id != null ? String(id) : null;
  const runStartedAt = new Date();
  let sent = 0;
  const stats = { contactsTotal: contacts.length, emailSent: 0, emailFailed: 0, smsSent: 0, smsAttempted: 0, smsFailed: 0, smsCreditsUsed: 0, overageCredits: 0 };
  for (const c of contacts) {
    try {
      const personalized = personalizeCampaignMessage(body, "", c.firstName);
      if (sendEmail && c.email) {
        try {
          await sendCampaignEmail({ to: c.email, subject, bodyContent: personalized, businessName, accountId, replyTo });
          sent++;
          stats.emailSent++;
        } catch (emailErr) {
          // Counted for the campaign report; an email failure must not
          // skip this contact's SMS (previously it did, via the outer catch).
          stats.emailFailed++;
          logger?.error?.({ err: emailErr, accountId, email: c.email }, "Campaign email failed");
        }
      }
      if (sendSms && c.phone && isSmsConfigured()) {
        stats.smsAttempted++;
        const smsBody = buildCampaignSmsBody(personalized);
        try {
          const ok = await sendProCampaignSms(accountId, c.phone, smsBody, logger, {
            campaignKind: "one_off",
            campaignId,
            contactId: c.id ?? null,
            stats
          });
          if (ok) {
            sent++;
            stats.smsSent++;
            logger?.info?.({ accountId, phone: c.phone }, "One-off SMS sent");
          } else {
            stats.smsFailed++;
          }
        } catch (smsErr) {
          stats.smsFailed++;
          logger?.error?.({ err: smsErr, accountId, phone: c.phone }, "One-off SMS failed");
        }
      }
    } catch (err) {
      logger?.error?.({ err, accountId, email: c.email }, "One-off email failed");
    }
  }
  await db.markProOneOffCampaignSent(id);
  logger?.info?.({ accountId, id, sent }, "One-off campaign sent");
  await billSmsOverage({ accountId, business, logger });
  const failureBreakdown = stats.smsFailed > 0
    ? await getCampaignFailureBreakdown({ accountId, campaignKind: "one_off", campaignId, since: runStartedAt }, logger)
    : null;
  await sendCampaignReport({ business, campaignLabel: subject ? `Promo "${subject}"` : "One-off promo", stats, failureBreakdown, logger });
  return { sent };
}
