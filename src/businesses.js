import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import * as db from "./db.js";
import { notifyTrialSignup } from "./signupNotify.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BUSINESSES_PATH = path.resolve(__dirname, "..", "businesses.json");

const DEFAULT_CONTACT = "us using the contact details on our Google Business listing";

/** Comma/space-separated Google account IDs that get base Replyr without trial/subscription (set REPLYR_GRATIS_ACCOUNT_IDS). */
export function isGratisAccount(accountId) {
  if (!accountId) return false;
  const raw = (process.env.REPLYR_GRATIS_ACCOUNT_IDS || "").trim();
  if (!raw) return false;
  const ids = new Set(raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean));
  return ids.has(String(accountId).trim());
}

/**
 * Admin-list view of a business. `gratisAccess` is the STORED per-business
 * flag only (what the Admin Gratis checkbox edits); env-granted complimentary
 * access (REPLYR_GRATIS_ACCOUNT_IDS) is reported separately as `gratisEnv`.
 * Merging the two made unticking Gratis appear not to persist on refresh for
 * env-listed accounts. Pure; `isGratis` injectable for tests.
 */
export function adminBusinessView(b, isGratis = isGratisAccount) {
  return {
    ...b,
    gratisAccess: !!b.gratisAccess,
    gratisEnv: !!isGratis(b.accountId)
  };
}

/**
 * Pure: should a PATCH /businesses save be rejected with TRIAL_ENDED?
 * Only ENABLING auto-reply (false -> true) is blocked for an expired-trial
 * business with no subscription, no resulting Gratis, and no resulting Pro.
 * Saves that merely keep auto-reply on (Admin always sends the row's current
 * checkbox state) or edit other fields must pass — otherwise unticking
 * Gratis itself deadlocks, since that save carries autoReplyEnabled: true
 * with nextGratis false. Ending complimentary leaves autoReplyEnabled true
 * in the DB; canAutoReply() is what stops the scheduler serving them.
 */
export function shouldBlockAutoReplyEnable({ existing, autoReplyEnabled, nextGratis, nextIsPro, now = new Date() }) {
  if (autoReplyEnabled !== true) return false;
  if (existing.autoReplyEnabled === true) return false; // keeping it on, not enabling
  const trialEnded = existing.trialEndsAt && new Date(existing.trialEndsAt) < now;
  return !!(trialEnded && !existing.subscribedAt && !nextGratis && !nextIsPro);
}

function getTrialEndsAtForNewBusiness() {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 30);
  return d.toISOString();
}

/** Map key for a business row. One Google account may have many locations. */
export function businessKey(accountId, locationId) {
  return `${accountId}::${locationId}`;
}

/**
 * Pure merge for an upsert. Per-location fields (name, contact, auto-reply,
 * notification, digest, place_id) come from the existing row at this exact
 * (accountId, locationId). Account-level billing fields (trial, subscription,
 * Stripe customer, Pro tier) are inherited from an existing sibling location
 * when this row is brand new — billing is per Google account, so a second
 * location starts out matching the account's billing without waiting for the
 * Stripe webhook. Does no IO; safe to unit-test.
 */
export function mergeBusinessUpsert(map, config, { now = new Date().toISOString() } = {}) {
  const key = businessKey(config.accountId, config.locationId);
  const existing = map[key] || {};
  const isNewRow = !existing.accountId;
  let billing = existing;
  if (isNewRow) {
    const sibling = Object.values(map).find(
      (b) => b && b.accountId === config.accountId && b.locationId !== config.locationId
    );
    if (sibling) billing = sibling;
  }
  // A genuinely new account (new row with no sibling to inherit from) starts a trial.
  const isNewAccount = isNewRow && billing === existing;
  return {
    accountId: config.accountId,
    locationId: config.locationId,
    name: config.name ?? existing.name ?? null,
    contact: config.contact ?? existing.contact ?? DEFAULT_CONTACT,
    autoReplyEnabled: config.autoReplyEnabled ?? existing.autoReplyEnabled ?? false,
    intervalMinutes: config.intervalMinutes ?? existing.intervalMinutes ?? 30,
    freeRepliesUsed: config.freeRepliesUsed ?? existing.freeRepliesUsed ?? (existing.freeReplyUsed ? 5 : 0),
    trialEndsAt: config.trialEndsAt ?? billing.trialEndsAt ?? (isNewAccount ? getTrialEndsAtForNewBusiness() : null),
    subscribedAt: config.subscribedAt ?? billing.subscribedAt ?? null,
    stripeCustomerId: config.stripeCustomerId ?? billing.stripeCustomerId ?? null,
    stripeSubscriptionId: config.stripeSubscriptionId ?? billing.stripeSubscriptionId ?? null,
    isPro: config.isPro ?? billing.isPro ?? false,
    // Complimentary BASE access set from the Admin page (account-level like
    // the other billing fields). Scheduler eligibility only — never Pro.
    gratisAccess: config.gratisAccess ?? billing.gratisAccess ?? false,
    proTier: config.proTier ?? billing.proTier ?? "starter",
    autoReplyMode: config.autoReplyMode ?? existing.autoReplyMode ?? "instant",
    notificationEmail: config.notificationEmail ?? existing.notificationEmail ?? null,
    weeklyDigestEnabled: config.weeklyDigestEnabled ?? existing.weeklyDigestEnabled ?? true,
    lastWeeklyDigestAt: config.lastWeeklyDigestAt ?? existing.lastWeeklyDigestAt ?? null,
    lastDigestRatingAvg: config.lastDigestRatingAvg ?? existing.lastDigestRatingAvg ?? null,
    placeId: config.placeId ?? existing.placeId ?? null,
    // Ads attribution (kit §7 step 2): first-touch values captured on the
    // landing page and passed in config at connect; never overwritten after.
    gclid: config.gclid ?? existing.gclid ?? null,
    gaClientId: config.gaClientId ?? existing.gaClientId ?? null,
    utmSource: config.utmSource ?? existing.utmSource ?? null,
    utmMedium: config.utmMedium ?? existing.utmMedium ?? null,
    utmCampaign: config.utmCampaign ?? existing.utmCampaign ?? null,
    landingPage: config.landingPage ?? existing.landingPage ?? null,
    signupAt: config.signupAt ?? existing.signupAt ?? (isNewAccount ? now : null),
    // Onboarding preview window (kit §13 Fix 2) — per-location settings state.
    previewUntil: config.previewUntil ?? existing.previewUntil ?? null,
    previewChoice: config.previewChoice ?? existing.previewChoice ?? null,
    firstReplyAt: config.firstReplyAt ?? existing.firstReplyAt ?? null,
    // Lifecycle emails + Stripe cancellation state — account-level like the
    // other billing fields, so a new location row inherits them from a sibling.
    trialNudgeSentAt: config.trialNudgeSentAt ?? billing.trialNudgeSentAt ?? null,
    trialEndingSentAt: config.trialEndingSentAt ?? billing.trialEndingSentAt ?? null,
    winbackSentAt: config.winbackSentAt ?? billing.winbackSentAt ?? null,
    subCancelledAt: config.subCancelledAt ?? billing.subCancelledAt ?? null,
    subAccessEndsAt: config.subAccessEndsAt ?? billing.subAccessEndsAt ?? null,
    // Website widget token + dunning stamp — account-level like the other
    // billing fields, so a new location row inherits them from a sibling.
    widgetToken: config.widgetToken ?? billing.widgetToken ?? null,
    dunningSentAt: config.dunningSentAt ?? billing.dunningSentAt ?? null,
    updatedAt: now
  };
}

/** True if trial is still active (no end date or end date in the future) */
export function isTrialActive(b, now = new Date()) {
  if (!b.trialEndsAt) return true;
  return new Date(b.trialEndsAt) > now;
}

/** True if business has an active subscription */
export function isSubscribed(b) {
  return !!(b.subscribedAt);
}

/**
 * Paid, Pro, or complimentary. Trial alone is not enough: unpaid signups use
 * the 5 free replies, not the scheduler backlog. Complimentary means either
 * the env list (REPLYR_GRATIS_ACCOUNT_IDS) or the per-business gratisAccess
 * flag set in Admin — both grant BASE auto-reply only; gratisAccess never
 * makes a business Pro (isPro is checked separately everywhere else).
 *
 * The SUBSCRIPTION path enforces the access-end date itself: subAccessEndsAt
 * records when a cancelled subscription's paid access runs out, and once it
 * has passed the business is not eligible even if subscribedAt is still set.
 * Normally the Stripe subscription.deleted webhook clears subscribedAt at
 * period end — but if that webhook is ever missed, this check is what stops
 * the business from receiving free service forever. A future subAccessEndsAt
 * (cancel-at-period-end) stays eligible until the date passes. Pro and
 * gratis are operator-granted and are NOT subject to the date.
 */
export function canAutoReply(b, { isGratis = isGratisAccount, now = new Date() } = {}) {
  if (!b) return false;
  if (!!b.isPro || b.gratisAccess === true || isGratis(b.accountId)) return true;
  if (!isSubscribed(b)) return false;
  if (b.subAccessEndsAt) {
    const endsAt = new Date(b.subAccessEndsAt);
    if (!Number.isNaN(endsAt.getTime()) && endsAt <= now) return false;
  }
  return true;
}

/**
 * Pure: filter a business map (or array) to rows eligible to auto-reply. isGratis
 * is injected so this stays free of env/IO for testing. Each location is judged
 * on its own auto_reply_enabled flag, so multiple locations under one account are
 * independent. An active trial is not eligible — only subscribed, Pro, or
 * complimentary (env list or the per-business gratisAccess flag). `now` is
 * passed through to canAutoReply so the subscription access-end date is
 * judged against the same instant.
 */
export function selectEnabledBusinesses(mapOrList, { isGratis = isGratisAccount, now = new Date() } = {}) {
  const list = Array.isArray(mapOrList) ? mapOrList : Object.values(mapOrList || {});
  return list.filter(
    (b) =>
      b &&
      b.autoReplyEnabled === true &&
      b.accountId &&
      b.locationId &&
      canAutoReply(b, { isGratis, now })
  );
}

async function readBusinesses() {
  if (db.useDb()) {
    return await db.getAllBusinessesFromDb();
  }
  try {
    const data = await fs.readFile(BUSINESSES_PATH, "utf8");
    return JSON.parse(data);
  } catch {
    return {};
  }
}

async function writeBusinesses(obj) {
  if (db.useDb()) {
    for (const config of Object.values(obj)) {
      await db.upsertBusinessInDb(config);
    }
    return;
  }
  await fs.writeFile(BUSINESSES_PATH, JSON.stringify(obj, null, 2), "utf8");
}

/** Get all businesses ("accountId::locationId" -> config), one entry per location. */
export async function getAllBusinesses() {
  return await readBusinesses();
}

/**
 * Get one business. With a locationId, returns that exact location. Without one,
 * returns the account's primary (first) location — the default for account-level
 * callers and single-location accounts. Billing fields mirror across an account's
 * locations, so account-level reads can safely use the primary.
 */
export async function getBusiness(accountId, locationId = null) {
  const all = await readBusinesses();
  if (locationId != null) return all[businessKey(accountId, locationId)] || null;
  const rows = Object.values(all).filter((b) => b && b.accountId === accountId);
  if (!rows.length) return null;
  rows.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  return rows[0];
}

/** Find a business by Google Place ID (attach-by-place for a second manager). */
export async function getBusinessByPlaceId(placeId) {
  if (!placeId) return null;
  if (db.useDb()) return await db.getBusinessByPlaceIdFromDb(placeId);
  const all = await readBusinesses();
  return Object.values(all).find((b) => b && b.placeId && b.placeId === placeId) || null;
}

/** Find a business by location id (fallback when place_id is missing). */
export async function getBusinessByLocationId(locationId) {
  if (!locationId) return null;
  if (db.useDb()) return await db.getBusinessByLocationIdFromDb(locationId);
  const all = await readBusinesses();
  return Object.values(all).find((b) => b && b.locationId && b.locationId === locationId) || null;
}

/** Find a business by its website-widget token (public embed lookup). */
export async function getBusinessByWidgetToken(token) {
  if (!token) return null;
  if (db.useDb()) return await db.getBusinessByWidgetTokenFromDb(token);
  const all = await readBusinesses();
  return Object.values(all).find((b) => b && b.widgetToken && b.widgetToken === token) || null;
}

/** All location rows for one Google account, primary (lowest id) first. */
export async function getBusinessesForAccount(accountId) {
  const all = await readBusinesses();
  return Object.values(all)
    .filter((b) => b && b.accountId === accountId)
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
}

/**
 * Create or update a business location. Keyed by (accountId, locationId) so a
 * second location INSERTs a new row instead of clobbering the first.
 * Config: { accountId, locationId, name?, contact?, autoReplyEnabled?, intervalMinutes?, autoReplyMode? }
 */
export async function upsertBusiness(config) {
  const all = await readBusinesses();
  const merged = mergeBusinessUpsert(all, config);
  const newSignup = isNewAccountSignup(all, config);
  let saved;
  if (db.useDb()) {
    saved = await db.upsertBusinessInDb(merged);
  } else {
    all[businessKey(config.accountId, config.locationId)] = merged;
    await writeBusinesses(all);
    saved = merged;
  }
  if (newSignup) {
    // Fire-and-forget: the operator email must never slow or fail the signup.
    // config.signupEmail is the owner's Google email (not persisted here).
    notifyTrialSignup({ ...merged, ...(saved || {}) }, { ownerEmail: config.signupEmail || null }).catch(() => {});
  }
  return saved;
}

/** Pure: true when no businesses row exists yet for this Google account. */
export function isNewAccountSignup(map, config) {
  if (!config?.accountId) return false;
  return !Object.values(map || {}).some((b) => b && b.accountId === config.accountId);
}

/**
 * Set notification_email only when it's currently empty. Used to auto-fill from
 * Google OAuth without overwriting a value the owner manually typed in. Applies
 * to every location row of the account whose email is still empty.
 *
 * @returns {Promise<boolean>} true if a value was set; false otherwise
 */
export async function setNotificationEmailIfEmpty(accountId, email) {
  if (!accountId || !email) return false;
  const trimmed = String(email).trim().toLowerCase();
  if (!trimmed) return false;
  if (db.useDb()) {
    const wrote = await db.setBusinessNotificationEmailIfEmpty(accountId, trimmed);
    return wrote;
  }
  const all = await readBusinesses();
  let changed = false;
  for (const [k, b] of Object.entries(all)) {
    if (b && b.accountId === accountId && !b.notificationEmail) {
      all[k] = { ...b, notificationEmail: trimmed, updatedAt: new Date().toISOString() };
      changed = true;
    }
  }
  if (!changed) return false;
  await writeBusinesses(all);
  return true;
}

/** Get accountId for a business with this stripeCustomerId (for webhook). */
export async function getAccountIdByStripeCustomerId(stripeCustomerId) {
  if (!stripeCustomerId) return null;
  if (db.useDb()) return await db.getAccountIdByStripeCustomerId(stripeCustomerId);
  const all = await readBusinesses();
  const found = Object.values(all).find((b) => b.stripeCustomerId === stripeCustomerId);
  return found?.accountId ?? null;
}

/** Businesses with auto-reply on that are paid, Pro, or complimentary. Trials are excluded. */
export async function getEnabledBusinesses() {
  return selectEnabledBusinesses(await readBusinesses());
}

export { DEFAULT_CONTACT };
