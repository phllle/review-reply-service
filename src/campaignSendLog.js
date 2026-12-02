/**
 * Replyr Pro: per-recipient campaign SMS send log.
 *
 * Every campaign SMS attempt (birthday / event / one-off) writes one row to
 * pro_campaign_sends (Postgres) or campaign-sends.json (file-store mode) so a
 * campaign's failures can be broken down by Twilio error code afterwards —
 * before this, sendCampaignSms discarded the Twilio SID and no error code was
 * ever stored, leaving only an aggregate "N not sent" counter.
 *
 * Writes are best-effort: recordCampaignSmsSend never throws, so a logging
 * problem can never break a campaign send.
 */

import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import * as db from "./db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_SENDS_PATH = path.resolve(__dirname, "..", "campaign-sends.json");

/** Twilio error codes that will never succeed on retry for that number. */
export const PERMANENT_TWILIO_ERROR_CODES = new Set([
  21211, // invalid 'To' number
  21614, // 'To' number is not a mobile number (landline)
  21610 // recipient opted out (STOP)
]);

export const FAILURE_CATEGORIES = {
  PERMANENT: "permanent",
  TRANSIENT: "transient",
  LOCAL_VALIDATION: "local_validation",
  QUOTA: "quota",
  NOT_PRO: "not_pro",
  FEATURE_DISABLED: "feature_disabled"
};

/**
 * Pure: categorize a failed send attempt.
 * - Numeric err.code → a Twilio API rejection: permanent for known-bad-number
 *   codes, transient otherwise.
 * - No numeric code and the stored phone can't normalize (same digit rule as
 *   normalizePhone in campaignSms.js: 10 digits, or 11 starting with 1) →
 *   local_validation; Twilio was never contacted.
 * - Anything else (network errors etc.) → transient.
 * @returns {{ category: string, errorCode: number|null, errorMessage: string|null }}
 */
export function categorizeSmsFailure(err, rawPhone) {
  const code = typeof err?.code === "number" ? err.code : null;
  const errorMessage = err?.message ? String(err.message) : null;
  if (code != null) {
    return {
      category: PERMANENT_TWILIO_ERROR_CODES.has(code)
        ? FAILURE_CATEGORIES.PERMANENT
        : FAILURE_CATEGORIES.TRANSIENT,
      errorCode: code,
      errorMessage
    };
  }
  const digits = typeof rawPhone === "string" ? rawPhone.replace(/\D/g, "") : "";
  const dialable = digits.length === 10 || (digits.length === 11 && digits.startsWith("1"));
  if (!dialable) {
    return { category: FAILURE_CATEGORIES.LOCAL_VALIDATION, errorCode: null, errorMessage };
  }
  return { category: FAILURE_CATEGORIES.TRANSIENT, errorCode: null, errorMessage };
}

function sendsFilePath() {
  return process.env.CAMPAIGN_SENDS_FILE
    ? path.resolve(process.env.CAMPAIGN_SENDS_FILE)
    : DEFAULT_SENDS_PATH;
}

async function readJsonSends() {
  try {
    const data = await fs.readFile(sendsFilePath(), "utf8");
    const parsed = JSON.parse(data);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function appendJsonSend(entry) {
  const rows = await readJsonSends();
  rows.push({
    accountId: entry.accountId,
    campaignKind: entry.campaignKind,
    campaignId: entry.campaignId != null ? String(entry.campaignId) : null,
    contactId: entry.contactId ?? null,
    phone: entry.phone || null,
    status: entry.status,
    twilioSid: entry.twilioSid || null,
    errorCode: entry.errorCode ?? null,
    errorMessage: entry.errorMessage || null,
    failureCategory: entry.failureCategory || null,
    createdAt: new Date().toISOString()
  });
  await fs.writeFile(sendsFilePath(), JSON.stringify(rows, null, 2), "utf8");
}

/**
 * Record one campaign SMS attempt. Best-effort — resolves false instead of
 * throwing when the write fails.
 * @param {object} entry - { accountId, campaignKind, campaignId?, contactId?, phone?, status, twilioSid?, errorCode?, errorMessage?, failureCategory? }
 * @returns {Promise<boolean>} true when the row was written
 */
export async function recordCampaignSmsSend(entry, logger = console) {
  try {
    if (!entry?.accountId || !entry?.campaignKind || !entry?.status) return false;
    if (db.useDb()) {
      await db.insertProCampaignSend(entry);
    } else {
      await appendJsonSend(entry);
    }
    return true;
  } catch (err) {
    logger?.warn?.({ err, accountId: entry?.accountId }, "Campaign send log write failed (non-fatal)");
    return false;
  }
}

/**
 * Pure: bucket failed send rows into owner-friendly groups for the campaign
 * report. Accepts rows in the db.js / JSON shape ({ status, errorCode,
 * failureCategory }); non-failed rows are ignored.
 */
export function bucketSendFailures(rows) {
  const buckets = {
    total: 0,
    invalidOrLandline: 0,
    optedOut: 0,
    malformed: 0,
    quota: 0,
    notPro: 0,
    featureDisabled: 0,
    otherPermanent: 0,
    transient: 0
  };
  for (const r of rows || []) {
    if (!r || (r.status && r.status !== "failed")) continue;
    buckets.total++;
    const code = r.errorCode != null ? Number(r.errorCode) : null;
    if (code === 21211 || code === 21614) buckets.invalidOrLandline++;
    else if (code === 21610) buckets.optedOut++;
    else if (r.failureCategory === FAILURE_CATEGORIES.LOCAL_VALIDATION) buckets.malformed++;
    else if (r.failureCategory === FAILURE_CATEGORIES.QUOTA) buckets.quota++;
    else if (r.failureCategory === FAILURE_CATEGORIES.NOT_PRO) buckets.notPro++;
    else if (r.failureCategory === FAILURE_CATEGORIES.FEATURE_DISABLED) buckets.featureDisabled++;
    else if (r.failureCategory === FAILURE_CATEGORIES.PERMANENT) buckets.otherPermanent++;
    else buckets.transient++;
  }
  return buckets;
}

/**
 * Failure buckets for one campaign run, read back from the send log.
 * Returns null when there were no failures (or the log can't be read), so
 * callers fall back to the plain aggregate line.
 */
export async function getCampaignFailureBreakdown(
  { accountId, campaignKind, campaignId = null, since = null },
  logger = console
) {
  try {
    let rows;
    if (db.useDb()) {
      rows = await db.getProCampaignSends({ accountId, campaignKind, campaignId, since });
    } else {
      const sinceMs = since ? new Date(since).getTime() : null;
      rows = (await readJsonSends()).filter(
        (r) =>
          r.accountId === accountId &&
          r.campaignKind === campaignKind &&
          (campaignId == null || String(r.campaignId) === String(campaignId)) &&
          (sinceMs == null || new Date(r.createdAt).getTime() >= sinceMs)
      );
    }
    const buckets = bucketSendFailures(rows);
    return buckets.total > 0 ? buckets : null;
  } catch (err) {
    logger?.warn?.({ err, accountId }, "Campaign failure breakdown unavailable (non-fatal)");
    return null;
  }
}
