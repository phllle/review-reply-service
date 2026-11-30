import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// File-store mode for these tests (no Postgres in the test env).
delete process.env.DATABASE_URL;

import {
  categorizeSmsFailure,
  recordCampaignSmsSend,
  bucketSendFailures,
  getCampaignFailureBreakdown,
  FAILURE_CATEGORIES
} from "../src/campaignSendLog.js";
import { sendProCampaignSms } from "../src/campaignSms.js";

const silentLogger = { info() {}, warn() {}, error() {} };

async function tempSendsFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "campaign-sends-"));
  return path.join(dir, "sends.json");
}

test("categorizeSmsFailure: known bad-number Twilio codes are permanent", () => {
  for (const code of [21211, 21614, 21610]) {
    const r = categorizeSmsFailure({ code, message: "nope" }, "+12065551234");
    assert.equal(r.category, FAILURE_CATEGORIES.PERMANENT);
    assert.equal(r.errorCode, code);
    assert.equal(r.errorMessage, "nope");
  }
});

test("categorizeSmsFailure: other Twilio codes default to transient", () => {
  const r = categorizeSmsFailure({ code: 30007, message: "filtered" }, "+12065551234");
  assert.equal(r.category, FAILURE_CATEGORIES.TRANSIENT);
  assert.equal(r.errorCode, 30007);
});

test("categorizeSmsFailure: undialable stored number is local_validation (Twilio never contacted)", () => {
  const r = categorizeSmsFailure(new Error("Invalid or unsupported phone number"), "555-12");
  assert.equal(r.category, FAILURE_CATEGORIES.LOCAL_VALIDATION);
  assert.equal(r.errorCode, null);
});

test("categorizeSmsFailure: network-style error on a dialable number is transient", () => {
  const err = new Error("socket hang up");
  err.code = "ECONNRESET";
  const r = categorizeSmsFailure(err, "(206) 555-1234");
  assert.equal(r.category, FAILURE_CATEGORIES.TRANSIENT);
  assert.equal(r.errorCode, null);
});

test("recordCampaignSmsSend: writes success (with SID) and failure rows to the JSON store", async () => {
  process.env.CAMPAIGN_SENDS_FILE = await tempSendsFile();
  try {
    const ok = await recordCampaignSmsSend(
      {
        accountId: "acct1",
        campaignKind: "event",
        campaignId: "black_friday:2026",
        contactId: 7,
        phone: "+12065551234",
        status: "sent",
        twilioSid: "SM123"
      },
      silentLogger
    );
    assert.equal(ok, true);
    const ok2 = await recordCampaignSmsSend(
      {
        accountId: "acct1",
        campaignKind: "event",
        campaignId: "black_friday:2026",
        contactId: 8,
        phone: "+12065559999",
        status: "failed",
        errorCode: 21610,
        errorMessage: "Recipient opted out",
        failureCategory: "permanent"
      },
      silentLogger
    );
    assert.equal(ok2, true);

    const rows = JSON.parse(await fs.readFile(process.env.CAMPAIGN_SENDS_FILE, "utf8"));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, "sent");
    assert.equal(rows[0].twilioSid, "SM123");
    assert.equal(rows[0].contactId, 7);
    assert.equal(rows[1].status, "failed");
    assert.equal(rows[1].errorCode, 21610);
    assert.equal(rows[1].failureCategory, "permanent");
    assert.ok(rows[1].createdAt);
  } finally {
    delete process.env.CAMPAIGN_SENDS_FILE;
  }
});

test("recordCampaignSmsSend: never throws when the store is unwritable", async () => {
  process.env.CAMPAIGN_SENDS_FILE = "/nonexistent-dir-xyz/sends.json";
  try {
    const ok = await recordCampaignSmsSend(
      { accountId: "a", campaignKind: "one_off", campaignId: "1", phone: "+12065551234", status: "sent", twilioSid: "SM1" },
      silentLogger
    );
    assert.equal(ok, false);
  } finally {
    delete process.env.CAMPAIGN_SENDS_FILE;
  }
});

test("sendProCampaignSms: a local skip is recorded when a log context is given", async () => {
  process.env.CAMPAIGN_SENDS_FILE = await tempSendsFile();
  try {
    // No DATABASE_URL → the send is skipped locally, but the attempt is logged.
    const sent = await sendProCampaignSms("acct9", "+12065551234", "hi", silentLogger, {
      campaignKind: "one_off",
      campaignId: "42",
      contactId: 3
    });
    assert.equal(sent, false);
    const rows = JSON.parse(await fs.readFile(process.env.CAMPAIGN_SENDS_FILE, "utf8"));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[0].failureCategory, FAILURE_CATEGORIES.FEATURE_DISABLED);
    assert.equal(rows[0].campaignId, "42");
  } finally {
    delete process.env.CAMPAIGN_SENDS_FILE;
  }
});

test("bucketSendFailures: groups by code first, then category; ignores sent rows", () => {
  const rows = [
    { status: "sent", twilioSid: "SM0" },
    { status: "failed", errorCode: 21211, failureCategory: "permanent" },
    { status: "failed", errorCode: 21614, failureCategory: "permanent" },
    { status: "failed", errorCode: 21610, failureCategory: "permanent" },
    { status: "failed", errorCode: null, failureCategory: "local_validation" },
    { status: "failed", errorCode: null, failureCategory: "quota" },
    { status: "failed", errorCode: 21910, failureCategory: "permanent" },
    { status: "failed", errorCode: 30007, failureCategory: "transient" },
    { status: "failed", errorCode: null, failureCategory: "transient" }
  ];
  const b = bucketSendFailures(rows);
  assert.equal(b.total, 8);
  assert.equal(b.invalidOrLandline, 2);
  assert.equal(b.optedOut, 1);
  assert.equal(b.malformed, 1);
  assert.equal(b.quota, 1);
  assert.equal(b.otherPermanent, 1);
  assert.equal(b.transient, 2);
});

test("getCampaignFailureBreakdown: reads back this run's failures only; null when none failed", async () => {
  process.env.CAMPAIGN_SENDS_FILE = await tempSendsFile();
  try {
    const since = new Date(Date.now() - 1000);
    await recordCampaignSmsSend(
      { accountId: "acct2", campaignKind: "event", campaignId: "easter:2027", phone: "+12065550000", status: "sent", twilioSid: "SM9" },
      silentLogger
    );
    // Different campaign — must not leak into the breakdown.
    await recordCampaignSmsSend(
      { accountId: "acct2", campaignKind: "one_off", campaignId: "5", phone: "+12065550001", status: "failed", errorCode: 21211, failureCategory: "permanent" },
      silentLogger
    );
    assert.equal(
      await getCampaignFailureBreakdown({ accountId: "acct2", campaignKind: "event", campaignId: "easter:2027", since }, silentLogger),
      null
    );

    await recordCampaignSmsSend(
      { accountId: "acct2", campaignKind: "event", campaignId: "easter:2027", phone: "+12065550002", status: "failed", errorCode: 21614, failureCategory: "permanent" },
      silentLogger
    );
    const b = await getCampaignFailureBreakdown(
      { accountId: "acct2", campaignKind: "event", campaignId: "easter:2027", since },
      silentLogger
    );
    assert.equal(b.total, 1);
    assert.equal(b.invalidOrLandline, 1);
  } finally {
    delete process.env.CAMPAIGN_SENDS_FILE;
  }
});
