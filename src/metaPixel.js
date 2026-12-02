/**
 * Meta (Facebook) pixel for the marketing site — the Meta-side mirror of
 * the Google tag in src/analytics.js.
 *
 * Driven entirely by META_PIXEL_ID: when the env var is unset (local dev,
 * tests) nothing renders at all — no pixel, no client script. When set,
 * every marketing page gets the pixel base code in the head (emitted by
 * the same call sites as googleTagHeadHtml), loaded in Meta's paused
 * consent state: fbq('consent', 'revoke') runs before fbq('init'), so the
 * pixel sends nothing and sets no cookies until public/analytics.js —
 * which owns the shared consent banner — calls fbq('consent', 'grant')
 * for visitors who accepted. That is the closest Meta equivalent of the
 * Consent Mode v2 default-denied → update flow the GA tag uses, and the
 * grant is re-applied on every page load from the stored banner choice,
 * exactly like GA.
 *
 * Deliberate omissions vs. the stock Meta snippet:
 *   - No fbq('track', 'PageView') in the head: PageView fires from
 *     public/analytics.js immediately after the consent grant, so it can
 *     never race ahead of the visitor's choice.
 *   - No <noscript> image pixel: it would fire with no consent at all.
 *
 * CSP: production serves helmet's script-src 'self' (+ the analytics
 * hosts allowlisted in src/index.js), which blocks inline <script>
 * blocks. So the base code that used to be inlined in the head is served
 * as a same-origin external file instead — metaPixelBootstrapJs()
 * below, routed at GET /meta-pixel-bootstrap.js in src/index.js — and
 * the head snippet is just external script tags. Same pattern as the GA
 * bootstrap (src/analytics.js) and the codebase's standing approach to
 * CSP-blocked JS (cf. the QR print button fix, PR #113): externalize,
 * never 'unsafe-inline'.
 *
 * The pixel ID is format-validated before interpolation so a
 * misconfigured env var can never break out of the script context.
 */

import { isGaTagEnabled } from "./analytics.js";

const META_PIXEL_ID_PATTERN = /^\d{5,20}$/;

/** The configured Meta pixel ID, or null when unset/invalid. */
export function getMetaPixelId(env = process.env) {
  const raw = (env.META_PIXEL_ID || "").trim();
  return META_PIXEL_ID_PATTERN.test(raw) ? raw : null;
}

export function isMetaPixelEnabled(env = process.env) {
  return getMetaPixelId(env) !== null;
}

/**
 * The base-code JavaScript served at GET /meta-pixel-bootstrap.js.
 * Returns null when the pixel is not configured (the route 404s, and
 * the head snippet below renders nothing, so the file is never
 * requested). Contains everything the old inline head block did: the
 * pixel ID for public/analytics.js, the fbq stub (which inserts the
 * fbevents.js script), and the paused-consent load — 'revoke' before
 * 'init', so nothing fires before the banner grant.
 */
export function metaPixelBootstrapJs(env = process.env) {
  const id = getMetaPixelId(env);
  if (!id) return null;
  return `window.REPLYR_META_PIXEL_ID = '${id}';
!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
fbq('consent', 'revoke');
fbq('init', '${id}');
`;
}

/**
 * The <head> snippet for marketing pages. Returns "" when the pixel is
 * not configured. External script tags only — no inline code, so
 * helmet's script-src 'self' lets it run (connect.facebook.net is
 * allowlisted in the CSP, see src/index.js). Safe to interpolate into
 * HTML (the ID is pattern-checked).
 *
 * public/analytics.js (attribution, consent banner, Meta consent +
 * events) is shared with the GA setup, and the GA snippet already loads
 * it when GA is configured — so this snippet adds the script tag only
 * when GA is off. Loading it twice would double-fire the banner and the
 * click handlers.
 */
export function metaPixelHeadHtml(env = process.env) {
  const id = getMetaPixelId(env);
  if (!id) return "";
  const clientScript = isGaTagEnabled(env)
    ? ""
    : `\n<script src="/analytics.js" defer></script>`;
  return `<script src="/meta-pixel-bootstrap.js"></script>${clientScript}`;
}
