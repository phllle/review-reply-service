/**
 * Sample-replies funnel (pre-OAuth value step).
 *
 * Visitor picks their business → sees AI owner replies to their own real
 * recent Google reviews (first 2 free, rest behind an email unlock) →
 * Connect with Google to start the trial. Spec:
 * replyr-sample-replies-funnel-spec.md (2026-12-06), Phase 1+2.
 *
 * Degrades gracefully: no GOOGLE_PLACES_API_KEY, no reviews, or AI
 * unavailable all land on a Connect CTA, never an error page.
 */

import * as db from "./db.js";
import { getBusinessByPlaceId } from "./businesses.js";
import { generateReplyWithClaude } from "./ai.js";
import {
  autocompletePlaces,
  searchPlaces,
  getPlaceWithReviews,
  isPlacesConfigured,
  PlacesNotConfiguredError
} from "./places.js";
import { attributionFromRequest } from "./attribution.js";
import { fireSamplePreviewGenerated, fireSampleLeadCaptured } from "./gaEvents.js";
import { googleTagHeadHtml } from "./analytics.js";
import { metaPixelHeadHtml } from "./metaPixel.js";
import { escapeHtml } from "./views/shell.js";

export const TEASER_COUNT = 2;
const SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function isValidEmail(email) {
  const e = String(email || "").trim();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
}

/** Split generated pairs into the free teaser and the locked rest. */
export function splitTeaser(pairs) {
  const list = Array.isArray(pairs) ? pairs : [];
  return { teaser: list.slice(0, TEASER_COUNT), lockedCount: Math.max(0, list.length - TEASER_COUNT) };
}

function snapshotFresh(lead) {
  if (!lead?.reviews_snapshot || !lead?.snapshot_at) return false;
  return Date.now() - new Date(lead.snapshot_at).getTime() < SNAPSHOT_TTL_MS;
}

async function generatePairs(place, logger) {
  const results = await Promise.allSettled(
    place.reviews.map((review) =>
      generateReplyWithClaude(review, { businessName: place.name || "the business" })
    )
  );
  const pairs = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled" && r.value) {
      pairs.push({
        reviewer: place.reviews[i].reviewer.displayName || "Google reviewer",
        rating: place.reviews[i].rating,
        review: place.reviews[i].comment,
        reply: r.value
      });
    } else if (r.status === "rejected") {
      logger?.warn?.({ err: r.reason }, "Sample reply generation failed");
    }
  });
  return pairs;
}

export function buildUnlockEmail({ businessName, pairs }) {
  const subject = `Your sample replies for ${businessName}`;
  const blocks = pairs.map((p) =>
    [
      `${"★".repeat(p.rating)}${"☆".repeat(5 - p.rating)} — ${p.reviewer}`,
      `"${p.review}"`,
      "",
      `${businessName} (Owner):`,
      p.reply
    ].join("\n")
  );
  const text = [
    `Here are the sample replies Replyr wrote for ${businessName}:`,
    "",
    blocks.join("\n\n---\n\n"),
    "",
    "These took seconds. Replyr posts replies like these to every new Google review, automatically, in your voice.",
    "",
    "Start your free 30-day trial (no credit card, first 5 replies free): https://replyr.pro",
    "",
    "— Replyr"
  ].join("\n");
  return { subject, text };
}

async function sendUnlockEmail({ to, businessName, pairs, logger }) {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) throw new Error("RESEND_API_KEY is not set");
  const from = process.env.ALERT_FROM_EMAIL?.trim() || "Replyr <hello@replyr.pro>";
  const { subject, text } = buildUnlockEmail({ businessName, pairs });
  const { Resend } = await import("resend");
  const resend = new Resend(apiKey);
  const { error } = await resend.emails.send({ from, to: [to], subject, text });
  if (error) throw new Error(error.message);
  logger?.info?.({ to }, "Sample-replies unlock email sent");
}

export function registerSampleRepliesRoutes(app, { autocompleteLimiter, generateLimiter, unlockLimiter }) {
  app.get("/sample-replies", (req, res) => {
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(sampleRepliesPageHtml());
  });

  app.get("/api/sample-replies/autocomplete", autocompleteLimiter, async (req, res) => {
    if (!isPlacesConfigured()) return res.json({ configured: false, suggestions: [] });
    try {
      const suggestions = await autocompletePlaces(req.query.q, {
        sessionToken: req.query.session || null
      });
      res.json({ configured: true, suggestions });
    } catch (err) {
      req.log?.warn?.({ err }, "Places autocomplete failed");
      res.json({ configured: true, suggestions: [] });
    }
  });

  app.post("/api/sample-replies/search", autocompleteLimiter, async (req, res) => {
    if (!isPlacesConfigured()) return res.json({ configured: false, suggestions: [] });
    try {
      const suggestions = await searchPlaces(req.body?.query);
      res.json({ configured: true, suggestions });
    } catch (err) {
      req.log?.warn?.({ err }, "Places search failed");
      res.json({ configured: true, suggestions: [] });
    }
  });

  app.post("/api/sample-replies", generateLimiter, async (req, res) => {
    const placeId = String(req.body?.placeId || "").trim();
    if (!placeId) return res.status(400).json({ error: "Pick your business first." });
    if (!isPlacesConfigured()) {
      return res.json({ state: "unavailable" });
    }
    try {
      const existing = await getBusinessByPlaceId(placeId).catch(() => null);
      if (existing) return res.json({ state: "already_customer" });

      let lead = db.useDb() ? await db.getSampleLeadByPlace(placeId).catch(() => null) : null;
      let snapshot = snapshotFresh(lead) ? lead.reviews_snapshot : null;

      if (!snapshot) {
        const place = await getPlaceWithReviews(placeId);
        if (!place.reviews.length) {
          return res.json({ state: "no_reviews", businessName: place.name });
        }
        const pairs = await generatePairs(place, req.log);
        if (!pairs.length) return res.json({ state: "unavailable", businessName: place.name });
        snapshot = {
          businessName: place.name,
          businessAddress: place.address,
          rating: place.rating,
          reviewCount: place.reviewCount,
          pairs
        };
        if (db.useDb()) {
          lead = await db.upsertSampleSnapshot({
            placeId,
            businessName: place.name,
            businessAddress: place.address,
            snapshot,
            attribution: attributionFromRequest(req)
          }).catch((err) => {
            req.log?.warn?.({ err }, "Sample snapshot store failed");
            return null;
          });
        }
        req.log?.info?.(
          { placeId, pairs: pairs.length },
          "Sample preview generated (uncached: 1 place-details + generation calls)"
        );
      }

      fireSamplePreviewGenerated(attributionFromRequest(req), {
        placeId,
        reviewsShown: snapshot.pairs.length,
        logger: req.log
      }).catch(() => {});

      const { teaser, lockedCount } = splitTeaser(snapshot.pairs);
      res.json({
        state: "preview",
        placeId,
        businessName: snapshot.businessName,
        rating: snapshot.rating,
        reviewCount: snapshot.reviewCount,
        teaser,
        lockedCount,
        totalPairs: snapshot.pairs.length
      });
    } catch (err) {
      if (err instanceof PlacesNotConfiguredError) return res.json({ state: "unavailable" });
      req.log?.error?.({ err }, "Sample preview failed");
      res.json({ state: "unavailable" });
    }
  });

  app.post("/api/sample-replies/unlock", unlockLimiter, async (req, res) => {
    const placeId = String(req.body?.placeId || "").trim();
    const email = String(req.body?.email || "").trim().toLowerCase();
    if (!placeId) return res.status(400).json({ error: "Pick your business first." });
    if (!isValidEmail(email)) return res.status(400).json({ error: "Enter a valid email address." });
    if (!db.useDb()) return res.json({ state: "unavailable" });
    try {
      const lead = await db.getSampleLeadByPlace(placeId);
      if (!lead?.reviews_snapshot?.pairs?.length) {
        return res.status(400).json({ error: "Generate your sample replies first." });
      }
      await db.captureSampleLeadEmail(placeId, email);
      fireSampleLeadCaptured(attributionFromRequest(req), { placeId, logger: req.log }).catch(() => {});

      // One unlock email per lead per day; re-unlock just re-renders.
      const lastSent = lead.unlock_email_sent_at ? new Date(lead.unlock_email_sent_at).getTime() : 0;
      if (Date.now() - lastSent > 24 * 60 * 60 * 1000) {
        try {
          await sendUnlockEmail({
            to: email,
            businessName: lead.reviews_snapshot.businessName || lead.business_name || "your business",
            pairs: lead.reviews_snapshot.pairs,
            logger: req.log
          });
          await db.markSampleLeadUnlockEmailSent(placeId);
        } catch (err) {
          // Unlock still succeeds on-page; the email is a copy, not the gate.
          req.log?.warn?.({ err }, "Sample unlock email failed");
        }
      }

      res.json({
        state: "unlocked",
        businessName: lead.reviews_snapshot.businessName,
        pairs: lead.reviews_snapshot.pairs
      });
    } catch (err) {
      req.log?.error?.({ err }, "Sample unlock failed");
      res.status(500).json({ error: "Something went wrong. Try again." });
    }
  });
}

function sampleRepliesPageHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>See sample replies for your business — Replyr</title>
<meta name="description" content="Pick your business and see the owner replies Replyr would post to your real Google reviews. Free, no sign-in.">
${googleTagHeadHtml()}
${metaPixelHeadHtml()}
<script src="/analytics.js" defer></script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,600&family=DM+Sans:wght@400;500;700&display=swap" rel="stylesheet">
<style>
  :root { --bg:#0b1220; --card:#121c30; --cream:#f5eedd; --muted:#9fb0c9; --accent:#4a9eff; --border:#22314f; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--cream); font-family:'DM Sans',sans-serif; }
  main { max-width:680px; margin:0 auto; padding:48px 20px 80px; }
  h1 { font-family:'Fraunces',serif; font-size:34px; line-height:1.15; margin:0 0 12px; }
  .sub { color:var(--muted); font-size:16px; line-height:1.55; margin:0 0 28px; }
  .search-wrap { position:relative; }
  input[type=text], input[type=email] { width:100%; padding:15px 16px; border-radius:12px; border:1px solid var(--border); background:var(--card); color:var(--cream); font-size:16px; font-family:inherit; }
  input::placeholder { color:var(--muted); }
  .suggestions { position:absolute; left:0; right:0; top:calc(100% + 6px); background:var(--card); border:1px solid var(--border); border-radius:12px; overflow:hidden; z-index:5; }
  .suggestions button { display:block; width:100%; text-align:left; background:none; border:none; border-bottom:1px solid var(--border); color:var(--cream); padding:13px 16px; font-family:inherit; font-size:15px; cursor:pointer; }
  .suggestions button:last-child { border-bottom:none; }
  .suggestions button:hover { background:#182642; }
  .suggestions .addr { color:var(--muted); font-size:13px; display:block; margin-top:2px; }
  .status { color:var(--muted); margin:22px 0; font-size:15px; }
  .biz { font-family:'Fraunces',serif; font-size:24px; margin:30px 0 4px; }
  .biz-meta { color:var(--muted); font-size:14px; margin-bottom:20px; }
  .pair { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:18px; margin-bottom:14px; }
  .stars { color:#fbbf24; letter-spacing:2px; }
  .reviewer { color:var(--muted); font-size:13px; margin-left:8px; }
  .review { margin:10px 0 14px; line-height:1.55; }
  .reply { border-left:3px solid var(--accent); padding:4px 0 4px 14px; }
  .reply-label { font-size:13px; font-weight:700; color:var(--accent); margin-bottom:5px; }
  .reply p { margin:0; line-height:1.55; }
  .locked { filter:blur(6px); user-select:none; pointer-events:none; }
  .unlock { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:20px; margin:18px 0; }
  .unlock h2 { font-family:'Fraunces',serif; font-size:20px; margin:0 0 8px; }
  .unlock p { color:var(--muted); margin:0 0 14px; line-height:1.5; font-size:14px; }
  .unlock-row { display:flex; gap:10px; }
  .unlock-row input { flex:1; }
  .btn { display:inline-block; background:var(--accent); color:#0f0f11; border:none; border-radius:12px; font-family:inherit; font-size:15px; font-weight:700; cursor:pointer; padding:14px 24px; text-decoration:none; white-space:nowrap; }
  .btn:hover { background:#6bafff; }
  .connect { text-align:center; margin-top:34px; }
  .connect p { color:var(--muted); line-height:1.55; }
  .oauth-note { font-size:12.5px; color:var(--muted); margin-top:10px; }
  .error { color:#f87171; font-size:14px; margin-top:10px; }
  @media (max-width:560px) { .unlock-row { flex-direction:column; } h1 { font-size:28px; } }
</style>
</head>
<body>
<main>
  <h1>See sample replies for your business</h1>
  <p class="sub">Pick your business and we'll write owner replies to your real recent Google reviews — the same replies Replyr posts automatically for paying customers. No sign-in needed.</p>
  <div class="search-wrap">
    <input type="text" id="biz-input" placeholder="Your business name" autocomplete="off" aria-label="Your business name">
    <div class="suggestions" id="suggestions" hidden></div>
  </div>
  <div class="status" id="status" hidden></div>
  <div id="results"></div>
  <div class="connect" id="connect" hidden>
    <p>These replies took seconds. Replyr posts replies like these to every new review — automatically, in your voice.</p>
    <a href="/auth/google" class="btn">Connect with Google — it's free</a>
    <p class="oauth-note">Free 30-day trial, no credit card, first 5 replies free. Google will ask permission for Replyr to post replies as your business. You can revoke it anytime.</p>
  </div>
</main>
<script>
(function () {
  var input = document.getElementById('biz-input');
  var box = document.getElementById('suggestions');
  var status = document.getElementById('status');
  var results = document.getElementById('results');
  var connect = document.getElementById('connect');
  var session = Math.random().toString(36).slice(2) + Date.now().toString(36);
  var currentPlaceId = null;
  var debounce = null;

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function stars(n) { return '★'.repeat(n) + '☆'.repeat(5 - n); }
  function setStatus(msg) { status.hidden = !msg; status.textContent = msg || ''; }

  function pairHtml(p, businessName, locked) {
    return '<div class="pair' + (locked ? ' locked' : '') + '">' +
      '<span class="stars">' + stars(p.rating) + '</span><span class="reviewer">' + esc(p.reviewer) + '</span>' +
      '<p class="review">' + esc(p.review) + '</p>' +
      '<div class="reply"><div class="reply-label">' + esc(businessName) + ' (Owner)</div><p>' + esc(p.reply) + '</p></div></div>';
  }

  input.addEventListener('input', function () {
    clearTimeout(debounce);
    var q = input.value.trim();
    if (q.length < 3) { box.hidden = true; return; }
    debounce = setTimeout(function () {
      fetch('/api/sample-replies/autocomplete?q=' + encodeURIComponent(q) + '&session=' + session)
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (!data.suggestions || !data.suggestions.length) { box.hidden = true; return; }
          box.innerHTML = data.suggestions.map(function (s) {
            return '<button type="button" data-place="' + esc(s.placeId) + '" data-name="' + esc(s.name) + '">' +
              esc(s.name) + '<span class="addr">' + esc(s.address) + '</span></button>';
          }).join('');
          box.hidden = false;
        })
        .catch(function () { box.hidden = true; });
    }, 250);
  });

  box.addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-place]');
    if (!btn) return;
    box.hidden = true;
    input.value = btn.getAttribute('data-name');
    generate(btn.getAttribute('data-place'));
  });

  function generate(placeId) {
    currentPlaceId = placeId;
    results.innerHTML = '';
    connect.hidden = true;
    setStatus('Writing replies to your reviews…');
    fetch('/api/sample-replies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ placeId: placeId })
    })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.state === 'preview') {
          setStatus('');
          var meta = data.rating ? data.rating.toFixed(1) + ' ★' + (data.reviewCount ? ' · ' + data.reviewCount + ' reviews' : '') : '';
          var html = '<div class="biz">' + esc(data.businessName) + '</div><div class="biz-meta">' + esc(meta) + '</div>';
          html += data.teaser.map(function (p) { return pairHtml(p, data.businessName, false); }).join('');
          if (data.lockedCount > 0) {
            for (var i = 0; i < data.lockedCount; i++) {
              html += pairHtml(data.teaser[0], data.businessName, true);
            }
            html += '<div class="unlock"><h2>See all ' + data.totalPairs + ' sample replies</h2>' +
              '<p>Enter your email and we\\'ll unlock the full set here and send you a copy. We\\'ll only use it for these samples.</p>' +
              '<div class="unlock-row"><input type="email" id="unlock-email" placeholder="you@yourbusiness.com" aria-label="Email">' +
              '<button class="btn" id="unlock-btn" type="button">Unlock replies</button></div>' +
              '<div class="error" id="unlock-error" hidden></div></div>';
          }
          results.innerHTML = html;
          connect.hidden = false;
          var unlockBtn = document.getElementById('unlock-btn');
          if (unlockBtn) unlockBtn.addEventListener('click', unlock);
        } else if (data.state === 'already_customer') {
          setStatus('This business is already on Replyr. Sign in to manage your replies.');
          connect.hidden = false;
        } else if (data.state === 'no_reviews') {
          setStatus('We could not find written reviews for ' + (data.businessName || 'this business') + ' yet. Replyr will reply to your first review the day it lands.');
          connect.hidden = false;
        } else {
          setStatus('Sample replies are unavailable right now — but you can still connect and see Replyr work on your next review.');
          connect.hidden = false;
        }
      })
      .catch(function () {
        setStatus('Something went wrong. You can still connect with Google below.');
        connect.hidden = false;
      });
  }

  function unlock() {
    var email = document.getElementById('unlock-email').value.trim();
    var err = document.getElementById('unlock-error');
    err.hidden = true;
    fetch('/api/sample-replies/unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ placeId: currentPlaceId, email: email })
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
      .then(function (res) {
        if (!res.ok || res.data.state !== 'unlocked') {
          err.textContent = res.data.error || 'Something went wrong. Try again.';
          err.hidden = false;
          return;
        }
        var meta = results.querySelector('.biz-meta');
        var biz = results.querySelector('.biz');
        results.innerHTML = '';
        if (biz) results.appendChild(biz);
        if (meta) results.appendChild(meta);
        results.innerHTML += res.data.pairs.map(function (p) { return pairHtml(p, res.data.businessName, false); }).join('');
        setStatus('Full set unlocked — a copy is on its way to your email.');
      })
      .catch(function () {
        err.textContent = 'Something went wrong. Try again.';
        err.hidden = false;
      });
  }
})();
</script>
</body>
</html>`;
}
