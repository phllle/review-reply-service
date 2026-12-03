#!/usr/bin/env node
/**
 * Post-deploy smoke check: run AFTER a production deploy to catch
 * "merged green, deployed broken" (bad env, CSP surprises, a route
 * that 500s only in prod). Hits a handful of public/auth-boundary URLs
 * on the live site and verifies the status contract — the same
 * contract test/serverSmoke.test.js pins locally.
 *
 * Usage:
 *   node scripts/postdeploy-check.mjs [baseUrl]
 *   REPLYR_BASE_URL=https://replyr.pro npm run check:prod
 *
 * Exit code 0 when every check passes, 1 otherwise. No dependencies.
 */
const base = (
  process.argv[2] ||
  process.env.REPLYR_BASE_URL ||
  "https://replyr.pro"
).replace(/\/$/, "");

const checks = [
  {
    name: "GET / → 200 (homepage up)",
    path: "/",
    ok: (res) => res.status === 200
  },
  {
    name: "GET /review-card.js → 200 JavaScript (print wiring asset)",
    path: "/review-card.js",
    ok: (res) =>
      res.status === 200 && /javascript/.test(res.headers.get("content-type") || "")
  },
  {
    name: "GET /widget/postdeploy-probe.js → 200 (widget no-op script)",
    path: "/widget/postdeploy-probe.js",
    ok: (res) => res.status === 200
  },
  {
    name: "GET /widget/postdeploy-probe.json → 404 (unknown token)",
    path: "/widget/postdeploy-probe.json",
    ok: (res) => res.status === 404
  },
  {
    name: "GET /admin/coverage → 401 or 503 unauthenticated (never 200/404/500)",
    path: "/admin/coverage",
    ok: (res) => res.status === 401 || res.status === 503
  }
];

let failures = 0;
console.log(`Post-deploy check against ${base}`);
for (const check of checks) {
  try {
    const res = await fetch(`${base}${check.path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(15000)
    });
    await res.arrayBuffer(); // drain so sockets close cleanly
    const passed = check.ok(res);
    if (!passed) failures += 1;
    console.log(`${passed ? "✓" : "✗"} ${check.name}  [got ${res.status}]`);
  } catch (err) {
    failures += 1;
    console.log(`✗ ${check.name}  [request failed: ${err.message}]`);
  }
}

if (failures > 0) {
  console.error(`\n${failures} of ${checks.length} checks FAILED`);
  process.exit(1);
}
console.log(`\nAll ${checks.length} checks passed`);
