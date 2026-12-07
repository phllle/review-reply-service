/**
 * Signup-funnel fixes: the /no-business wrong-account recovery, the
 * pre-OAuth explainer line, the prompt=select_account allowlist, and the
 * server-side connect_started funnel event.
 *
 * Unit parts mirror google.test.js (env first, dynamic import) and
 * gaEvents.test.js (captureFetch). The route/page parts mirror
 * serverSmoke.test.js: the real server booted as a child process in JSON
 * mode, on a DIFFERENT port (4327 vs the smoke test's 4319) so the two
 * files can run in parallel under `node --test`.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// No DATABASE_URL -> in-memory/JSON state path (same as google.test.js).
delete process.env.DATABASE_URL;
// Dummy OAuth credentials: getAuthUrl only needs them present to build
// the authorize URL; no network call is made.
process.env.GOOGLE_CLIENT_ID = "test-client-id";
process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
process.env.GOOGLE_REDIRECT_URI = "http://127.0.0.1:4327/auth/google/callback";

const { getAuthUrl } = await import("../src/google.js");
const { fireConnectStarted } = await import("../src/gaEvents.js");

const OAUTH_NOTE =
  "Google will ask permission for Replyr to post replies as your business. You can revoke it anytime.";

// ---------------------------------------------------------------------------
// getAuthUrl prompt allowlist
// ---------------------------------------------------------------------------

async function promptOf(options) {
  const url = await getAuthUrl(options);
  return new URL(url).searchParams.get("prompt");
}

test("getAuthUrl: default keeps the historical prompt=consent", async () => {
  assert.equal(await promptOf(), "consent");
  assert.equal(await promptOf({}), "consent");
  assert.equal(await promptOf({ returnTo: "/connected" }), "consent");
});

test("getAuthUrl: exact 'select_account' is honoured", async () => {
  assert.equal(await promptOf({ prompt: "select_account" }), "select_account");
});

test("getAuthUrl: anything else falls back to consent (allowlist, exact match)", async () => {
  assert.equal(await promptOf({ prompt: "consent" }), "consent");
  assert.equal(await promptOf({ prompt: "SELECT_ACCOUNT" }), "consent");
  assert.equal(await promptOf({ prompt: "select_account consent" }), "consent");
  assert.equal(await promptOf({ prompt: " select_account " }), "consent");
  assert.equal(await promptOf({ prompt: "" }), "consent");
  assert.equal(await promptOf({ prompt: null }), "consent");
});

// ---------------------------------------------------------------------------
// fireConnectStarted (GA4 connect_started)
// ---------------------------------------------------------------------------

const GA_ENV = { GA_MEASUREMENT_ID: "G-TEST1234", GA_API_SECRET: "secret-xyz" };
const ATTR = { gaClientId: "111.222", gclid: "gclid-1" };

function captureFetch(calls, ok = true) {
  return async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { ok, status: ok ? 204 : 500 };
  };
}

test("fireConnectStarted: sends a connect_started event stitched to the captured client ID", async () => {
  const calls = [];
  const res = await fireConnectStarted(ATTR, { env: GA_ENV, fetchImpl: captureFetch(calls), logger: null });
  assert.deepEqual(res, { sent: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.client_id, "111.222");
  assert.equal(calls[0].body.events.length, 1);
  assert.equal(calls[0].body.events[0].name, "connect_started");
  assert.equal(calls[0].body.events[0].params.gclid, "gclid-1");
});

test("fireConnectStarted: skips silently with no captured attribution", async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return { ok: true, status: 204 };
  };
  assert.deepEqual(await fireConnectStarted(null, { env: GA_ENV, fetchImpl, logger: null }), {
    sent: false,
    reason: "no-client-id"
  });
  assert.deepEqual(await fireConnectStarted({}, { env: GA_ENV, fetchImpl, logger: null }), {
    sent: false,
    reason: "no-client-id"
  });
  assert.equal(called, false);
});

test("fireConnectStarted: skips silently when GA is not configured", async () => {
  const res = await fireConnectStarted(ATTR, { env: {}, fetchImpl: captureFetch([]), logger: null });
  assert.deepEqual(res, { sent: false, reason: "not-configured" });
});

test("fireConnectStarted: never throws — network failure resolves as not-sent", async () => {
  const res = await fireConnectStarted(ATTR, {
    env: GA_ENV,
    fetchImpl: async () => {
      throw new Error("network down");
    },
    logger: null
  });
  assert.deepEqual(res, { sent: false, reason: "error" });
});

// ---------------------------------------------------------------------------
// Routes + pages (real server, child process — mirrors serverSmoke.test.js)
// ---------------------------------------------------------------------------

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 4327;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_SECRET = "test-secret-signup-funnel";
const STORE_FILES = ["businesses.json", "tokens.json", "auto-state.json"];

let child = null;
let childErr = "";
const snapshots = new Map();

function snapshotStores() {
  for (const name of STORE_FILES) {
    const p = path.join(repoRoot, name);
    snapshots.set(name, fs.existsSync(p) ? fs.readFileSync(p) : null);
  }
}

function restoreStores() {
  for (const name of STORE_FILES) {
    const p = path.join(repoRoot, name);
    const snap = snapshots.get(name);
    if (snap == null) {
      if (fs.existsSync(p)) fs.rmSync(p);
    } else {
      fs.writeFileSync(p, snap);
    }
  }
}

async function waitForReady(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early (code ${child.exitCode}). stderr tail:\n${childErr.slice(-800)}`);
    }
    try {
      const res = await fetch(`${BASE}/`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server did not become ready within ${timeoutMs}ms. stderr tail:\n${childErr.slice(-800)}`);
}

before(async () => {
  snapshotStores();
  child = spawn(process.execPath, ["src/index.js"], {
    cwd: repoRoot,
    env: {
      PATH: process.env.PATH,
      PORT: String(PORT),
      ADMIN_SECRET,
      NODE_ENV: "test",
      // Dummy Google OAuth config so /auth/google can build its redirect.
      // Deliberately no DATABASE_URL → JSON file-store mode, and no GA_*
      // vars → fireConnectStarted skips silently (the redirect must not
      // depend on analytics being configured).
      GOOGLE_CLIENT_ID: "test-client-id",
      GOOGLE_CLIENT_SECRET: "test-client-secret",
      GOOGLE_REDIRECT_URI: `http://127.0.0.1:${PORT}/auth/google/callback`
    },
    stdio: ["ignore", "ignore", "pipe"]
  });
  child.stderr.on("data", (d) => {
    childErr += d.toString();
  });
  await waitForReady();
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((r) => child.once("exit", r)),
      new Promise((r) => setTimeout(r, 3000)).then(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      })
    ]);
  }
  restoreStores();
});

test("no-business (no_account): wrong-account recovery comes first, with the chooser button", { timeout: 20000 }, async () => {
  const res = await fetch(`${BASE}/no-business`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes("Connected with the wrong Google account?"), "names the wrong-account cause");
  assert.ok(body.includes("Try a different Google account"), "recovery button copy");
  assert.ok(body.includes('href="/auth/google?prompt=select_account"'), "button restarts OAuth with the chooser");
  // The create-a-profile guidance is still there, just no longer the lead:
  assert.ok(body.includes("business.google.com"), "create/claim guidance kept");
  assert.ok(
    body.indexOf("wrong Google account") < body.indexOf("business.google.com"),
    "wrong-account explanation precedes the create-a-profile guidance"
  );
});

test("no-business (no_location): same recovery button and copy", { timeout: 20000 }, async () => {
  const res = await fetch(`${BASE}/no-business?reason=no_location`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes("business location"), "location framing kept");
  assert.ok(body.includes("Connected with the wrong Google account?"), "names the wrong-account cause");
  assert.ok(body.includes("Try a different Google account"), "recovery button copy");
  assert.ok(body.includes('href="/auth/google?prompt=select_account"'), "button restarts OAuth with the chooser");
});

test("homepage: pre-OAuth explainer sits under both Connect buttons", { timeout: 20000 }, async () => {
  const res = await fetch(`${BASE}/`);
  assert.equal(res.status, 200);
  const body = await res.text();
  const occurrences = body.split(OAUTH_NOTE).length - 1;
  assert.ok(occurrences >= 2, `explainer appears at least twice (hero + footer), got ${occurrences}`);
});

test("vertical page /for/salons: pre-OAuth explainer renders with the shared CTA", { timeout: 20000 }, async () => {
  const res = await fetch(`${BASE}/for/salons`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes(OAUTH_NOTE), "explainer present");
  assert.ok(body.includes('class="oauth-note"'), "rendered as the muted note line");
});

async function authRedirectPrompt(query) {
  const res = await fetch(`${BASE}/auth/google${query}`, { redirect: "manual" });
  assert.equal(res.status, 302);
  const loc = res.headers.get("location") || "";
  assert.ok(loc.startsWith("https://accounts.google.com/"), `redirects to Google, got: ${loc.slice(0, 80)}`);
  return new URL(loc).searchParams.get("prompt");
}

test("/auth/google: redirect is prompt=consent by default (and connect_started does not block it)", { timeout: 20000 }, async () => {
  assert.equal(await authRedirectPrompt(""), "consent");
});

test("/auth/google: prompt=select_account passes through exactly", { timeout: 20000 }, async () => {
  assert.equal(await authRedirectPrompt("?prompt=select_account"), "select_account");
});

test("/auth/google: non-allowlisted prompt values are dropped to consent", { timeout: 20000 }, async () => {
  assert.equal(await authRedirectPrompt("?prompt=select_account%20consent"), "consent");
  assert.equal(await authRedirectPrompt("?prompt=SELECT_ACCOUNT"), "consent");
});
