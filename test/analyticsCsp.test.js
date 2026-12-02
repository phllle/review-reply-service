import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  googleTagBootstrapJs,
  googleTagHeadHtml
} from "../src/analytics.js";

// CSP fix (PR follow-up to #110/#115): production helmet defaults
// (script-src 'self', no connect-src beyond 'self') blocked the Google
// tag and Meta pixel outright — their bootstrap code was inline and
// their hosts were not allowlisted. The fix externalizes the bootstraps
// to same-origin routes (/ga-bootstrap.js, /meta-pixel-bootstrap.js,
// /welcome-trial.js) and allowlists exactly the vendor hosts in
// script-src / connect-src / img-src. These tests pin both halves:
// the generated code + head tags (unit), and the real server's CSP
// header and pages (booted child process, JSON store mode).

const GA_ENV = { GA_MEASUREMENT_ID: "G-TEST1234" };
const PIXEL_ID = "1138614888771528";

// ---------------------------------------------------------------- unit: GA

test("googleTagBootstrapJs: nothing served when GA is not configured", () => {
  assert.equal(googleTagBootstrapJs({}), null);
  assert.equal(googleTagBootstrapJs({ GA_MEASUREMENT_ID: "" }), null);
  assert.equal(googleTagBootstrapJs({ GA_MEASUREMENT_ID: "bogus" }), null);
});

test("googleTagBootstrapJs: consent defaults (denied) precede the config call", () => {
  const js = googleTagBootstrapJs(GA_ENV);
  assert.ok(js.includes("window.dataLayer = window.dataLayer || [];"));
  assert.ok(js.includes("function gtag(){dataLayer.push(arguments);}"));
  assert.ok(js.includes("window.REPLYR_GA_ID = 'G-TEST1234'"));
  assert.ok(js.includes("gtag('config', 'G-TEST1234')"));
  const consentAt = js.indexOf("gtag('consent', 'default'");
  const configAt = js.indexOf("gtag('config'");
  assert.ok(consentAt !== -1, "Consent Mode v2 defaults present");
  assert.ok(consentAt < configAt, "defaults must be queued before config");
  assert.ok(js.includes("ad_storage: 'denied'"));
  assert.ok(js.includes("analytics_storage: 'denied'"));
});

test("googleTagHeadHtml: external tags only — no inline code (CSP)", () => {
  const html = googleTagHeadHtml(GA_ENV);
  assert.ok(html.includes('<script src="/ga-bootstrap.js"></script>'));
  assert.ok(
    html.includes(
      '<script async src="https://www.googletagmanager.com/gtag/js?id=G-TEST1234"></script>'
    )
  );
  assert.ok(html.includes('<script src="/analytics.js" defer></script>'));
  assert.ok(!html.includes("gtag('config'"));
  assert.ok(!html.includes("dataLayer"));
});

test("googleTagHeadHtml: nothing renders when GA is not configured", () => {
  assert.equal(googleTagHeadHtml({}), "");
  assert.equal(googleTagHeadHtml({ GA_MEASUREMENT_ID: "bogus" }), "");
});

// ------------------------------------------------------- real server boots

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function bootServer(extraEnv) {
  const port = await freePort();
  const env = { ...process.env, NODE_ENV: "development", PORT: String(port) };
  // Force the JSON file store and a clean analytics slate, whatever the
  // ambient environment of the test runner happens to carry.
  delete env.DATABASE_URL;
  delete env.GA_MEASUREMENT_ID;
  delete env.META_PIXEL_ID;
  Object.assign(env, extraEnv);
  const child = spawn(process.execPath, ["src/index.js"], {
    cwd: repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let errLog = "";
  child.stderr.on("data", (d) => { errLog += d; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early (${child.exitCode}): ${errLog.slice(-500)}`);
    }
    try {
      const res = await fetch(`${base}/`);
      if (res.ok) return { child, base };
    } catch { /* not up yet */ }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`server did not come up within 30s: ${errLog.slice(-500)}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((r) => child.once("exit", r)),
    new Promise((r) => setTimeout(r, 5000)).then(() => child.kill("SIGKILL"))
  ]);
}

function directive(csp, name) {
  const part = csp.split(";").map((s) => s.trim()).find((s) => s.startsWith(`${name} `) || s === name);
  return part || "";
}

function assertAnalyticsCsp(csp) {
  assert.ok(csp, "Content-Security-Policy header present");
  const scriptSrc = directive(csp, "script-src");
  assert.ok(scriptSrc.includes("'self'"), "script-src keeps 'self'");
  assert.ok(scriptSrc.includes("https://www.googletagmanager.com"), "script-src allows gtag.js");
  assert.ok(scriptSrc.includes("https://www.google-analytics.com"), "script-src allows GA-served tag");
  assert.ok(scriptSrc.includes("https://connect.facebook.net"), "script-src allows fbevents.js");
  assert.ok(!scriptSrc.includes("'unsafe-inline'"), "script-src must NOT gain 'unsafe-inline'");
  const connectSrc = directive(csp, "connect-src");
  assert.ok(connectSrc.includes("'self'"), "connect-src keeps 'self'");
  assert.ok(connectSrc.includes("https://www.google-analytics.com"), "connect-src allows GA collect");
  assert.ok(connectSrc.includes("https://*.google-analytics.com"), "connect-src allows regional GA hosts");
  assert.ok(connectSrc.includes("https://www.facebook.com"), "connect-src allows Meta event posts");
  const imgSrc = directive(csp, "img-src");
  assert.ok(imgSrc.includes("'self'") && imgSrc.includes("data:"), "img-src keeps helmet defaults");
  assert.ok(imgSrc.includes("https://www.facebook.com"), "img-src allows Meta beacon images");
  // Everything not analytics-related stays at helmet defaults.
  assert.ok(directive(csp, "default-src").includes("'self'"), "default-src unchanged");
  assert.ok(directive(csp, "object-src").includes("'none'"), "object-src unchanged");
  assert.ok(directive(csp, "frame-ancestors").includes("'self'"), "frame-ancestors unchanged");
}

test("server (IDs set): CSP allows the tag/pixel hosts; pages + bootstrap routes serve the code", { timeout: 90000 }, async () => {
  const { child, base } = await bootServer({
    GA_MEASUREMENT_ID: "G-TEST1234",
    META_PIXEL_ID: PIXEL_ID
  });
  try {
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assertAnalyticsCsp(home.headers.get("content-security-policy") || "");
    const html = await home.text();
    assert.ok(html.includes('<script src="/ga-bootstrap.js"></script>'), "GA bootstrap tag on homepage");
    assert.ok(html.includes("https://www.googletagmanager.com/gtag/js?id=G-TEST1234"), "gtag.js loader on homepage");
    assert.ok(html.includes('<script src="/meta-pixel-bootstrap.js"></script>'), "pixel bootstrap tag on homepage");
    assert.equal(html.split('<script src="/analytics.js"').length - 1, 1, "shared client script loads exactly once");
    assert.ok(!html.includes("fbq('init'"), "no inline pixel code left in the page");
    assert.ok(!html.includes("gtag('config'"), "no inline GA code left in the page");

    const ga = await fetch(`${base}/ga-bootstrap.js`);
    assert.equal(ga.status, 200);
    assert.match(ga.headers.get("content-type") || "", /javascript/);
    const gaJs = await ga.text();
    assert.ok(gaJs.includes("gtag('consent', 'default'"), "served GA bootstrap carries consent defaults");
    assert.ok(gaJs.includes("gtag('config', 'G-TEST1234')"), "served GA bootstrap carries the config");

    const px = await fetch(`${base}/meta-pixel-bootstrap.js`);
    assert.equal(px.status, 200);
    assert.match(px.headers.get("content-type") || "", /javascript/);
    const pxJs = await px.text();
    assert.ok(pxJs.includes(`fbq('init', '${PIXEL_ID}')`), "served pixel bootstrap carries the init");
    assert.ok(pxJs.indexOf("fbq('consent', 'revoke')") < pxJs.indexOf("fbq('init'"), "pixel still loads paused");

    const trial = await fetch(`${base}/welcome-trial.js?accountId=acct-test-1`);
    assert.equal(trial.status, 200);
    const trialJs = await trial.text();
    assert.ok(trialJs.includes('eventID: "acct-test-1"'), "welcome trial script carries the account ID");
    assert.ok(trialJs.includes('window.gtag("event", "trial_start"'), "welcome trial script fires the GA backup");
  } finally {
    await stopServer(child);
  }
});

test("server (IDs unset): no snippet output, bootstrap routes 404, CSP allowances still served", { timeout: 90000 }, async () => {
  const { child, base } = await bootServer({});
  try {
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    // The header relaxation is static (documented in src/index.js); the
    // gating that matters — nothing is emitted or served — is on the IDs.
    assertAnalyticsCsp(home.headers.get("content-security-policy") || "");
    const html = await home.text();
    assert.ok(!html.includes("ga-bootstrap"), "no GA bootstrap tag without GA_MEASUREMENT_ID");
    assert.ok(!html.includes("meta-pixel-bootstrap"), "no pixel bootstrap tag without META_PIXEL_ID");
    assert.ok(!html.includes("googletagmanager.com/gtag/js"), "no gtag.js loader without GA_MEASUREMENT_ID");
    assert.ok(!html.includes('<script src="/analytics.js"'), "no client analytics script when both IDs unset");
    assert.equal((await fetch(`${base}/ga-bootstrap.js`)).status, 404);
    assert.equal((await fetch(`${base}/meta-pixel-bootstrap.js`)).status, 404);
  } finally {
    await stopServer(child);
  }
});
