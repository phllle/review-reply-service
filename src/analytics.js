/**
 * Google tag (gtag.js) + Consent Mode v2 for the marketing site (kit §7
 * step 1, §12 step 4).
 *
 * Driven entirely by GA_MEASUREMENT_ID: when the env var is unset (local
 * dev, tests) nothing renders at all — no tag, no consent defaults, no
 * client script. When set, every marketing page gets:
 *   1. Consent Mode v2 defaults (all storage denied until the visitor
 *      accepts in the banner rendered by public/analytics.js),
 *   2. the async gtag.js loader + config,
 *   3. public/analytics.js (attribution capture, consent banner,
 *      connect_click + OAuth pre-frame).
 *
 * CSP: production serves helmet's script-src 'self' (+ the analytics
 * hosts allowlisted in src/index.js), which blocks inline <script>
 * blocks. So the bootstrap code that used to be inlined in the head is
 * served as a same-origin external file instead — googleTagBootstrapJs()
 * below, routed at GET /ga-bootstrap.js in src/index.js — and the head
 * snippet is just external script tags. This follows the codebase's
 * standing pattern for CSP-blocked JS (cf. the QR print button fix,
 * PR #113): externalize the script, never relax script-src with
 * 'unsafe-inline'. Ordering is preserved: the bootstrap is a classic
 * blocking script ahead of the async gtag.js loader, and gtag calls are
 * queued on dataLayer in push order (consent defaults before config)
 * until gtag.js drains the queue.
 *
 * The measurement ID is format-validated before interpolation so a
 * misconfigured env var can never break out of the script context.
 */

const GA_ID_PATTERN = /^G-[A-Z0-9]{4,}$/i;

/** The configured GA4 measurement ID, or null when unset/invalid. */
export function getGaMeasurementId(env = process.env) {
  const raw = (env.GA_MEASUREMENT_ID || "").trim();
  return GA_ID_PATTERN.test(raw) ? raw : null;
}

export function isGaTagEnabled(env = process.env) {
  return getGaMeasurementId(env) !== null;
}

/**
 * The bootstrap JavaScript served at GET /ga-bootstrap.js. Returns null
 * when GA is not configured (the route 404s, and the head snippet below
 * renders nothing, so the file is never requested). Contains everything
 * the old inline head blocks did: dataLayer + gtag() stub, Consent Mode
 * v2 defaults (denied until the banner choice), the measurement ID for
 * public/analytics.js, and the js/config calls — in the same order.
 */
export function googleTagBootstrapJs(env = process.env) {
  const id = getGaMeasurementId(env);
  if (!id) return null;
  return `window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('consent', 'default', {
  ad_storage: 'denied',
  analytics_storage: 'denied',
  ad_user_data: 'denied',
  ad_personalization: 'denied',
  wait_for_update: 500
});
window.REPLYR_GA_ID = '${id}';
gtag('js', new Date());
gtag('config', '${id}');
`;
}

/**
 * The <head> snippet for marketing pages. Returns "" when GA is not
 * configured. External script tags only — no inline code, so helmet's
 * script-src 'self' lets it run (the gtag.js host is allowlisted in the
 * CSP, see src/index.js). Safe to interpolate into HTML (the ID is
 * pattern-checked).
 */
export function googleTagHeadHtml(env = process.env) {
  const id = getGaMeasurementId(env);
  if (!id) return "";
  return `<script src="/ga-bootstrap.js"></script>
<script async src="https://www.googletagmanager.com/gtag/js?id=${id}"></script>
<script src="/analytics.js" defer></script>`;
}
