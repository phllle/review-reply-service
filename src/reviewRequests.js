/**
 * Replyr Pro — "Ask for reviews".
 *
 * Lets an owner log walk-in customers (with consent), mark who came in today,
 * and send a one-tap Google-review request SMS to today's visitors. Reuses the
 * Pro SMS quota + sender. DB-only (needs pro_contacts).
 */

import * as db from "./db.js";
import { getBusiness } from "./businesses.js";
import { canAccessAccount, readSessionAccountId } from "./sessionAuth.js";
import { getCurrentMonthKey, getIncludedSmsForTier, normalizeProTier, OVERAGE_CENTS_PER_CREDIT } from "./proPlan.js";
import { billSmsOverage } from "./smsOverageBilling.js";
import { sendProCampaignSms, normalizePhone } from "./campaignSms.js";
import { sendCampaignEmail } from "./campaignEmail.js";

let schemaReady = null;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.query(
        "ALTER TABLE pro_contacts ADD COLUMN IF NOT EXISTS visited_on DATE, ADD COLUMN IF NOT EXISTS review_requested_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS source TEXT"
      );
      await db.query("ALTER TABLE businesses ADD COLUMN IF NOT EXISTS place_id TEXT");
    })().catch((err) => {
      // Reset so a transient failure can retry on the next request.
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

/** Today's date (YYYY-MM-DD) in America/Los_Angeles. */
function todayLA(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(now);
}

function phoneDigits(v) {
  return String(v || "").replace(/\D+/g, "");
}

/** Accept YYYY-MM-DD or MM/DD; return a normalized string or null. */
function normalizeBirthday(v) {
  const s = String(v || "").trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const md = s.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (md) {
    const mm = String(md[1]).padStart(2, "0");
    const dd = String(md[2]).padStart(2, "0");
    return `${mm}/${dd}`;
  }
  return null;
}

export function reviewUrl(business) {
  const placeId = (business?.placeId || process.env.GOOGLE_PLACE_ID || "").trim();
  if (placeId) {
    return `https://search.google.com/local/writereview?placeid=${encodeURIComponent(placeId)}`;
  }
  const q = encodeURIComponent(business?.name || "our business");
  return `https://www.google.com/maps/search/?api=1&query=${q}`;
}

function greetName(firstName) {
  return (firstName || "").trim() || "there";
}

/** SMS copy (kept short for one segment; STOP line for A2P compliance). */
export function buildMessage(firstName, businessName, url) {
  return `Hi ${greetName(firstName)}, it's ${businessName}. Thanks for coming in. If we earned it, a quick Google review helps: ${url} Reply STOP to opt out.`;
}

/** Email copy — rating-neutral review ask (Google policy forbids soliciting ratings). */
export function buildEmail(firstName, businessName, url) {
  const subject = `A quick favor from ${businessName}`;
  const bodyContent =
    `Hi ${greetName(firstName)},\n\n` +
    `Thanks for coming in to ${businessName}! If you have a moment, we'd really appreciate an honest Google review — it helps our small business more than you know.\n\n` +
    `Leave a review here: ${url}\n\n` +
    `Thank you!\n${businessName}`;
  return { subject, bodyContent };
}

/** Resolve account + enforce Pro + session access. Returns { business } or sends an error and returns null. */
async function requireProAccount(req, res) {
  const accountId =
    (req.query.accountId && String(req.query.accountId).trim()) ||
    (req.body && req.body.accountId && String(req.body.accountId).trim()) ||
    readSessionAccountId(req);
  if (!accountId) {
    res.status(401).json({ error: "Sign in required" });
    return null;
  }
  if (!canAccessAccount(req, accountId)) {
    res.status(403).json({ error: "Forbidden" });
    return null;
  }
  if (!db.useDb()) {
    res.status(503).json({ error: "Database required for review requests." });
    return null;
  }
  // Multi-location: honor an explicit locationId so the review link uses that
  // location's place_id (never a sibling's). Defaults to the account's primary.
  const locationId =
    (req.query.locationId && String(req.query.locationId).trim()) ||
    (req.body && req.body.locationId && String(req.body.locationId).trim()) ||
    null;
  const business = await getBusiness(accountId, locationId);
  if (!business) {
    res.status(404).json({ error: "Business not found." });
    return null;
  }
  if (!business.isPro) {
    res.status(403).json({ error: "Replyr Pro required." });
    return null;
  }
  return { accountId, business };
}

async function smsUsage(business) {
  const included = getIncludedSmsForTier(normalizeProTier(business.proTier));
  const used = await db.getProSmsUsage(business.accountId, getCurrentMonthKey());
  const overage = await db.getProSmsOverage(business.accountId, getCurrentMonthKey());
  return {
    // Credits (1 credit = 1 SMS segment); used/included/remaining kept as aliases.
    usedCredits: used,
    includedCredits: included,
    remainingCredits: Math.max(0, included - used),
    overageCreditsUnbilled: overage.unbilledCredits,
    overageCentsPerCredit: OVERAGE_CENTS_PER_CREDIT,
    billable: !!business.stripeCustomerId,
    used,
    included,
    remaining: Math.max(0, included - used)
  };
}

export function registerReviewRequests(app) {
  app.get("/pro/review-requests", async (req, res, next) => {
    try {
      const ctx = await requireProAccount(req, res);
      if (!ctx) return;
      await ensureSchema();
      const { accountId, business } = ctx;
      const today = todayLA();

      const mapRow = (r) => ({
        id: r.id,
        firstName: r.first_name || "",
        phone: (r.phone || "").trim() || null,
        email: (r.email || "").trim() || null,
        birthday: r.birthday || null,
        visitedToday: r.visited_on ? String(r.visited_on).slice(0, 10) === today : false,
        requestedAt: r.review_requested_at ? new Date(r.review_requested_at).toISOString() : null,
        unsubscribed: r.unsubscribed_at != null
      });

      const todayRows = await db.query(
        `SELECT id, first_name, phone, email, visited_on, review_requested_at
           FROM pro_contacts
          WHERE account_id = $1 AND visited_on = $2
          ORDER BY first_name ASC NULLS LAST`,
        [accountId, today]
      );

      const preview = buildMessage("[first name]", business.name || "your business", reviewUrl(business));
      res.json({
        today: todayRows.rows.map(mapRow),
        preview,
        sms: await smsUsage(business)
      });
    } catch (err) {
      next(err);
    }
  });

  app.post("/pro/review-requests/contacts", async (req, res, next) => {
    try {
      const ctx = await requireProAccount(req, res);
      if (!ctx) return;
      await ensureSchema();
      const { accountId } = ctx;
      const body = req.body || {};
      const firstName = String(body.firstName || "").trim();
      const phone = String(body.phone || "").trim();
      const email = String(body.email || "").trim().toLowerCase();
      const birthday = normalizeBirthday(body.birthday);
      const permission = body.permission === true;
      const markToday = body.markToday === true;

      if (!permission) {
        return res.status(400).json({ error: "Consent is required before adding a contact." });
      }
      if (!phone && !email) {
        return res.status(400).json({ error: "Add a phone or email." });
      }

      // Normalize + validate phone up front so bad numbers never enter the DB
      // (and every stored number is send-ready E.164, e.g. +15551234567).
      let normalizedPhone = "";
      if (phone) {
        normalizedPhone = normalizePhone(phone) || "";
        if (!normalizedPhone) {
          return res.status(400).json({ error: "Enter a 10-digit US mobile number." });
        }
      }
      // Match existing contacts on the last 10 digits (handles CSV rows stored
      // as 10-digit, 11-digit, or formatted) or on lowercased email.
      const matchTen = phoneDigits(normalizedPhone).slice(-10);
      const today = todayLA();

      const existing = await db.query(
        `SELECT id, review_requested_at FROM pro_contacts
          WHERE account_id = $1
            AND ( ($2 <> '' AND RIGHT(regexp_replace(COALESCE(phone,''), '\\D', '', 'g'), 10) = $2)
               OR ($3 <> '' AND LOWER(COALESCE(email,'')) = $3) )
          LIMIT 1`,
        [accountId, matchTen, email]
      );

      let id;
      const existed = !!existing.rows[0];
      // Once a contact has been sent a review request, we never ask again.
      const alreadyRequested = existed && existing.rows[0].review_requested_at != null;
      // Only mark "came in today" if we'd actually send — i.e. not already asked.
      const willMarkToday = markToday && !alreadyRequested;

      if (existed) {
        id = existing.rows[0].id;
        await db.query(
          `UPDATE pro_contacts SET
             first_name = COALESCE(NULLIF($2, ''), first_name),
             phone = COALESCE(NULLIF($3, ''), phone),
             email = COALESCE(NULLIF($4, ''), email),
             birthday = COALESCE($5, birthday),
             visited_on = CASE WHEN $6 THEN $7::date ELSE visited_on END
           WHERE id = $1 AND account_id = $8`,
          [id, firstName, normalizedPhone, email, birthday, willMarkToday, today, accountId]
        );
      } else {
        const inserted = await db.query(
          `INSERT INTO pro_contacts (account_id, email, first_name, birthday, phone, source, visited_on, created_at)
           VALUES ($1, NULLIF($2,''), NULLIF($3,''), $4, NULLIF($5,''), 'manual', $6, NOW())
           RETURNING id`,
          [accountId, email, firstName, birthday, normalizedPhone, willMarkToday ? today : null]
        );
        id = inserted.rows[0].id;
      }
      res.json({ ok: true, id, existed, alreadyRequested, markedToday: willMarkToday });
    } catch (err) {
      next(err);
    }
  });

  app.post("/pro/review-requests/visit", async (req, res, next) => {
    try {
      const ctx = await requireProAccount(req, res);
      if (!ctx) return;
      await ensureSchema();
      const { accountId } = ctx;
      const contactId = req.body?.contactId;
      const on = req.body?.on === true;
      if (contactId == null) return res.status(400).json({ error: "contactId required" });
      const today = todayLA();
      const r = await db.query(
        `UPDATE pro_contacts SET visited_on = $2 WHERE id = $1 AND account_id = $3 RETURNING id`,
        [contactId, on ? today : null, accountId]
      );
      if (!r.rows[0]) return res.status(404).json({ error: "Contact not found" });
      res.json({ ok: true, visitedToday: on });
    } catch (err) {
      next(err);
    }
  });

  app.post("/pro/review-requests/send", async (req, res, next) => {
    try {
      const ctx = await requireProAccount(req, res);
      if (!ctx) return;
      await ensureSchema();
      const { accountId, business } = ctx;
      const excludeIds = Array.isArray(req.body?.excludeIds)
        ? req.body.excludeIds.map((x) => String(x))
        : [];
      const today = todayLA();
      const businessName = business.name || "your business";
      const url = reviewUrl(business);
      const replyTo = business.contact && /\S+@\S+/.test(business.contact) ? business.contact : undefined;

      // Reach today's visitors on any channel they have (SMS and/or email).
      const rows = (
        await db.query(
          `SELECT id, first_name, phone, email
             FROM pro_contacts
            WHERE account_id = $1
              AND visited_on = $2
              AND unsubscribed_at IS NULL
              AND ( (phone IS NOT NULL AND TRIM(phone) <> '')
                 OR (email IS NOT NULL AND TRIM(email) <> '') )
              AND review_requested_at IS NULL`,
          [accountId, today]
        )
      ).rows.filter((r) => !excludeIds.includes(String(r.id)));

      let sent = 0;
      let failed = 0;
      for (const c of rows) {
        let reached = false;
        const phone = (c.phone || "").trim();
        const email = (c.email || "").trim();
        if (phone) {
          try {
            const ok = await sendProCampaignSms(accountId, phone, buildMessage(c.first_name, businessName, url), req.log || console);
            if (ok) reached = true;
          } catch (err) {
            req.log?.error?.({ err, accountId, id: c.id }, "Review request SMS failed");
          }
        }
        if (email) {
          try {
            const { subject, bodyContent } = buildEmail(c.first_name, businessName, url);
            await sendCampaignEmail({ to: email, subject, bodyContent, businessName, accountId, replyTo });
            reached = true;
          } catch (err) {
            req.log?.error?.({ err, accountId, id: c.id }, "Review request email failed");
          }
        }
        if (reached) {
          sent += 1;
          await db.query(
            "UPDATE pro_contacts SET review_requested_at = NOW(), visited_on = NULL WHERE id = $1 AND account_id = $2",
            [c.id, accountId]
          );
        } else {
          failed += 1;
        }
      }
      await billSmsOverage({ accountId, business, logger: req.log || console });
      res.json({ ok: true, sent, failed, sms: await smsUsage(business) });
    } catch (err) {
      next(err);
    }
  });
}
