// Playwright e2e suite: boots the REAL app (JSON file-store mode, no
// DATABASE_URL) and drives it in headless Chromium. These tests exist
// because unit tests can assert a button's HTML exists while the button
// is dead in a browser (the CSP-blocked Print button, PR #113).
//
// Specs are named *.spec.js under e2e/ so `node --test` (npm test) does
// NOT pick them up — run them with `npm run test:e2e`.
import { defineConfig } from "@playwright/test";

export const E2E_PORT = 4321;
export const E2E_BASE = `http://127.0.0.1:${E2E_PORT}`;
export const E2E_ADMIN_SECRET = "e2e-admin-secret";
export const E2E_SESSION_SECRET = "e2e-session-secret";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.js",
  timeout: 30_000,
  retries: 0,
  reporter: "list",
  globalSetup: "./e2e/global-setup.js",
  globalTeardown: "./e2e/global-teardown.js",
  use: {
    baseURL: E2E_BASE,
    // Local-sandbox escape hatch: when the Playwright browser download is
    // unavailable, point this at any installed Chromium/Chrome binary.
    // Unset in CI, where `playwright install` provides the browser.
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } }
      : {})
  },
  webServer: {
    command: "node src/index.js",
    url: `${E2E_BASE}/`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      PORT: String(E2E_PORT),
      ADMIN_SECRET: E2E_ADMIN_SECRET,
      REPLYR_SESSION_SECRET: E2E_SESSION_SECRET,
      NODE_ENV: "test",
      DATABASE_URL: "" // force JSON file-store mode
    }
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }]
});
