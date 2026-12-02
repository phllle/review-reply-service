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
 * The <head> snippet for marketing pages. Returns "" when the pixel is
 * not configured. Safe to interpolate into HTML (the ID is
 * pattern-checked).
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
  return `<script>
window.REPLYR_META_PIXEL_ID = '${id}';
!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
fbq('consent', 'revoke');
fbq('init', '${id}');
</script>${clientScript}`;
}
