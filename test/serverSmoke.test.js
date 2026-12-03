/**
 * Server smoke test: boots the REAL server as a child process in JSON
 * mode (no DATABASE_URL) on a fixed test port and asserts the handful of
 * routes whose status codes the rest of the system (and the post-deploy
 * check) rely on. Unit tests never start the server, so a boot-breaking
 * change or a route/auth regression would otherwise only show in prod.
 *
 * Hermetic: curated child env (no inherited DATABASE_URL etc.), and any
 * store files the JSON store may touch (businesses.json et al.) are
 * snapshotted before boot and restored after.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 4319;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_SECRET = "smoke-secret";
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
      NODE_ENV: "test"
      // Deliberately no DATABASE_URL → JSON file-store mode.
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

test("smoke: homepage serves 200 HTML", { timeout: 20000 }, async () => {
  const res = await fetch(`${BASE}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/html/);
  const body = await res.text();
  assert.match(body, /<html/i);
});

test("smoke: widget script for an unknown token is a 200 JS no-op", { timeout: 20000 }, async () => {
  const res = await fetch(`${BASE}/widget/definitely-not-a-token.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /javascript/);
});

test("smoke: widget JSON for an unknown token is 404", { timeout: 20000 }, async () => {
  const res = await fetch(`${BASE}/widget/definitely-not-a-token.json`);
  assert.equal(res.status, 404);
});

test("smoke: /review-card requires sign-in (401) and its script serves", { timeout: 20000 }, async () => {
  const page = await fetch(`${BASE}/review-card`);
  assert.equal(page.status, 401);
  const js = await fetch(`${BASE}/review-card.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type") || "", /javascript/);
});

test("smoke: /admin/coverage is 401 without the secret, 200 with it", { timeout: 20000 }, async () => {
  const anon = await fetch(`${BASE}/admin/coverage`);
  assert.equal(anon.status, 401);
  const authed = await fetch(`${BASE}/admin/coverage`, {
    headers: { "x-admin-secret": ADMIN_SECRET }
  });
  assert.equal(authed.status, 200);
  assert.match(authed.headers.get("content-type") || "", /text\/html/);
});
