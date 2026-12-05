/**
 * Server-side Meta events via the Conversions API (CAPI) — the Meta-side
 * mirror of the GA4 Measurement Protocol sends in src/gaEvents.js.
 *
 * Why server-side: the browser pixel's StartTrial (public/analytics.js)
 * only fires after a visitor accepts the cookie consent banner — the
 * pixel loads in Meta's paused-consent state and PageView/StartTrial are
 * gated on fbq('consent', 'grant'). Most ad visitors never accept, so
 * Meta was blind to most trial signups and could not optimise delivery
 * toward them. A trial start originates in a backend flow anyway (the
 * Google OAuth callback), so the server sends it directly, banner or not.
 *
 * Deduplication: the event_id is the account ID — the same ID the
 * browser pixel event carries — so when a consenting visitor produces
 * both sends, Meta dedupes the pair into one StartTrial.
 *
 * Identifiers are hashed only: the email goes out as a SHA-256 hex
 * digest (trimmed + lowercased first, per Meta's matching rules) and the
 * account ID as a hashed external_id. Raw values never leave the server.
 *
 * The access token travels in the JSON body, never in the request URL,
 * and is never logged — a URL or a log line would leak it into places
 * that retain strings (proxies, log archives) long after the send.
 *
 * Everything here is best-effort and silent by design, exactly like
 * gaEvents.js: when META_PIXEL_ID or META_CAPI_ACCESS_TOKEN is unset,
 * sends are skipped; network failures are logged and swallowed.
 * Analytics must never break signup, billing, or replies.
 */

import { getMetaPixelId } from "./metaPixel.js";
import { sha256Hex } from "./gaEvents.js";

const GRAPH_API_VERSION = "v21.0";
const EVENT_SOURCE_URL = "https://replyr.pro/welcome";

/** The CAPI access token, or "" when unset. Never logged anywhere. */
export function getMetaCapiAccessToken(env = process.env) {
  return (env.META_CAPI_ACCESS_TOKEN || "").trim();
}

/**
 * Optional Meta test-event code (Events Manager → Test Events). When
 * set, sends carry it and land in the Test Events stream instead of the
 * live dataset — for verifying the wiring without polluting real data.
 */
export function getMetaCapiTestEventCode(env = process.env) {
  return (env.META_CAPI_TEST_EVENT_CODE || "").trim();
}

/** Both halves of the CAPI credential pair are required. */
export function isMetaEventsConfigured(env = process.env) {
  return Boolean(getMetaPixelId(env) && getMetaCapiAccessToken(env));
}

function toUnixSeconds(eventTime) {
  if (eventTime instanceof Date) return Math.floor(eventTime.getTime() / 1000);
  if (typeof eventTime === "number" && Number.isFinite(eventTime)) return Math.floor(eventTime);
  return Math.floor(Date.now() / 1000);
}

/**
 * Pure: build a Conversions API request body for one StartTrial event
 * (the access token is added by sendMetaEvent, so this stays token-free).
 * `test_event_code` rides at the top level when META_CAPI_TEST_EVENT_CODE
 * is set in `env`.
 */
export function buildMetaEventPayload({ business, userEmail = null, eventTime = null, env = process.env } = {}) {
  const accountId = business?.accountId || null;
  const userData = {};
  if (userEmail) {
    // Meta matching format: trimmed, lowercased, SHA-256 hex. Never raw.
    userData.em = [sha256Hex(String(userEmail).trim().toLowerCase())];
  }
  if (accountId) userData.external_id = [sha256Hex(String(accountId))];
  const payload = {
    data: [
      {
        event_name: "StartTrial",
        event_time: toUnixSeconds(eventTime),
        // Same event_id as the browser pixel's StartTrial (the account
        // ID) — that shared ID is how Meta dedupes the pair.
        event_id: String(accountId),
        action_source: "website",
        event_source_url: EVENT_SOURCE_URL,
        user_data: userData,
        custom_data: { value: 19, currency: "USD" }
      }
    ]
  };
  const testEventCode = getMetaCapiTestEventCode(env);
  if (testEventCode) payload.test_event_code = testEventCode;
  return payload;
}

/**
 * Send one StartTrial event for a business. Never throws.
 * @returns {Promise<{ sent: boolean, reason?: string }>}
 */
export async function sendMetaEvent({
  business,
  userEmail = null,
  eventTime = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  logger = console
} = {}) {
  try {
    if (!isMetaEventsConfigured(env)) return { sent: false, reason: "not-configured" };
    if (!business?.accountId) return { sent: false, reason: "no-account-id" };
    const pixelId = getMetaPixelId(env);
    const body = {
      ...buildMetaEventPayload({ business, userEmail, eventTime, env }),
      // In the body, never the URL — and never in a log line.
      access_token: getMetaCapiAccessToken(env)
    };
    const url = `https://graph.facebook.net/${GRAPH_API_VERSION}/${pixelId}/events`;
    const resp = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (resp && resp.ok === false) {
      logger?.warn?.({ status: resp.status, event: "StartTrial" }, "Meta CAPI send failed");
      return { sent: false, reason: `http-${resp.status}` };
    }
    return { sent: true };
  } catch (err) {
    logger?.warn?.({ err, event: "StartTrial" }, "Meta CAPI send errored");
    return { sent: false, reason: "error" };
  }
}

/** PRIMARY conversion: OAuth completed + a location was attached. */
export function fireMetaTrialStart(business, opts = {}) {
  return sendMetaEvent({ ...opts, business });
}
