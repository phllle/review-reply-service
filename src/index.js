import "dotenv/config";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import pino from "pino";
import pinoHttp from "pino-http";
import rateLimit from "express-rate-limit";
import twilio from "twilio";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import * as db from "./db.js";
import { getAuthUrl, handleOAuthCallback, persistTokenForAccount, resolveAttachDecision, getTokenStatus, replyToReview, listAccounts, listLocations, listReviews, validateState } from "./google.js";
import {
  setSessionCookie,
  readSessionAccountId,
  isValidAdminRequest,
  isAdminSecretValid,
  setAdminCookie,
  clearAdminCookie,
  canAccessAccount,
  isValidTestRequest,
  signChoosePayload,
  verifyChoosePayload
} from "./sessionAuth.js";
import { processPendingReviews, startScheduler, getReplyText, addRepliedReviewId, getRepliedReviewIds } from "./auto.js";
import { FREE_REPLY_CAP, freeReplyEligibility, selectUnrepliedNewestFirst, freeRepliesToPost, reviewIdOf } from "./freeReply.js";
import {
  getAllBusinesses,
  getBusiness,
  getBusinessesForAccount,
  upsertBusiness,
  getAccountIdByStripeCustomerId,
  isGratisAccount,
  adminBusinessView,
  shouldBlockAutoReplyEnable,
  setNotificationEmailIfEmpty,
  getBusinessByPlaceId,
  getBusinessByLocationId
} from "./businesses.js";
import { replaceProContacts, getProContactsCount, getProContactsList, setProContactUnsubscribed } from "./proContacts.js";
import { parseProCsv, validateFile } from "./csvPro.js";
import { verifyUnsubscribeToken } from "./campaignEmail.js";
import { generateCampaignMessageWithClaude, generateOneOffWithClaude } from "./ai.js";
import {
  getUpcomingEvents,
  getEventSendDate,
  getSendDateForEvent,
  sendBirthdayCampaignsForAccount,
  sendEventCampaignForAccount,
  sendProEventCampaignTest,
  sendOneOffCampaign
} from "./proCampaigns.js";
import multer from "multer";
import Stripe from "stripe";
import { runWeeklyDigests, verifyDigestUnsubToken } from "./weeklyDigest.js";
import { runLifecycleEmails, cancellationPatchFromSubscription, handlePaymentFailed, dunningClearPatch } from "./lifecycleEmails.js";
import { getCurrentMonthKey, getIncludedSmsForTier, normalizeProTier, OVERAGE_CENTS_PER_CREDIT } from "./proPlan.js";
import { computeCampaignQuote } from "./campaignQuote.js";
import * as sentry from "./sentry.js";
import {
  getProPriceIds,
  subscriptionHasProPrice as proPriceMatches,
  getProTierFromSubscription as proTierFromSub
} from "./stripePricing.js";
import {
  findActiveSubscriptions,
  classifyCheckoutCompletion,
  cancelSubscriptionQuietly,
  subscriptionPriceIds
} from "./billingGuard.js";
import {
  resolveAccountForPayment,
  buildUnlinkedPaymentEmail,
  buildFallbackLinkEmail,
  sendBillingOperatorEmail,
  runBillingReconciliation
} from "./billingLink.js";
import { verifyCancelToken, previewUntilFrom, effectiveAutoReplyMode } from "./replyDelay.js";
import { googleTagHeadHtml, googleTagBootstrapJs } from "./analytics.js";
import { metaPixelHeadHtml, metaPixelBootstrapJs } from "./metaPixel.js";
import { attributionFromRequest } from "./attribution.js";
import { fireTrialStart, fireSubscriptionPaid, fireConnectStarted } from "./gaEvents.js";
import { fireMetaTrialStart } from "./metaEvents.js";
import { sendWelcomeEmail } from "./onboardingEmails.js";
import { verticalPageHtml } from "./views/verticalPages.js";
import { publicContactEmail, publicContactMailtoHref } from "./publicContact.js";
import { registerReviewFeed } from "./reviewFeed.js";
import { registerReviewRequests } from "./reviewRequests.js";
import { registerReviewWidget, ensureWidgetToken } from "./reviewWidget.js";
import { registerReviewCard } from "./reviewCard.js";
import { registerSampleRepliesRoutes } from "./sampleReplies.js";
import { renderProPage, proScript } from "./views/proPage.js";
import { escapeHtml, darkShellHtml } from "./views/shell.js";
import {
  renderAdminLoginHtml,
  renderAdminDisabledHtml,
  renderAdminPage,
  adminScript,
  renderAdminMetricsHtml,
  renderAdminCoverageHtml
} from "./views/adminPage.js";
import { buildCoverage } from "./coverage.js";
import {
  renderContactPage,
  renderCompliancePage,
  renderPrivacyPage,
  renderTermsPage
} from "./views/publicPages.js";
import {
  getPlanAmountsCents,
  computeMrr,
  computeFunnel,
  formatCentsAsUsd
} from "./metrics.js";

const app = express();
app.set("trust proxy", 1);
const logger = pino({ level: process.env.LOG_LEVEL || "info" });

const authRouteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many auth attempts. Try again later." }
});
const freeReplyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many free-reply requests. Try again later." }
});
const aiCampaignLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 80,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many AI or campaign requests. Try again later." }
});
// Sample-replies funnel: unauthenticated and spends Places + Claude money.
const sampleAutocompleteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many lookups. Try again later." }
});
const sampleGenerateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many sample previews. Try again later." }
});
const sampleUnlockLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many unlock attempts. Try again later." }
});

function getTwilioWebhookUrl(req) {
  const base = (process.env.BASE_URL || "").trim().replace(/\/$/, "");
  if (base.startsWith("http")) return `${base}/webhooks/twilio/sms`;
  return `${req.protocol}://${req.get("host") || "localhost"}/webhooks/twilio/sms`;
}

/** Base Replyr ($19) Checkout price — `STRIPE_PRICE_ID` or optional alias `STRIPE_BASE_PRICE_ID`. */
function getStripeCorePriceId() {
  return (process.env.STRIPE_PRICE_ID || process.env.STRIPE_BASE_PRICE_ID || "").trim();
}

/** @returns {boolean} false if response already sent */
function guardBusinessAccess(req, res, accountId) {
  const id = (accountId && String(accountId).trim()) || "";
  if (!id) {
    res.status(400).json({ error: "accountId is required" });
    return false;
  }
  if (!canAccessAccount(req, id)) {
    res.status(403).json({ error: "Forbidden" });
    return false;
  }
  return true;
}

async function runCampaignScheduler() {
  if (!db.useDb()) return;
  try {
    const businesses = await getAllBusinesses();
    const proAccounts = Object.values(businesses).filter((b) => b.isPro).map((b) => b.accountId);
    for (const accountId of proAccounts) {
      try {
        await sendBirthdayCampaignsForAccount(accountId, logger);
      } catch (err) {
        logger.error({ err, accountId }, "Birthday campaign tick failed");
        sentry.captureException(err, { kind: "birthday-campaign", accountId });
      }
    }
    const today = new Date().toISOString().slice(0, 10);
    const pacificNowLocal = getPacificNowLocalMinute();
    const eventDue = await db.getProEventCampaignsDueToSend();
    for (const { accountId, eventKey, eventYear, sendDaysBefore, sendAtLocal } of eventDue) {
      let shouldSend = false;
      if (sendAtLocal && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(sendAtLocal)) {
        shouldSend = sendAtLocal <= pacificNowLocal;
      } else {
        // Backward compatibility for older rows that only have send_days_before.
        const eventDate = getEventSendDate(eventKey, eventYear);
        const sendDate = getSendDateForEvent(eventDate, sendDaysBefore);
        shouldSend = sendDate === today;
      }
      if (!shouldSend) continue;
      try {
        await sendEventCampaignForAccount(accountId, eventKey, eventYear, logger);
      } catch (err) {
        logger.error({ err, accountId, eventKey }, "Event campaign send failed");
        sentry.captureException(err, { kind: "event-campaign", accountId, eventKey, eventYear });
      }
    }
    const oneOffDue = await db.getProOneOffCampaignsDueToSend();
    for (const row of oneOffDue) {
      try {
        await sendOneOffCampaign(row.id, row.account_id, row.subject, row.body, logger, row);
      } catch (err) {
        logger.error({ err, id: row.id }, "One-off campaign send failed");
        sentry.captureException(err, { kind: "oneoff-campaign", id: row.id, accountId: row.account_id });
      }
    }
    // Weekly owner digest — self-gates to the Monday 8am PT slot and per-business
    // 6-day cooldown, so calling it every hourly tick is safe.
    try {
      await runWeeklyDigests(logger);
    } catch (err) {
      logger.error({ err }, "Weekly digest run failed");
      sentry.captureException(err, { kind: "weekly-digest" });
    }
    // Lifecycle emails (trial nudge / trial-ending / winback) — self-gates to
    // 9am–6pm PT and one-shot *_sent_at stamps, so the hourly tick is safe.
    try {
      await runLifecycleEmails(logger);
    } catch (err) {
      logger.error({ err }, "Lifecycle emails run failed");
      sentry.captureException(err, { kind: "lifecycle-emails" });
    }
    // Billing reconciliation (Stripe ↔ business records) — self-gates to
    // ~daily inside the runner, silent when clean, one digest email when
    // Stripe and the records disagree (orphan / stale / unrecorded subs).
    try {
      await runBillingReconciliation(logger);
    } catch (err) {
      logger.error({ err }, "Billing reconciliation run failed");
      sentry.captureException(err, { kind: "billing-reconciliation" });
    }
  } catch (err) {
    logger.error({ err }, "Campaign scheduler failed");
    sentry.captureException(err, { kind: "campaign-scheduler" });
  }
}

function getPacificNowLocalMinute() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(new Date());
  const pick = (type) => parts.find((p) => p.type === type)?.value || "00";
  return `${pick("year")}-${pick("month")}-${pick("day")}T${pick("hour")}:${pick("minute")}`;
}

async function start() {
  if (process.env.NODE_ENV === "production" && !(process.env.REPLYR_SESSION_SECRET || "").trim()) {
    logger.fatal("REPLYR_SESSION_SECRET is required in production for secure sessions");
    process.exit(1);
  }
  // Refuse to boot in production without Postgres — the JSON file-store is
  // local-dev only and would silently lose tokens/businesses on Railway.
  if (process.env.NODE_ENV === "production" && !db.useDb()) {
    logger.fatal("DATABASE_URL is required in production. The file-store (tokens.json / businesses.json / auto-state.json) is local-dev only.");
    process.exit(1);
  }
  if (sentry.isEnabled()) {
    await sentry.init();
    logger.info("Sentry initialized");
  }
  if (db.useDb()) {
    await db.init();
    logger.info("Database initialized");
  }
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => {
    logger.info({ port }, "Server started");
    logger.info(
      {
        stripeBasePriceIdSet: Boolean(getStripeCorePriceId()),
        stripeProStarterSet: Boolean((process.env.STRIPE_PRO_STARTER_PRICE_ID || "").trim()),
        stripeProGrowthSet: Boolean((process.env.STRIPE_PRO_GROWTH_PRICE_ID || "").trim())
      },
      "Stripe: base Replyr uses STRIPE_PRICE_ID or STRIPE_BASE_PRICE_ID; Pro uses STRIPE_PRO_*"
    );
    startScheduler(logger);
    if (db.useDb()) {
      runCampaignScheduler();
      setInterval(runCampaignScheduler, 60 * 60 * 1000);
    }
  });
}

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "*").split(",").map(s => s.trim()).filter(Boolean);

const corsOptions = {
  origin: (origin, callback) => {
    if (allowedOrigins.includes("*")) return callback(null, true);
    if (!origin) return callback(null, false);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Not allowed by CORS"));
  },
  credentials: true
};

app.use(sentry.requestHandler());
// CSP: helmet defaults, plus ONLY the hosts the Google tag and the Meta
// pixel need to load and report (both tags shipped in PRs #110/#115 but
// could never fire client-side under the bare defaults — script-src
// 'self' blocked their hosts, and there was no connect-src beyond
// 'self' for their beacons). The tags' own bootstrap code is NOT inline:
// it is served same-origin from /ga-bootstrap.js and
// /meta-pixel-bootstrap.js (see src/analytics.js / src/metaPixel.js), so
// script-src needs no 'unsafe-inline'. Directives not listed here keep
// helmet's defaults.
//   script-src:  gtag.js (googletagmanager.com; GA4 can also serve it
//                from google-analytics.com) and fbevents.js
//                (connect.facebook.net, inserted by the pixel stub).
//   connect-src: GA collect endpoints incl. the regional hosts
//                (regionN.google-analytics.com) the tag posts hits to,
//                plus Meta event posts to facebook.com.
//   img-src:     the same vendors' beacon/pixel images (defaults
//                'self' + data: preserved).
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      scriptSrc: [
        "'self'",
        "https://www.googletagmanager.com",
        "https://www.google-analytics.com",
        "https://connect.facebook.net"
      ],
      connectSrc: [
        "'self'",
        "https://www.google-analytics.com",
        "https://*.google-analytics.com",
        "https://www.googletagmanager.com",
        "https://connect.facebook.net",
        "https://www.facebook.com"
      ],
      imgSrc: [
        "'self'",
        "data:",
        "https://www.google-analytics.com",
        "https://*.google-analytics.com",
        "https://www.googletagmanager.com",
        "https://www.facebook.com"
      ]
    }
  }
}));
app.use(cors(corsOptions));
app.use(pinoHttp({ logger }));

// Canonical host + URL normalization (SEO). Applies to GET/HEAD only so it
// never interferes with webhooks or API POSTs.
// - www.replyr.pro -> https://replyr.pro (requires www TLS to terminate; see
//   the DNS/hosting note in the PR — Railway must serve a cert for www).
// - Strip trailing slashes (except root) so each page has one canonical URL.
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const host = (req.headers.host || "").toLowerCase();
  if (host === "www.replyr.pro") {
    return res.redirect(301, "https://replyr.pro" + (req.originalUrl || "/"));
  }
  const qIdx = (req.originalUrl || "").indexOf("?");
  const pathOnly = qIdx === -1 ? req.originalUrl : req.originalUrl.slice(0, qIdx);
  const query = qIdx === -1 ? "" : req.originalUrl.slice(qIdx);
  if (pathOnly && pathOnly.length > 1 && pathOnly.endsWith("/")) {
    const trimmed = pathOnly.replace(/\/+$/, "") || "/";
    return res.redirect(301, trimmed + query);
  }
  next();
});
// Stripe webhook needs raw body for signature verification (must be before express.json())
app.post("/webhooks/stripe", express.raw({ type: "application/json" }), stripeWebhook);
// Twilio incoming SMS webhook (form-urlencoded) – handle STOP / UNSUBSCRIBE etc.
app.post("/webhooks/twilio/sms", express.urlencoded({ extended: true }), twilioSmsWebhook);
app.use(express.json());
app.use(express.static("public"));
registerReviewFeed(app);
registerReviewRequests(app);
registerReviewWidget(app);
registerReviewCard(app);
registerSampleRepliesRoutes(app, {
  autocompleteLimiter: sampleAutocompleteLimiter,
  generateLimiter: sampleGenerateLimiter,
  unlockLimiter: sampleUnlockLimiter
});

const proUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const err = validateFile(file.mimetype, file.originalname);
    if (err) cb(new Error(err));
    else cb(null, true);
  }
});

app.get("/healthz", (req, res) => {
  res.json({ ok: true });
});

// Public cancel link from the auto-reply preview email.
// Token is HMAC-signed (REPLYR_SESSION_SECRET) and bound to (account, location, review).
//
// GET only renders a confirm page — it does NOT perform the cancel. This stops
// email link-prefetchers (Gmail, Apple Mail, Outlook safety scans) from
// auto-cancelling a reply just by fetching the link. Actual cancellation
// happens via POST from the form submit on that confirm page.
app.get("/auto-reply/cancel", async (req, res, next) => {
  try {
    const token = String(req.query.token || "").trim();
    const secret = (process.env.REPLYR_SESSION_SECRET || "").trim();
    const verified = secret ? verifyCancelToken(token, secret) : null;
    if (!verified) {
      return res
        .status(400)
        .type("html")
        .send(renderCancelPage({ ok: false, message: "This cancel link is invalid or expired." }));
    }
    if (!db.useDb()) {
      return res
        .status(503)
        .type("html")
        .send(renderCancelPage({ ok: false, message: "Cancel is unavailable in file-store mode." }));
    }
    res
      .status(200)
      .type("html")
      .send(renderCancelConfirmPage({ token }));
  } catch (err) {
    req.log?.error(err, "Cancel reply confirmation failed");
    sentry.captureException(err, { kind: "cancel-reply-confirm" });
    next(err);
  }
});

app.post("/auto-reply/cancel", express.urlencoded({ extended: false }), async (req, res, next) => {
  try {
    const token = String(req.body?.token || "").trim();
    const secret = (process.env.REPLYR_SESSION_SECRET || "").trim();
    const verified = secret ? verifyCancelToken(token, secret) : null;
    if (!verified) {
      return res
        .status(400)
        .type("html")
        .send(renderCancelPage({ ok: false, message: "This cancel link is invalid or expired." }));
    }
    if (!db.useDb()) {
      return res
        .status(503)
        .type("html")
        .send(renderCancelPage({ ok: false, message: "Cancel is unavailable in file-store mode." }));
    }
    const cancelled = await db.cancelPendingReply(verified.accountId, verified.locationId, verified.reviewId);
    if (!cancelled) {
      return res
        .status(200)
        .type("html")
        .send(
          renderCancelPage({
            ok: false,
            message: "This reply was already sent or cancelled. Nothing to do."
          })
        );
    }
    // Mark the review as handled so the auto-reply scheduler doesn't queue
    // another reply for it on the next tick.
    await addRepliedReviewId(verified.accountId, verified.locationId, verified.reviewId);
    res
      .status(200)
      .type("html")
      .send(
        renderCancelPage({
          ok: true,
          message: "Reply cancelled. Replyr will not post an auto-reply to this Google review."
        })
      );
  } catch (err) {
    req.log?.error(err, "Cancel reply failed");
    sentry.captureException(err, { kind: "cancel-reply" });
    next(err);
  }
});

function renderCancelPage({ ok, message }) {
  const color = ok ? "#2e7d32" : "#c62828";
  const safeMessage = escapeHtml(message || "");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Replyr — Cancel reply</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body { font-family: -apple-system, system-ui, sans-serif; padding: 2.5rem 1.5rem; max-width: 520px; margin: 0 auto; color: #222; }
  .card { padding: 1.5rem; border: 1px solid #e0e0e0; border-radius: 8px; }
  h1 { margin: 0 0 0.5rem 0; font-size: 1.25rem; color: ${color}; }
  p { margin: 0.5rem 0; line-height: 1.45; }
  a { color: #0366d6; }
</style></head>
<body>
  <div class="card">
    <h1>${ok ? "Cancelled" : "Couldn't cancel"}</h1>
    <p>${safeMessage}</p>
    <p style="margin-top:1.25rem;font-size:0.9em;color:#666;">— Replyr</p>
  </div>
</body></html>`;
}

function renderCancelConfirmPage({ token }) {
  const safeToken = escapeHtml(token || "");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Replyr — Confirm cancel</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body { font-family: -apple-system, system-ui, sans-serif; padding: 2.5rem 1.5rem; max-width: 520px; margin: 0 auto; color: #222; }
  .card { padding: 1.5rem; border: 1px solid #e0e0e0; border-radius: 8px; }
  h1 { margin: 0 0 0.5rem 0; font-size: 1.25rem; color: #222; }
  p { margin: 0.5rem 0; line-height: 1.45; }
  button { margin-top: 1rem; padding: 0.65rem 1rem; border: 0; border-radius: 6px; background: #c0392b; color: #fff; font-weight: 600; cursor: pointer; font-size: 0.95rem; }
  button:hover { background: #a93226; }
</style></head>
<body>
  <div class="card">
    <h1>Cancel this auto-reply?</h1>
    <p>Replyr will not post an auto-reply to this Google review.</p>
    <form method="post" action="/auto-reply/cancel">
      <input type="hidden" name="token" value="${safeToken}">
      <button type="submit">Cancel this reply</button>
    </form>
    <p style="margin-top:1.25rem;font-size:0.9em;color:#666;">— Replyr</p>
  </div>
</body></html>`;
}

// Test failure alert (sends a sample email/SMS). Dev only (404 in production). Auth: X-Test-Secret (= TEST_ALERT_SECRET) or X-Admin-Secret header.
app.get("/test-alert", async (req, res, next) => {
  try {
    if (process.env.NODE_ENV === "production") {
      return res.status(404).json({ error: "Not found" });
    }
    if (!isValidTestRequest(req)) {
      return res.status(401).json({ error: "Unauthorized. Send X-Admin-Secret or X-Test-Secret header (dev only)." });
    }
    const { sendFailureAlert } = await import("./alert.js");
    await sendFailureAlert({
      businessName: "Test Business",
      accountId: "test-account",
      error: new Error("This is a test alert. If you got this, failure alerts are working.")
    });
    res.json({ ok: true, message: "Test alert sent. Check " + (process.env.ALERT_EMAIL || "ALERT_EMAIL") + " (and phone if configured)." });
  } catch (err) {
    req.log?.error(err, "Test alert failed");
    next(err);
  }
});

// Test: send one campaign-style SMS. Dev only (404 in production). Auth: X-Test-Secret or X-Admin-Secret header. GET /test-sms?to=4252899410 (to optional; defaults to ALERT_PHONE)
app.get("/test-sms", async (req, res, next) => {
  try {
    if (process.env.NODE_ENV === "production") {
      return res.status(404).json({ error: "Not found" });
    }
    if (!isValidTestRequest(req)) {
      return res.status(401).json({ error: "Unauthorized. Send X-Admin-Secret or X-Test-Secret header (dev only)." });
    }
    const toParam = (req.query.to || "").trim();
    const alertPhone = process.env.ALERT_PHONE?.trim();
    const toPhone = toParam || alertPhone;
    if (!toPhone) {
      return res.status(400).json({ error: "No phone number. Set ALERT_PHONE in env or pass ?to=4252899410" });
    }
    const { sendCampaignSms, isSmsConfigured, getCampaignSmsDiagnostics } = await import("./campaignSms.js");
    if (!isSmsConfigured()) {
      return res.status(400).json({
        error:
          "Campaign SMS not configured. Set Twilio env vars: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER.",
        diag: getCampaignSmsDiagnostics()
      });
    }
    const body = "Replyr test: campaign SMS is working. Reply STOP to opt out.";
    await sendCampaignSms(toPhone, body, { bypassCampaignSmsEnabled: true });
    res.json({ ok: true, message: "Test SMS sent.", to: toPhone });
  } catch (err) {
    req.log?.error(err, "Test SMS failed");
    res.status(500).json({ error: err.message || "Test SMS failed. Check Twilio env vars." });
  }
});

// Diagnose campaign SMS env (dev only). Send X-Test-Secret or X-Admin-Secret header.
app.get("/test-sms-diag", async (req, res) => {
  if (process.env.NODE_ENV === "production") {
    return res.status(404).json({ error: "Not found" });
  }
  if (!isValidTestRequest(req)) {
    return res.status(401).json({ error: "Unauthorized. Send X-Admin-Secret or X-Test-Secret header (dev only)." });
  }
  const { getCampaignSmsDiagnostics } = await import("./campaignSms.js");
  res.json(getCampaignSmsDiagnostics());
});

// Test: upcoming event campaign (one email and/or SMS to you only). Saves must include message body. Does not mark event sent.
// Dev only (404 in production). Auth: X-Test-Secret or X-Admin-Secret header. GET /test-trigger-event?accountId=...&eventKey=easter&year=2026&email=you@x.com&to=+1425... (email/to optional; default ALERT_EMAIL / ALERT_PHONE)
app.get("/test-trigger-event", async (req, res, next) => {
  try {
    if (process.env.NODE_ENV === "production") {
      return res.status(404).json({ error: "Not found" });
    }
    if (!isValidTestRequest(req)) {
      return res.status(401).json({ error: "Unauthorized. Send X-Admin-Secret or X-Test-Secret header (dev only)." });
    }
    const accountId = (req.query.accountId || "").trim();
    const eventKey = (req.query.eventKey || "").trim();
    const yearRaw = (req.query.year || req.query.eventYear || "").trim();
    const eventYear = parseInt(yearRaw, 10);
    if (!accountId) return res.status(400).json({ error: "accountId required" });
    if (!eventKey) return res.status(400).json({ error: "eventKey required (e.g. easter, mothers_day)" });
    if (!yearRaw || Number.isNaN(eventYear)) return res.status(400).json({ error: "year required (e.g. year=2026)" });
    if (!db.useDb()) return res.status(503).json({ error: "Database required" });
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Replyr Pro required" });
    const testEmail = (req.query.email || "").trim() || process.env.ALERT_EMAIL?.trim() || "";
    const testPhone = (req.query.to || "").trim() || process.env.ALERT_PHONE?.trim() || "";
    const firstName = (req.query.firstName || req.query.first_name || "Test").trim() || "Test";
    const result = await sendProEventCampaignTest(accountId, eventKey, eventYear, {
      testEmail,
      testPhone,
      firstName,
      logger: req.log
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    req.log?.error(err, "Test trigger event failed");
    res.status(500).json({ error: err.message || "Test event send failed." });
  }
});

// Test: trigger birthday campaign for a date (e.g. 3/1/26). Dev only (404 in production). Auth: X-Test-Secret or X-Admin-Secret header. GET /test-trigger-birthday?accountId=...&date=2026-03-01
app.get("/test-trigger-birthday", async (req, res, next) => {
  try {
    if (process.env.NODE_ENV === "production") {
      return res.status(404).json({ error: "Not found" });
    }
    if (!isValidTestRequest(req)) {
      return res.status(401).json({ error: "Unauthorized. Send X-Admin-Secret or X-Test-Secret header (dev only)." });
    }
    const accountId = (req.query.accountId || "").trim();
    const date = (req.query.date || "").trim();
    if (!accountId) return res.status(400).json({ error: "accountId required" });
    if (!date) return res.status(400).json({ error: "date required (e.g. date=2026-03-01 for March 1)" });
    if (!db.useDb()) return res.status(503).json({ error: "Database required" });
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Account is not Replyr Pro" });
    const result = await sendBirthdayCampaignsForAccount(accountId, req.log, date);
    res.json({ ok: true, sent: result.sent, message: `Birthday campaign ran for date ${date}. Emails sent: ${result.sent}.` });
  } catch (err) {
    req.log?.error(err, "Test trigger birthday failed");
    next(err);
  }
});

/** Twilio incoming SMS: handle STOP / UNSUBSCRIBE etc. and mark contact unsubscribed. */
async function twilioSmsWebhook(req, res) {
  try {
    const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
    const signature = req.headers["x-twilio-signature"];
    const isProd = process.env.NODE_ENV === "production";
    if (isProd && !authToken) {
      req.log?.error?.("TWILIO_AUTH_TOKEN is required to process SMS webhooks in production");
      return res.status(403).send("Forbidden");
    }
    if (authToken && signature) {
      const url = getTwilioWebhookUrl(req);
      const valid = twilio.validateRequest(authToken, signature, url, req.body || {});
      if (!valid) {
        req.log?.warn?.("Twilio SMS webhook signature verification failed");
        return res.status(403).send("Forbidden");
      }
    } else if (isProd && authToken) {
      req.log?.warn?.("Twilio SMS webhook missing signature in production");
      return res.status(403).send("Forbidden");
    }
    const from = (req.body?.From || "").trim();
    const body = (req.body?.Body || "").trim().toUpperCase();
    const stopWords = ["STOP", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"];
    if (from && stopWords.includes(body)) {
      if (db.useDb()) {
        await db.setProContactUnsubscribedByPhone(from);
        req.log?.info?.({ from, body }, "SMS opt-out processed");
      }
    }
    res.status(200).type("text/xml").send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  } catch (err) {
    req.log?.error?.(err, "Twilio SMS webhook error");
    sentry.captureException(err, { kind: "twilio-sms-webhook" });
    res.status(200).type("text/xml").send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  }
}

async function stripeWebhook(req, res) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    req.log?.warn("STRIPE_WEBHOOK_SECRET not set, skipping webhook");
    return res.status(200).send();
  }
  const sig = req.headers["stripe-signature"];
  if (!sig) return res.status(400).send("Missing stripe-signature");
  let event;
  try {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "");
    event = stripe.webhooks.constructEvent(req.body, sig, secret);
  } catch (err) {
    req.log?.warn({ err: err.message }, "Stripe webhook signature verification failed");
    return res.status(400).send("Webhook signature verification failed");
  }
  const priceIds = getProPriceIds();
  const allProPriceIds = priceIds.all;

  function subscriptionHasProPrice(subscription) {
    return proPriceMatches(subscription, priceIds);
  }

  function getProTierFromSubscription(subscription) {
    return proTierFromSub(subscription, priceIds);
  }

  async function applySubscriptionState(accountId, subscribedAt, isPro, proTier, extraPatch = {}) {
    if (!accountId) return;
    const business = await getBusiness(accountId);
    if (business) {
      await upsertBusiness({
        ...business,
        subscribedAt: subscribedAt || null,
        isPro: !!isPro,
        ...(isPro ? { proTier: proTier || business.proTier || "starter" } : {}),
        ...extraPatch
      });
    }
  }

  try {
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const customerId = typeof session.customer === "string" ? session.customer : (session.customer?.id ?? null);
      let isPro = false;
      let proTier = "starter";
      let newSub = null;
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "");
      if (session.subscription) {
        try {
          newSub = await stripe.subscriptions.retrieve(session.subscription, { expand: ["items.data.price"] });
          if (allProPriceIds.length) {
            isPro = subscriptionHasProPrice(newSub);
            proTier = getProTierFromSubscription(newSub);
          }
        } catch (e) {
          req.log?.warn({ err: e.message }, "Could not retrieve subscription for Pro check");
        }
      }
      const subscriptionId =
        newSub?.id || (typeof session.subscription === "string" ? session.subscription : session.subscription?.id) || null;
      // Resolve which account this payment belongs to BEFORE anything is
      // recorded (see src/billingLink.js): client_reference_id → session /
      // subscription metadata → a unique notification-email match. A payment
      // that resolves to nothing must never be dropped silently again —
      // that is how a paying customer stayed on an expired trial, unserved.
      let resolved = resolveAccountForPayment({
        clientReferenceId: session.client_reference_id,
        metadataAccountId: session.metadata?.accountId || newSub?.metadata?.accountId || null
      });
      let customerEmail = session.customer_details?.email || session.customer_email || null;
      if (!resolved.accountId) {
        if (!customerEmail && customerId) {
          try {
            const cust = await stripe.customers.retrieve(customerId);
            if (cust && !cust.deleted) customerEmail = cust.email || null;
          } catch (e) {
            req.log?.warn({ err: e.message }, "Could not retrieve customer for billing email match");
          }
        }
        const allBusinesses = await getAllBusinesses();
        resolved = resolveAccountForPayment({ customerEmail, businesses: allBusinesses });
      }
      const accountId = resolved.accountId;
      const business = accountId ? await getBusiness(accountId) : null;
      if (!business) {
        // Unlinked payment: alert the operator with everything needed to
        // link it by hand, flag Sentry, and still return 200 below so
        // Stripe does not retry the event forever.
        const reason = accountId ? "account_not_found" : resolved.reason || "no_match";
        req.log?.error(
          { customerId, subscriptionId, customerEmail, reason },
          "Stripe: checkout completed but matched no Replyr account — payment NOT recorded"
        );
        sentry.captureException(new Error("Unlinked Stripe payment: checkout.session.completed matched no Replyr account"), {
          kind: "stripe-unlinked-payment",
          customerId,
          subscriptionId,
          customerEmail,
          reason
        });
        const alert = buildUnlinkedPaymentEmail({ customerId, subscriptionId, customerEmail, reason });
        await sendBillingOperatorEmail({ ...alert, logger: req.log });
      }
      if (business) {
        // Duplicate-subscription guard (see src/billingGuard.js): one
        // subscription per business. When the business was already
        // subscribed, compare the new subscription against the recorded
        // customer's active subscriptions. An exact duplicate (same
        // price) is cancelled and never recorded; a different price is
        // a plan change, so the old subscription(s) are cancelled and
        // the new one is recorded below. Any guard failure falls back
        // to recording normally — the webhook must not 500 over this.
        let skipRecording = false;
        if (business.subscribedAt && business.stripeCustomerId && newSub) {
          try {
            const existingSubs = await findActiveSubscriptions(stripe, business.stripeCustomerId, { logger: req.log });
            const { kind, cancelSubscriptionIds } = classifyCheckoutCompletion({ existingSubs, newSub });
            if (kind === "duplicate") {
              for (const subId of cancelSubscriptionIds) {
                await cancelSubscriptionQuietly(stripe, subId, { logger: req.log });
              }
              req.log?.warn(
                { accountId, customerId: business.stripeCustomerId, duplicateSubscriptionId: newSub.id },
                "Stripe: duplicate subscription cancelled, business record unchanged"
              );
              sentry.captureException(
                new Error(`Duplicate Stripe subscription cancelled: ${newSub.id}`),
                { kind: "stripe-duplicate-subscription", accountId, subscriptionId: newSub.id }
              );
              skipRecording = true;
            } else if (kind === "plan_change") {
              for (const subId of cancelSubscriptionIds) {
                await cancelSubscriptionQuietly(stripe, subId, { logger: req.log });
              }
              req.log?.info(
                { accountId, customerId: business.stripeCustomerId, cancelledSubscriptionIds: cancelSubscriptionIds, newSubscriptionId: newSub.id },
                "Stripe: plan change — old subscription(s) cancelled"
              );
            }
          } catch (guardErr) {
            req.log?.warn({ err: guardErr.message }, "Stripe: duplicate-subscription guard failed, recording normally");
          }
        }
        if (!skipRecording) {
          // First successful payment = this Checkout completion while the
          // account had no subscription yet (kit §7 subscription_paid).
          const isFirstPayment = !business.subscribedAt;
          await upsertBusiness({
            ...business,
            subscribedAt: new Date().toISOString(),
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscriptionId,
            isPro,
            ...(isPro ? { proTier } : {}),
            // A (re)subscription cancels any winback state: if they later
            // cancel again, the winback email must be able to send again.
            // A fresh subscription also re-arms the payment-failed email.
            subCancelledAt: null,
            subAccessEndsAt: null,
            winbackSentAt: null,
            dunningSentAt: null
          });
          req.log?.info({ accountId, customerId, isPro, proTier }, "Stripe: subscription recorded");
          if (isFirstPayment) {
            fireSubscriptionPaid(business, {
              amountCents: typeof session.amount_total === "number" ? session.amount_total : null,
              logger: req.log
            }).catch(() => {});
          }
        }
        if (resolved.via === "email") {
          // The payment carried no account reference and was linked by
          // the email fallback — recorded normally, but the operator
          // hears about every fallback link so a wrong match can't hide.
          const notice = buildFallbackLinkEmail({
            accountId,
            businessName: business.name,
            customerId,
            subscriptionId,
            customerEmail
          });
          await sendBillingOperatorEmail({ ...notice, logger: req.log });
        }
      }
    } else if (event.type === "customer.subscription.updated") {
      const subscription = event.data.object;
      const customerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;
      const accountId = customerId ? await getAccountIdByStripeCustomerId(customerId) : null;
      const isPro = subscriptionHasProPrice(subscription);
      const proTier = isPro ? getProTierFromSubscription(subscription) : "starter";
      const subscribedAt = subscription.status === "active" ? new Date().toISOString() : null;
      // Track cancellation for the winback email: cancel_at_period_end records
      // when they cancelled + when access ends; un-cancelling while active
      // clears the state (and the winback stamp) again.
      let cancelPatch = null;
      if (accountId) {
        const business = await getBusiness(accountId);
        cancelPatch = cancellationPatchFromSubscription({ subscription, business });
      }
      await applySubscriptionState(accountId, subscribedAt, isPro, proTier, {
        ...(cancelPatch || {}),
        stripeSubscriptionId: subscription.id || null
      });
      if (accountId) req.log?.info({ accountId, isPro, proTier }, "Stripe: subscription updated");
    } else if (event.type === "customer.subscription.deleted") {
      const subscription = event.data.object;
      const customerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;
      if (customerId) {
        const accountId = await getAccountIdByStripeCustomerId(customerId);
        if (accountId) {
          const business = await getBusiness(accountId);
          if (business) {
            await upsertBusiness({
              ...business,
              subscribedAt: null,
              isPro: false,
              stripeSubscriptionId: null,
              // Access ends now. Keep the earliest cancellation stamp if the
              // cancel-at-period-end update already recorded one.
              subCancelledAt: business.subCancelledAt || new Date().toISOString(),
              subAccessEndsAt: new Date().toISOString()
            });
            req.log?.info({ accountId }, "Stripe: subscription removed");
          }
        }
      }
    } else if (event.type === "invoice.payment_failed") {
      // Dunning: one "update your card" email per failure episode (the stamp
      // suppresses Stripe's retry repeats; invoice.paid re-arms it).
      const invoice = event.data.object;
      const customerId = typeof invoice.customer === "string" ? invoice.customer : invoice.customer?.id;
      const accountId = customerId ? await getAccountIdByStripeCustomerId(customerId) : null;
      if (accountId) {
        const result = await handlePaymentFailed({
          accountId,
          amountDueCents: typeof invoice.amount_due === "number" ? invoice.amount_due : null,
          logger: req.log
        });
        req.log?.info({ accountId, ...result }, "Stripe: invoice payment failed");
      }
    } else if (event.type === "invoice.paid") {
      // Payment recovered: clear the dunning stamp so a future failure can
      // email again. (The subscription_paid GA event intentionally stays on
      // checkout.session.completed — unchanged.)
      const invoice = event.data.object;
      const customerId = typeof invoice.customer === "string" ? invoice.customer : invoice.customer?.id;
      const accountId = customerId ? await getAccountIdByStripeCustomerId(customerId) : null;
      if (accountId) {
        const business = await getBusiness(accountId);
        if (business?.dunningSentAt) {
          const rows = await getBusinessesForAccount(accountId);
          for (const row of rows) {
            await upsertBusiness({ accountId: row.accountId, locationId: row.locationId, ...dunningClearPatch() });
          }
          req.log?.info({ accountId }, "Stripe: invoice paid — dunning stamp cleared");
        }
      }
    }
  } catch (err) {
    req.log?.error({ err }, "Stripe webhook handler error");
    sentry.captureException(err, { kind: "stripe-webhook", eventType: event?.type });
    return res.status(500).send("Webhook handler failed");
  }
  res.status(200).send();
}

// Create Stripe Checkout Session (so we can pass accountId and get it back in webhook).
// Body: { accountId, plan?: '', 'pro', 'pro_starter', 'pro_growth', 'pro_scale' }
app.post("/create-checkout-session", aiCampaignLimiter, async (req, res, next) => {
  try {
    const { accountId, plan } = req.body || {};
    const secret = process.env.STRIPE_SECRET_KEY;
    const stripeCorePriceId = getStripeCorePriceId();
    const stripeProPriceId = (process.env.STRIPE_PRO_PRICE_ID || "").trim(); // legacy fallback
    const stripeProStarterPriceId = (process.env.STRIPE_PRO_STARTER_PRICE_ID || "").trim();
    const stripeProGrowthPriceId = (process.env.STRIPE_PRO_GROWTH_PRICE_ID || "").trim();
    const stripeProScalePriceId = (process.env.STRIPE_PRO_SCALE_PRICE_ID || "").trim();
    const requestedPlan = String(plan || "").trim().toLowerCase();
    const isPro = requestedPlan === "pro" || requestedPlan.startsWith("pro_");
    let selectedTier = null;
    let priceId = stripeCorePriceId;
    if (isPro) {
      if (requestedPlan === "pro_scale") {
        selectedTier = "scale";
        priceId = stripeProScalePriceId || stripeProPriceId;
      } else if (requestedPlan === "pro_growth") {
        selectedTier = "growth";
        priceId = stripeProGrowthPriceId || stripeProPriceId;
      } else {
        selectedTier = "starter";
        priceId = stripeProStarterPriceId || stripeProPriceId;
      }
    }
    const baseUrl = (process.env.BASE_URL || "").trim() || `${req.protocol}://${req.get("host") || ""}`;
    if (!secret || !priceId) {
      return res.status(503).json({
        error: isPro
          ? "Replyr Pro tier pricing is not configured (set STRIPE_PRO_STARTER_PRICE_ID / STRIPE_PRO_GROWTH_PRICE_ID / STRIPE_PRO_SCALE_PRICE_ID)."
          : "Set STRIPE_PRICE_ID (or STRIPE_BASE_PRICE_ID) for the $19 plan on the server — same Stripe account as your Pro prices."
      });
    }
    if (!accountId || typeof accountId !== "string") {
      return res.status(400).json({ error: "accountId is required" });
    }
    if (!canAccessAccount(req, accountId)) {
      return res.status(403).json({ error: "Sign in with Google required. Open /connected after connecting your business." });
    }
    const business = await getBusiness(accountId);
    if (!business) {
      return res.status(404).json({ error: "Business not found. Connect via the signup link first." });
    }
    const stripe = new Stripe(secret);
    // Duplicate-subscription guard (see src/billingGuard.js): a business
    // that is already subscribed must not be able to stack a second
    // subscription by simply completing checkout again. When we know the
    // Stripe customer, reuse it so repeat checkouts stay on the same
    // customer record instead of minting a new one, and refuse outright
    // when that customer already has an active subscription for the
    // requested price. A different price is a plan change — the checkout
    // proceeds and the webhook swaps the subscriptions. The lookup fails
    // open: a Stripe error logs and the checkout continues (still on the
    // recorded customer).
    if (business.subscribedAt && business.stripeCustomerId) {
      const existingSubs = await findActiveSubscriptions(stripe, business.stripeCustomerId, { logger: req.log });
      const alreadyOnPrice = existingSubs.some((sub) => subscriptionPriceIds(sub).includes(priceId));
      if (alreadyOnPrice) {
        return res.status(409).json({ error: "already_subscribed" });
      }
    }
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: priceId, quantity: 1 }],
      ...(business.stripeCustomerId ? { customer: business.stripeCustomerId } : {}),
      // The account link is triple-redundant on purpose: client_reference_id,
      // session metadata, and subscription metadata all carry the accountId,
      // so the webhook can still attribute the payment if any one of them is
      // lost (see src/billingLink.js for the resolution order + fallback).
      client_reference_id: accountId,
      metadata: { accountId, ...(isPro ? { pro_tier: selectedTier || "starter" } : {}) },
      subscription_data: { metadata: { accountId } },
      success_url: `${baseUrl.replace(/\/$/, "")}/connected?accountId=${encodeURIComponent(accountId)}&subscribed=1`,
      cancel_url: `${baseUrl.replace(/\/$/, "")}/subscribe?accountId=${encodeURIComponent(accountId)}`
    });
    res.json({ url: session.url });
  } catch (err) {
    req.log?.error(err, "Create checkout session failed");
    next(err);
  }
});

// Analytics bootstrap scripts. The GA tag / Meta pixel bootstrap code
// cannot be inlined in page heads (helmet's script-src 'self' blocks
// inline scripts), so the head snippets emit same-origin external tags
// and these routes serve the actual code — generated per-request from
// the env config, no-store so an ID change takes effect immediately.
// When the corresponding ID is unset the route 404s (and no page
// references it: the head snippets render nothing either).
app.get("/ga-bootstrap.js", (req, res) => {
  const js = googleTagBootstrapJs();
  if (js === null) return res.status(404).type("text/plain").send("Not found");
  res.set("Content-Type", "text/javascript; charset=utf-8");
  res.set("Cache-Control", "no-store");
  res.send(js);
});
app.get("/meta-pixel-bootstrap.js", (req, res) => {
  const js = metaPixelBootstrapJs();
  if (js === null) return res.status(404).type("text/plain").send("Not found");
  res.set("Content-Type", "text/javascript; charset=utf-8");
  res.set("Cache-Control", "no-store");
  res.send(js);
});
// The /welcome page's trial_start wiring (Meta StartTrial flag + GA
// backup event), externalized for the same CSP reason — it used to be an
// inline <script> on /welcome and was silently blocked in production.
// The accountId is JSON-encoded exactly as the inline version did; it is
// a public identifier (it already travels in /welcome's own URL).
app.get("/welcome-trial.js", (req, res) => {
  const accountId = (req.query.accountId && String(req.query.accountId).trim()) || "";
  res.set("Content-Type", "text/javascript; charset=utf-8");
  res.set("Cache-Control", "no-store");
  res.send(`window.REPLYR_META_START_TRIAL = { value: 19, currency: "USD", eventID: ${JSON.stringify(accountId)} };
if (typeof window.gtag === "function") {
  window.gtag("event", "trial_start", { event_id: ${JSON.stringify(accountId)}, value: 19, currency: "USD" });
}
`);
});

// Signup/landing page – connect with Google (dark theme, blue accent; see src/views/signup.html)
// The Google tag and Meta pixel snippets are injected at serve time so they
// can be driven by GA_MEASUREMENT_ID / META_PIXEL_ID (empty string — nothing
// injected — when unset).
function signupPageHtml() {
  const html = fs.readFileSync(path.join(__dirname, "views", "signup.html"), "utf8");
  const tag = [googleTagHeadHtml(), metaPixelHeadHtml()].filter(Boolean).join("\n");
  if (!tag) return html;
  return html.replace("</head>", `${tag}\n</head>`);
}
app.get("/", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(signupPageHtml());
});
app.get("/signup", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(signupPageHtml());
});

// Shown when user connects with Google but has no Business Profile (or no location)
app.get("/no-business", (req, res) => {
  const reason = (req.query.reason || "").trim();
  const isNoLocation = reason === "no_location";
  res.set("Content-Type", "text/html; charset=utf-8");
  const body = isNoLocation
    ? `    <h1>No <em>business location</em> yet</h1>
    <p><strong>Connected with the wrong Google account?</strong> Your Google account is connected, but there’s no business location linked to it. Business locations often live under a different Google account than the one you’d expect — a personal account, or one a manager or agency set up. If that might be you, sign in with the other account:</p>
    <p style="margin-top:18px"><a href="/auth/google?prompt=select_account" class="doc-btn">Try a different Google account</a></p>
    <p style="margin-top:18px">If the account was the right one, Replyr needs a Google Business Profile (and at least one location) to reply to reviews. Create or complete your <a href="https://business.google.com" target="_blank" rel="noopener">Google Business Profile</a>, then try connecting again.</p>
    <p style="margin-top:18px"><a href="/" class="doc-btn">← Back to Replyr</a></p>
    <p style="margin-top:14px;font-size:13px;"><a href="/contact">Contact us</a></p>`
    : `    <h1>No <em>Google Business Profile</em></h1>
    <p><strong>Connected with the wrong Google account?</strong> The Google account you signed in with doesn’t have access to any business profile. Business listings often live under a different Google account than the one you’d expect — a personal account, or one a manager or agency set up. If that might be you, sign in with the other account:</p>
    <p style="margin-top:18px"><a href="/auth/google?prompt=select_account" class="doc-btn">Try a different Google account</a></p>
    <p style="margin-top:18px">If you don’t have a listing yet, create or claim it at <a href="https://business.google.com" target="_blank" rel="noopener">business.google.com</a>, then connect again. If you were just exploring, no problem — you can go back to the homepage.</p>
    <p style="margin-top:18px"><a href="/" class="doc-btn">← Back to Replyr</a></p>
    <p style="margin-top:14px;font-size:13px;"><a href="/contact">Contact us</a></p>`;
  res.send(darkShellHtml({
    title: "Replyr – No business profile",
    bodyHtml: body,
    narrow: true
  }));
});

// Dev-only fake-auth shortcut. Mints a session cookie + ensures a business
// record exists so /connected and /pro work without real Google OAuth. Requires
// REPLYR_DEV_LOGIN=1 AND NODE_ENV !== production — both must hold or the route
// 404s. Never enable in production.
app.get("/dev/login", async (req, res, next) => {
  try {
    if (process.env.NODE_ENV === "production" || process.env.REPLYR_DEV_LOGIN !== "1") {
      return res.status(404).send("Not found");
    }
    const accountId = (req.query.accountId && String(req.query.accountId).trim()) || "dev-local";
    const wantPro = req.query.pro === "1";
    const existing = await getBusiness(accountId);
    await upsertBusiness({
      accountId,
      locationId: existing?.locationId || "dev-location",
      name: existing?.name || "Dev Local Business",
      isPro: wantPro || !!existing?.isPro
    });
    setSessionCookie(res, accountId);
    const returnToRaw = (req.query.return_to && String(req.query.return_to).trim()) || "";
    const returnTo = returnToRaw.startsWith("/") && !returnToRaw.startsWith("//")
      ? returnToRaw
      : `/connected?accountId=${encodeURIComponent(accountId)}`;
    res.redirect(returnTo);
  } catch (err) {
    next(err);
  }
});

// Dashboard: re-run Google sign-in and land back on /connected
app.get("/dashboard", authRouteLimiter, async (req, res, next) => {
  try {
    const returnToRaw = (req.query.return_to && String(req.query.return_to).trim()) || "";
    const returnTo = returnToRaw.startsWith("/") && !returnToRaw.startsWith("//") ? returnToRaw : null;
    const url = await getAuthUrl({ returnTo });
    res.redirect(url);
  } catch (err) {
    req.log.error(err, "Failed to get Google auth URL");
    next(err);
  }
});

// Success page after OAuth (callback redirects here)
app.get("/connected", async (req, res, next) => {
  try {
    const nameFromQuery = (req.query.name && String(req.query.name).trim()) || "";
    let accountId = (req.query.accountId && String(req.query.accountId).trim()) || null;
    if (accountId && !canAccessAccount(req, accountId)) {
      const returnTo = encodeURIComponent(req.originalUrl || "/connected");
      return res.redirect(`/auth/google?return_to=${returnTo}`);
    }
    const justSubscribed = req.query.subscribed === "1";
    let currentContact = "";
    let currentAutoReply = false;
    let currentAutoReplyMode = "instant";
    let currentNotificationEmail = "";
    let currentWeeklyDigest = true;
    let businessName = "";
    let trialEndsAt = null;
    let trialDaysLeft = null;
    let trialEndDateFormatted = "";
    let subscribedAt = null;
    let trialEndedNoSubscription = false;
    let isPro = false;
    let gratisAccess = false;
    let freeRepliesUsed = 0;
    let widgetCard = "";
    if (accountId) {
      let business = await getBusiness(accountId);
      // Backfill trial for existing businesses that connected before trial existed
      if (business && (business.trialEndsAt == null || business.trialEndsAt === "")) {
        const endsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
        await upsertBusiness({ ...business, trialEndsAt: endsAt });
        business = { ...business, trialEndsAt: endsAt };
      }
      currentContact = (business && business.contact) ? String(business.contact) : "";
      currentAutoReplyMode = (business && business.autoReplyMode) ? String(business.autoReplyMode) : "instant";
      currentNotificationEmail = (business && business.notificationEmail) ? String(business.notificationEmail) : "";
      currentWeeklyDigest = business ? business.weeklyDigestEnabled !== false : true;
      businessName = (business && business.name) ? String(business.name) : "";
      subscribedAt = business?.subscribedAt ?? null;
      if (business && business.trialEndsAt) {
        const end = new Date(business.trialEndsAt);
        trialEndsAt = business.trialEndsAt;
        trialDaysLeft = Math.ceil((end - new Date()) / (24 * 60 * 60 * 1000));
        trialEndDateFormatted = end.toLocaleDateString("en-US", { weekday: "short", year: "numeric", month: "short", day: "numeric" });
      }
      isPro = !!(business && business.isPro);
      freeRepliesUsed = Number(business?.freeRepliesUsed || 0);
      gratisAccess = isGratisAccount(accountId) || !!(business && business.gratisAccess);
      // Website widget embed code: loading this page is what lazily creates
      // the account's widget token (persisted on every location row).
      if (business) {
        try {
          const widgetToken = await ensureWidgetToken(accountId, { logger: req.log });
          if (widgetToken) {
            const appBase = (process.env.BASE_URL || "").trim().replace(/\/$/, "") || "https://replyr.pro";
            const snippet = `<div data-replyr-widget></div>\n<script src="${appBase}/widget/${widgetToken}.js" async></script>`;
            widgetCard = `<div class="card website-widget-section" data-account-id="${escapeHtml(accountId)}">
  <div class="card-title">Website widget</div>
  <div class="card-desc">Show your Google rating and recent reviews on your own website — they update automatically. Paste this snippet where you want them to appear:</div>
  <textarea readonly rows="3" aria-label="Widget embed code" style="width:100%;background:var(--surface2);border:1px solid var(--border);border-radius:10px;color:var(--text);font-family:ui-monospace,SFMono-Regular,monospace;font-size:11.5px;padding:10px 12px;resize:vertical" id="widgetEmbedCode">${escapeHtml(snippet)}</textarea>
  <p class="card-desc" style="margin:8px 0 0;font-size:12px">Includes a small “Powered by Replyr” note. <a href="/review-card?accountId=${encodeURIComponent(accountId)}" style="color:var(--accent2)">Print QR review cards →</a></p>
</div>`;
          }
        } catch (err) {
          req.log?.warn({ err, accountId }, "Widget: could not prepare embed code");
        }
      }
      trialEndedNoSubscription =
        !gratisAccess &&
        !isPro &&
        trialEndsAt != null &&
        trialDaysLeft != null &&
        trialDaysLeft < 0 &&
        !subscribedAt;
      if (trialEndedNoSubscription && business && business.autoReplyEnabled) {
        await upsertBusiness({ ...business, autoReplyEnabled: false });
        currentAutoReply = false;
      } else {
        currentAutoReply = !!(business && business.autoReplyEnabled);
      }
    }
    const displayName = nameFromQuery || businessName || "your business";
    const contactUs = publicContactEmail();
    const billingPortalUrl = (process.env.STRIPE_CUSTOMER_PORTAL_URL || "").trim();
    const hasBillingPortal = billingPortalUrl.startsWith("http");
    const nextStepLine = contactUs
      ? `Questions? Contact us at <a href="${contactUs.startsWith("http") ? escapeHtml(contactUs) : "mailto:" + escapeHtml(contactUs)}">${escapeHtml(contactUs)}</a>.`
      : "";
    const trialEndingSoon =
      trialEndsAt != null &&
      !subscribedAt &&
      trialDaysLeft != null &&
      trialDaysLeft >= 0 &&
      trialDaysLeft <= 7;
    const trialBarPct = trialEndsAt != null && trialDaysLeft != null && trialDaysLeft >= 0 ? Math.min(100, (trialDaysLeft / 30) * 100) : 0;
    const trialCard =
      gratisAccess && accountId
        ? `<div class="card trial-card">
  <div class="card-label">Your account</div>
  <div class="trial-days" style="color:var(--accent)">Complimentary access</div>
  <div class="trial-ends">You have full access to Replyr auto-reply at no charge.</div>
</div>`
        : trialEndsAt != null
          ? `<div class="card trial-card">
  <div class="card-label">Your 30-day free trial</div>
  ${trialEndedNoSubscription ? `<div class="trial-days" style="color:var(--muted);font-size:24px">Trial ended</div><div class="trial-ends">Subscribe to re-enable auto-reply.</div><div class="upgrade-link"><a href="/subscribe${accountId ? "?accountId=" + encodeURIComponent(accountId) : ""}">View plans →</a></div>` : `<div class="trial-days">${trialDaysLeft != null && trialDaysLeft >= 0 ? escapeHtml(String(trialDaysLeft)) : "0"} <span>days left</span></div>
  <div class="trial-ends">${trialDaysLeft != null && trialDaysLeft >= 0 ? "Ends " : "Ended "}${escapeHtml(trialEndDateFormatted)}</div>
  ${trialEndingSoon ? `<div class="trial-ends" style="color:var(--accent);margin-bottom:8px">Ends in ${trialDaysLeft} day${trialDaysLeft === 1 ? "" : "s"}. <a href="/subscribe${accountId ? "?accountId=" + encodeURIComponent(accountId) : ""}" style="color:inherit;font-weight:600">Subscribe</a></div>` : ""}
  <div class="trial-bar"><div class="trial-bar-fill" style="width:${trialBarPct}%"></div></div>
  <div class="upgrade-link">Upgrade to keep auto-reply after your trial. <a href="/subscribe${accountId ? "?accountId=" + encodeURIComponent(accountId) : ""}">View plans →</a></div>
</div>`}`
          : "";
    const autoReplyCard = accountId
      ? `<div class="card auto-reply-section" data-account-id="${escapeHtml(accountId)}" data-trial-ended="${trialEndedNoSubscription ? "1" : "0"}">
  <div class="card-title">Auto-reply</div>
  <div class="toggle-row">
    <label class="toggle">
      <input type="checkbox" id="auto-reply-toggle" role="switch" aria-checked="${currentAutoReply ? "true" : "false"}" aria-label="Reply to new Google reviews automatically" ${currentAutoReply ? "checked" : ""} ${trialEndedNoSubscription ? "disabled" : ""}>
      <div class="toggle-track"></div>
    </label>
    <span class="toggle-label">Reply to new Google reviews automatically</span>
  </div>
  ${trialEndedNoSubscription ? '<p class="trial-gate-msg" style="font-size:13px;color:var(--danger);margin-top:12px">Subscribe to re-enable auto-reply.</p>' : ""}
  <p id="auto-reply-msg" class="connected-msg" aria-live="polite"></p>
</div>`
      : "";
    const previewModeOn = currentAutoReplyMode === "delayed";
    const previewModeCard = accountId
      ? `<div class="card reply-preview-section" data-account-id="${escapeHtml(accountId)}">
  <div class="card-title">Reply preview (low-star reviews)</div>
  <div class="card-desc">For 1–3 star reviews, hold the AI-generated reply for 15 minutes and email you a cancel link before it posts. 4–5 star replies still post immediately.</div>
  <div class="toggle-row" style="margin-top:14px">
    <label class="toggle">
      <input type="checkbox" id="reply-preview-toggle" role="switch" aria-checked="${previewModeOn ? "true" : "false"}" aria-label="Email me before low-star replies post" ${previewModeOn ? "checked" : ""}>
      <div class="toggle-track"></div>
    </label>
    <span class="toggle-label">Email me before low-star replies post</span>
  </div>
  <div id="notification-email-row" class="contact-input-row" style="margin-top:14px${previewModeOn ? "" : ";display:none"}">
    <input type="email" id="notification-email-input" value="${escapeHtml(currentNotificationEmail)}" placeholder="you@example.com">
    <button type="button" id="notification-email-save-btn" class="btn-save">Save</button>
  </div>
  <p id="reply-preview-msg" class="connected-msg" aria-live="polite"></p>
</div>`
      : "";
    const digestCard = accountId
      ? `<div class="card weekly-digest-section" data-account-id="${escapeHtml(accountId)}">
  <div class="card-title">Weekly summary email</div>
  <div class="card-desc">Every Monday we email you a recap — reviews handled, your rating trend, and what customers are talking about. Sent to your notification email.</div>
  <div class="toggle-row" style="margin-top:14px">
    <label class="toggle">
      <input type="checkbox" id="weekly-digest-toggle" role="switch" aria-checked="${currentWeeklyDigest ? "true" : "false"}" aria-label="Send me a weekly summary email" ${currentWeeklyDigest ? "checked" : ""}>
      <div class="toggle-track"></div>
    </label>
    <span class="toggle-label">Send me a weekly summary</span>
  </div>
  <p id="weekly-digest-msg" class="connected-msg" aria-live="polite"></p>
</div>`
      : "";
    // Trial-only "Try it now": up to 5 free replies to latest unreplied reviews.
    // Shown only on an active trial, not subscribed, auto-reply OFF, under the cap.
    // The card also toggles with the auto-reply switch (see /connected.js).
    const trialActive = trialEndsAt != null && new Date(trialEndsAt) > new Date();
    const freeRepliesRemaining = Math.max(0, 5 - freeRepliesUsed);
    const freeReplyCountLabel = freeRepliesUsed === 0 ? "5 free replies ready" : `${freeRepliesUsed} of 5 used`;
    const showTryIt = accountId && trialActive && !subscribedAt && !currentAutoReply && freeRepliesUsed < 5;
    const tryItCard = showTryIt
      ? `<div class="card" id="free-reply-section" data-account-id="${escapeHtml(accountId)}">
  <div class="card-title">Try it now</div>
  <div class="card-desc">We'll reply to your latest unreplied Google reviews, free (up to 5). You'll see them on your listing.</div>
  <button type="button" id="free-reply-btn" class="btn btn-primary"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M13 2L3 6l4 3 3 4 3-11z"/></svg>Reply to latest reviews</button>
  <p id="free-reply-count" class="card-desc" style="margin:8px 0 0;font-size:12px">${escapeHtml(freeReplyCountLabel)}</p>
  <p id="free-reply-msg" class="connected-msg" aria-live="polite"></p>
</div>`
      : "";
    const contactCard = accountId
      ? `<div class="card contact-section" data-account-id="${escapeHtml(accountId)}">
  <div class="card-title">Contact for 1–3 star replies</div>
  <div class="card-desc">If a customer leaves a low or mixed rating (1–3 stars), we'll suggest they reach out. Add your phone or email so the reply uses your real contact.</div>
  <div class="contact-input-row">
    <input type="text" id="contact-input" value="${escapeHtml(currentContact)}" placeholder="Phone or email">
    <button type="button" id="contact-save-btn" class="btn-save">Save</button>
  </div>
  <p id="contact-msg" class="connected-msg" aria-live="polite"></p>
</div>`
      : "";
    const proCard = accountId
      ? `<div class="card card-full" id="pro-contacts-section" data-account-id="${escapeHtml(accountId)}" data-is-pro="${isPro ? "1" : "0"}">
  <div class="pro-card-header">
    <div class="pro-card-intro">
      <div class="card-title">Replyr Pro – Customer list</div>
      <div class="card-desc" style="margin-bottom:0">Upload a CSV of customers for future promos and birthday messages.</div>
    </div>
    <div class="pro-stat-badges">
      <span class="contacts-badge" id="pro-contacts-count">0 contacts</span>
      <span class="contacts-badge" id="pro-sms-usage-badge">SMS credits this month: --/--</span>
    </div>
  </div>
  <p id="pro-sms-usage-msg" class="connected-msg" aria-live="polite" style="margin-top:10px"></p>
  ${isPro
    ? `<div class="field-specs"><ul class="field-specs-list"><li><strong>Required:</strong> column <code>email</code></li><li><strong>Recommended:</strong> <code>first_name</code> or <code>name</code>; <code>birthday</code> or <code>birth_date</code> (YYYY-MM-DD or MM/DD)</li><li><strong>Optional:</strong> <code>phone</code> (for SMS)</li></ul><p class="field-specs-foot">Max 5MB. Each upload replaces your current list. <a href="/compliance" style="color:var(--accent2);text-decoration:none">Compliance →</a></p></div>
  <label class="csv-zone"><input type="file" id="pro-csv-input" accept=".csv,text/csv,text/plain" aria-label="Choose CSV"> <div class="csv-icon">📂</div><div class="csv-zone-title">Drop your CSV here or click to browse</div><div class="csv-zone-sub">No file chosen · Max 5MB</div></label>
  <div id="pro-mapping-wrap" class="pro-mapping-wrap" style="display:none;"><p class="pro-mapping-label">Map your columns:</p><div class="pro-mapping-row"><label>Email *</label><select id="pro-map-email" data-field="email"></select></div><div class="pro-mapping-row"><label>First name</label><select id="pro-map-first_name" data-field="first_name"><option value="">— Don't use —</option></select></div><div class="pro-mapping-row"><label>Birthday</label><select id="pro-map-birthday" data-field="birthday"><option value="">— Don't use —</option></select></div><div class="pro-mapping-row"><label>Phone</label><select id="pro-map-phone" data-field="phone"><option value="">— Don't use —</option></select></div></div>
  <button type="button" id="pro-upload-btn" class="btn btn-ghost" style="max-width:180px"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 2v9M4 8l4 4 4-4"/><path d="M2 14h12"/></svg>Upload CSV</button>
  <p id="pro-upload-msg" class="connected-msg" aria-live="polite"></p>
  <div style="margin-top:12px"><button type="button" id="pro-view-customers-btn" class="btn btn-ghost" style="font-size:13px">View customers</button></div>
  <div id="pro-customers-list-wrap" style="display:none;margin-top:16px;overflow-x:auto"><table class="pro-customers-table" id="pro-customers-table"><thead><tr><th>Email</th><th>First name</th><th>Birthday</th><th>Phone</th><th>Status</th></tr></thead><tbody id="pro-customers-tbody"></tbody></table><div id="pro-customers-pagination" style="margin-top:10px;font-size:13px;color:var(--muted)"></div></div>
  <div class="pro-manage-row"><a href="/pro?accountId=${encodeURIComponent(accountId)}" class="manage-link manage-link-block">🗓 Manage campaigns <span class="manage-link-sub">(birthday, events, one-off)</span> →</a></div>`
    : `<div class="card-desc" style="margin-bottom:12px">Replyr Pro turns your customer list into automated, personal outreach. This is included in <strong>Replyr Pro</strong>.</div>
  <ul class="pro-benefits"><li><strong>Customer database</strong> — Upload a CSV (email, name, birthday, phone). We store it securely per business.</li><li><strong>Birthday messages</strong> — We automatically email and text customers on their birthday. Add a coupon or any offer you choose.</li><li><strong>Holiday & event campaigns</strong> — Mothers Day, Fathers Day, and more by email and SMS. You pick the discount or message.</li><li><strong>Your voice or ours</strong> — Curate the message yourself or let Replyr write it.</li><li><strong>Sent on your behalf</strong> — Messages go out with your business name (email and SMS); replies go to your contact email.</li><li><strong>Review requests</strong> — After a visit, text customers a Google review link. Uses your monthly SMS credits (500–10,000 included by plan, then 3¢ per credit).</li></ul>
  <p class="card-desc" style="margin-bottom:8px">By uploading and sending you confirm you have permission to email and text those contacts. We send email to contacts with an address; if SMS is enabled, we also send a short text to contacts with a mobile number. <a href="/compliance" style="color:var(--accent2)">Compliance</a>.</p>
  <p><a href="/subscribe?accountId=${encodeURIComponent(accountId)}" class="manage-link">Upgrade to Pro →</a> to unlock the customer list and automated campaigns.</p>`}
</div>`
      : "";
    const reviewsCard = accountId
      ? `<div class="card reviews-card" id="recent-reviews">
  <div class="card-title">Recent reviews</div>
  <div id="reviews-list" class="reviews-list"><p class="reviews-loading">Loading reviews…</p></div>
</div>`
      : "";
    const freeReplySection = accountId
      ? `<div class="connected-body">
  <aside class="connected-sidebar" id="settings" aria-label="Account and review tools">
    <div class="connected-stack">${trialCard}${autoReplyCard}${previewModeCard}${digestCard}${tryItCard}${contactCard}${widgetCard}</div>
  </aside>
  <div class="connected-pro-wrap">${reviewsCard}${proCard}</div>
</div>`
      : "";
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Replyr – Connected</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link href="https://fonts.googleapis.com/css2?family=Fraunces:ital,wght@0,300;0,400;0,600;1,300&family=DM+Sans:wght@300;400;500;600&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/connected-shell.css">
<style>
  :root { --bg: #0f0f11; --surface: #17171a; --surface2: #1e1e22; --border: rgba(255,255,255,0.07); --accent: #4a9eff; --accent2: #7c6af7; --text: #f0ede8; --muted: #7a7880; --danger: #ff6b6b; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--bg); color: var(--text); font-family: 'DM Sans', sans-serif; font-size: 15px; min-height: 100vh; overflow-x: hidden; }
  body::before { content: ''; position: fixed; top: -200px; left: 50%; transform: translateX(-50%); width: 800px; height: 500px; background: radial-gradient(ellipse, rgba(124,106,247,0.12) 0%, transparent 70%); pointer-events: none; z-index: 0; }
  .wrapper { width: 100%; max-width: 1120px; margin: 0 auto; padding: 48px 24px 80px; position: relative; z-index: 1; }
  .hero-card { background: var(--surface); border: 1px solid var(--border); border-radius: 24px; padding: 40px 32px; text-align: center; margin-bottom: 20px; animation: fadeUp 0.4s ease both; position: relative; overflow: hidden; }
  .hero-card::after { content: ''; position: absolute; bottom: 0; left: 0; right: 0; height: 2px; background: linear-gradient(90deg, transparent, var(--accent2), var(--accent), transparent); opacity: 0.5; }
  .logo-mark { display: inline-flex; align-items: center; gap: 8px; margin-bottom: 16px; font-size: 15px; font-weight: 600; color: var(--muted); letter-spacing: 0.02em; }
  .logo-icon { width: 28px; height: 28px; background: linear-gradient(135deg, var(--accent2), var(--accent)); border-radius: 8px; display: flex; align-items: center; justify-content: center; font-size: 14px; }
  .hero-title { font-family: 'Fraunces', serif; font-size: 32px; font-weight: 400; color: var(--text); margin-bottom: 10px; }
  .hero-title span { color: var(--accent); font-style: italic; }
  .hero-desc { color: var(--muted); font-size: 14px; line-height: 1.6; max-width: 460px; margin: 0 auto 6px; }
  .hero-desc a { color: var(--accent2); text-decoration: none; }
  .hero-desc a:hover { text-decoration: underline; }
  .connected-badge { display: inline-flex; align-items: center; gap: 6px; background: rgba(74,158,255,0.12); border: 1px solid rgba(74,158,255,0.25); border-radius: 20px; padding: 5px 12px; font-size: 12px; font-weight: 600; color: var(--accent); letter-spacing: 0.06em; text-transform: uppercase; margin-bottom: 20px; }
  .connected-badge::before { content: ''; width: 6px; height: 6px; background: var(--accent); border-radius: 50%; animation: pulse 2s infinite; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
  .connected-body { display: grid; grid-template-columns: minmax(0, 340px) minmax(0, 1fr); gap: 24px; align-items: start; margin-bottom: 8px; }
  @media (max-width: 900px) { .connected-body { grid-template-columns: 1fr; } }
  .connected-stack { display: flex; flex-direction: column; gap: 16px; }
  .connected-sidebar .card { min-height: 0; }
  .connected-pro-wrap .card-full { margin-top: 0; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 20px; padding: 24px; animation: fadeUp 0.4s ease both; transition: border-color 0.2s; min-width: 0; display: flex; flex-direction: column; }
  .card:hover { border-color: rgba(255,255,255,0.12); }
  .connected-stack .card:nth-child(1) { animation-delay: 0.05s; } .connected-stack .card:nth-child(2) { animation-delay: 0.08s; } .connected-stack .card:nth-child(3) { animation-delay: 0.11s; } .connected-stack .card:nth-child(4) { animation-delay: 0.14s; }
  @keyframes fadeUp { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: translateY(0); } }
  .trial-card { background: linear-gradient(135deg, rgba(124,106,247,0.12), rgba(74,158,255,0.08)); border-color: rgba(124,106,247,0.25); }
  .card-label { font-size: 11px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); margin-bottom: 12px; }
  .trial-days { font-family: 'Fraunces', serif; font-size: 48px; font-weight: 300; color: var(--accent); line-height: 1; margin-bottom: 4px; }
  .trial-days span { font-size: 18px; color: var(--muted); font-family: 'DM Sans', sans-serif; font-weight: 400; }
  .trial-ends { font-size: 13px; color: var(--muted); margin-bottom: 16px; }
  .trial-bar { height: 4px; background: rgba(255,255,255,0.08); border-radius: 4px; margin-bottom: 16px; overflow: hidden; }
  .trial-bar-fill { height: 100%; background: linear-gradient(90deg, var(--accent2), var(--accent)); border-radius: 4px; transition: width 0.3s; }
  .upgrade-link { font-size: 13px; color: var(--muted); padding-top: 12px; }
  .upgrade-link a { color: var(--accent); text-decoration: none; font-weight: 600; }
  .upgrade-link a:hover { text-decoration: underline; }
  .connected-sidebar .card > .connected-msg { margin-top: auto; padding-top: 14px; }
  .connected-sidebar .trial-card .upgrade-link { margin-top: auto; }
  .card-title { font-family: 'Fraunces', serif; font-size: 17px; font-weight: 400; color: var(--text); margin-bottom: 16px; }
  .card-desc { font-size: 13px; color: var(--muted); line-height: 1.6; margin-bottom: 18px; }
  .toggle-row { display: flex; align-items: center; gap: 10px; padding: 12px 14px; background: var(--surface2); border-radius: 12px; border: 1px solid var(--border); }
  .toggle { position: relative; width: 36px; height: 20px; flex-shrink: 0; cursor: pointer; }
  .toggle input { opacity: 0; width: 0; height: 0; position: absolute; }
  .toggle-track { position: absolute; inset: 0; background: #333; border-radius: 20px; transition: 0.3s; }
  .toggle-track::before { content: ''; position: absolute; width: 14px; height: 14px; left: 3px; top: 3px; background: var(--text); border-radius: 50%; transition: 0.3s; }
  .toggle input:not(:checked) + .toggle-track { background: #333; }
  .toggle input:checked + .toggle-track { background: var(--accent); }
  .toggle input:checked + .toggle-track::before { background: var(--bg); transform: translateX(16px); }
  .toggle input:disabled + .toggle-track { opacity: 0.6; cursor: not-allowed; }
  .toggle-label { font-size: 13px; color: var(--text); font-weight: 500; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; border: none; border-radius: 10px; font-family: 'DM Sans', sans-serif; font-size: 14px; font-weight: 600; cursor: pointer; padding: 11px 20px; transition: all 0.2s; letter-spacing: 0.01em; width: 100%; }
  .btn-primary { background: var(--accent); color: #0f0f11; }
  .btn-primary:hover:not(:disabled) { background: #6bafff; transform: translateY(-1px); box-shadow: 0 4px 20px rgba(74,158,255,0.25); }
  .btn-primary:disabled { opacity: 0.7; cursor: not-allowed; }
  .btn-ghost { background: var(--surface2); color: var(--text); border: 1px solid var(--border); width: auto; }
  .btn-ghost:hover { background: rgba(124,106,247,0.15); border-color: rgba(124,106,247,0.4); }
  .contact-input-row { display: flex; gap: 8px; margin-top: 14px; }
  input[type="text"], input[type="tel"] { flex: 1; min-width: 0; background: var(--surface2); border: 1px solid var(--border); border-radius: 10px; color: var(--text); font-family: 'DM Sans', sans-serif; font-size: 14px; padding: 11px 14px; outline: none; transition: border-color 0.2s, box-shadow 0.2s; }
  input:focus { border-color: rgba(74,158,255,0.4); box-shadow: 0 0 0 3px rgba(74,158,255,0.08); }
  .btn-save { background: var(--accent2); color: #fff; border: none; border-radius: 10px; font-family: 'DM Sans', sans-serif; font-size: 14px; font-weight: 600; cursor: pointer; padding: 11px 18px; transition: all 0.2s; white-space: nowrap; }
  .btn-save:hover:not(:disabled) { background: #9084f9; transform: translateY(-1px); box-shadow: 0 4px 16px rgba(124,106,247,0.3); }
  .btn-save:disabled { opacity: 0.7; cursor: not-allowed; }
  .card-full { animation-delay: 0.2s; min-width: 0; width: 100%; }
  .pro-card-header { display: grid; grid-template-columns: 1fr auto; gap: 16px 20px; align-items: center; margin-bottom: 20px; }
  @media (max-width: 600px) { .pro-card-header { grid-template-columns: 1fr; align-items: start; } .pro-stat-badges { flex-direction: row; flex-wrap: wrap; justify-content: flex-start; width: 100%; } }
  .pro-card-intro .card-title { margin-bottom: 8px; }
  .pro-stat-badges { display: flex; flex-direction: column; gap: 8px; align-items: stretch; justify-self: end; }
  .pro-stat-badges .contacts-badge { text-align: left; min-width: 0; max-width: 100%; line-height: 1.35; padding: 8px 12px; font-size: 10px; }
  .contacts-badge { font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); background: var(--surface2); padding: 5px 10px; border-radius: 8px; border: 1px solid var(--border); }
  .field-specs { background: var(--surface2); border-radius: 12px; padding: 16px 18px; font-size: 13px; color: var(--muted); line-height: 1.65; margin-bottom: 16px; border: 1px solid var(--border); }
  .field-specs strong { color: var(--text); }
  .field-specs code { background: rgba(255,255,255,0.07); border-radius: 4px; padding: 1px 6px; font-size: 12px; color: var(--accent); }
  .field-specs-list { margin: 0; padding-left: 18px; list-style: disc; }
  .field-specs-list li { margin-bottom: 8px; }
  .field-specs-foot { margin: 12px 0 0; padding-top: 12px; border-top: 1px solid var(--border); font-size: 12px; color: var(--muted); }
  .csv-zone { border: 1.5px dashed rgba(255,255,255,0.1); border-radius: 14px; padding: 24px; text-align: center; margin: 16px 0; cursor: pointer; transition: border-color 0.2s, background 0.2s; display: block; }
  .csv-zone:hover { border-color: rgba(74,158,255,0.35); background: rgba(74,158,255,0.04); }
  .csv-zone input[type="file"] { display: none; }
  .csv-icon { font-size: 28px; margin-bottom: 8px; }
  .csv-zone-title { font-size: 14px; font-weight: 600; color: var(--text); margin-bottom: 4px; }
  .csv-zone-sub { font-size: 12px; color: var(--muted); }
  .pro-mapping-wrap { margin-top: 12px; padding: 12px; background: var(--surface2); border-radius: 12px; border: 1px solid var(--border); font-size: 13px; }
  .pro-mapping-label { margin: 0 0 8px; color: var(--muted); }
  .pro-mapping-row { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
  .pro-mapping-row label { min-width: 80px; color: var(--text); }
  .pro-mapping-row select { flex: 1; max-width: 180px; padding: 6px 10px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; color: var(--text); }
  .empty-state { text-align: center; padding: 20px 0 4px; color: var(--muted); font-size: 13px; }
  .pro-customers-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .pro-customers-table th, .pro-customers-table td { padding: 8px 10px; text-align: left; border-bottom: 1px solid var(--border); }
  .pro-customers-table th { color: var(--muted); font-weight: 600; }
  .pro-customers-table td { color: var(--text); }
  .manage-link { display: inline-flex; align-items: center; gap: 6px; margin-top: 12px; color: var(--accent2); font-size: 13px; font-weight: 500; text-decoration: none; transition: color 0.2s; }
  .manage-link:hover { color: #a099f7; }
  .pro-manage-row { margin-top: 20px; padding-top: 18px; border-top: 1px solid var(--border); text-align: center; }
  .manage-link-block { margin-top: 0; justify-content: center; flex-wrap: wrap; text-align: center; }
  .manage-link-sub { color: var(--muted); font-weight: 400; }
  .stars-row { display: flex; gap: 2px; margin-bottom: 6px; }
  .star { color: #f59e0b; font-size: 13px; }
  .connected-msg { margin-top: 8px; font-size: 13px; min-height: 1.4em; }
  .connected-msg.ok { color: #6ee7a3; }
  .connected-msg.err { color: var(--danger); }
  .pro-benefits { margin: 12px 0; padding-left: 20px; font-size: 13px; color: var(--muted); line-height: 1.6; }
  .pro-benefits li { margin-bottom: 6px; }
  .thanks-msg { margin-bottom: 12px; padding: 10px 14px; background: rgba(74,158,255,0.12); border-radius: 10px; color: var(--accent); font-size: 14px; }
  .connected-page-footer { margin-top: 40px; padding-top: 28px; border-top: 1px solid var(--border); text-align: center; font-size: 13px; color: var(--muted); }
  .connected-page-footer a { color: var(--accent2); text-decoration: none; }
  .connected-page-footer a:hover { text-decoration: underline; }
</style>
</head>
<body>
<div class="wrapper" ${accountId ? `data-account-id="${escapeHtml(accountId)}"` : ""}>
  <nav class="app-nav" aria-label="Replyr">
    <a class="app-nav-brand" href="/connected${accountId ? "?accountId=" + encodeURIComponent(accountId) : ""}"><div class="logo-icon">💬</div>Replyr</a>
    <div class="app-nav-tabs">
      <a class="app-nav-tab active" href="/connected${accountId ? "?accountId=" + encodeURIComponent(accountId) : ""}">Reviews</a>
      <a class="app-nav-tab" href="${accountId ? "/pro?accountId=" + encodeURIComponent(accountId) : "/subscribe"}">Campaigns</a>
      <a class="app-nav-tab" href="/subscribe${accountId ? "?accountId=" + encodeURIComponent(accountId) : ""}">Billing</a>
    </div>
  </nav>
  <div class="page-head">
    <h1>${escapeHtml(displayName)}</h1>
    <div class="connected-badge">Connected</div>
  </div>
  ${justSubscribed ? '<p class="thanks-msg">Thanks for subscribing. Auto-reply will continue after your trial.</p>' : ""}
  ${freeReplySection}
  <footer class="connected-page-footer"><a href="/contact">Contact us</a> — questions or concerns?</footer>
</div>
<script src="/connected.js"></script>
<script src="/connected-reviews.js"></script>
</body>
</html>
  `);
  } catch (err) {
    next(err);
  }
});

// Subscribe / upgrade page – plan details and link to Stripe or contact
// Vertical landing pages (kit §6): one template, three content swaps.
for (const verticalKey of ["dentists", "restaurants", "salons"]) {
  app.get(`/for/${verticalKey}`, (req, res) => {
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(verticalPageHtml(verticalKey));
  });
}

app.get("/subscribe", (req, res) => {  const subscribeUrl = process.env.SUBSCRIBE_URL || ""; // Stripe Payment Link or Checkout URL
  const contact = publicContactEmail();
  const priceLabel = process.env.SUBSCRIBE_PRICE || "$19 / month";
  const proStarterPriceLabel = (process.env.SUBSCRIBE_PRO_STARTER_PRICE || "").trim() || "$39 / month";
  const proGrowthPriceLabel = (process.env.SUBSCRIBE_PRO_GROWTH_PRICE || "").trim() || "$89 / month";
  const proScalePriceLabel = (process.env.SUBSCRIBE_PRO_SCALE_PRICE || "").trim() || "$179 / month";
  const stripeProPriceId = (process.env.STRIPE_PRO_PRICE_ID || "").trim(); // legacy fallback
  const stripeProStarterPriceId = (process.env.STRIPE_PRO_STARTER_PRICE_ID || "").trim();
  const stripeProGrowthPriceId = (process.env.STRIPE_PRO_GROWTH_PRICE_ID || "").trim();
  const stripeProScalePriceId = (process.env.STRIPE_PRO_SCALE_PRICE_ID || "").trim();
  const subscribeProUrl = (process.env.SUBSCRIBE_PRO_URL || "").trim(); // Stripe Payment Link for Replyr Pro (e.g. https://buy.stripe.com/...)
  const hasProPrice = Boolean(stripeProPriceId || stripeProStarterPriceId || stripeProGrowthPriceId || stripeProScalePriceId);
  const hasProPaymentLink = subscribeProUrl.startsWith("http");
  const hasPro = hasProPrice || hasProPaymentLink;
  const billingPortalUrl = (process.env.STRIPE_CUSTOMER_PORTAL_URL || "").trim();
  // Prefer ?accountId= in the URL, but fall back to the signed session cookie.
  // Otherwise a signed-in user who lands on /subscribe directly (no query string)
  // gets treated as anonymous and their checkout doesn't link to their account.
  const queryAccountId =
    (req.query.accountId && String(req.query.accountId).trim()) ||
    (req.query.accountid && String(req.query.accountid).trim()) ||
    "";
  const sessionAccountId = readSessionAccountId(req) || "";
  const accountId = queryAccountId || sessionAccountId;
  const baseCheckoutConfigured = Boolean(process.env.STRIPE_SECRET_KEY && getStripeCorePriceId());
  const subscribeUrlTrim = subscribeUrl.trim();
  const subscribeIsStripePaymentLink = /^https?:\/\/buy\.stripe\.com\//i.test(subscribeUrlTrim);
  const hasStripe =
    baseCheckoutConfigured || subscribeUrlTrim.startsWith("http");
  const hasBillingPortal = billingPortalUrl.startsWith("http");
  // When API Checkout is set up, base plan must use /create-checkout-session (accountId + webhook).
  // Never use buy.stripe.com Payment Links as fallback — they get deactivated ("link is no longer active")
  // and the client used to redirect there after a failed Checkout API call.
  const basePlanNeedsSignIn = baseCheckoutConfigured || subscribeIsStripePaymentLink;
  // Payment Links can't carry per-checkout metadata, but they DO pass a
  // client_reference_id query param through to the Checkout Session — so
  // when the signed-in account is known, stamp it onto any payment-link URL
  // we hand out. (The webhook's email fallback in billingLink.js is the
  // safety net when even this is missing.)
  const withClientReference = (url) => {
    if (!accountId || !url || !url.startsWith("http")) return url;
    return `${url}${url.includes("?") ? "&" : "?"}client_reference_id=${encodeURIComponent(accountId)}`;
  };
  const rawCtaHref = baseCheckoutConfigured
    ? "#"
    : subscribeIsStripePaymentLink
      ? "#"
      : subscribeUrlTrim.startsWith("http")
        ? subscribeUrlTrim
        : contact.startsWith("http")
          ? contact
          : contact
            ? "mailto:" + contact
            : "#";
  const ctaHref = withClientReference(rawCtaHref);
  const subscribeProUrlLinked = withClientReference(subscribeProUrl);
  const ctaText = hasStripe ? "Subscribe to Replyr" : "Contact us to subscribe";
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Subscribe – Replyr</title>
  ${googleTagHeadHtml()}
  ${metaPixelHeadHtml()}
  <meta name="description" content="Choose a Replyr plan. Keep auto-replies to your Google reviews after your 30-day free trial — from $19/month. Cancel anytime.">
  <link rel="canonical" href="https://replyr.pro/subscribe">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <meta property="og:type" content="website">
  <meta property="og:title" content="Subscribe – Replyr">
  <meta property="og:description" content="Keep auto-replies to your Google reviews after your free trial — from $19/month. Cancel anytime.">
  <meta property="og:url" content="https://replyr.pro/subscribe">
  <meta property="og:image" content="https://replyr.pro/review-example-1-og.jpg">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="Subscribe – Replyr">
  <meta name="twitter:description" content="Keep auto-replies to your Google reviews after your free trial — from $19/month.">
  <meta name="twitter:image" content="https://replyr.pro/review-example-1-og.jpg">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Fraunces:ital,wght@0,300;0,400;0,600;1,300&family=DM+Sans:wght@300;400;500;600&display=swap" rel="stylesheet" media="print" onload="this.media='all'">
  <noscript><link href="https://fonts.googleapis.com/css2?family=Fraunces:ital,wght@0,300;0,400;0,600;1,300&family=DM+Sans:wght@300;400;500;600&display=swap" rel="stylesheet"></noscript>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Product",
    "name": "Replyr",
    "description": "Automatic replies to your Google Business Profile reviews, in your voice.",
    "brand": { "@type": "Brand", "name": "Replyr" },
    "url": "https://replyr.pro/subscribe",
    "offers": {
      "@type": "Offer",
      "price": "19",
      "priceCurrency": "USD",
      "url": "https://replyr.pro/subscribe",
      "availability": "https://schema.org/InStock"
    }
  }
  </script>
  <style>
    :root { --bg: #0f0f11; --surface: #17171a; --surface2: #1e1e22; --border: rgba(255,255,255,0.07); --accent: #4a9eff; --accent2: #7c6af7; --text: #f0ede8; --muted: #8b8a92; --danger: #ff6b6b; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    .skip-link { position: absolute; left: -9999px; top: 0; z-index: 200; background: var(--accent); color: #0f0f11; padding: 10px 16px; border-radius: 0 0 10px 0; font-weight: 700; font-size: 14px; text-decoration: none; }
    .skip-link:focus { left: 0; }
    body { background: var(--bg); color: var(--text); font-family: 'DM Sans', sans-serif; font-size: 15px; min-height: 100vh; padding: 48px 24px 80px; overflow-x: hidden; }
    body::before { content: ''; position: fixed; top: -200px; left: 50%; transform: translateX(-50%); width: 800px; height: 500px; background: radial-gradient(ellipse, rgba(124,106,247,0.12) 0%, transparent 70%); pointer-events: none; z-index: 0; }
    .subscribe-page { max-width: 480px; width: 100%; margin: 0 auto; position: relative; z-index: 1; }
    .brand { display: flex; align-items: center; justify-content: center; gap: 9px; margin-bottom: 24px; }
    .brand-icon { width: 30px; height: 30px; background: linear-gradient(135deg, var(--accent2), var(--accent)); border-radius: 9px; display: flex; align-items: center; justify-content: center; font-size: 15px; }
    .brand-name { font-size: 16px; font-weight: 700; color: var(--text); letter-spacing: -0.01em; }
    h1 { font-family: 'Fraunces', serif; font-size: 36px; font-weight: 300; letter-spacing: -0.02em; color: var(--text); margin: 0 0 8px; text-align: center; }
    h1 em { color: var(--accent); font-style: italic; }
    .tagline { color: var(--muted); font-size: 14px; line-height: 1.6; margin: 0 0 32px; text-align: center; max-width: 380px; margin-left: auto; margin-right: auto; }
    .plan-card { position: relative; background: var(--surface); border: 1px solid var(--border); border-radius: 20px; padding: 28px 28px; margin-bottom: 16px; transition: border-color 0.2s, transform 0.2s; animation: fadeUp 0.4s ease both; }
    .plan-card:hover { border-color: rgba(255,255,255,0.12); transform: translateY(-2px); }
    .plan-card.recommended { border-color: rgba(74,158,255,0.35); background: linear-gradient(135deg, rgba(124,106,247,0.06), rgba(74,158,255,0.04)); }
    .plan-card:nth-child(2) { animation-delay: 0.05s; } .plan-card:nth-child(3) { animation-delay: 0.1s; } .plan-card:nth-child(4) { animation-delay: 0.15s; } .plan-card:nth-child(5) { animation-delay: 0.2s; }
    .recommended-badge { position: absolute; top: -10px; right: 20px; display: inline-flex; align-items: center; gap: 5px; background: linear-gradient(135deg, var(--accent2), var(--accent)); color: #0f0f11; font-size: 11px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; padding: 5px 11px; border-radius: 999px; box-shadow: 0 4px 14px rgba(74,158,255,0.3); }
    .plan-card h2 { font-family: 'Fraunces', serif; font-size: 22px; font-weight: 400; color: var(--text); margin-bottom: 6px; line-height: 1.2; }
    .plan-desc { color: var(--muted); font-size: 13px; line-height: 1.6; margin-bottom: 16px; }
    .plan-price { font-family: 'Fraunces', serif; font-size: 36px; font-weight: 300; color: var(--text); line-height: 1; margin: 0 0 4px; }
    .plan-price-unit { font-family: 'DM Sans', sans-serif; font-size: 14px; color: var(--muted); font-weight: 400; }
    .plan-price-note { font-size: 12px; color: var(--muted); margin-bottom: 16px; }
    .plan-tagline { font-size: 12px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: var(--accent); margin: 14px 0 14px; }
    .plan-features { list-style: none; margin: 0 0 22px; padding: 0; }
    .plan-features li { position: relative; padding-left: 22px; margin-bottom: 8px; color: var(--muted); font-size: 13px; line-height: 1.5; }
    .plan-features li strong { color: var(--text); font-weight: 600; }
    .plan-features li::before { content: ""; position: absolute; left: 0; top: 5px; width: 14px; height: 14px; background: rgba(74,158,255,0.15); border-radius: 50%; }
    .plan-features li::after { content: ""; position: absolute; left: 4px; top: 8px; width: 6px; height: 3px; border-left: 1.5px solid var(--accent); border-bottom: 1.5px solid var(--accent); transform: rotate(-45deg); }
    .cta-wrap { text-align: center; }
    .cta-msg { word-break: break-word; }
    button.cta-btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; padding: 13px 24px; background: var(--accent); color: #0f0f11; border: none; border-radius: 12px; font-family: 'DM Sans', sans-serif; font-weight: 700; font-size: 14px; cursor: pointer; transition: all 0.2s; width: 100%; letter-spacing: -0.01em; }
    button.cta-btn:hover:not(:disabled) { background: #6bafff; transform: translateY(-1px); box-shadow: 0 8px 30px rgba(74,158,255,0.25); }
    button.cta-btn:disabled { opacity: 0.7; cursor: not-allowed; }
    .plan-card.recommended button.cta-btn { background: linear-gradient(135deg, var(--accent2), var(--accent)); }
    .plan-card.recommended button.cta-btn:hover:not(:disabled) { box-shadow: 0 8px 30px rgba(124,106,247,0.35); }
    .back-row { text-align: center; margin-top: 24px; font-size: 13px; color: var(--muted); }
    .back-row a { color: var(--accent2); text-decoration: none; font-weight: 500; }
    .back-row a:hover { color: #a099f7; text-decoration: underline; }
    .back-row + .back-row { margin-top: 8px; }
    @keyframes fadeUp { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: translateY(0); } }
  </style>
</head>
<body>
  <a class="skip-link" href="#main">Skip to content</a>
  <div class="subscribe-page" data-account-id="${escapeHtml(accountId)}" data-fallback-url="${escapeHtml(ctaHref)}" data-base-requires-account="${basePlanNeedsSignIn ? "1" : "0"}" data-pro-url="${escapeHtml(subscribeProUrlLinked)}" data-pro-use-checkout="${hasProPrice ? "1" : "0"}">
    <header class="brand">
      <div class="brand-icon" aria-hidden="true">💬</div>
      <span class="brand-name">Replyr</span>
    </header>
    <main id="main">
    <h1>Choose your <em>plan</em></h1>
    <p class="tagline">Keep auto-reply after your 30-day trial. Cancel anytime from the billing portal.</p>
    <div class="plan-card">
      <h2>Replyr</h2>
      <p class="plan-desc">Automatic, professional replies to every new Google review.</p>
      <p class="plan-price">${escapeHtml(priceLabel)}</p>
      ${hasStripe ? "" : '<p class="plan-price-note">We\'ll send you a secure payment link.</p>'}
      <ul class="plan-features">
        <li>Auto-reply to new <strong>1–5 star</strong> reviews</li>
        <li>Your contact in <strong>1–3 star</strong> replies</li>
        <li>Replies show as <strong>"[Your business] (Owner)"</strong></li>
        <li>Optional <strong>preview mode</strong> for low-star replies</li>
      </ul>
      <div class="cta-wrap">
        <button type="button" id="subscribe-cta" class="cta-btn" data-plan="">${escapeHtml(ctaText)}</button>
        <p id="subscribe-cta-msg" class="cta-msg" style="margin-top:10px;font-size:13px;min-height:1.2em;color:var(--danger);" aria-live="polite"></p>
      </div>
    </div>
    ${hasPro ? `
    <div class="plan-card plan-card-pro">
      <h2>Replyr Pro Starter</h2>
      <p class="plan-desc">For small lists who want a few campaigns a month.</p>
      <p class="plan-price">${escapeHtml(proStarterPriceLabel)}</p>
      <ul class="plan-features">
        <li>Everything in Replyr</li>
        <li>Upload customer CSV (email, name, birthday, phone)</li>
        <li>Automated birthday, event, and one-off campaigns</li>
        <li>Review requests after a visit (SMS and email)</li>
        <li>Printable <strong>QR review cards</strong> for your counter</li>
        <li>Includes <strong>500 SMS credits / month</strong> (1 credit = 1 text segment)</li>
        <li>Extra credits <strong>3¢ each</strong>, quoted before every campaign send</li>
        <li>Best for <strong>under 1,000 contacts</strong></li>
      </ul>
      <div class="cta-wrap">
        <button type="button" id="subscribe-pro-starter-cta" class="cta-btn" data-plan="pro_starter">Subscribe to Pro Starter</button>
        <p id="subscribe-pro-starter-cta-msg" class="cta-msg" style="margin-top:10px;font-size:13px;min-height:1.2em;color:var(--danger);" aria-live="polite"></p>
      </div>
    </div>
    <div class="plan-card plan-card-pro recommended">
      <span class="recommended-badge">★ Most popular</span>
      <h2>Replyr Pro Growth</h2>
      <p class="plan-desc">For mid-size shops running monthly campaigns.</p>
      <p class="plan-price">${escapeHtml(proGrowthPriceLabel)}</p>
      <ul class="plan-features">
        <li>Everything in Pro Starter</li>
        <li>Includes <strong>1,500 SMS credits / month</strong> (3× Starter)</li>
        <li>Extra credits <strong>3¢ each</strong>, quoted before every campaign send</li>
        <li>Best for <strong>1,000–5,000 contacts</strong></li>
        <li>Multiple monthly events + birthday automations</li>
      </ul>
      <div class="cta-wrap">
        <button type="button" id="subscribe-pro-growth-cta" class="cta-btn" data-plan="pro_growth">Subscribe to Pro Growth</button>
        <p id="subscribe-pro-growth-cta-msg" class="cta-msg" style="margin-top:10px;font-size:13px;min-height:1.2em;color:var(--danger);" aria-live="polite"></p>
      </div>
    </div>
    <div class="plan-card plan-card-pro">
      <h2>Replyr Pro Scale</h2>
      <p class="plan-desc">For high-volume businesses with large lists.</p>
      <p class="plan-price">${escapeHtml(proScalePriceLabel)}</p>
      <ul class="plan-features">
        <li>Everything in Pro Growth</li>
        <li>Includes <strong>10,000 SMS credits / month</strong></li>
        <li>Extra credits <strong>3¢ each</strong>, quoted before every campaign send</li>
        <li>Best for <strong>5,000+ contacts</strong></li>
        <li>Frequent, multi-channel campaign sends</li>
      </ul>
      <div class="cta-wrap">
        <button type="button" id="subscribe-pro-scale-cta" class="cta-btn" data-plan="pro_scale">Subscribe to Pro Scale</button>
        <p id="subscribe-pro-scale-cta-msg" class="cta-msg" style="margin-top:10px;font-size:13px;min-height:1.2em;color:var(--danger);" aria-live="polite"></p>
      </div>
    </div>
` : ""}
    </main>
    <footer>
    ${hasBillingPortal ? `<p class="back-row"><a href="${escapeHtml(billingPortalUrl)}" target="_blank" rel="noopener">Manage billing / subscription →</a></p>` : ""}
    <p class="back-row"><a href="/">← Back to Replyr</a></p>
    <p class="back-row"><a href="/contact">Contact us</a> · <a href="/compliance">Messaging compliance</a></p>
    </footer>
  </div>
  <script src="/subscribe.js"></script>
</body>
</html>
  `);
});

// Subscribe page script (external so CSP allows it; inline script was blocked)
app.get("/subscribe.js", (req, res) => {
  res.set("Content-Type", "application/javascript; charset=utf-8");
  res.send(`
(function() {
  var page = document.querySelector(".subscribe-page");
  if (!page) return;
  var accountId = (page.getAttribute("data-account-id") || "").trim();
  var fallbackUrl = (page.getAttribute("data-fallback-url") || "").trim() || "#";
  var baseRequiresAccount = page.getAttribute("data-base-requires-account") === "1";
  function go(url, openInNewTab, msgEl) {
    if (!url || url === "#" || url.indexOf("http") !== 0) {
      if (msgEl) { msgEl.textContent = "Subscribe link not set up. Add STRIPE_SECRET_KEY and STRIPE_PRICE_ID (or STRIPE_BASE_PRICE_ID) for Checkout."; }
      return;
    }
    if (openInNewTab) {
      var w = window.open(url, "_blank", "noopener,noreferrer");
      if (w) {
        if (msgEl) msgEl.textContent = "Opened in a new tab. Complete payment there.";
      } else {
        if (msgEl) msgEl.textContent = "Redirecting… (allow popups if you prefer a new tab)";
        window.location.href = url;
      }
    } else {
      window.location.href = url;
    }
  }
  var proUrl = (page.getAttribute("data-pro-url") || "").trim();
  var proUseCheckout = page.getAttribute("data-pro-use-checkout") === "1";
  function isProPlan(plan) {
    return !!plan && (plan === "pro" || plan.indexOf("pro_") === 0);
  }
  function bindSubscribe(btn, msgEl, plan) {
    if (!btn) return;
    btn.addEventListener("click", function() {
      if (msgEl) msgEl.textContent = "";
      if (isProPlan(plan) && proUrl && !proUseCheckout) {
        go(proUrl, false, msgEl);
        return;
      }
      if (isProPlan(plan) && proUseCheckout && !accountId) {
        if (msgEl) msgEl.textContent = "Redirecting you to sign in with Google…";
        window.location.href = "/dashboard?return_to=" + encodeURIComponent("/subscribe");
        return;
      }
      if (!accountId && !plan) {
        if (baseRequiresAccount) {
          if (msgEl) msgEl.textContent = "Redirecting you to sign in with Google…";
          window.location.href = "/dashboard?return_to=" + encodeURIComponent("/subscribe");
          return;
        }
        go(fallbackUrl, false, msgEl);
        return;
      }
      btn.disabled = true;
      if (msgEl) msgEl.textContent = "Redirecting to checkout…";
      var body = { accountId: accountId };
      if (plan) body.plan = plan;
      fetch("/create-checkout-session", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      }).then(function(r) { return r.json().then(function(data) { return { ok: r.ok, data: data }; }).catch(function() { return { ok: false, data: null }; }); }).then(function(result) {
        if (result.data && result.data.url) { go(result.data.url, false, msgEl); return; }
        if (msgEl) {
          msgEl.textContent = (result.data && result.data.error)
            ? result.data.error
            : "Could not start checkout. Try again or contact support.";
        }
      }).catch(function() {
        if (msgEl) msgEl.textContent = "Request failed. Check your connection and try again.";
      }).finally(function() { btn.disabled = false; });
    });
  }
  bindSubscribe(document.getElementById("subscribe-cta"), document.getElementById("subscribe-cta-msg"), "");
  bindSubscribe(document.getElementById("subscribe-pro-starter-cta"), document.getElementById("subscribe-pro-starter-cta-msg"), "pro_starter");
  bindSubscribe(document.getElementById("subscribe-pro-growth-cta"), document.getElementById("subscribe-pro-growth-cta-msg"), "pro_growth");
  bindSubscribe(document.getElementById("subscribe-pro-scale-cta"), document.getElementById("subscribe-pro-scale-cta-msg"), "pro_scale");
})();
`);
});

app.get("/connected.js", (req, res) => {
  res.set("Content-Type", "application/javascript; charset=utf-8");
  res.send(`
(function() {
  // Keep aria-checked in sync with any role="switch" checkbox.
  document.addEventListener("change", function(e) {
    var t = e.target;
    if (t && t.getAttribute && t.getAttribute("role") === "switch") {
      t.setAttribute("aria-checked", t.checked ? "true" : "false");
    }
  });

  // Widget embed-code box: select the whole snippet on click. Wired here
  // because the site CSP blocks inline handlers (the old onclick was dead).
  var embedBox = document.getElementById("widgetEmbedCode");
  if (embedBox) {
    embedBox.addEventListener("click", function() { embedBox.select(); });
  }

  var aidEl = document.querySelector("[data-account-id]");
  var accountId = aidEl ? aidEl.getAttribute("data-account-id") : null;
  var section = document.getElementById("free-reply-section");

  function setFreeReplyVisible(visible) {
    var fr = document.getElementById("free-reply-section");
    if (fr) fr.style.display = visible ? "" : "none";
  }

  var autoReplySection = document.querySelector(".auto-reply-section");
  if (autoReplySection) {
    var autoReplyAccountId = autoReplySection.getAttribute("data-account-id") || accountId;
    var toggle = document.getElementById("auto-reply-toggle");
    var autoReplyMsg = document.getElementById("auto-reply-msg");
    if (autoReplyAccountId && toggle && autoReplyMsg) {
      toggle.addEventListener("change", function() {
        var enabled = toggle.checked;
        autoReplyMsg.textContent = "";
        autoReplyMsg.classList.remove("ok", "err");
        fetch("/businesses/" + encodeURIComponent(autoReplyAccountId), {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ autoReplyEnabled: enabled })
        })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          autoReplyMsg.classList.remove("ok", "err");
          if (data.error) {
            autoReplyMsg.textContent = data.error;
            autoReplyMsg.classList.add("err");
            toggle.checked = !enabled;
            toggle.setAttribute("aria-checked", toggle.checked ? "true" : "false");
          } else {
            autoReplyMsg.textContent = enabled ? "Auto-reply is on." : "Auto-reply is off.";
            autoReplyMsg.classList.add("ok");
            setFreeReplyVisible(!enabled);
          }
        })
        .catch(function() {
          autoReplyMsg.textContent = "Something went wrong.";
          autoReplyMsg.classList.remove("ok"); autoReplyMsg.classList.add("err");
          toggle.checked = !enabled;
          toggle.setAttribute("aria-checked", toggle.checked ? "true" : "false");
        });
      });
    }
  }

  if (!accountId) return;
  var btn = document.getElementById("free-reply-btn");
  var msg = document.getElementById("free-reply-msg");
  var countEl = document.getElementById("free-reply-count");
  if (btn && msg) {
    btn.addEventListener("click", function() {
      btn.disabled = true;
      msg.textContent = "";
      msg.classList.remove("ok", "err");
      fetch("/free-reply", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: accountId })
      })
      .then(function(r) { return r.json(); })
        .then(function(data) {
        msg.classList.remove("ok", "err");
        if (data.ok) {
          msg.textContent = data.message || "Done! Check your Google listing.";
          msg.classList.add("ok");
          var remaining = typeof data.remaining === "number" ? data.remaining : null;
          if (countEl && remaining !== null) {
            countEl.textContent = (5 - remaining) + " of 5 used";
          }
          if (remaining === 0) {
            btn.disabled = true;
            btn.textContent = "5 free replies used";
          } else {
            btn.disabled = false;
          }
        } else {
          msg.textContent = data.error || "Something went wrong.";
          msg.classList.add("err");
          btn.disabled = false;
        }
      })
      .catch(function() {
        msg.textContent = "Something went wrong. Try again.";
        msg.classList.remove("ok"); msg.classList.add("err");
        btn.disabled = false;
      });
    });
  }

  var contactSection = document.querySelector(".contact-section");
  if (contactSection) {
    var aid = contactSection.getAttribute("data-account-id");
    var contactInput = document.getElementById("contact-input");
    var contactSaveBtn = document.getElementById("contact-save-btn");
    var contactMsg = document.getElementById("contact-msg");
    function isValidContact(v) {
      if (!v) return true; // empty = clear field, allowed
      if (EMAIL_RE.test(v)) return true;
      // Phone: at least 7 digits among the input. Allows "(425) 643-9327" etc.
      var digits = v.replace(/\\D+/g, "");
      return digits.length >= 7 && digits.length <= 15;
    }
    if (aid && contactInput && contactSaveBtn && contactMsg) {
      contactSaveBtn.addEventListener("click", function() {
        var contact = contactInput.value.trim();
        if (!isValidContact(contact)) {
          contactMsg.textContent = "Please enter a valid email address or phone number.";
          contactMsg.classList.remove("ok"); contactMsg.classList.add("err");
          return;
        }
        contactSaveBtn.disabled = true;
        contactMsg.textContent = "";
        contactMsg.classList.remove("ok", "err");
        fetch("/businesses/" + encodeURIComponent(aid), {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contact: contact || "" })
        })
        .then(function(r) { return r.json(); })
        .then(function(data) {
            contactMsg.classList.remove("ok", "err");
            if (data.error) {
              contactMsg.textContent = data.error;
              contactMsg.classList.add("err");
            } else {
              contactMsg.textContent = contact ? "Saved. We'll use this for 1–3 star replies." : "Cleared. Replies won't include a contact.";
              contactMsg.classList.add("ok");
            }
          })
        .catch(function() {
          contactMsg.textContent = "Something went wrong.";
          contactMsg.classList.remove("ok"); contactMsg.classList.add("err");
        })
        .finally(function() { contactSaveBtn.disabled = false; });
      });
    }
  }

  // Weekly summary email toggle
  var digestSection = document.querySelector(".weekly-digest-section");
  if (digestSection) {
    var digestAccountId = digestSection.getAttribute("data-account-id") || accountId;
    var digestToggle = document.getElementById("weekly-digest-toggle");
    var digestMsg = document.getElementById("weekly-digest-msg");
    if (digestAccountId && digestToggle) {
      digestToggle.addEventListener("change", function() {
        var enabled = digestToggle.checked;
        if (digestMsg) { digestMsg.textContent = ""; digestMsg.classList.remove("ok", "err"); }
        fetch("/businesses/" + encodeURIComponent(digestAccountId), {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ weeklyDigestEnabled: enabled })
        })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          if (!digestMsg) return;
          digestMsg.classList.remove("ok", "err");
          if (data.error) {
            digestMsg.textContent = data.error;
            digestMsg.classList.add("err");
            digestToggle.checked = !enabled;
            digestToggle.setAttribute("aria-checked", digestToggle.checked ? "true" : "false");
          } else {
            digestMsg.textContent = enabled ? "You'll get a weekly summary each Monday." : "Weekly summary off.";
            digestMsg.classList.add("ok");
          }
        })
        .catch(function() {
          if (digestMsg) { digestMsg.textContent = "Something went wrong."; digestMsg.classList.add("err"); }
          digestToggle.checked = !enabled;
          digestToggle.setAttribute("aria-checked", digestToggle.checked ? "true" : "false");
        });
      });
    }
  }

  // Reply preview mode toggle + notification email
  var previewSection = document.querySelector(".reply-preview-section");
  // Simple, permissive email regex — server is the source of truth.
  var EMAIL_RE = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;
  function setEmailRowVisible(visible) {
    var row = document.getElementById("notification-email-row");
    if (row) row.style.display = visible ? "flex" : "none";
  }
  if (previewSection) {
    var previewAccountId = previewSection.getAttribute("data-account-id") || accountId;
    var previewToggle = document.getElementById("reply-preview-toggle");
    var previewMsg = document.getElementById("reply-preview-msg");
    var emailInput = document.getElementById("notification-email-input");
    var emailSaveBtn = document.getElementById("notification-email-save-btn");
    function setPreviewMsg(text, kind) {
      if (!previewMsg) return;
      previewMsg.textContent = text || "";
      previewMsg.classList.remove("ok", "err");
      if (kind) previewMsg.classList.add(kind);
    }
    function patchBusiness(payload) {
      return fetch("/businesses/" + encodeURIComponent(previewAccountId), {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).then(function(r) { return r.json().then(function(d) { return { status: r.status, data: d }; }); });
    }
    if (previewAccountId && previewToggle) {
      previewToggle.addEventListener("change", function() {
        var nextMode = previewToggle.checked ? "delayed" : "instant";
        setPreviewMsg("");
        setEmailRowVisible(previewToggle.checked);
        patchBusiness({ autoReplyMode: nextMode })
          .then(function(res) {
            if (res.data && res.data.error) {
              setPreviewMsg(res.data.error, "err");
              previewToggle.checked = !previewToggle.checked;
              previewToggle.setAttribute("aria-checked", previewToggle.checked ? "true" : "false");
              setEmailRowVisible(previewToggle.checked);
            } else {
              setPreviewMsg(nextMode === "delayed"
                ? "Preview mode on. We'll email you 15 minutes before low-star replies post."
                : "Preview mode off. Replies post immediately.",
                "ok"
              );
            }
          })
          .catch(function() {
            setPreviewMsg("Something went wrong.", "err");
            previewToggle.checked = !previewToggle.checked;
            previewToggle.setAttribute("aria-checked", previewToggle.checked ? "true" : "false");
            setEmailRowVisible(previewToggle.checked);
          });
      });
    }
    if (previewAccountId && emailSaveBtn && emailInput) {
      emailSaveBtn.addEventListener("click", function() {
        var email = emailInput.value.trim();
        if (email && !EMAIL_RE.test(email)) {
          setPreviewMsg("Please enter a valid email address.", "err");
          return;
        }
        emailSaveBtn.disabled = true;
        setPreviewMsg("");
        patchBusiness({ notificationEmail: email })
          .then(function(res) {
            if (res.data && res.data.error) {
              setPreviewMsg(res.data.error, "err");
            } else {
              setPreviewMsg(email ? "Saved. We'll email " + email + " before low-star replies post." : "Email cleared.", "ok");
            }
          })
          .catch(function() { setPreviewMsg("Something went wrong.", "err"); })
          .finally(function() { emailSaveBtn.disabled = false; });
      });
    }
  }

  // Sync UI from latest server state (handles back button / cached pages)
  fetch("/businesses/" + encodeURIComponent(accountId), { credentials: "same-origin" })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data || data.error) return;
      var t = document.getElementById("auto-reply-toggle");
      if (t) {
        t.checked = !!data.autoReplyEnabled;
        t.setAttribute("aria-checked", t.checked ? "true" : "false");
        t.disabled = !!data.trialEndedNoSubscription;
        setFreeReplyVisible(!t.checked);
      }
      var ci = document.getElementById("contact-input");
      if (ci && data.contact !== undefined && data.contact !== null) ci.value = String(data.contact);
      var pt = document.getElementById("reply-preview-toggle");
      if (pt) {
        pt.checked = data.autoReplyMode === "delayed";
        pt.setAttribute("aria-checked", pt.checked ? "true" : "false");
        setEmailRowVisible(pt.checked);
      }
      var ne = document.getElementById("notification-email-input");
      if (ne && data.notificationEmail != null) ne.value = String(data.notificationEmail || "");
      var dt = document.getElementById("weekly-digest-toggle");
      if (dt) {
        dt.checked = data.weeklyDigestEnabled !== false;
        dt.setAttribute("aria-checked", dt.checked ? "true" : "false");
      }
    })
    .catch(function() {});

  // Pro contacts: load count, preview/mapping, upload (only when business has Pro)
  var proSection = document.getElementById("pro-contacts-section");
  var isPro = proSection && proSection.getAttribute("data-is-pro") === "1";
  if (proSection && accountId && isPro) {
    var proCountEl = document.getElementById("pro-contacts-count");
    var proSmsUsageBadge = document.getElementById("pro-sms-usage-badge");
    var proSmsUsageMsg = document.getElementById("pro-sms-usage-msg");
    var proUploadBtn = document.getElementById("pro-upload-btn");
    var proCsvInput = document.getElementById("pro-csv-input");
    var proUploadMsg = document.getElementById("pro-upload-msg");
    var proMappingWrap = document.getElementById("pro-mapping-wrap");
    var proMapEmail = document.getElementById("pro-map-email");
    function showProCount(total, unsubscribed, withEmail) {
      if (!proCountEl) return;
      if (total === 0) proCountEl.textContent = "No contacts yet. Upload a CSV to get started.";
      else {
        var t = total + " contact" + (total === 1 ? "" : "s");
        if (withEmail != null && withEmail !== total) t += " (" + withEmail + " with email)";
        if (unsubscribed > 0) t += " · " + unsubscribed + " unsubscribed";
        proCountEl.textContent = t;
      }
    }
    function showSmsUsage(usage) {
      if (!proSmsUsageBadge) return;
      if (!usage || usage.error) {
        proSmsUsageBadge.textContent = "SMS credits this month: --/--";
        return;
      }
      var used = Number(usage.usedCredits != null ? usage.usedCredits : usage.usedSms || 0);
      var included = Number(usage.includedCredits != null ? usage.includedCredits : usage.includedSms || 0);
      var remaining = Number(usage.remainingCredits != null ? usage.remainingCredits : usage.remainingSms || 0);
      var pct = included > 0 ? (used / included) : 0;
      proSmsUsageBadge.textContent = "SMS credits this month: " + used + "/" + included + " included";
      if (!proSmsUsageMsg) return;
      proSmsUsageMsg.classList.remove("ok", "err");
      if (pct >= 1) {
        proSmsUsageMsg.textContent = usage.billable
          ? "Included SMS credits used up. Further texts this month are billed at 3¢ per credit (1 credit = 1 text segment)."
          : "Included SMS credits used up. SMS sends are paused until next month.";
        if (!usage.billable) proSmsUsageMsg.classList.add("err");
      } else if (pct >= 0.8) {
        proSmsUsageMsg.textContent = "You are at " + Math.round(pct * 100) + "% of included SMS credits (" + remaining + " remaining, then 3¢ per credit).";
      } else {
        proSmsUsageMsg.textContent = "SMS credits remaining this month: " + remaining + " (then 3¢ per credit).";
        proSmsUsageMsg.classList.add("ok");
      }
    }
    function loadSmsUsage() {
      fetch("/pro/sms-usage?accountId=" + encodeURIComponent(accountId), { credentials: "same-origin" })
        .then(function(r) { return r.json(); })
        .then(function(data) { showSmsUsage(data); })
        .catch(function() { showSmsUsage(null); });
    }
    fetch("/pro/contacts?accountId=" + encodeURIComponent(accountId), { credentials: "same-origin" })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.error) return;
        showProCount(data.total || 0, data.unsubscribed || 0, data.withEmail);
      })
      .catch(function() {});
    loadSmsUsage();
    function fillMappingSelects(headers) {
      if (!headers || !headers.length) return;
      var opt = function(val, label) { var o = document.createElement("option"); o.value = val || ""; o.textContent = label || val || "—"; return o; };
      if (proMapEmail) {
        proMapEmail.innerHTML = "";
        proMapEmail.appendChild(opt("", "— Select column —"));
        headers.forEach(function(h) { proMapEmail.appendChild(opt(h, h)); });
      }
      ["first_name", "birthday", "phone"].forEach(function(field) {
        var sel = document.getElementById("pro-map-" + field);
        if (!sel) return;
        var keepFirst = sel.options[0] && sel.options[0].value === "";
        sel.innerHTML = "";
        sel.appendChild(opt("", "— Don't use —"));
        headers.forEach(function(h) { sel.appendChild(opt(h, h)); });
      });
    }
    if (proCsvInput) {
      proCsvInput.addEventListener("change", function() {
        var file = proCsvInput.files && proCsvInput.files[0];
        if (!file) { if (proMappingWrap) proMappingWrap.style.display = "none"; return; }
        proUploadMsg.textContent = "";
        var fd = new FormData();
        fd.append("file", file);
        fd.append("accountId", accountId);
        fetch("/pro/contacts/preview", { method: "POST", credentials: "same-origin", body: fd })
          .then(function(r) { return r.json(); })
          .then(function(data) {
            if (data.headers && data.headers.length) {
              fillMappingSelects(data.headers);
              if (proMappingWrap) proMappingWrap.style.display = "block";
            } else if (data.error) {
              proUploadMsg.textContent = data.error;
              proUploadMsg.classList.remove("ok"); proUploadMsg.classList.add("err");
            }
          })
          .catch(function() {});
      });
    }
    if (proUploadBtn && proCsvInput && proUploadMsg) {
      var proUploadBtnOrig = proUploadBtn.innerHTML;
      proUploadBtn.addEventListener("click", function() {
        var file = proCsvInput.files && proCsvInput.files[0];
        if (!file) {
          proUploadMsg.textContent = "Please choose a CSV file first.";
          proUploadMsg.classList.remove("ok"); proUploadMsg.classList.add("err");
          return;
        }
        var emailCol = proMapEmail && proMapEmail.value ? proMapEmail.value : null;
        if (proMappingWrap && proMappingWrap.style.display === "block" && !emailCol) {
          proUploadMsg.textContent = "Please select the email column.";
          proUploadMsg.classList.remove("ok"); proUploadMsg.classList.add("err");
          return;
        }
        proUploadBtn.disabled = true;
        proUploadBtn.innerHTML = proUploadBtnOrig.replace(/Upload CSV/g, "Loading…");
        proUploadMsg.textContent = "";
        proUploadMsg.classList.remove("ok", "err");
        var mapping = {};
        if (emailCol) mapping.email = emailCol;
        var selFirst = document.getElementById("pro-map-first_name");
        var selBirth = document.getElementById("pro-map-birthday");
        var selPhone = document.getElementById("pro-map-phone");
        if (selFirst && selFirst.value) mapping.first_name = selFirst.value;
        if (selBirth && selBirth.value) mapping.birthday = selBirth.value;
        if (selPhone && selPhone.value) mapping.phone = selPhone.value;
        var fd = new FormData();
        fd.append("file", file);
        fd.append("accountId", accountId);
        if (Object.keys(mapping).length) fd.append("mapping", JSON.stringify(mapping));
        fetch("/pro/contacts/upload", { method: "POST", credentials: "same-origin", body: fd })
          .then(function(r) { return r.json(); })
          .then(function(data) {
            if (data.ok) {
              proUploadBtn.innerHTML = proUploadBtnOrig.replace(/Upload CSV/g, "Done!");
              proUploadMsg.textContent = data.message || "Upload complete.";
              proUploadMsg.classList.remove("err"); proUploadMsg.classList.add("ok");
              proCsvInput.value = "";
              if (proMappingWrap) proMappingWrap.style.display = "none";
              fetch("/pro/contacts?accountId=" + encodeURIComponent(accountId), { credentials: "same-origin" })
                .then(function(r2) { return r2.json(); })
                .then(function(c) { if (!c.error) showProCount(c.total || 0, c.unsubscribed || 0, c.withEmail); })
                .catch(function() { showProCount(data.total || data.imported || 0, 0, data.withEmail); });
              loadSmsUsage();
              setTimeout(function() { proUploadBtn.innerHTML = proUploadBtnOrig; proUploadBtn.disabled = false; }, 1500);
            } else {
              proUploadMsg.textContent = data.error || "Upload failed.";
              proUploadMsg.classList.remove("ok"); proUploadMsg.classList.add("err");
              proUploadBtn.innerHTML = proUploadBtnOrig;
              proUploadBtn.disabled = false;
            }
          })
          .catch(function() {
            proUploadMsg.textContent = "Upload failed. Try again.";
            proUploadMsg.classList.remove("ok"); proUploadMsg.classList.add("err");
            proUploadBtn.innerHTML = proUploadBtnOrig;
            proUploadBtn.disabled = false;
          });
      });
    }
    var proViewBtn = document.getElementById("pro-view-customers-btn");
    var proListWrap = document.getElementById("pro-customers-list-wrap");
    var proListTbody = document.getElementById("pro-customers-tbody");
    var proListPagination = document.getElementById("pro-customers-pagination");
    var proListOffset = 0;
    var proListLimit = 50;
    function loadProCustomersList(offset) {
      if (!accountId || !proListTbody) return;
      proListOffset = offset || 0;
      fetch("/pro/contacts/list?accountId=" + encodeURIComponent(accountId) + "&limit=" + proListLimit + "&offset=" + proListOffset, { credentials: "same-origin" })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          if (data.error) return;
          if (proListWrap) proListWrap.style.display = "block";
          proListTbody.innerHTML = (data.list || []).map(function(c) {
            return "<tr><td>" + (c.email || "—") + "</td><td>" + (c.first_name || "—") + "</td><td>" + (c.birthday || "—") + "</td><td>" + (c.phone || "—") + "</td><td>" + (c.unsubscribed ? "Unsubscribed" : "—") + "</td></tr>";
          }).join("");
          var total = data.total || 0;
          var from = total ? proListOffset + 1 : 0;
          var to = Math.min(proListOffset + proListLimit, total);
          if (proListPagination) {
            proListPagination.innerHTML = "Showing " + from + "–" + to + " of " + total + ".";
            if (total > proListLimit) {
              var prevBtn = proListOffset > 0 ? '<button type="button" class="btn btn-ghost" style="font-size:12px;margin-right:8px" id="pro-customers-prev">Previous</button>' : "";
              var nextBtn = proListOffset + proListLimit < total ? '<button type="button" class="btn btn-ghost" style="font-size:12px" id="pro-customers-next">Next</button>' : "";
              proListPagination.innerHTML += " " + prevBtn + nextBtn;
              var prevEl = document.getElementById("pro-customers-prev");
              var nextEl = document.getElementById("pro-customers-next");
              if (prevEl) prevEl.onclick = function() { loadProCustomersList(proListOffset - proListLimit); };
              if (nextEl) nextEl.onclick = function() { loadProCustomersList(proListOffset + proListLimit); };
            }
          }
        })
        .catch(function() {});
    }
    if (proViewBtn) {
      proViewBtn.onclick = function() {
        if (proListWrap && proListWrap.style.display === "none") loadProCustomersList(0);
        else if (proListWrap) { proListWrap.style.display = proListWrap.style.display === "none" ? "block" : "none"; }
      };
    }
  }
})();
  `);
});

app.get("/auth/google", authRouteLimiter, async (req, res, next) => {
  try {
    const returnToRaw = (req.query.return_to && String(req.query.return_to).trim()) || "";
    const returnTo = returnToRaw.startsWith("/") && !returnToRaw.startsWith("//") ? returnToRaw : null;
    // Funnel instrumentation: count Connect starts server-side — the
    // browser pixel only fires after cookie consent, so it undercounts
    // the top of the funnel. Fire-and-forget: sendGaEvent never throws
    // and this is never awaited, so analytics can't delay or break the
    // OAuth redirect.
    fireConnectStarted(attributionFromRequest(req), { logger: req.log }).catch(() => {});
    // Only the exact allowlisted value is passed through (getAuthUrl
    // enforces the same allowlist): the /no-business recovery button
    // links here with prompt=select_account so a user who connected the
    // wrong Google account gets Google's account chooser.
    const prompt = req.query.prompt === "select_account" ? "select_account" : undefined;
    const url = await getAuthUrl({ returnTo, prompt });
    res.redirect(url);
  } catch (err) {
    req.log.error(err, "Failed to get Google auth URL");
    next(err);
  }
});

app.get("/auth/google/callback", authRouteLimiter, async (req, res, next) => {
  try {
    const code = req.query.code;
    const state = req.query.state;
    if (!code) {
      return res.status(400).json({ error: "Missing code" });
    }
    const stateResult = await validateState(state?.toString());
    if (!stateResult.ok) {
      return res.status(400).json({ error: "Invalid or expired OAuth state. Please try connecting again." });
    }
    let candidates, tokens, ownerEmail, primaryAccountName;
    try {
      const result = await handleOAuthCallback(code.toString());
      candidates = result.candidates;
      tokens = result.tokens;
      ownerEmail = result.email || null;
      primaryAccountName = result.primaryAccountName || null;
    } catch (err) {
      if (err.message && err.message.includes("No Google Business accounts")) {
        return res.redirect("/no-business?" + new URLSearchParams({ reason: "no_account" }).toString());
      }
      throw err;
    }
    if (!candidates || candidates.length === 0) {
      return res.redirect("/no-business?" + new URLSearchParams({ reason: "no_location" }).toString());
    }

    const safeReturnTo =
      stateResult.returnTo && String(stateResult.returnTo).trim().startsWith("/")
        ? String(stateResult.returnTo).trim()
        : null;
    const connectedPath = (accountId, name) =>
      safeReturnTo ||
      "/connected?name=" + encodeURIComponent(name || "your business") + "&accountId=" + encodeURIComponent(accountId);

    // Attach-by-place: a second Google user (e.g. a Manager on the same GBP
    // listing) can receive a different account id for the same location. Match
    // on placeId first, then locationId, so they load the EXISTING Replyr tenant
    // (billing, Pro contacts, customer list) instead of a brand-new business.
    const decision = await resolveAttachDecision(candidates, {
      byPlaceId: getBusinessByPlaceId,
      byLocationId: getBusinessByLocationId
    });

    if (decision.mode === "attach") {
      // Ride the original tenant's session. Do NOT create a row and do NOT write
      // the manager's token over the owner's — the owner's refresh token drives
      // auto-reply.
      setSessionCookie(res, decision.accountId);
      const existing = await getBusiness(decision.accountId);
      return res.redirect(connectedPath(decision.accountId, existing?.name || primaryAccountName));
    }

    if (decision.mode === "create") {
      const c = decision.candidate;
      await persistTokenForAccount(c.accountId, tokens);
      // A brand-new account (no rows yet) is a trial start; a second location
      // on an existing account is not. Attribution (kit §7 step 2) is stored
      // only for the new account so a later reconnect can't overwrite the
      // first-touch click that actually produced the signup.
      const isNewAccount = (await getBusinessesForAccount(c.accountId)).length === 0;
      const attribution = isNewAccount ? attributionFromRequest(req) : null;
      await upsertBusiness({
        accountId: c.accountId,
        locationId: c.locationId || "",
        name: c.title || primaryAccountName || null,
        placeId: c.placeId || undefined,
        ...(attribution || {}),
        // Kit §13 Fix 2: new accounts start inside the 7-day preview window.
        ...(isNewAccount ? { previewUntil: previewUntilFrom(new Date()) } : {}),
        signupEmail: ownerEmail
      });
      // Sample-replies funnel: mark the preview lead converted (place match).
      if (c.placeId && db.useDb()) {
        db.markSampleLeadConverted(c.placeId, c.accountId).catch(() => {});
      }
      if (ownerEmail) {
        try {
          await setNotificationEmailIfEmpty(c.accountId, ownerEmail);
        } catch (err) {
          req.log?.warn(err, "OAuth email auto-fill failed");
        }
      }
      if (isNewAccount) {
        // Kit §7: PRIMARY conversion, fired server-side so ad-blockers can't
        // eat it. Fire-and-forget — analytics never blocks the redirect.
        const saved = await getBusiness(c.accountId, c.locationId || "");
        if (saved) {
          fireTrialStart(saved, { userEmail: ownerEmail, logger: req.log }).catch(() => {});
          // Meta CAPI twin of the GA send above: the browser pixel's
          // StartTrial only fires post-consent, so this catches the rest.
          // The shared event_id (account ID) dedupes against the pixel event.
          fireMetaTrialStart(saved, { userEmail: ownerEmail, logger: req.log }).catch(() => {});
        }
        // Kit §13 Fix 3: welcome email — exactly what Replyr will do, up front.
        if (ownerEmail) {
          sendWelcomeEmail({ to: ownerEmail, accountId: c.accountId, logger: req.log }).catch(() => {});
        }
        setSessionCookie(res, c.accountId);
        // Kit §13 Fix 2: new accounts land on the safety-net screen first,
        // unless they were headed somewhere specific (re-auth flows).
        if (!safeReturnTo) {
          return res.redirect(
            "/welcome?accountId=" +
              encodeURIComponent(c.accountId) +
              "&name=" +
              encodeURIComponent(c.title || primaryAccountName || "")
          );
        }
        return res.redirect(connectedPath(c.accountId, c.title || primaryAccountName));
      }
      setSessionCookie(res, c.accountId);
      return res.redirect(connectedPath(c.accountId, c.title || primaryAccountName));
    }

    // decision.mode === "picker": several candidates (matches to different
    // tenants, or a mix of existing + new). Persist tokens only for accounts we
    // might create a business under, then let the user pick. Each pick attaches
    // to that existing accountId or creates a new business.
    for (const o of decision.options) {
      if (!o.attachTo) await persistTokenForAccount(o.accountId, tokens);
    }
    const t = signChoosePayload({
      email: ownerEmail,
      returnTo: safeReturnTo,
      options: decision.options.map((o) => ({
        accountId: o.accountId,
        locationId: o.locationId,
        placeId: o.placeId,
        title: o.title,
        attachTo: o.attachTo
      }))
    });
    return res.redirect("/auth/choose-location?t=" + encodeURIComponent(t));
  } catch (err) {
    req.log.error(err, "OAuth callback failed");
    next(err);
  }
});

// Pick which Google Business location to use when the user's OAuth surfaced
// several candidates (after OAuth, before the session cookie is set). Each
// option is carried in a signed token, along with whether it attaches to an
// existing Replyr tenant (attachTo) or creates a new business.
app.get("/auth/choose-location", authRouteLimiter, async (req, res, next) => {
  try {
    const t = (req.query.t && String(req.query.t)) || "";
    const payload = verifyChoosePayload(t);
    if (!payload || !Array.isArray(payload.options) || payload.options.length === 0) {
      return res.status(400).send("Invalid or expired link. Please connect again from the signup page.");
    }
    const options = payload.options
      .map((o, i) => {
        const title = escapeHtml(o.title || o.locationId || "Location");
        const note = o.attachTo
          ? ' <span style="color:#888;font-size:12px">(existing Replyr business)</span>'
          : "";
        return `<label class="pick-row"><input type="radio" name="idx" value="${i}" required> <span>${title}${note}</span></label>`;
      })
      .join("");
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Replyr – Choose location</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 520px; margin: 2rem auto; padding: 1rem; background: #f5f5f5; }
  .card { background: #fff; padding: 1.5rem; border-radius: 12px; box-shadow: 0 1px 8px rgba(0,0,0,0.06); }
  h1 { font-size: 1.2rem; margin: 0 0 1rem; }
  .pick-row { display: block; margin: 0.5rem 0; cursor: pointer; }
  button { margin-top: 1rem; padding: 0.6rem 1.2rem; background: #333; color: #fff; border: none; border-radius: 8px; cursor: pointer; font-size: 1rem; }
</style></head>
<body><div class="card">
  <h1>Which location should Replyr use?</h1>
  <p style="color:#555;font-size:14px">Pick a location to connect. Locations marked as an existing Replyr business will attach you to that team.</p>
  <form method="post" action="/auth/choose-location">
    <input type="hidden" name="t" value="${escapeHtml(t)}">
    ${options}
    <button type="submit">Continue</button>
  </form>
</div></body></html>`);
  } catch (err) {
    next(err);
  }
});

app.post("/auth/choose-location", authRouteLimiter, express.urlencoded({ extended: true }), async (req, res, next) => {
  try {
    const t = (req.body?.t && String(req.body.t)) || "";
    const payload = verifyChoosePayload(t);
    if (!payload || !Array.isArray(payload.options)) {
      return res.status(400).send("Invalid request. Please start again from the signup page.");
    }
    const idx = parseInt(req.body?.idx, 10);
    const picked = Number.isInteger(idx) && idx >= 0 ? payload.options[idx] : null;
    if (!picked) {
      return res.status(400).send("That location is not available. Please try again.");
    }
    const safeReturnTo =
      payload.returnTo && String(payload.returnTo).startsWith("/") ? String(payload.returnTo) : null;
    if (picked.attachTo) {
      // Attach to the existing tenant — no new row, no token overwrite.
      setSessionCookie(res, picked.attachTo);
      const existing = await getBusiness(picked.attachTo);
      return res.redirect(
        safeReturnTo ||
          "/connected?name=" +
            encodeURIComponent(existing?.name || picked.title || "your business") +
            "&accountId=" +
            encodeURIComponent(picked.attachTo)
      );
    }
    const isNewAccount = (await getBusinessesForAccount(picked.accountId)).length === 0;
    const attribution = isNewAccount ? attributionFromRequest(req) : null;
    await upsertBusiness({
      accountId: picked.accountId,
      locationId: picked.locationId || "",
      name: picked.title || null,
      placeId: picked.placeId || undefined,
      ...(attribution || {}),
      ...(isNewAccount ? { previewUntil: previewUntilFrom(new Date()) } : {}),
      signupEmail: payload.email || null
    });
    if (payload.email) {
      try {
        await setNotificationEmailIfEmpty(picked.accountId, payload.email);
      } catch (err) {
        req.log?.warn(err, "OAuth email auto-fill failed");
      }
    }
    if (isNewAccount) {
      const saved = await getBusiness(picked.accountId, picked.locationId || "");
      if (saved) {
        fireTrialStart(saved, { userEmail: payload.email || null, logger: req.log }).catch(() => {});
        // Meta CAPI twin of the GA send above: the browser pixel's
        // StartTrial only fires post-consent, so this catches the rest.
        // The shared event_id (account ID) dedupes against the pixel event.
        fireMetaTrialStart(saved, { userEmail: payload.email || null, logger: req.log }).catch(() => {});
      }
      if (payload.email) {
        sendWelcomeEmail({ to: payload.email, accountId: picked.accountId, logger: req.log }).catch(() => {});
      }
      setSessionCookie(res, picked.accountId);
      if (!safeReturnTo) {
        return res.redirect(
          "/welcome?accountId=" +
            encodeURIComponent(picked.accountId) +
            "&name=" +
            encodeURIComponent(picked.title || "")
        );
      }
      return res.redirect(
        safeReturnTo ||
          "/connected?name=" +
            encodeURIComponent(picked.title || "your business") +
            "&accountId=" +
            encodeURIComponent(picked.accountId)
      );
    }
    setSessionCookie(res, picked.accountId);
    return res.redirect(
      safeReturnTo ||
        "/connected?name=" +
          encodeURIComponent(picked.title || "your business") +
          "&accountId=" +
          encodeURIComponent(picked.accountId)
    );
  } catch (err) {
    next(err);
  }
});

// Post-connect safety-net screen (kit §13 Fix 2). New accounts land here
// before the dashboard: preview mode is on for the first 7 days, and the
// owner makes one explicit choice — keep it, or turn it off. Also carries
// the client-side backup of the trial_start event (same event_id as the
// server-side fire in the OAuth callback, so GA4 deduplicates the pair),
// and flags the Meta StartTrial equivalent for public/analytics.js to
// fire once consent is granted (Meta events can't precede consent, so
// unlike the gtag backup it is not fired inline here).
app.get("/welcome", async (req, res, next) => {
  try {
    const accountId = (req.query.accountId && String(req.query.accountId).trim()) || "";
    if (!accountId || !canAccessAccount(req, accountId)) {
      return res.redirect("/");
    }
    const business = await getBusiness(accountId);
    if (!business) {
      return res.redirect("/");
    }
    const name = (req.query.name && String(req.query.name).trim()) || business.name || "your business";
    const choiceMade = business.previewChoice === "keep" || business.previewChoice === "off";
    const connectedUrl =
      "/connected?name=" + encodeURIComponent(name) + "&accountId=" + encodeURIComponent(accountId);
    const choiceNote = choiceMade
      ? `<p class="welcome-note">You chose: <strong>${business.previewChoice === "off" ? "post everything automatically" : "keep preview mode on"}</strong>. You can change this anytime in your reply settings.</p>
    <a class="btn-welcome" href="${escapeHtml(connectedUrl)}">Continue to your dashboard →</a>`
      : `<form method="post" action="/welcome/preview-choice" class="welcome-actions">
      <input type="hidden" name="accountId" value="${escapeHtml(accountId)}">
      <input type="hidden" name="name" value="${escapeHtml(name)}">
      <button type="submit" name="choice" value="keep" class="btn-welcome">Keep preview mode on</button>
      <button type="submit" name="choice" value="off" class="btn-welcome btn-welcome-ghost">Turn it off — post everything automatically</button>
    </form>`;
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Replyr – You're connected</title>
${googleTagHeadHtml()}
${metaPixelHeadHtml()}
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Fraunces:ital,wght@0,300;0,400;0,600;1,300&family=DM+Sans:wght@300;400;500;600&display=swap" rel="stylesheet" media="print" onload="this.media='all'">
<noscript><link href="https://fonts.googleapis.com/css2?family=Fraunces:ital,wght@0,300;0,400;0,600;1,300&family=DM+Sans:wght@300;400;500;600&display=swap" rel="stylesheet"></noscript>
<style>
  :root { --bg: #0f0f11; --surface: #17171a; --surface2: #1e1e22; --border: rgba(255,255,255,0.07); --accent: #4a9eff; --accent2: #7c6af7; --text: #f0ede8; --muted: #8b8a92; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--bg); color: var(--text); font-family: 'DM Sans', sans-serif; font-size: 15px; min-height: 100vh; padding: 48px 24px 80px; line-height: 1.6; }
  body::before { content: ''; position: fixed; top: -200px; left: 50%; transform: translateX(-50%); width: 800px; height: 500px; background: radial-gradient(ellipse, rgba(124,106,247,0.12) 0%, transparent 70%); pointer-events: none; z-index: 0; }
  .welcome-wrap { max-width: 520px; margin: 0 auto; position: relative; z-index: 1; }
  .welcome-brand { display: flex; align-items: center; justify-content: center; gap: 9px; margin-bottom: 24px; }
  .welcome-brand-icon { width: 30px; height: 30px; background: linear-gradient(135deg, var(--accent2), var(--accent)); border-radius: 9px; display: flex; align-items: center; justify-content: center; font-size: 15px; }
  .welcome-brand-name { font-size: 16px; font-weight: 700; }
  .welcome-card { background: var(--surface); border: 1px solid var(--border); border-radius: 20px; padding: 32px; animation: fadeUp 0.4s ease both; }
  .welcome-card h1 { font-family: 'Fraunces', serif; font-size: 30px; font-weight: 300; letter-spacing: -0.02em; line-height: 1.15; margin-bottom: 14px; }
  .welcome-card h1 em { color: var(--accent); font-style: italic; }
  .welcome-card p { color: var(--muted); font-size: 14px; line-height: 1.7; margin-bottom: 14px; }
  .welcome-card p strong { color: var(--text); font-weight: 600; }
  .welcome-note { background: var(--surface2); border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px; }
  .welcome-actions { display: flex; flex-direction: column; gap: 10px; margin-top: 20px; }
  .btn-welcome { display: inline-flex; align-items: center; justify-content: center; padding: 13px 20px; background: var(--accent); color: #0f0f11; border: none; border-radius: 12px; font-family: 'DM Sans', sans-serif; font-size: 14px; font-weight: 700; cursor: pointer; text-decoration: none; transition: all 0.2s; width: 100%; }
  .btn-welcome:hover { background: #6bafff; transform: translateY(-1px); }
  .btn-welcome-ghost { background: var(--surface2); color: var(--text); border: 1px solid var(--border); }
  .btn-welcome-ghost:hover { background: rgba(124,106,247,0.15); }
  @keyframes fadeUp { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: translateY(0); } }
</style>
</head>
<body>
<div class="welcome-wrap">
  <header class="welcome-brand">
    <div class="welcome-brand-icon" aria-hidden="true">💬</div>
    <span class="welcome-brand-name">Replyr</span>
  </header>
  <main class="welcome-card">
    <h1>You're connected. Here's your <em>safety net</em>.</h1>
    <p><strong>${escapeHtml(name)}</strong> is connected. Preview mode is <strong>ON</strong> for your first 7 days: every 1–3 star reply waits 15 minutes and lands in your inbox first, with a one-click cancel. 4–5 star replies post automatically in your voice.</p>
    <p>Nothing low-star goes live without your say-so while preview mode is on — and you can pause or turn off replies anytime in your settings.</p>
    ${choiceNote}
  </main>
</div>
<script src="/welcome-trial.js?accountId=${encodeURIComponent(accountId)}"></script>
</body>
</html>`);
  } catch (err) {
    next(err);
  }
});

// Records the welcome-screen preview choice, then continues to the dashboard.
app.post("/welcome/preview-choice", express.urlencoded({ extended: false }), async (req, res, next) => {
  try {
    const accountId = (req.body?.accountId && String(req.body.accountId).trim()) || "";
    const name = (req.body?.name && String(req.body.name).trim()) || "";
    if (!accountId || !canAccessAccount(req, accountId)) {
      return res.status(403).send("Forbidden");
    }
    const business = await getBusiness(accountId);
    if (!business) {
      return res.status(404).send("Business not found. Connect via the signup page first.");
    }
    const choice = req.body?.choice === "off" ? "off" : "keep";
    await upsertBusiness({ ...business, previewChoice: choice });
    return res.redirect(
      "/connected?name=" +
        encodeURIComponent(name || business.name || "your business") +
        "&accountId=" +
        encodeURIComponent(accountId)
    );
  } catch (err) {
    next(err);
  }
});

app.get("/me/google", async (req, res, next) => {
  try {
    const q = (req.query.accountId && String(req.query.accountId).trim()) || "";
    if (!q) {
      return res.status(400).json({ error: "accountId is required" });
    }
    if (!canAccessAccount(req, q)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    const status = await getTokenStatus(q);
    res.json(status);
  } catch (err) {
    next(err);
  }
});

app.post("/free-reply", freeReplyLimiter, async (req, res, next) => {
  try {
    const { accountId } = req.body || {};
    if (!accountId || typeof accountId !== "string") {
      return res.status(400).json({ error: "accountId is required" });
    }
    if (!canAccessAccount(req, accountId)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    const business = await getBusiness(accountId);
    if (!business) {
      return res.status(404).json({ error: "Business not found. Connect via the signup link first." });
    }
    // Trial-only offer, capped — see src/freeReply.js.
    const eligibility = freeReplyEligibility(business);
    if (!eligibility.ok) {
      return res.status(400).json({ error: eligibility.error });
    }
    const { used } = eligibility;
    const { locationId, contact } = business;
    if (!locationId) {
      return res.status(400).json({ error: "No location linked. Reconnect via the signup link." });
    }
    const reviews = await listReviews(accountId, locationId);
    const repliedIds = await getRepliedReviewIds(accountId, locationId);
    const unreplied = selectUnrepliedNewestFirst(reviews, repliedIds);
    if (unreplied.length === 0) {
      return res.status(400).json({ error: "You have no unreplied reviews right now." });
    }
    const toPost = unreplied.slice(0, freeRepliesToPost(FREE_REPLY_CAP - used, unreplied.length));
    let posted = 0;
    for (const review of toPost) {
      const reviewId = reviewIdOf(review);
      if (!reviewId) continue;
      try {
        const comment = await getReplyText(review, { contact, businessName: business.name || "our business" });
        await replyToReview(accountId, locationId, reviewId, comment);
        await addRepliedReviewId(accountId, locationId, reviewId);
        posted += 1;
      } catch (err) {
        req.log?.error?.({ err, accountId, reviewId }, "Free reply post failed");
      }
    }
    if (posted === 0) {
      return res.status(400).json({ error: "You have no unreplied reviews right now." });
    }
    const newUsed = used + posted;
    await upsertBusiness({ ...business, freeRepliesUsed: newUsed });
    const remaining = FREE_REPLY_CAP - newUsed;
    return res.json({
      ok: true,
      posted,
      remaining,
      message: `Replied to ${posted} review${posted === 1 ? "" : "s"}. Check your Google listing.${remaining > 0 ? ` ${remaining} free ${remaining === 1 ? "reply" : "replies"} left.` : ""}`
    });
  } catch (err) {
    req.log.error(err, "Free reply failed");
    next(err);
  }
});

app.get("/businesses", async (req, res, next) => {
  try {
    if (isValidAdminRequest(req)) {
      const list = await getAllBusinesses();
      // Stored Gratis flag and env-granted complimentary stay separate so the
      // Admin checkbox reflects what Save persists (see adminBusinessView).
      const businesses = Object.values(list).map((b) => adminBusinessView(b));
      return res.json(businesses);
    }
    const sessionAccount = readSessionAccountId(req);
    if (!sessionAccount) {
      return res.status(401).json({ error: "Sign in required" });
    }
    const business = await getBusiness(sessionAccount);
    if (!business) {
      return res.json([]);
    }
    res.json([
      {
        ...business,
        gratisAccess: isGratisAccount(business.accountId) || !!business.gratisAccess
      }
    ]);
  } catch (err) {
    next(err);
  }
});

app.get("/businesses/:accountId", async (req, res, next) => {
  try {
    const { accountId } = req.params;
    if (!canAccessAccount(req, accountId)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    const business = await getBusiness(accountId);
    if (!business) {
      return res.status(404).json({ error: "Business not found. Connect via /auth/google first." });
    }
    const trialEnded =
      business.trialEndsAt && new Date(business.trialEndsAt) < new Date();
    const gratis = isGratisAccount(accountId) || !!business.gratisAccess;
    const trialEndedNoSubscription =
      !gratis && trialEnded && !business.subscribedAt && !business.isPro;
    res.json({
      ...business,
      trialEndedNoSubscription: !!trialEndedNoSubscription,
      gratisAccess: gratis
    });
  } catch (err) {
    next(err);
  }
});

app.patch("/businesses/:accountId", async (req, res, next) => {
  try {
    const { accountId } = req.params;
    if (!canAccessAccount(req, accountId)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    // Multi-location: target a specific location when provided (admin edits one
    // row per location); otherwise default to the account's primary location.
    const locationId = req.body?.locationId != null && String(req.body.locationId).trim()
      ? String(req.body.locationId).trim()
      : null;
    const existing = await getBusiness(accountId, locationId);
    if (!existing) {
      return res.status(404).json({ error: "Business not found. Connect via /auth/google first." });
    }
    const { autoReplyEnabled, contact, intervalMinutes, isPro, gratisAccess, proTier, autoReplyMode, notificationEmail, weeklyDigestEnabled } = req.body || {};
    const admin = isValidAdminRequest(req);
    const nextIsPro =
      admin && typeof isPro === "boolean" ? !!isPro : !!existing.isPro;
    // Resulting complimentary state (env list, stored flag, or an admin
    // granting it in this very save) — so granting Gratis and enabling
    // auto-reply in one Admin save works for an expired-trial business.
    const nextGratis =
      isGratisAccount(accountId) ||
      (admin && typeof gratisAccess === "boolean" ? !!gratisAccess : !!existing.gratisAccess);
    // Block only ENABLING auto-reply after trial end. Admin saves always
    // carry the row's current autoReplyEnabled, so blocking "true" outright
    // deadlocked unticking Gratis (that save has nextGratis false). Keeping
    // it on is harmless: canAutoReply() gates the scheduler.
    if (shouldBlockAutoReplyEnable({ existing, autoReplyEnabled, nextGratis, nextIsPro })) {
      return res.status(403).json({
        error: "Trial ended. Subscribe to re-enable auto-reply.",
        code: "TRIAL_ENDED"
      });
    }
    const proPatch = {};
    if (admin && typeof isPro === "boolean") proPatch.isPro = !!isPro;
    // Complimentary BASE access is admin-only too, and deliberately separate
    // from isPro: it makes the scheduler serve the business (canAutoReply)
    // without unlocking any Pro feature.
    if (admin && typeof gratisAccess === "boolean") proPatch.gratisAccess = !!gratisAccess;
    if (admin && proTier !== undefined) proPatch.proTier = normalizeProTier(proTier);

    // Auto-reply preview mode + notification email validation
    const modePatch = {};
    if (autoReplyMode !== undefined) {
      const next = String(autoReplyMode).trim().toLowerCase();
      if (next !== "instant" && next !== "delayed") {
        return res.status(400).json({ error: "autoReplyMode must be 'instant' or 'delayed'" });
      }
      modePatch.autoReplyMode = next;
    }
    if (notificationEmail !== undefined) {
      const raw = notificationEmail == null ? "" : String(notificationEmail).trim();
      if (raw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
        return res.status(400).json({ error: "notificationEmail is not a valid email address" });
      }
      modePatch.notificationEmail = raw || null;
    }
    // Guard: enabling delayed mode requires a notification email (resulting state).
    const willBeDelayed =
      (modePatch.autoReplyMode ?? existing.autoReplyMode ?? "instant") === "delayed";
    const willHaveEmail =
      modePatch.notificationEmail !== undefined
        ? !!modePatch.notificationEmail
        : !!existing.notificationEmail;
    if (willBeDelayed && !willHaveEmail) {
      return res.status(400).json({
        error: "Delayed mode requires a notification email so we can send you the cancel link.",
        code: "DELAYED_MODE_REQUIRES_EMAIL"
      });
    }

    await upsertBusiness({
      ...existing,
      ...(typeof autoReplyEnabled === "boolean" && { autoReplyEnabled }),
      ...(contact !== undefined && { contact: String(contact) }),
      ...(intervalMinutes !== undefined && { intervalMinutes: Number(intervalMinutes) }),
      ...(typeof weeklyDigestEnabled === "boolean" && { weeklyDigestEnabled }),
      ...proPatch,
      ...modePatch
    });
    const updated = await getBusiness(accountId, existing.locationId ?? locationId);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// --- Replyr Pro: customer list (CSV upload) ---

app.get("/pro/contacts", async (req, res, next) => {
  try {
    const accountId = (req.query.accountId || "").trim();
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business) {
      return res.status(404).json({ error: "Business not found" });
    }
    if (!business.isPro) {
      return res.status(403).json({ error: "Replyr Pro required. Upgrade at the Subscribe page." });
    }
    const { total, withEmail, unsubscribed } = await getProContactsCount(accountId);
    res.json({ total, withEmail: withEmail ?? total, unsubscribed });
  } catch (err) {
    next(err);
  }
});

app.get("/pro/contacts/list", async (req, res, next) => {
  try {
    const accountId = (req.query.accountId || "").trim();
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    const offset = parseInt(req.query.offset, 10) || 0;
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Replyr Pro required" });
    const list = await getProContactsList(accountId, limit, offset);
    const { total } = await getProContactsCount(accountId);
    res.json({ list, total, limit, offset });
  } catch (err) {
    next(err);
  }
});

app.post("/pro/contacts/preview", proUpload.single("file"), async (req, res, next) => {
  try {
    const accountId = (req.body?.accountId ?? req.query?.accountId ?? "").trim();
    if (accountId) {
      if (!guardBusinessAccess(req, res, accountId)) return;
      const business = await getBusiness(accountId);
      if (!business?.isPro) {
        return res.status(403).json({ error: "Replyr Pro required to use customer list." });
      }
    }
    const file = req.file;
    if (!file || !file.buffer) {
      return res.status(400).json({ error: "No file uploaded" });
    }
    const parsed = parseProCsv(file.buffer);
    res.json({ headers: parsed.headers || [], error: parsed.error || null });
  } catch (err) {
    next(err);
  }
});

app.post("/pro/contacts/upload", proUpload.single("file"), async (req, res, next) => {
  try {
    const accountId = (req.body?.accountId ?? req.query?.accountId ?? "").trim();
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business) {
      return res.status(404).json({ error: "Business not found" });
    }
    if (!business.isPro) {
      return res.status(403).json({ error: "Replyr Pro required. Upgrade at the Subscribe page." });
    }
    const file = req.file;
    if (!file || !file.buffer) {
      return res.status(400).json({ error: "No file uploaded. Choose a CSV file." });
    }
    const mapping = req.body?.mapping ? (typeof req.body.mapping === "string" ? JSON.parse(req.body.mapping) : req.body.mapping) : null;
    const parsed = parseProCsv(file.buffer, { mapping });
    if (parsed.error) {
      return res.status(400).json({ error: parsed.error });
    }
    await replaceProContacts(accountId, parsed.rows);
    const { total, withEmail } = await getProContactsCount(accountId);
    const withEmailNum = withEmail ?? total;
    let message = `Uploaded ${total} contact${total === 1 ? "" : "s"}.`;
    if (total !== withEmailNum) message += ` ${withEmailNum} have email (used for campaigns).`;
    message += " Uploading replaces your current list.";
    res.json({ ok: true, imported: parsed.rows.length, total, withEmail: withEmailNum, message });
  } catch (err) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ error: "File too large (max 5MB)" });
    }
    next(err);
  }
});

// --- Pro campaign API (require isPro and DB) ---
app.get("/pro/sms-usage", async (req, res, next) => {
  try {
    const accountId = (req.query.accountId || "").trim();
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Replyr Pro required" });
    if (!db.useDb()) return res.status(503).json({ error: "Database required for campaigns" });
    const monthKey = getCurrentMonthKey();
    const tier = normalizeProTier(business.proTier);
    const includedCredits = getIncludedSmsForTier(tier);
    const usedCredits = await db.getProSmsUsage(accountId, monthKey);
    const overage = await db.getProSmsOverage(accountId, monthKey);
    res.json({
      monthKey,
      tier,
      // Credits (1 credit = 1 SMS segment). includedSms/usedSms/remainingSms
      // kept as aliases for older clients.
      includedCredits,
      usedCredits,
      remainingCredits: Math.max(0, includedCredits - usedCredits),
      overageCreditsUnbilled: overage.unbilledCredits,
      overageCentsPerCredit: OVERAGE_CENTS_PER_CREDIT,
      billable: !!business.stripeCustomerId,
      includedSms: includedCredits,
      usedSms: usedCredits,
      remainingSms: Math.max(0, includedCredits - usedCredits)
    });
  } catch (err) {
    next(err);
  }
});

// Pre-send SMS quote: recipients × segments = credits, minus included
// credits remaining, priced at the overage rate. Upper bound (longest
// first name); the actual charge only counts sent messages.
app.post("/pro/campaign-quote", async (req, res, next) => {
  try {
    const { accountId, messageText, offerText } = req.body || {};
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Replyr Pro required" });
    if (!db.useDb()) return res.status(503).json({ error: "Database required for campaigns" });
    const contacts = await db.getProContactsForSending(accountId);
    const usedCredits = await db.getProSmsUsage(accountId, getCurrentMonthKey());
    const tier = normalizeProTier(business.proTier);
    const quote = computeCampaignQuote({
      messageText: String(messageText || ""),
      offerText: String(offerText || ""),
      contacts,
      usedCredits,
      includedCredits: getIncludedSmsForTier(tier),
      billable: !!business.stripeCustomerId
    });
    res.json({ monthKey: getCurrentMonthKey(), tier, ...quote });
  } catch (err) {
    next(err);
  }
});

app.get("/pro/birthday-settings", async (req, res, next) => {
  try {
    const accountId = (req.query.accountId || "").trim();
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Replyr Pro required" });
    if (!db.useDb()) return res.status(503).json({ error: "Database required for campaigns" });
    const settings = await db.getProBirthdaySettings(accountId);
    res.json(settings || { enabled: false, messageText: "", offerText: "", updatedAt: null });
  } catch (err) {
    next(err);
  }
});

app.patch("/pro/birthday-settings", async (req, res, next) => {
  try {
    const { accountId, enabled, messageText, offerText, sendEmail, sendSms } = req.body || {};
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Replyr Pro required" });
    if (!db.useDb()) return res.status(503).json({ error: "Database required for campaigns" });
    const updated = await db.setProBirthdaySettings(accountId, { enabled, messageText, offerText, sendEmail, sendSms });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

app.get("/pro/events", (req, res) => {
  const events = getUpcomingEvents(365);
  res.json(events);
});

app.get("/pro/events/:key/:year", async (req, res, next) => {
  try {
    const accountId = (req.query.accountId || "").trim();
    const { key, year } = req.params;
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Replyr Pro required" });
    if (!db.useDb()) return res.status(503).json({ error: "Database required for campaigns" });
    const campaign = await db.getProEventCampaign(accountId, key, parseInt(year, 10));
    res.json(campaign || { status: "pending", messageText: "", offerText: "", sendAtLocal: null, confirmedAt: null, sentAt: null });
  } catch (err) {
    next(err);
  }
});

app.patch("/pro/events/:key/:year", async (req, res, next) => {
  try {
    const accountId = (req.body?.accountId || req.query.accountId || "").trim();
    const { key, year } = req.params;
    const { status, messageText, offerText, sendAtLocal, sendEmail, sendSms } = req.body || {};
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Replyr Pro required" });
    if (!db.useDb()) return res.status(503).json({ error: "Database required for campaigns" });
    const eventYear = parseInt(year, 10);
    const normalizedSendAtLocal =
      typeof sendAtLocal === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(sendAtLocal.trim())
        ? sendAtLocal.trim()
        : null;
    if (status === "confirmed" && !normalizedSendAtLocal) {
      return res.status(400).json({ error: "sendAtLocal is required in YYYY-MM-DDTHH:mm format (Pacific Time)." });
    }
    await db.upsertProEventCampaign(accountId, key, eventYear, {
      status: status || "pending",
      messageText,
      offerText,
      sendAtLocal: normalizedSendAtLocal,
      sendEmail,
      sendSms,
      confirmedAt: status === "confirmed" ? new Date().toISOString() : null
    });
    const updated = await db.getProEventCampaign(accountId, key, eventYear);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

app.post("/pro/one-off", aiCampaignLimiter, async (req, res, next) => {
  try {
    const { accountId, sendDate, subject, body, sendEmail, sendSms } = req.body || {};
    if (!accountId || !sendDate || !subject) return res.status(400).json({ error: "accountId, sendDate, subject required" });
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Replyr Pro required" });
    if (!db.useDb()) return res.status(503).json({ error: "Database required for campaigns" });
    const campaign = await db.createProOneOffCampaign(accountId, sendDate, subject, body || "", sendEmail !== false, sendSms !== false);
    res.json(campaign);
  } catch (err) {
    next(err);
  }
});

app.get("/pro/one-off/list", async (req, res, next) => {
  try {
    const accountId = (req.query.accountId || "").trim();
    if (!accountId) return res.status(400).json({ error: "accountId required" });
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Replyr Pro required" });
    if (!db.useDb()) return res.status(503).json({ error: "Database required for campaigns" });
    const campaigns = await db.listScheduledProOneOffCampaigns(accountId);
    res.json({ campaigns });
  } catch (err) {
    next(err);
  }
});

app.post("/pro/one-off/:id/cancel", async (req, res, next) => {
  try {
    const { accountId } = req.body || {};
    const id = Number(req.params.id);
    if (!accountId || !Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: "accountId and a valid campaign id required" });
    }
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Replyr Pro required" });
    if (!db.useDb()) return res.status(503).json({ error: "Database required for campaigns" });
    const campaign = await db.cancelProOneOffCampaign(id, accountId);
    if (!campaign) {
      return res.status(409).json({ error: "Campaign is no longer scheduled (already sent or cancelled)." });
    }
    res.json({ ok: true, campaign });
  } catch (err) {
    next(err);
  }
});

app.post("/pro/generate-message", aiCampaignLimiter, async (req, res, next) => {
  try {
    const { accountId, type, eventName, offerText, prompt } = req.body || {};
    if (!guardBusinessAccess(req, res, accountId)) return;
    const business = await getBusiness(accountId);
    if (!business?.isPro) return res.status(403).json({ error: "Replyr Pro required" });
    if (type === "one_off") {
      const { subject, body } = await generateOneOffWithClaude({
        prompt: prompt ? String(prompt).trim() : "",
        businessName: business?.name || "Our business"
      });
      return res.json({ subject, body });
    }
    let messageText = await generateCampaignMessageWithClaude({
      type: type || "birthday",
      businessName: business?.name || "Our business",
      eventName,
      offerText: offerText ? String(offerText).trim() : "",
      businessPrompt: prompt ? String(prompt).trim() : ""
    });
    if (offerText && typeof messageText === "string") {
      messageText = messageText.replace(/\{\{offer\}\}/gi, String(offerText).trim());
    }
    res.json({ messageText });
  } catch (err) {
    next(err);
  }
});

// Pro campaigns dashboard (birthday settings, event opt-in, one-off)
app.get("/pro", async (req, res, next) => {
  try {
    const accountId = (req.query.accountId || "").trim();
    if (!accountId) {
      res.redirect("/subscribe");
      return;
    }
    if (!canAccessAccount(req, accountId)) {
      const returnTo = encodeURIComponent(req.originalUrl || `/pro?accountId=${encodeURIComponent(accountId)}`);
      return res.redirect(`/auth/google?return_to=${returnTo}`);
    }
    const business = await getBusiness(accountId);
    if (!business?.isPro) {
      res.redirect("/subscribe?accountId=" + encodeURIComponent(accountId));
      return;
    }
    if (!db.useDb()) {
      res.set("Content-Type", "text/html; charset=utf-8");
      return res.send(darkShellHtml({
        title: "Replyr Pro",
        bodyHtml: `    <h1>Campaigns</h1>
    <p>A database is required for campaigns. Use a PostgreSQL connection in production.</p>
    <p style="margin-top:18px"><a href="/connected?accountId=${encodeURIComponent(accountId)}">← Back to Connected</a></p>`,
        narrow: true
      }));
    }
    const birthday = await db.getProBirthdaySettings(accountId);
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(renderProPage({ accountId, birthday, escapeHtml }));
  } catch (err) {
    next(err);
  }
});

app.get("/pro.js", (req, res) => {
  res.set("Content-Type", "application/javascript; charset=utf-8");
  res.send(proScript());
});

// Pro: unsubscribe from campaign emails (signed token in link)
app.get("/pro/unsubscribe", async (req, res, next) => {
  try {
    const token = (req.query.token || "").trim();
    const decoded = verifyUnsubscribeToken(token);
    if (!decoded) {
      res.set("Content-Type", "text/html; charset=utf-8");
      return res.status(400).send(darkShellHtml({
        title: "Invalid link",
        bodyHtml: `    <h1 style="text-align:center">Invalid or <em>expired link</em></h1>
    <p style="text-align:center">This unsubscribe link is invalid or has expired. If you still want to stop emails, contact the business that sent them.</p>`,
        narrow: true
      }));
    }
    const { accountId, email } = decoded;
    await setProContactUnsubscribed(accountId, email);
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(darkShellHtml({
      title: "Unsubscribed",
      bodyHtml: `    <h1 style="text-align:center">You're <em>unsubscribed</em></h1>
    <p style="text-align:center">You won't receive further campaign emails from this business via Replyr.</p>`,
      narrow: true
    }));
  } catch (err) {
    next(err);
  }
});

// One-click opt-out of the weekly owner digest (link in each digest email).
app.get("/digest/unsubscribe", async (req, res, next) => {
  try {
    const token = (req.query.token || "").trim();
    const accountId = verifyDigestUnsubToken(token);
    res.set("Content-Type", "text/html; charset=utf-8");
    if (!accountId) {
      return res.status(400).send(darkShellHtml({
        title: "Invalid link",
        bodyHtml: `    <h1 style="text-align:center">Invalid or <em>expired link</em></h1>
    <p style="text-align:center">This link is invalid or has expired. You can manage weekly summaries from your dashboard.</p>`,
        narrow: true
      }));
    }
    const existing = await getBusiness(accountId);
    if (existing) {
      await upsertBusiness({ ...existing, weeklyDigestEnabled: false });
    }
    res.send(darkShellHtml({
      title: "Weekly summary off",
      bodyHtml: `    <h1 style="text-align:center">Weekly summaries <em>turned off</em></h1>
    <p style="text-align:center">You won't receive the weekly Replyr summary anymore. You can turn it back on anytime from your <a href="/connected?accountId=${encodeURIComponent(accountId)}">dashboard</a>.</p>`,
      narrow: true
    }));
  } catch (err) {
    next(err);
  }
});

// Contact us – for current and potential users (questions, concerns)
app.get("/contact", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(renderContactPage());
});

// Compliance / acceptable use (linked from Pro UI and email footer). Wording aligned with toll-free use case: marketing/promotional messages.
app.get("/compliance", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(renderCompliancePage());
});

// Privacy policy (linked from Google OAuth consent screen)
app.get("/privacy", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(renderPrivacyPage());
});

// Terms of service (linked from Google OAuth consent screen)
app.get("/terms", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(renderTermsPage());
});

// Admin page: list businesses, edit contact and auto-reply. Auth via the admin cookie (sign in at /admin) or the X-Admin-Secret header.
async function buildAdminMetrics() {
  const businessesObj = await getAllBusinesses();
  const businesses = Object.values(businessesObj || {});
  const amounts = getPlanAmountsCents();
  const mrr = computeMrr(businesses, amounts);
  const funnel = computeFunnel(businesses, {
    windowDays: 30,
    isGratis: isGratisAccount
  });
  const monthKey = getCurrentMonthKey();
  const [openPending, smsThisMonth] = await Promise.all([
    db.useDb() ? db.getOpenPendingRepliesCount() : Promise.resolve(0),
    db.useDb() ? db.getProSmsUsageSum(monthKey) : Promise.resolve(0)
  ]);
  const delayedModeCount = businesses.filter((b) => (b.autoReplyMode || "instant") === "delayed").length;
  const autoReplyEnabledCount = businesses.filter((b) => !!b.autoReplyEnabled).length;
  return {
    generatedAt: new Date().toISOString(),
    mrr: {
      totalCents: mrr.mrrCents,
      totalDisplay: formatCentsAsUsd(mrr.mrrCents),
      byPlanCents: mrr.mrrByPlan,
      countsByPlan: mrr.countsByPlan,
      activeSubscribers: mrr.activeSubs
    },
    funnel,
    activity: {
      monthKey,
      autoReplyEnabledCount,
      delayedModeCount,
      pendingRepliesOpen: openPending,
      proSmsThisMonth: smsThisMonth
    },
    planAmountsConfigured: {
      base: amounts.base > 0,
      proStarter: amounts.proStarter > 0,
      proGrowth: amounts.proGrowth > 0,
      proScale: amounts.proScale > 0
    }
  };
}

app.post("/admin/login", express.urlencoded({ extended: false }), (req, res) => {
  if (!(process.env.ADMIN_SECRET || "").trim()) {
    res.status(503).set("Content-Type", "text/html; charset=utf-8");
    return res.send(renderAdminLoginHtml("Admin is disabled — set ADMIN_SECRET in the server environment."));
  }
  const secret = String(req.body?.secret || "");
  if (!isAdminSecretValid(secret)) {
    res.status(401).set("Content-Type", "text/html; charset=utf-8");
    return res.send(renderAdminLoginHtml("Incorrect secret."));
  }
  setAdminCookie(res);
  res.redirect("/admin");
});

app.post("/admin/logout", (req, res) => {
  clearAdminCookie(res);
  res.redirect("/admin");
});

app.get("/admin/metrics.json", async (req, res, next) => {
  try {
    if (!(process.env.ADMIN_SECRET || "").trim()) {
      return res.status(503).json({ error: "Admin disabled. Set ADMIN_SECRET in the server environment." });
    }
    if (!isValidAdminRequest(req)) {
      return res.status(401).json({ error: "Unauthorized. Sign in at /admin or send the X-Admin-Secret header." });
    }
    const data = await buildAdminMetrics();
    res.json(data);
  } catch (err) {
    req.log?.error(err, "Admin metrics JSON failed");
    next(err);
  }
});

// Backfill Google Place IDs for businesses connected before per-business
// place_id capture existed. Uses each account's stored OAuth token — no
// reconnect needed. Admin-gated. Safe to re-run; skips ones already set.
app.get("/admin/backfill-place-ids", async (req, res, next) => {
  try {
    if (!(process.env.ADMIN_SECRET || "").trim()) {
      return res.status(503).json({ error: "Admin disabled. Set ADMIN_SECRET in the server environment." });
    }
    if (!isValidAdminRequest(req)) {
      return res.status(401).json({ error: "Unauthorized. Sign in at /admin or send the X-Admin-Secret header." });
    }
    const businesses = Object.values((await getAllBusinesses()) || {});
    let updated = 0;
    let skipped = 0;
    let failed = 0;
    const details = [];
    for (const b of businesses) {
      if (b.placeId) { skipped += 1; continue; }
      if (!b.accountId || !b.locationId) { skipped += 1; continue; }
      try {
        const locations = await listLocations(b.accountId);
        const loc = (locations || []).find((l) => (l?.name ? l.name.split("/").pop() : "") === b.locationId);
        const placeId = loc?.metadata?.placeId || "";
        if (placeId) {
          await upsertBusiness({ accountId: b.accountId, locationId: b.locationId, placeId });
          updated += 1;
          details.push({ accountId: b.accountId, placeId });
        } else {
          skipped += 1;
          details.push({ accountId: b.accountId, note: "no placeId returned by Google" });
        }
      } catch (err) {
        failed += 1;
        details.push({ accountId: b.accountId, error: err?.message || String(err) });
        req.log?.warn?.({ err, accountId: b.accountId }, "Place ID backfill failed for business");
      }
    }
    res.json({ ok: true, total: businesses.length, updated, skipped, failed, details });
  } catch (err) {
    req.log?.error(err, "Place ID backfill failed");
    next(err);
  }
});

app.get("/admin/metrics", async (req, res, next) => {
  try {
    if (!(process.env.ADMIN_SECRET || "").trim()) {
      res.status(503).set("Content-Type", "text/html; charset=utf-8");
      return res.send(renderAdminDisabledHtml());
    }
    if (!isValidAdminRequest(req)) {
      res.status(401).set("Content-Type", "text/html; charset=utf-8");
      return res.send(renderAdminLoginHtml());
    }
    const data = await buildAdminMetrics();
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(renderAdminMetricsHtml(data));
  } catch (err) {
    req.log?.error(err, "Admin metrics page failed");
    next(err);
  }
});

// Per-business coverage: are all reviews answered, are review requests going
// out? Per-business Google failures land in that row's `error` field (see
// coverage.js), so this only 500s on a failure to load the business list.
app.get("/admin/coverage.json", async (req, res, next) => {
  try {
    if (!(process.env.ADMIN_SECRET || "").trim()) {
      return res.status(503).json({ error: "Admin disabled. Set ADMIN_SECRET in the server environment." });
    }
    if (!isValidAdminRequest(req)) {
      return res.status(401).json({ error: "Unauthorized. Sign in at /admin or send the X-Admin-Secret header." });
    }
    const data = await buildCoverage({ logger: req.log });
    res.json(data);
  } catch (err) {
    req.log?.error(err, "Admin coverage JSON failed");
    next(err);
  }
});

app.get("/admin/coverage", async (req, res, next) => {
  try {
    if (!(process.env.ADMIN_SECRET || "").trim()) {
      res.status(503).set("Content-Type", "text/html; charset=utf-8");
      return res.send(renderAdminDisabledHtml());
    }
    if (!isValidAdminRequest(req)) {
      res.status(401).set("Content-Type", "text/html; charset=utf-8");
      return res.send(renderAdminLoginHtml());
    }
    const data = await buildCoverage({ logger: req.log });
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(renderAdminCoverageHtml(data));
  } catch (err) {
    req.log?.error(err, "Admin coverage page failed");
    next(err);
  }
});


app.get("/admin", (req, res) => {
  const adminConfigured = !!(process.env.ADMIN_SECRET || "").trim();
  if (!adminConfigured) {
    res.status(503).set("Content-Type", "text/html; charset=utf-8");
    return res.send(renderAdminDisabledHtml());
  }
  if (!isValidAdminRequest(req)) {
    res.status(401).set("Content-Type", "text/html; charset=utf-8");
    return res.send(renderAdminLoginHtml());
  }
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(renderAdminPage());
});

// Admin script (separate so CSP allows it). Auth rides on the HttpOnly admin
// cookie via credentials:"same-origin" — no secret in JS, URLs, or location.search.
app.get("/admin.js", (req, res) => {
  if (!(process.env.ADMIN_SECRET || "").trim()) {
    return res.status(404).type("text/plain").send("Not found");
  }
  if (!isValidAdminRequest(req)) {
    return res.status(401).type("text/plain").send("Unauthorized");
  }
  const adminShowProScaleTier = !!(process.env.STRIPE_PRO_SCALE_PRICE_ID || "").trim();
  res.set("Content-Type", "application/javascript; charset=utf-8");
  res.send(adminScript(adminShowProScaleTier));
});

app.post("/google/reviews/:accountId/:locationId/:reviewId/reply", async (req, res, next) => {
  try {
    const { accountId, locationId, reviewId } = req.params;
    if (!guardBusinessAccess(req, res, accountId)) return;
    const { comment } = req.body || {};
    if (!comment || typeof comment !== "string" || comment.trim().length === 0) {
      return res.status(400).json({ error: "comment is required" });
    }
    const result = await replyToReview(accountId, locationId, reviewId, comment.trim());
    res.json({ ok: true, result });
  } catch (err) {
    req.log.error(err, "Failed to reply to review");
    next(err);
  }
});

app.get("/google/accounts", async (req, res, next) => {
  try {
    const accountId = (req.query.accountId && String(req.query.accountId).trim()) || "";
    if (!guardBusinessAccess(req, res, accountId)) return;
    const accounts = await listAccounts(accountId);
    res.json(accounts);
  } catch (err) {
    req.log.error(err, "Failed to list accounts");
    next(err);
  }
});

app.get("/google/accounts/:accountId/locations", async (req, res, next) => {
  try {
    const { accountId } = req.params;
    if (!guardBusinessAccess(req, res, accountId)) return;
    const locations = await listLocations(accountId);
    res.json(locations);
  } catch (err) {
    req.log.error(err, "Failed to list locations");
    next(err);
  }
});

app.get("/google/accounts/:accountId/locations/:locationId/reviews", async (req, res, next) => {
  try {
    const { accountId, locationId } = req.params;
    if (!guardBusinessAccess(req, res, accountId)) return;
    const reviews = await listReviews(accountId, locationId);
    res.json(reviews);
  } catch (err) {
    req.log.error(err, "Failed to list reviews");
    next(err);
  }
});

// Manual trigger for auto-replies (body: accountId, locationId — or env fallback)
app.post("/auto/process", async (req, res, next) => {
  try {
    const { accountId, locationId } = req.body || {};
    const a = accountId || process.env.AUTO_REPLY_ACCOUNT_ID;
    const l = locationId || process.env.AUTO_REPLY_LOCATION_ID;
    if (!a || !l) {
      return res.status(400).json({ error: "accountId and locationId required (body or env)" });
    }
    const usedBody = !!(accountId && locationId);
    if (usedBody) {
      if (!canAccessAccount(req, String(accountId))) {
        return res.status(403).json({ error: "Forbidden" });
      }
    } else if (!isValidAdminRequest(req)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    const business = await getBusiness(a);
    const result = await processPendingReviews(a, l, {
      contact: business?.contact,
      businessName: business?.name || "our business",
      autoReplyMode: business ? effectiveAutoReplyMode(business) : "instant",
      ownerEmail: business?.notificationEmail || null,
      logger: req.log
    });
    res.json({ ok: true, result });
  } catch (err) {
    req.log.error(err, "Auto process failed");
    next(err);
  }
});

app.use(sentry.errorHandler());
app.use((err, req, res, next) => {
  const status = err.status || 500;
  res.status(status).json({ error: err.message || "Internal Server Error" });
});

start().catch(async (err) => {
  const dbHint = db.useDb()
    ? " (PostgreSQL: verify DATABASE_URL on this Railway service and that the Postgres service is running)"
    : "";
  logger.fatal(err, `Startup failed${dbHint}`);
  sentry.captureException(err, { kind: "startup" });
  await sentry.flush();
  process.exit(1);
});
