/**
 * Seed/restore helpers for the e2e suite. The JSON file store lives at
 * a hardcoded path (repo-root businesses.json — see src/businesses.js),
 * so seeding means writing that file before specs run and restoring
 * whatever was there before (usually nothing) at teardown. The server
 * re-reads the file on every request, so seed order vs. webServer boot
 * does not matter.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = path.join(os.tmpdir(), "replyr-e2e-seed-state.json");
const STORE_FILES = ["businesses.json", "tokens.json", "auto-state.json"];

export const QA_ACCOUNT_ID = "qa-acct-1";
export const QA_LOCATION_ID = "qa-loc-1";
export const QA_WIDGET_TOKEN = "qa-widget-token-123";

export function seedQaBusiness() {
  const snapshot = {};
  for (const name of STORE_FILES) {
    const p = path.join(repoRoot, name);
    snapshot[name] = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
  }
  fs.writeFileSync(STATE_PATH, JSON.stringify(snapshot), "utf8");

  const trialEndsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const store = {
    [`${QA_ACCOUNT_ID}::${QA_LOCATION_ID}`]: {
      accountId: QA_ACCOUNT_ID,
      locationId: QA_LOCATION_ID,
      name: "QA Nail Bar",
      placeId: "ChIJqaDummyPlaceId123",
      widgetToken: QA_WIDGET_TOKEN,
      notificationEmail: "qa@example.com",
      autoReplyEnabled: true,
      autoReplyMode: "instant",
      contact: "us at QA Nail Bar",
      trialEndsAt,
      freeRepliesUsed: 0,
      weeklyDigestEnabled: true
    }
  };
  fs.writeFileSync(path.join(repoRoot, "businesses.json"), JSON.stringify(store, null, 2), "utf8");
}

export function restoreStores() {
  if (!fs.existsSync(STATE_PATH)) return;
  const snapshot = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  for (const name of STORE_FILES) {
    const p = path.join(repoRoot, name);
    if (snapshot[name] == null) {
      if (fs.existsSync(p)) fs.rmSync(p);
    } else {
      fs.writeFileSync(p, snapshot[name], "utf8");
    }
  }
  fs.rmSync(STATE_PATH);
}
