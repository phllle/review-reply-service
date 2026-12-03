/**
 * Auth helpers for e2e specs. The app has no test backdoor and these
 * helpers do not create one: the session cookie is constructed with the
 * exact HMAC scheme src/sessionAuth.js issues (payload `accountId|exp`,
 * HMAC-SHA256 with REPLYR_SESSION_SECRET), using the test-only secret
 * the webServer is booted with in playwright.config.js. Admin requests
 * use the documented X-Admin-Secret header.
 */
import crypto from "node:crypto";
import { E2E_ADMIN_SECRET, E2E_SESSION_SECRET } from "../playwright.config.js";

export function sessionCookieValue(accountId) {
  const exp = Date.now() + 30 * 24 * 60 * 60 * 1000;
  const payload = `${accountId}|${exp}`;
  const sig = crypto.createHmac("sha256", E2E_SESSION_SECRET).update(payload).digest("base64url");
  return `${Buffer.from(payload, "utf8").toString("base64url")}.${sig}`;
}

/** Browser context signed in as the given business account. */
export async function businessContext(browser, accountId) {
  return browser.newContext({
    storageState: {
      cookies: [
        {
          name: "replyr_session",
          value: sessionCookieValue(accountId),
          domain: "127.0.0.1",
          path: "/",
          expires: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
          httpOnly: true,
          secure: false,
          sameSite: "Lax"
        }
      ],
      origins: []
    }
  });
}

/** Browser context carrying the admin secret header on every request. */
export async function adminContext(browser) {
  return browser.newContext({
    extraHTTPHeaders: { "x-admin-secret": E2E_ADMIN_SECRET }
  });
}
