import pg from "pg";

const { Pool } = pg;

let pool = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Pool options for Railway / hosted Postgres (SSL, timeouts). */
function poolOptionsFromUrl(url) {
  const opts = {
    connectionString: url,
    max: Number(process.env.PG_POOL_MAX || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 15_000)
  };
  const forceSsl =
    String(process.env.DATABASE_SSL || "").toLowerCase() === "true" ||
    String(process.env.PGSSLMODE || "").toLowerCase() === "require";
  let sslmode = "";
  try {
    const normalized = url.replace(/^postgres:/i, "postgresql:");
    sslmode = (new URL(normalized).searchParams.get("sslmode") || "").toLowerCase();
  } catch {
    /* ignore malformed URL; pg may still connect */
  }
  const needsSsl =
    forceSsl ||
    sslmode === "require" ||
    sslmode === "verify-ca" ||
    sslmode === "verify-full" ||
    (process.env.NODE_ENV === "production" && /railway\.app|rlwy\.net/i.test(url));
  if (needsSsl && sslmode !== "disable") {
    opts.ssl = { rejectUnauthorized: sslmode === "verify-full" };
  }
  return opts;
}

export async function query(text, params) {
  return getPool().query(text, params);
}

function getPool() {
  if (!pool) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    pool = new Pool(poolOptionsFromUrl(url));
    pool.on("error", (err) => {
      console.error("PostgreSQL pool idle client error:", err.message || err);
    });
  }
  return pool;
}

/** Create tables if they don't exist. Call once at startup when using DB. */
async function initSchema() {
  const client = getPool();
  await client.query(`
    CREATE TABLE IF NOT EXISTS tokens (
      account_id TEXT PRIMARY KEY,
      data JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS businesses (
      id BIGSERIAL UNIQUE,
      account_id TEXT NOT NULL,
      location_id TEXT NOT NULL,
      name TEXT,
      contact TEXT,
      auto_reply_enabled BOOLEAN NOT NULL DEFAULT false,
      interval_minutes INTEGER NOT NULL DEFAULT 30,
      updated_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (account_id, location_id)
    );
    CREATE TABLE IF NOT EXISTS auto_state (
      account_id TEXT NOT NULL,
      location_id TEXT NOT NULL,
      replied_review_ids JSONB NOT NULL DEFAULT '[]',
      PRIMARY KEY (account_id, location_id)
    );
  `);
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN free_reply_used BOOLEAN NOT NULL DEFAULT false");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // Trial free replies: replace the 1-shot boolean with a counter (up to 5).
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN free_replies_used INTEGER NOT NULL DEFAULT 0");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // One-time migration: a used 1-shot free reply counts as all 5 consumed.
  // Idempotent — only touches legacy rows still at 0. We stop writing the
  // boolean after this, so new rows never re-trigger it.
  try {
    await client.query(
      "UPDATE businesses SET free_replies_used = 5 WHERE free_reply_used = true AND free_replies_used = 0"
    );
  } catch (err) {
    if (err.code !== "42703") throw err; // ignore if legacy column is already gone
  }
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN trial_ends_at TIMESTAMPTZ");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN subscribed_at TIMESTAMPTZ");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN stripe_customer_id TEXT");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // The exact subscription recorded for the account (billing reconciliation
  // diffs Stripe against the records; customer alone can't say WHICH
  // subscription a business is on). Account-level, like stripe_customer_id.
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN stripe_subscription_id TEXT");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // Complimentary base access granted from the Admin page (the per-business
  // alternative to the REPLYR_GRATIS_ACCOUNT_IDS env list). Base only.
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN gratis_access BOOLEAN NOT NULL DEFAULT false");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN is_pro BOOLEAN NOT NULL DEFAULT false");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN pro_tier TEXT NOT NULL DEFAULT 'starter'");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN auto_reply_mode TEXT NOT NULL DEFAULT 'instant'");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN notification_email TEXT");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // Weekly summary digest to the owner: opt-out flag, last-sent timestamp,
  // and a snapshot of the average rating so we can show week-over-week trend.
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN weekly_digest_enabled BOOLEAN NOT NULL DEFAULT true");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN last_weekly_digest_at TIMESTAMPTZ");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN last_digest_rating_avg REAL");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // Google Place ID per business — used to build the direct "write a review"
  // link for review requests. Also created lazily by reviewRequests, but added
  // here so SELECTs that include place_id never precede that.
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN place_id TEXT");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // Ads attribution (kit §7 step 2): captured on the landing page at first
  // touch and persisted at connect so a later Stripe payment can be tied back
  // to the click that produced it. All nullable; accounts that connected
  // before this shipped simply have no attribution.
  for (const col of ["gclid", "ga_client_id", "utm_source", "utm_medium", "utm_campaign", "landing_page"]) {
    try {
      await client.query(`ALTER TABLE businesses ADD COLUMN ${col} TEXT`);
    } catch (err) {
      if (err.code !== "42701") throw err;
    }
  }
  // Signup timestamp (connect time for the account's first row). trial_ends_at
  // implies it for trial accounts, but an explicit column survives trial edits.
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN signup_at TIMESTAMPTZ");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // Onboarding preview window (kit §13 Fix 2): new accounts get preview mode
  // for their first 7 days unless they opt out on the welcome screen.
  // preview_choice records the explicit choice: 'keep' | 'off' | NULL (no choice yet).
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN preview_until TIMESTAMPTZ");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN preview_choice TEXT");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // First auto-reply ever posted for the account (kit §7 first_reply_posted).
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN first_reply_at TIMESTAMPTZ");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // Lifecycle emails: one-shot send stamps so each nudge goes out exactly
  // once, plus the subscription cancellation state recorded from Stripe
  // webhooks (sub_cancelled_at / sub_access_ends_at drive the winback email;
  // a fresh subscription clears all three so a later cancel can email again).
  for (const col of ["trial_nudge_sent_at", "trial_ending_sent_at", "winback_sent_at", "sub_cancelled_at", "sub_access_ends_at"]) {
    try {
      await client.query(`ALTER TABLE businesses ADD COLUMN ${col} TIMESTAMPTZ`);
    } catch (err) {
      if (err.code !== "42701") throw err;
    }
  }
  // Website review widget: unguessable per-account token behind the public
  // embed endpoints (/widget/:token.json and .js). Account-level.
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN widget_token TEXT");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // Dunning: one-shot stamp for the payment-failed email. invoice.paid clears
  // it so a later failure can email again. Account-level.
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN dunning_sent_at TIMESTAMPTZ");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // Multi-location: businesses are keyed by (account_id, location_id). Older
  // deployments used a single-column account_id PK. Migrate in place — safe for
  // existing single-location rows since each already has a NOT NULL location_id
  // that is unique within its account, so the composite key holds. Idempotent:
  // re-running is a no-op once the composite PK and id column exist.
  try {
    await client.query("ALTER TABLE businesses ADD COLUMN id BIGSERIAL");
  } catch (err) {
    if (err.code !== "42701") throw err; // duplicate_column — already migrated
  }
  try {
    await client.query("ALTER TABLE businesses ADD CONSTRAINT businesses_id_key UNIQUE (id)");
  } catch (err) {
    // duplicate_object / duplicate_table — the unique constraint/index already exists
    if (err.code !== "42710" && err.code !== "42P07") throw err;
  }
  {
    const pk = await client.query(
      `SELECT a.attname AS col
         FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = 'businesses'::regclass AND i.indisprimary`
    );
    const pkCols = pk.rows.map((r) => r.col);
    if (!(pkCols.includes("account_id") && pkCols.includes("location_id"))) {
      await client.query("ALTER TABLE businesses DROP CONSTRAINT IF EXISTS businesses_pkey");
      await client.query("ALTER TABLE businesses ADD PRIMARY KEY (account_id, location_id)");
    }
  }
  // Auto-reply preview mode: when business has auto_reply_mode='delayed', low-star
  // replies are queued here until send_after passes (or cancelled_at is set).
  await client.query(`
    CREATE TABLE IF NOT EXISTS pending_replies (
      id BIGSERIAL PRIMARY KEY,
      account_id TEXT NOT NULL,
      location_id TEXT NOT NULL,
      review_id TEXT NOT NULL,
      rating INTEGER,
      reviewer_name TEXT,
      review_comment TEXT,
      generated_reply TEXT NOT NULL,
      send_after TIMESTAMPTZ NOT NULL,
      cancelled_at TIMESTAMPTZ,
      sent_at TIMESTAMPTZ,
      send_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_replies_review
      ON pending_replies(account_id, location_id, review_id);
    CREATE INDEX IF NOT EXISTS idx_pending_replies_due
      ON pending_replies(send_after)
      WHERE cancelled_at IS NULL AND sent_at IS NULL;
  `);
  // Replyr Pro: contacts per business (all CSV rows; email optional for storage, required for sending)
  await client.query(`
    CREATE TABLE IF NOT EXISTS pro_contacts (
      id BIGSERIAL PRIMARY KEY,
      account_id TEXT NOT NULL,
      email TEXT,
      first_name TEXT,
      birthday TEXT,
      phone TEXT,
      unsubscribed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_pro_contacts_account ON pro_contacts(account_id);
  `);
  // Migrate old schema (account_id, email PK) to new (id PK, email nullable) if needed
  const hasId = await client.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pro_contacts' AND column_name = 'id'"
  );
  if (hasId.rows.length === 0) {
    await client.query(`
      CREATE TABLE pro_contacts_new (id BIGSERIAL PRIMARY KEY, account_id TEXT NOT NULL, email TEXT, first_name TEXT, birthday TEXT, phone TEXT, unsubscribed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      INSERT INTO pro_contacts_new (account_id, email, first_name, birthday, phone, unsubscribed_at, created_at) SELECT account_id, email, first_name, birthday, phone, unsubscribed_at, created_at FROM pro_contacts;
      DROP TABLE pro_contacts;
      ALTER TABLE pro_contacts_new RENAME TO pro_contacts;
      CREATE INDEX IF NOT EXISTS idx_pro_contacts_account ON pro_contacts(account_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pro_contacts_account_email ON pro_contacts(account_id, email) WHERE email IS NOT NULL;
    `);
  } else {
    try {
      await client.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_pro_contacts_account_email ON pro_contacts(account_id, email) WHERE email IS NOT NULL");
    } catch (e) {
      if (e.code !== "42P07") throw e;
    }
  }
  // Pro campaigns: birthday settings (one per business)
  await client.query(`
    CREATE TABLE IF NOT EXISTS pro_birthday_settings (
      account_id TEXT PRIMARY KEY,
      enabled BOOLEAN NOT NULL DEFAULT false,
      message_text TEXT,
      offer_text TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  // Pro event campaigns: opt-in per event per year (e.g. mothers_day_2026)
  await client.query(`
    CREATE TABLE IF NOT EXISTS pro_event_campaigns (
      account_id TEXT NOT NULL,
      event_key TEXT NOT NULL,
      event_year INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      message_text TEXT,
      offer_text TEXT,
      send_days_before INTEGER NOT NULL DEFAULT 14,
      confirmed_at TIMESTAMPTZ,
      sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (account_id, event_key, event_year)
    );
  `);
  try {
    await client.query("ALTER TABLE pro_event_campaigns ADD COLUMN send_days_before INTEGER NOT NULL DEFAULT 14");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE pro_event_campaigns ADD COLUMN send_email BOOLEAN NOT NULL DEFAULT true");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE pro_event_campaigns ADD COLUMN send_sms BOOLEAN NOT NULL DEFAULT true");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE pro_event_campaigns ADD COLUMN send_at_local TEXT");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  // Pro one-off campaigns (business picks date, subject, body)
  await client.query(`
    CREATE TABLE IF NOT EXISTS pro_one_off_campaigns (
      id SERIAL PRIMARY KEY,
      account_id TEXT NOT NULL,
      send_date DATE NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_pro_one_off_account_date ON pro_one_off_campaigns(account_id, send_date);
  `);
  try {
    await client.query("ALTER TABLE pro_birthday_settings ADD COLUMN send_email BOOLEAN NOT NULL DEFAULT true");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE pro_birthday_settings ADD COLUMN send_sms BOOLEAN NOT NULL DEFAULT true");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE pro_one_off_campaigns ADD COLUMN send_email BOOLEAN NOT NULL DEFAULT true");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  try {
    await client.query("ALTER TABLE pro_one_off_campaigns ADD COLUMN send_sms BOOLEAN NOT NULL DEFAULT true");
  } catch (err) {
    if (err.code !== "42701") throw err;
  }
  await client.query(`
    CREATE TABLE IF NOT EXISTS pro_sms_usage (
      account_id TEXT NOT NULL,
      month_key TEXT NOT NULL,
      sms_count INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (account_id, month_key)
    );
  `);
  // SMS overage credits (segments beyond the tier's included credits) accrued
  // per account/month. unbilled_credits waits for a Stripe invoice item;
  // billed_credits is the cumulative total already invoiced that month and
  // anchors the Stripe idempotency key so a retry cannot double-bill.
  await client.query(`
    CREATE TABLE IF NOT EXISTS pro_sms_overage (
      account_id TEXT NOT NULL,
      month_key TEXT NOT NULL,
      unbilled_credits INTEGER NOT NULL DEFAULT 0,
      billed_credits INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (account_id, month_key)
    );
  `);
  // Per-recipient campaign SMS send log: one row per attempted send so a
  // campaign's failures can be broken down by Twilio error code / category
  // (and, later, retried). campaign_id is the one-off campaign id, or
  // "<event_key>:<event_year>" for event campaigns; NULL for birthday sends.
  await client.query(`
    CREATE TABLE IF NOT EXISTS pro_campaign_sends (
      id BIGSERIAL PRIMARY KEY,
      account_id TEXT NOT NULL,
      campaign_kind TEXT NOT NULL,
      campaign_id TEXT,
      contact_id BIGINT,
      phone TEXT,
      status TEXT NOT NULL,
      twilio_sid TEXT,
      error_code INTEGER,
      error_message TEXT,
      failure_category TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_pro_campaign_sends_lookup
      ON pro_campaign_sends(account_id, campaign_kind, campaign_id, created_at);
  `);
  // OAuth CSRF state — persisted so it survives restarts / multiple replicas.
  await client.query(`
    CREATE TABLE IF NOT EXISTS oauth_states (
      state TEXT PRIMARY KEY,
      return_to TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  // Sample-replies funnel leads: one row per previewed place (email filled
  // in at unlock). reviews_snapshot doubles as the per-place cache.
  await client.query(`
    CREATE TABLE IF NOT EXISTS sample_leads (
      id BIGSERIAL PRIMARY KEY,
      place_id TEXT NOT NULL UNIQUE,
      business_name TEXT,
      business_address TEXT,
      email TEXT,
      reviews_snapshot JSONB,
      snapshot_at TIMESTAMPTZ,
      ga_client_id TEXT,
      gclid TEXT,
      utm_source TEXT,
      utm_medium TEXT,
      utm_campaign TEXT,
      landing_page TEXT,
      converted_account_id TEXT,
      unlock_email_sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/** Persist a one-time OAuth state. */
export async function insertOAuthState(state, returnTo) {
  await getPool().query(
    "INSERT INTO oauth_states (state, return_to) VALUES ($1, $2) ON CONFLICT (state) DO NOTHING",
    [state, returnTo || null]
  );
}

/**
 * Consume (validate + delete, one-time) an OAuth state. Rejects rows older than
 * 10 minutes and opportunistically clears expired rows.
 * @returns {Promise<{ ok: boolean, returnTo?: string|null }>}
 */
export async function consumeOAuthState(state) {
  const pool = getPool();
  pool
    .query("DELETE FROM oauth_states WHERE created_at < NOW() - INTERVAL '10 minutes'")
    .catch(() => {});
  const res = await pool.query(
    "DELETE FROM oauth_states WHERE state = $1 RETURNING return_to, created_at",
    [state]
  );
  const row = res.rows[0];
  if (!row) return { ok: false };
  if (Date.now() - new Date(row.created_at).getTime() > OAUTH_STATE_TTL_MS) return { ok: false };
  return { ok: true, returnTo: row.return_to ?? null };
}

/** Create tables if they don't exist. Retries transient connection errors (Railway Postgres wake-up). */
export async function init() {
  const attempts = Math.max(1, Number(process.env.DB_INIT_RETRIES || 5));
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      await initSchema();
      return;
    } catch (err) {
      lastErr = err;
      const retryable =
        err.code === "ECONNRESET" ||
        err.code === "ECONNREFUSED" ||
        err.code === "ETIMEDOUT" ||
        err.code === "57P03" ||
        err.code === "53300";
      if (!retryable || i === attempts) break;
      const delayMs = Math.min(15_000, 2000 * i);
      console.warn(
        `Database init attempt ${i}/${attempts} failed (${err.code || err.message}); retrying in ${delayMs}ms`
      );
      await sleep(delayMs);
    }
  }
  const hint =
    "Check Railway: Postgres plugin running, DATABASE_URL on the web service (reference variable), and use the private URL if both services are in the same project.";
  const wrapped = new Error(`${lastErr?.message || lastErr}. ${hint}`);
  wrapped.cause = lastErr;
  throw wrapped;
}

// --- Tokens (keyed by accountId) ---

export async function getTokens() {
  const res = await getPool().query("SELECT account_id, data FROM tokens");
  const out = {};
  for (const row of res.rows) {
    out[row.account_id] = row.data;
  }
  return out;
}

export async function writeToken(accountId, tokenData) {
  if (!accountId || !tokenData || !(tokenData.refresh_token || tokenData.access_token)) {
    return;
  }
  await getPool().query(
    "INSERT INTO tokens (account_id, data) VALUES ($1, $2) ON CONFLICT (account_id) DO UPDATE SET data = $2",
    [accountId, JSON.stringify(tokenData)]
  );
}

export async function writeTokens(data) {
  for (const [accountId, tokenData] of Object.entries(data || {})) {
    await writeToken(accountId, tokenData);
  }
}

// --- Businesses ---

const BUSINESS_COLUMNS =
  "id, account_id, location_id, name, contact, auto_reply_enabled, interval_minutes, updated_at, free_replies_used, trial_ends_at, subscribed_at, stripe_customer_id, is_pro, pro_tier, auto_reply_mode, notification_email, weekly_digest_enabled, last_weekly_digest_at, last_digest_rating_avg, place_id, gclid, ga_client_id, utm_source, utm_medium, utm_campaign, landing_page, signup_at, preview_until, preview_choice, first_reply_at, trial_nudge_sent_at, trial_ending_sent_at, winback_sent_at, sub_cancelled_at, sub_access_ends_at, widget_token, dunning_sent_at, stripe_subscription_id, gratis_access";

function rowToBusiness(row) {
  return {
    id: row.id ?? null,
    accountId: row.account_id,
    locationId: row.location_id,
    name: row.name,
    contact: row.contact,
    autoReplyEnabled: row.auto_reply_enabled,
    intervalMinutes: row.interval_minutes,
    updatedAt: row.updated_at,
    freeRepliesUsed: row.free_replies_used ?? 0,
    trialEndsAt: row.trial_ends_at ? new Date(row.trial_ends_at).toISOString() : null,
    subscribedAt: row.subscribed_at ? new Date(row.subscribed_at).toISOString() : null,
    stripeCustomerId: row.stripe_customer_id ?? null,
    isPro: row.is_pro ?? false,
    proTier: row.pro_tier || "starter",
    autoReplyMode: row.auto_reply_mode || "instant",
    notificationEmail: row.notification_email || null,
    weeklyDigestEnabled: row.weekly_digest_enabled ?? true,
    lastWeeklyDigestAt: row.last_weekly_digest_at ? new Date(row.last_weekly_digest_at).toISOString() : null,
    lastDigestRatingAvg: row.last_digest_rating_avg ?? null,
    placeId: row.place_id ?? null,
    gclid: row.gclid ?? null,
    gaClientId: row.ga_client_id ?? null,
    utmSource: row.utm_source ?? null,
    utmMedium: row.utm_medium ?? null,
    utmCampaign: row.utm_campaign ?? null,
    landingPage: row.landing_page ?? null,
    signupAt: row.signup_at ? new Date(row.signup_at).toISOString() : null,
    previewUntil: row.preview_until ? new Date(row.preview_until).toISOString() : null,
    previewChoice: row.preview_choice ?? null,
    firstReplyAt: row.first_reply_at ? new Date(row.first_reply_at).toISOString() : null,
    trialNudgeSentAt: row.trial_nudge_sent_at ? new Date(row.trial_nudge_sent_at).toISOString() : null,
    trialEndingSentAt: row.trial_ending_sent_at ? new Date(row.trial_ending_sent_at).toISOString() : null,
    winbackSentAt: row.winback_sent_at ? new Date(row.winback_sent_at).toISOString() : null,
    subCancelledAt: row.sub_cancelled_at ? new Date(row.sub_cancelled_at).toISOString() : null,
    subAccessEndsAt: row.sub_access_ends_at ? new Date(row.sub_access_ends_at).toISOString() : null,
    widgetToken: row.widget_token ?? null,
    dunningSentAt: row.dunning_sent_at ? new Date(row.dunning_sent_at).toISOString() : null,
    stripeSubscriptionId: row.stripe_subscription_id ?? null,
    gratisAccess: row.gratis_access ?? false
  };
}

export async function getAllBusinessesFromDb() {
  const res = await getPool().query(`SELECT ${BUSINESS_COLUMNS} FROM businesses ORDER BY id ASC`);
  const out = {};
  for (const row of res.rows) {
    // Composite key so multiple locations under one Google account don't collide.
    out[`${row.account_id}::${row.location_id}`] = rowToBusiness(row);
  }
  return out;
}

/**
 * Fetch one business row. With a locationId, returns that exact location. Without
 * one, returns the account's primary (lowest id) row — the back-compat default
 * for account-level callers and single-location accounts.
 */
export async function getBusinessFromDb(accountId, locationId = null) {
  if (locationId != null) {
    const res = await getPool().query(
      `SELECT ${BUSINESS_COLUMNS} FROM businesses WHERE account_id = $1 AND location_id = $2`,
      [accountId, locationId]
    );
    return res.rows[0] ? rowToBusiness(res.rows[0]) : null;
  }
  const res = await getPool().query(
    `SELECT ${BUSINESS_COLUMNS} FROM businesses WHERE account_id = $1 ORDER BY id ASC LIMIT 1`,
    [accountId]
  );
  return res.rows[0] ? rowToBusiness(res.rows[0]) : null;
}

/** First business row with this Google Place ID (attach-by-place for managers). */
export async function getBusinessByPlaceIdFromDb(placeId) {
  if (!placeId) return null;
  const res = await getPool().query(
    `SELECT ${BUSINESS_COLUMNS} FROM businesses WHERE place_id = $1 ORDER BY id ASC LIMIT 1`,
    [placeId]
  );
  return res.rows[0] ? rowToBusiness(res.rows[0]) : null;
}

/** First business row with this location id (fallback when place_id is missing). */
export async function getBusinessByLocationIdFromDb(locationId) {
  if (!locationId) return null;
  const res = await getPool().query(
    `SELECT ${BUSINESS_COLUMNS} FROM businesses WHERE location_id = $1 ORDER BY id ASC LIMIT 1`,
    [locationId]
  );
  return res.rows[0] ? rowToBusiness(res.rows[0]) : null;
}

/** First business row carrying this website-widget token (public embed lookup). */
export async function getBusinessByWidgetTokenFromDb(token) {
  if (!token) return null;
  const res = await getPool().query(
    `SELECT ${BUSINESS_COLUMNS} FROM businesses WHERE widget_token = $1 ORDER BY id ASC LIMIT 1`,
    [token]
  );
  return res.rows[0] ? rowToBusiness(res.rows[0]) : null;
}

/** All location rows for one Google account, ordered by id (primary first). */
export async function getBusinessesForAccountFromDb(accountId) {
  const res = await getPool().query(
    `SELECT ${BUSINESS_COLUMNS} FROM businesses WHERE account_id = $1 ORDER BY id ASC`,
    [accountId]
  );
  return res.rows.map(rowToBusiness);
}

export async function upsertBusinessInDb(config) {
  const now = new Date().toISOString();
  const existing = await getBusinessFromDb(config.accountId, config.locationId);
  const trialEndsAt = config.trialEndsAt !== undefined ? config.trialEndsAt : existing?.trialEndsAt ?? null;
  const subscribedAt = config.subscribedAt !== undefined ? config.subscribedAt : existing?.subscribedAt ?? null;
  const stripeCustomerId = config.stripeCustomerId !== undefined ? config.stripeCustomerId : existing?.stripeCustomerId ?? null;
  const isPro = config.isPro !== undefined ? config.isPro : existing?.isPro ?? false;
  const proTier = config.proTier !== undefined ? config.proTier : existing?.proTier ?? "starter";
  const autoReplyMode = config.autoReplyMode !== undefined ? config.autoReplyMode : existing?.autoReplyMode ?? "instant";
  const notificationEmail = config.notificationEmail !== undefined ? config.notificationEmail : existing?.notificationEmail ?? null;
  const weeklyDigestEnabled = config.weeklyDigestEnabled !== undefined ? config.weeklyDigestEnabled : existing?.weeklyDigestEnabled ?? true;
  const lastWeeklyDigestAt = config.lastWeeklyDigestAt !== undefined ? config.lastWeeklyDigestAt : existing?.lastWeeklyDigestAt ?? null;
  const lastDigestRatingAvg = config.lastDigestRatingAvg !== undefined ? config.lastDigestRatingAvg : existing?.lastDigestRatingAvg ?? null;
  const placeId = config.placeId !== undefined ? config.placeId : existing?.placeId ?? null;
  const freeRepliesUsed = config.freeRepliesUsed !== undefined ? config.freeRepliesUsed : existing?.freeRepliesUsed ?? 0;
  const gclid = config.gclid !== undefined ? config.gclid : existing?.gclid ?? null;
  const gaClientId = config.gaClientId !== undefined ? config.gaClientId : existing?.gaClientId ?? null;
  const utmSource = config.utmSource !== undefined ? config.utmSource : existing?.utmSource ?? null;
  const utmMedium = config.utmMedium !== undefined ? config.utmMedium : existing?.utmMedium ?? null;
  const utmCampaign = config.utmCampaign !== undefined ? config.utmCampaign : existing?.utmCampaign ?? null;
  const landingPage = config.landingPage !== undefined ? config.landingPage : existing?.landingPage ?? null;
  const signupAt = config.signupAt !== undefined ? config.signupAt : existing?.signupAt ?? null;
  const previewUntil = config.previewUntil !== undefined ? config.previewUntil : existing?.previewUntil ?? null;
  const previewChoice = config.previewChoice !== undefined ? config.previewChoice : existing?.previewChoice ?? null;
  const firstReplyAt = config.firstReplyAt !== undefined ? config.firstReplyAt : existing?.firstReplyAt ?? null;
  const trialNudgeSentAt = config.trialNudgeSentAt !== undefined ? config.trialNudgeSentAt : existing?.trialNudgeSentAt ?? null;
  const trialEndingSentAt = config.trialEndingSentAt !== undefined ? config.trialEndingSentAt : existing?.trialEndingSentAt ?? null;
  const winbackSentAt = config.winbackSentAt !== undefined ? config.winbackSentAt : existing?.winbackSentAt ?? null;
  const subCancelledAt = config.subCancelledAt !== undefined ? config.subCancelledAt : existing?.subCancelledAt ?? null;
  const subAccessEndsAt = config.subAccessEndsAt !== undefined ? config.subAccessEndsAt : existing?.subAccessEndsAt ?? null;
  const widgetToken = config.widgetToken !== undefined ? config.widgetToken : existing?.widgetToken ?? null;
  const dunningSentAt = config.dunningSentAt !== undefined ? config.dunningSentAt : existing?.dunningSentAt ?? null;
  const stripeSubscriptionId = config.stripeSubscriptionId !== undefined ? config.stripeSubscriptionId : existing?.stripeSubscriptionId ?? null;
  const gratisAccess = config.gratisAccess !== undefined ? config.gratisAccess : existing?.gratisAccess ?? false;
  const row = {
    account_id: config.accountId,
    location_id: config.locationId,
    name: config.name ?? existing?.name ?? null,
    contact: config.contact ?? existing?.contact ?? null,
    auto_reply_enabled: config.autoReplyEnabled ?? existing?.autoReplyEnabled ?? false,
    interval_minutes: config.intervalMinutes ?? existing?.intervalMinutes ?? 30,
    updated_at: now,
    free_replies_used: freeRepliesUsed,
    trial_ends_at: trialEndsAt,
    subscribed_at: subscribedAt,
    stripe_customer_id: stripeCustomerId,
    is_pro: isPro,
    pro_tier: proTier || "starter",
    auto_reply_mode: autoReplyMode || "instant",
    notification_email: notificationEmail,
    weekly_digest_enabled: weeklyDigestEnabled,
    last_weekly_digest_at: lastWeeklyDigestAt,
    last_digest_rating_avg: lastDigestRatingAvg,
    place_id: placeId,
    gclid,
    ga_client_id: gaClientId,
    utm_source: utmSource,
    utm_medium: utmMedium,
    utm_campaign: utmCampaign,
    landing_page: landingPage,
    signup_at: signupAt,
    preview_until: previewUntil,
    preview_choice: previewChoice,
    first_reply_at: firstReplyAt,
    trial_nudge_sent_at: trialNudgeSentAt,
    trial_ending_sent_at: trialEndingSentAt,
    winback_sent_at: winbackSentAt,
    sub_cancelled_at: subCancelledAt,
    sub_access_ends_at: subAccessEndsAt,
    widget_token: widgetToken,
    dunning_sent_at: dunningSentAt,
    stripe_subscription_id: stripeSubscriptionId,
    gratis_access: gratisAccess
  };
  await getPool().query(
    `INSERT INTO businesses (account_id, location_id, name, contact, auto_reply_enabled, interval_minutes, updated_at, free_replies_used, trial_ends_at, subscribed_at, stripe_customer_id, is_pro, pro_tier, auto_reply_mode, notification_email, weekly_digest_enabled, last_weekly_digest_at, last_digest_rating_avg, place_id, gclid, ga_client_id, utm_source, utm_medium, utm_campaign, landing_page, signup_at, preview_until, preview_choice, first_reply_at, trial_nudge_sent_at, trial_ending_sent_at, winback_sent_at, sub_cancelled_at, sub_access_ends_at, widget_token, dunning_sent_at, stripe_subscription_id, gratis_access)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38)
     ON CONFLICT (account_id, location_id) DO UPDATE SET
       name = $3, contact = $4, auto_reply_enabled = $5, interval_minutes = $6, updated_at = $7, free_replies_used = $8, trial_ends_at = $9, subscribed_at = $10, stripe_customer_id = $11, is_pro = $12, pro_tier = $13, auto_reply_mode = $14, notification_email = $15, weekly_digest_enabled = $16, last_weekly_digest_at = $17, last_digest_rating_avg = $18, place_id = $19, gclid = $20, ga_client_id = $21, utm_source = $22, utm_medium = $23, utm_campaign = $24, landing_page = $25, signup_at = $26, preview_until = $27, preview_choice = $28, first_reply_at = $29, trial_nudge_sent_at = $30, trial_ending_sent_at = $31, winback_sent_at = $32, sub_cancelled_at = $33, sub_access_ends_at = $34, widget_token = $35, dunning_sent_at = $36, stripe_subscription_id = $37, gratis_access = $38`,
    [row.account_id, row.location_id, row.name, row.contact, row.auto_reply_enabled, row.interval_minutes, row.updated_at, row.free_replies_used, row.trial_ends_at, row.subscribed_at, row.stripe_customer_id, row.is_pro, row.pro_tier, row.auto_reply_mode, row.notification_email, row.weekly_digest_enabled, row.last_weekly_digest_at, row.last_digest_rating_avg, row.place_id, row.gclid, row.ga_client_id, row.utm_source, row.utm_medium, row.utm_campaign, row.landing_page, row.signup_at, row.preview_until, row.preview_choice, row.first_reply_at, row.trial_nudge_sent_at, row.trial_ending_sent_at, row.winback_sent_at, row.sub_cancelled_at, row.sub_access_ends_at, row.widget_token, row.dunning_sent_at, row.stripe_subscription_id, row.gratis_access]
  );
  return rowToBusiness(row);
}

/**
 * Conditional-write: only sets notification_email when it's currently NULL or
 * empty. Returns true if a row was updated, false otherwise.
 */
export async function setBusinessNotificationEmailIfEmpty(accountId, email) {
  if (!accountId || !email) return false;
  const res = await getPool().query(
    `UPDATE businesses
       SET notification_email = $2, updated_at = NOW()
     WHERE account_id = $1 AND (notification_email IS NULL OR notification_email = '')`,
    [accountId, email]
  );
  return (res.rowCount || 0) > 0;
}

/** Return accountId for a business with this stripe_customer_id, or null */
export async function getAccountIdByStripeCustomerId(stripeCustomerId) {
  if (!stripeCustomerId) return null;
  const res = await getPool().query(
    "SELECT account_id FROM businesses WHERE stripe_customer_id = $1",
    [stripeCustomerId]
  );
  return res.rows[0]?.account_id ?? null;
}

// --- Auto state (per accountId + locationId) ---

export async function getAutoState(accountId, locationId) {
  const res = await getPool().query(
    "SELECT replied_review_ids FROM auto_state WHERE account_id = $1 AND location_id = $2",
    [accountId, locationId]
  );
  const row = res.rows[0];
  if (!row) return { repliedReviewIds: [] };
  const ids = row.replied_review_ids;
  return { repliedReviewIds: Array.isArray(ids) ? ids : [] };
}

export async function setAutoState(accountId, locationId, state) {
  const ids = state?.repliedReviewIds ?? [];
  await getPool().query(
    `INSERT INTO auto_state (account_id, location_id, replied_review_ids)
     VALUES ($1, $2, $3)
     ON CONFLICT (account_id, location_id) DO UPDATE SET replied_review_ids = $3`,
    [accountId, locationId, JSON.stringify(ids)]
  );
}

export function useDb() {
  return Boolean(process.env.DATABASE_URL);
}

// --- Pro contacts (Replyr Pro: CSV upload, per-account) ---

/** Get set of emails that have unsubscribed for this account (so we preserve opt-out on replace). */
export async function getProContactUnsubscribedEmails(accountId) {
  const res = await getPool().query(
    "SELECT email FROM pro_contacts WHERE account_id = $1 AND email IS NOT NULL AND unsubscribed_at IS NOT NULL",
    [accountId]
  );
  return new Set(res.rows.map((r) => (r.email || "").toLowerCase()));
}

export async function replaceProContacts(accountId, rows) {
  const client = getPool();
  const unsubscribedSet = await getProContactUnsubscribedEmails(accountId);
  await client.query("DELETE FROM pro_contacts WHERE account_id = $1", [accountId]);
  if (!rows.length) return;
  // Rows with email: dedupe by email (last wins). Rows without email: keep all.
  const withEmail = new Map();
  const withoutEmail = [];
  for (const r of rows) {
    const emailRaw = (r.email || "").trim();
    const email = emailRaw.toLowerCase() || null;
    const row = {
      email: emailRaw || null,
      first_name: (r.first_name || r.firstName || "").trim() || null,
      birthday: (r.birthday || r.birth_date || "").trim() || null,
      phone: (r.phone || "").trim() || null
    };
    if (email) withEmail.set(email, row);
    else withoutEmail.push(row);
  }
  const now = new Date().toISOString();
  for (const r of withEmail.values()) {
    const email = (r.email || "").trim().toLowerCase();
    const unsub = unsubscribedSet.has(email);
    await client.query(
      `INSERT INTO pro_contacts (account_id, email, first_name, birthday, phone, unsubscribed_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [accountId, email, r.first_name, r.birthday, r.phone, unsub ? now : null, now]
    );
  }
  for (const r of withoutEmail) {
    await client.query(
      `INSERT INTO pro_contacts (account_id, email, first_name, birthday, phone, unsubscribed_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [accountId, null, r.first_name, r.birthday, r.phone, null, now]
    );
  }
}

export async function getProContactsCount(accountId) {
  const res = await getPool().query(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE email IS NOT NULL) AS with_email,
            COUNT(*) FILTER (WHERE email IS NOT NULL AND unsubscribed_at IS NOT NULL) AS unsubscribed
     FROM pro_contacts WHERE account_id = $1`,
    [accountId]
  );
  const row = res.rows[0];
  return {
    total: Number(row?.total ?? 0),
    withEmail: Number(row?.with_email ?? 0),
    unsubscribed: Number(row?.unsubscribed ?? 0)
  };
}

/** List contacts for an account (paginated). For campaigns, filter by email IS NOT NULL and unsubscribed_at IS NULL elsewhere. */
export async function getProContactsList(accountId, limit = 100, offset = 0) {
  const res = await getPool().query(
    `SELECT id, email, first_name, birthday, phone, unsubscribed_at IS NOT NULL AS unsubscribed
     FROM pro_contacts WHERE account_id = $1 ORDER BY id LIMIT $2 OFFSET $3`,
    [accountId, Math.min(Number(limit) || 100, 500), Number(offset) || 0]
  );
  return res.rows.map((r) => ({
    id: r.id,
    email: r.email ?? "",
    first_name: r.first_name ?? "",
    birthday: r.birthday ?? "",
    phone: r.phone ?? "",
    unsubscribed: !!r.unsubscribed
  }));
}

export async function setProContactUnsubscribed(accountId, email) {
  await getPool().query(
    "UPDATE pro_contacts SET unsubscribed_at = NOW() WHERE account_id = $1 AND LOWER(TRIM(email)) = LOWER(TRIM($2))",
    [accountId, email]
  );
}

/** Mark all contacts with this phone number as unsubscribed (SMS STOP reply). Phone can be E.164 or any format. */
export async function setProContactUnsubscribedByPhone(phone) {
  if (!phone || typeof phone !== "string") return;
  const digits = phone.replace(/\D/g, "");
  const ten = digits.length === 10 ? digits : digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : null;
  if (!ten) return;
  const eleven = "1" + ten;
  await getPool().query(
    `UPDATE pro_contacts SET unsubscribed_at = NOW()
     WHERE REGEXP_REPLACE(TRIM(COALESCE(phone, '')), '\\D', '', 'g') IN ($1, $2)`,
    [ten, eleven]
  );
}

// --- Pro birthday settings ---
export async function getProBirthdaySettings(accountId) {
  const res = await getPool().query(
    "SELECT enabled, message_text, offer_text, send_email, send_sms, updated_at FROM pro_birthday_settings WHERE account_id = $1",
    [accountId]
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    enabled: row.enabled ?? false,
    messageText: row.message_text ?? "",
    offerText: row.offer_text ?? "",
    sendEmail: row.send_email !== false,
    sendSms: row.send_sms !== false,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
  };
}

export async function setProBirthdaySettings(accountId, settings) {
  const { enabled = false, messageText = "", offerText = "", sendEmail, sendSms } = settings;
  const sendEmailVal = sendEmail !== undefined ? !!sendEmail : true;
  const sendSmsVal = sendSms !== undefined ? !!sendSms : true;
  await getPool().query(
    `INSERT INTO pro_birthday_settings (account_id, enabled, message_text, offer_text, send_email, send_sms, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (account_id) DO UPDATE SET enabled = $2, message_text = $3, offer_text = $4, send_email = $5, send_sms = $6, updated_at = NOW()`,
    [accountId, !!enabled, messageText, offerText, sendEmailVal, sendSmsVal]
  );
  return getProBirthdaySettings(accountId);
}

// --- Pro event campaigns ---
export async function getProEventCampaign(accountId, eventKey, eventYear) {
  const res = await getPool().query(
    "SELECT status, message_text, offer_text, send_days_before, send_at_local, send_email, send_sms, confirmed_at, sent_at FROM pro_event_campaigns WHERE account_id = $1 AND event_key = $2 AND event_year = $3",
    [accountId, eventKey, eventYear]
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    status: row.status,
    messageText: row.message_text ?? "",
    offerText: row.offer_text ?? "",
    sendDaysBefore: row.send_days_before ?? 14,
    sendAtLocal: row.send_at_local ?? null,
    sendEmail: row.send_email !== false,
    sendSms: row.send_sms !== false,
    confirmedAt: row.confirmed_at ? new Date(row.confirmed_at).toISOString() : null,
    sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null
  };
}

export async function upsertProEventCampaign(accountId, eventKey, eventYear, data) {
  const { status, messageText = "", offerText = "", sendDaysBefore, sendAtLocal, sendEmail, sendSms, confirmedAt, sentAt } = data;
  const days = sendDaysBefore !== undefined ? Number(sendDaysBefore) : 14;
  const sendEmailVal = sendEmail !== undefined ? !!sendEmail : true;
  const sendSmsVal = sendSms !== undefined ? !!sendSms : true;
  await getPool().query(
    `INSERT INTO pro_event_campaigns (account_id, event_key, event_year, status, message_text, offer_text, send_days_before, send_at_local, send_email, send_sms, confirmed_at, sent_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (account_id, event_key, event_year) DO UPDATE SET status = $4, message_text = $5, offer_text = $6, send_days_before = $7, send_at_local = $8, send_email = $9, send_sms = $10, confirmed_at = $11, sent_at = $12`,
    [accountId, eventKey, eventYear, status || "pending", messageText, offerText, days, sendAtLocal || null, sendEmailVal, sendSmsVal, confirmedAt || null, sentAt || null]
  );
  return getProEventCampaign(accountId, eventKey, eventYear);
}

export async function getProEventCampaignsDueToSend() {
  const res = await getPool().query(
    `SELECT account_id, event_key, event_year, send_days_before, send_at_local, send_email, send_sms FROM pro_event_campaigns
     WHERE status = 'confirmed' AND sent_at IS NULL`
  );
  return res.rows.map((r) => ({
    accountId: r.account_id,
    eventKey: r.event_key,
    eventYear: r.event_year,
    sendDaysBefore: r.send_days_before ?? 14,
    sendAtLocal: r.send_at_local ?? null,
    sendEmail: r.send_email !== false,
    sendSms: r.send_sms !== false
  }));
}

export async function markProEventCampaignSent(accountId, eventKey, eventYear) {
  await getPool().query(
    "UPDATE pro_event_campaigns SET sent_at = NOW(), status = 'sent' WHERE account_id = $1 AND event_key = $2 AND event_year = $3",
    [accountId, eventKey, eventYear]
  );
}

// --- Pro one-off campaigns ---
export async function createProOneOffCampaign(accountId, sendDate, subject, body, sendEmail = true, sendSms = true) {
  const res = await getPool().query(
    `INSERT INTO pro_one_off_campaigns (account_id, send_date, subject, body, send_email, send_sms, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'scheduled') RETURNING id, account_id, send_date, subject, body, send_email, send_sms, status, created_at`,
    [accountId, sendDate, subject, body, !!sendEmail, !!sendSms]
  );
  const row = res.rows[0];
  return row ? { id: row.id, accountId: row.account_id, sendDate: row.send_date, subject: row.subject, body: row.body, sendEmail: row.send_email !== false, sendSms: row.send_sms !== false, status: row.status, createdAt: row.created_at } : null;
}

export async function getProOneOffCampaignsDueToSend() {
  const res = await getPool().query(
    `SELECT id, account_id, subject, body, send_email, send_sms FROM pro_one_off_campaigns
     WHERE status = 'scheduled' AND send_date <= CURRENT_DATE`
  );
  return res.rows.map((r) => ({
    id: r.id,
    account_id: r.account_id,
    subject: r.subject,
    body: r.body,
    send_email: r.send_email !== false,
    send_sms: r.send_sms !== false
  }));
}

export async function markProOneOffCampaignSent(id) {
  await getPool().query("UPDATE pro_one_off_campaigns SET status = 'sent' WHERE id = $1", [id]);
}

function mapProOneOffCampaignRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    sendDate: row.send_date,
    subject: row.subject,
    sendEmail: row.send_email !== false,
    sendSms: row.send_sms !== false,
    status: row.status,
    createdAt: row.created_at
  };
}

/**
 * Scheduled one-off campaigns for an account, soonest first. `runQuery` is
 * injectable for tests (no Postgres in the test env); production uses the pool.
 */
export async function listScheduledProOneOffCampaigns(accountId, runQuery = null) {
  const query = runQuery || ((text, params) => getPool().query(text, params));
  const res = await query(
    `SELECT id, account_id, send_date::text AS send_date, subject, send_email, send_sms, status, created_at
     FROM pro_one_off_campaigns
     WHERE account_id = $1 AND status = 'scheduled'
     ORDER BY send_date ASC, id ASC`,
    [accountId]
  );
  return res.rows.map(mapProOneOffCampaignRow);
}

/**
 * Cancel a scheduled one-off campaign. Atomic: the UPDATE only lands while
 * the row is still 'scheduled' and belongs to the account, so a campaign the
 * hourly scheduler has already sent (or another account's campaign) is
 * untouched. Returns the cancelled row, or null if nothing was cancellable.
 * Note the mid-send race: if the scheduler already picked the row up and is
 * sending, cancel can still flip status before markProOneOffCampaignSent
 * overwrites it to 'sent' — messages already going out cannot be recalled.
 */
export async function cancelProOneOffCampaign(id, accountId, runQuery = null) {
  const query = runQuery || ((text, params) => getPool().query(text, params));
  const res = await query(
    `UPDATE pro_one_off_campaigns SET status = 'cancelled'
     WHERE id = $1 AND account_id = $2 AND status = 'scheduled'
     RETURNING id, account_id, send_date::text AS send_date, subject, send_email, send_sms, status, created_at`,
    [id, accountId]
  );
  return mapProOneOffCampaignRow(res.rows[0] || null);
}

// --- Pro contacts for sending (have email and/or phone, not unsubscribed) ---
export async function getProContactsForSending(accountId) {
  const res = await getPool().query(
    `SELECT id, email, first_name, birthday, phone FROM pro_contacts
     WHERE account_id = $1 AND unsubscribed_at IS NULL
       AND ((email IS NOT NULL AND TRIM(email) != '') OR (phone IS NOT NULL AND TRIM(phone) != ''))`,
    [accountId]
  );
  return res.rows.map((r) => ({
    id: r.id ?? null,
    email: r.email ? String(r.email).trim() || null : null,
    firstName: r.first_name ?? "",
    birthday: r.birthday ?? "",
    phone: (r.phone || "").trim() || null
  }));
}

// --- Pro SMS usage metering (per account, per month) ---
export async function getProSmsUsage(accountId, monthKey) {
  const res = await getPool().query(
    "SELECT sms_count FROM pro_sms_usage WHERE account_id = $1 AND month_key = $2",
    [accountId, monthKey]
  );
  return Number(res.rows[0]?.sms_count || 0);
}

export async function incrementProSmsUsage(accountId, monthKey, amount = 1) {
  const inc = Math.max(0, Number(amount) || 0);
  if (!inc) return getProSmsUsage(accountId, monthKey);
  const res = await getPool().query(
    `INSERT INTO pro_sms_usage (account_id, month_key, sms_count, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (account_id, month_key) DO UPDATE
     SET sms_count = pro_sms_usage.sms_count + $3, updated_at = NOW()
     RETURNING sms_count`,
    [accountId, monthKey, inc]
  );
  return Number(res.rows[0]?.sms_count || 0);
}

/**
 * Atomically reserve `amount` SMS credits (segments) only if the resulting
 * count stays within maxCredits. Pass maxCredits = Infinity for billable
 * accounts (overage accrues instead of hard-stopping). The initial INSERT
 * is guarded the same way, so a first send larger than the cap is refused
 * rather than overshooting.
 * @returns {number|null} new count after increment, or null if it would exceed the cap
 */
export function smsUsageCapParam(maxCredits) {
  // sms_count is INTEGER; the uncapped sentinel must stay inside int4.
  return maxCredits === Infinity ? 2000000000 : Math.max(0, Number(maxCredits) || 0);
}

// Every parameter occurrence carries an explicit cast. Without them
// Postgres deduces $4 as text from the bare "$4 <= $3" comparison and
// as integer from the sms_count column, then rejects the query with
// 42P08 "inconsistent types deduced for parameter $4" — Castle's
// Dec 19 campaigns and review requests all sent 0 SMS. Partial casts
// (PR #129's bigint comparisons) fail the same way.
export const SMS_USAGE_RESERVE_SQL = `INSERT INTO pro_sms_usage (account_id, month_key, sms_count, updated_at)
     SELECT $1::text, $2::text, $4::integer, NOW() WHERE $4::integer <= $3::integer
     ON CONFLICT (account_id, month_key)
     DO UPDATE SET
       sms_count = pro_sms_usage.sms_count + $4::integer,
       updated_at = NOW()
     WHERE pro_sms_usage.sms_count + $4::integer <= $3::integer
     RETURNING sms_count`;

export async function incrementProSmsUsageIfUnderCap(accountId, monthKey, maxCredits, amount = 1) {
  const amt = Math.max(1, Math.floor(Number(amount) || 1));
  const cap = smsUsageCapParam(maxCredits);
  const res = await getPool().query(SMS_USAGE_RESERVE_SQL, [accountId, monthKey, cap, amt]);
  if (!res.rows.length) return null;
  return Number(res.rows[0].sms_count);
}

/** Decrement by `amount` (floor at 0). Used when Twilio send fails after reserved credits. */
export async function decrementProSmsUsage(accountId, monthKey, amount = 1) {
  const dec = Math.max(0, Number(amount) || 0);
  if (!dec) return getProSmsUsage(accountId, monthKey);
  await getPool().query(
    `UPDATE pro_sms_usage SET sms_count = GREATEST(0, sms_count - $3), updated_at = NOW()
     WHERE account_id = $1 AND month_key = $2`,
    [accountId, monthKey, dec]
  );
  return getProSmsUsage(accountId, monthKey);
}

// --- Pro SMS overage credits (segments beyond the tier's included credits) ---

/** Accrue unbilled overage credits for a successfully sent message. */
export async function accrueProSmsOverage(accountId, monthKey, credits) {
  const amt = Math.max(0, Math.floor(Number(credits) || 0));
  if (!amt) return getProSmsOverage(accountId, monthKey);
  const res = await getPool().query(
    `INSERT INTO pro_sms_overage (account_id, month_key, unbilled_credits, billed_credits, updated_at)
     VALUES ($1, $2, $3, 0, NOW())
     ON CONFLICT (account_id, month_key) DO UPDATE
     SET unbilled_credits = pro_sms_overage.unbilled_credits + $3, updated_at = NOW()
     RETURNING unbilled_credits, billed_credits`,
    [accountId, monthKey, amt]
  );
  return {
    unbilledCredits: Number(res.rows[0]?.unbilled_credits || 0),
    billedCredits: Number(res.rows[0]?.billed_credits || 0)
  };
}

export async function getProSmsOverage(accountId, monthKey) {
  const res = await getPool().query(
    "SELECT unbilled_credits, billed_credits FROM pro_sms_overage WHERE account_id = $1 AND month_key = $2",
    [accountId, monthKey]
  );
  return {
    unbilledCredits: Number(res.rows[0]?.unbilled_credits || 0),
    billedCredits: Number(res.rows[0]?.billed_credits || 0)
  };
}

/**
 * Move `credits` from unbilled to billed after a Stripe invoice item was
 * created for exactly that many. Guarded so it can never bill more than
 * accrued. @returns {boolean} true if the move was applied
 */
export async function markProSmsOverageBilled(accountId, monthKey, credits) {
  const amt = Math.max(0, Math.floor(Number(credits) || 0));
  if (!amt) return false;
  const res = await getPool().query(
    `UPDATE pro_sms_overage
     SET unbilled_credits = unbilled_credits - $3,
         billed_credits = billed_credits + $3,
         updated_at = NOW()
     WHERE account_id = $1 AND month_key = $2 AND unbilled_credits >= $3
     RETURNING unbilled_credits, billed_credits`,
    [accountId, monthKey, amt]
  );
  return res.rows.length > 0;
}

// --- Pro campaign SMS send log (per-recipient results) ---

function rowToCampaignSend(row) {
  if (!row) return null;
  return {
    id: row.id ?? null,
    accountId: row.account_id,
    campaignKind: row.campaign_kind,
    campaignId: row.campaign_id ?? null,
    contactId: row.contact_id ?? null,
    phone: row.phone ?? null,
    status: row.status,
    twilioSid: row.twilio_sid ?? null,
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    failureCategory: row.failure_category ?? null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
  };
}

/** Append one per-recipient campaign SMS result row. */
export async function insertProCampaignSend({
  accountId,
  campaignKind,
  campaignId = null,
  contactId = null,
  phone = null,
  status,
  twilioSid = null,
  errorCode = null,
  errorMessage = null,
  failureCategory = null
}) {
  const res = await getPool().query(
    `INSERT INTO pro_campaign_sends
       (account_id, campaign_kind, campaign_id, contact_id, phone, status, twilio_sid, error_code, error_message, failure_category)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id, account_id, campaign_kind, campaign_id, contact_id, phone, status, twilio_sid, error_code, error_message, failure_category, created_at`,
    [
      accountId,
      campaignKind,
      campaignId != null ? String(campaignId) : null,
      contactId != null ? Number(contactId) : null,
      phone || null,
      status,
      twilioSid || null,
      errorCode != null ? Number(errorCode) : null,
      errorMessage ? String(errorMessage).slice(0, 500) : null,
      failureCategory || null
    ]
  );
  return rowToCampaignSend(res.rows[0]);
}

/**
 * Send-log rows for one campaign run: matching account + kind (+ id when
 * given), created at or after `since` (ISO string / Date) when given.
 */
export async function getProCampaignSends({ accountId, campaignKind, campaignId = null, since = null }) {
  const params = [accountId, campaignKind];
  let sql = "SELECT id, account_id, campaign_kind, campaign_id, contact_id, phone, status, twilio_sid, error_code, error_message, failure_category, created_at FROM pro_campaign_sends WHERE account_id = $1 AND campaign_kind = $2";
  if (campaignId != null) {
    params.push(String(campaignId));
    sql += ` AND campaign_id = $${params.length}`;
  }
  if (since) {
    params.push(since instanceof Date ? since.toISOString() : since);
    sql += ` AND created_at >= $${params.length}`;
  }
  sql += " ORDER BY id ASC";
  const res = await getPool().query(sql, params);
  return res.rows.map(rowToCampaignSend);
}

// --- Pending replies (auto-reply preview/delay mode) ---

const PENDING_REPLY_COLUMNS =
  "id, account_id, location_id, review_id, rating, reviewer_name, review_comment, generated_reply, send_after, cancelled_at, sent_at, send_error, created_at";

function rowToPendingReply(row) {
  if (!row) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    locationId: row.location_id,
    reviewId: row.review_id,
    rating: row.rating,
    reviewerName: row.reviewer_name,
    reviewComment: row.review_comment,
    generatedReply: row.generated_reply,
    sendAfter: row.send_after ? new Date(row.send_after).toISOString() : null,
    cancelledAt: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
    sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
    sendError: row.send_error,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
  };
}

/**
 * Insert a pending reply. Returns null if a pending row already exists for
 * (account, location, review) — caller should treat that as "already queued".
 */
export async function insertPendingReply({
  accountId,
  locationId,
  reviewId,
  rating,
  reviewerName,
  reviewComment,
  generatedReply,
  sendAfter
}) {
  const res = await getPool().query(
    `INSERT INTO pending_replies
       (account_id, location_id, review_id, rating, reviewer_name, review_comment, generated_reply, send_after)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (account_id, location_id, review_id) DO NOTHING
     RETURNING ${PENDING_REPLY_COLUMNS}`,
    [accountId, locationId, reviewId, rating, reviewerName, reviewComment, generatedReply, sendAfter]
  );
  return rowToPendingReply(res.rows[0]);
}

/** True if there is an open (non-cancelled, non-sent) pending row for this review. */
export async function hasOpenPendingReply(accountId, locationId, reviewId) {
  const res = await getPool().query(
    `SELECT 1 FROM pending_replies
     WHERE account_id = $1 AND location_id = $2 AND review_id = $3
       AND cancelled_at IS NULL AND sent_at IS NULL`,
    [accountId, locationId, reviewId]
  );
  return res.rows.length > 0;
}

export async function listOpenPendingRepliesForAccount(accountId, locationId) {
  if (!useDb()) return [];
  const res = await getPool().query(
    `SELECT ${PENDING_REPLY_COLUMNS} FROM pending_replies
     WHERE account_id = $1 AND location_id = $2
       AND cancelled_at IS NULL AND sent_at IS NULL`,
    [accountId, locationId]
  );
  return res.rows.map(rowToPendingReply);
}

export async function getPendingRepliesDueToSend(now = new Date()) {
  const res = await getPool().query(
    `SELECT ${PENDING_REPLY_COLUMNS} FROM pending_replies
     WHERE cancelled_at IS NULL AND sent_at IS NULL AND send_after <= $1
     ORDER BY send_after ASC
     LIMIT 200`,
    [now]
  );
  return res.rows.map(rowToPendingReply);
}

/** Mark a pending reply cancelled. Returns the updated row, or null if not found / already terminal. */
export async function cancelPendingReply(accountId, locationId, reviewId) {
  const res = await getPool().query(
    `UPDATE pending_replies
       SET cancelled_at = NOW()
     WHERE account_id = $1 AND location_id = $2 AND review_id = $3
       AND cancelled_at IS NULL AND sent_at IS NULL
     RETURNING ${PENDING_REPLY_COLUMNS}`,
    [accountId, locationId, reviewId]
  );
  return rowToPendingReply(res.rows[0]);
}

export async function markPendingReplySent(id) {
  await getPool().query(
    "UPDATE pending_replies SET sent_at = NOW(), send_error = NULL WHERE id = $1",
    [id]
  );
}

export async function markPendingReplyError(id, errorMessage) {
  await getPool().query(
    "UPDATE pending_replies SET send_error = $2 WHERE id = $1",
    [id, String(errorMessage || "").slice(0, 1000)]
  );
}

// --- Admin metrics aggregates ---

/** Number of pending_replies rows that are still queued (not cancelled, not sent). */
export async function getOpenPendingRepliesCount() {
  const res = await getPool().query(
    "SELECT COUNT(*)::int AS n FROM pending_replies WHERE cancelled_at IS NULL AND sent_at IS NULL"
  );
  return Number(res.rows[0]?.n || 0);
}

/** Sum of sms_count across all businesses for the given month_key. */
export async function getProSmsUsageSum(monthKey) {
  const res = await getPool().query(
    "SELECT COALESCE(SUM(sms_count), 0)::int AS total FROM pro_sms_usage WHERE month_key = $1",
    [monthKey]
  );
  return Number(res.rows[0]?.total || 0);
}

/**
 * Review-request ("Ask for reviews") stats for one account: how many contacts
 * have ever been sent a review request (review_requested_at stamped at send
 * time in reviewRequests.js), and how many were stamped in the given month.
 * monthKey is "YYYY-MM" as produced by getCurrentMonthKey() (UTC month), so
 * the month window is [monthKey-01, monthKey-01 + 1 month) in UTC.
 */
export async function getReviewRequestStats(accountId, monthKey) {
  const totalRes = await getPool().query(
    "SELECT COUNT(*)::int AS n FROM pro_contacts WHERE account_id = $1 AND review_requested_at IS NOT NULL",
    [accountId]
  );
  const monthRes = await getPool().query(
    `SELECT COUNT(*)::int AS n FROM pro_contacts
      WHERE account_id = $1 AND review_requested_at IS NOT NULL
        AND review_requested_at >= ($2 || '-01')::timestamptz
        AND review_requested_at < (($2 || '-01')::date + INTERVAL '1 month')::timestamptz`,
    [accountId, monthKey]
  );
  return {
    total: Number(totalRes.rows[0]?.n || 0),
    thisMonth: Number(monthRes.rows[0]?.n || 0)
  };
}

// --- Sample-replies funnel leads ---

export async function getSampleLeadByPlace(placeId) {
  const res = await getPool().query(
    "SELECT * FROM sample_leads WHERE place_id = $1",
    [placeId]
  );
  return res.rows[0] || null;
}

/**
 * Store (or refresh) the generated snapshot for a place. First-touch
 * attribution is kept: existing attribution columns are not overwritten.
 */
export async function upsertSampleSnapshot({ placeId, businessName, businessAddress, snapshot, attribution }) {
  const a = attribution || {};
  const res = await getPool().query(
    `INSERT INTO sample_leads
       (place_id, business_name, business_address, reviews_snapshot, snapshot_at,
        ga_client_id, gclid, utm_source, utm_medium, utm_campaign, landing_page)
     VALUES ($1, $2, $3, $4, NOW(), $5, $6, $7, $8, $9, $10)
     ON CONFLICT (place_id) DO UPDATE SET
       business_name = EXCLUDED.business_name,
       business_address = EXCLUDED.business_address,
       reviews_snapshot = EXCLUDED.reviews_snapshot,
       snapshot_at = NOW(),
       updated_at = NOW()
     RETURNING *`,
    [
      placeId,
      businessName || null,
      businessAddress || null,
      JSON.stringify(snapshot),
      a.gaClientId || null,
      a.gclid || null,
      a.utmSource || null,
      a.utmMedium || null,
      a.utmCampaign || null,
      a.landingPage || null
    ]
  );
  return res.rows[0] || null;
}

export async function captureSampleLeadEmail(placeId, email) {
  const res = await getPool().query(
    `UPDATE sample_leads SET email = $2, updated_at = NOW()
     WHERE place_id = $1 RETURNING *`,
    [placeId, email]
  );
  return res.rows[0] || null;
}

export async function markSampleLeadUnlockEmailSent(placeId) {
  await getPool().query(
    "UPDATE sample_leads SET unlock_email_sent_at = NOW(), updated_at = NOW() WHERE place_id = $1",
    [placeId]
  );
}

/** Mark a previewed place converted when it connects via OAuth. */
export async function markSampleLeadConverted(placeId, accountId) {
  if (!placeId || !accountId) return;
  await getPool().query(
    `UPDATE sample_leads
     SET converted_account_id = $2, updated_at = NOW()
     WHERE place_id = $1 AND converted_account_id IS NULL`,
    [placeId, accountId]
  );
}
