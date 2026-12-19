import { test } from "node:test";
import assert from "node:assert/strict";
import { computeCampaignQuote, reachableSmsRecipients } from "../src/campaignQuote.js";

function contacts(n, firstName = "Maria") {
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    firstName,
    phone: `+1555000${String(i).padStart(4, "0")}`,
    email: null
  }));
}

test("reachableSmsRecipients: only valid phones count", () => {
  const list = [
    { firstName: "A", phone: "(555) 123-4567" },
    { firstName: "B", phone: "123" },
    { firstName: "C", phone: null },
    { firstName: "D", phone: "" },
    { firstName: "E", phone: "+44 20 7946 0958" } // non-US: normalizePhone rejects
  ];
  assert.equal(reachableSmsRecipients(list).length, 1);
});

test("quote: short message, credits inside included pool", () => {
  const q = computeCampaignQuote({
    messageText: "Hi {{first_name}}, {{offer}} this week!",
    offerText: "20% off",
    contacts: contacts(100),
    usedCredits: 0,
    billable: true
  });
  assert.equal(q.recipientCount, 100);
  assert.equal(q.segmentsPerMessage, 1);
  assert.equal(q.totalCredits, 100);
  assert.equal(q.includedRemaining, 500);
  assert.equal(q.overageCredits, 0);
  assert.equal(q.overageCents, 0);
});

test("quote: Castle-scale send prices overage at 3c/credit", () => {
  // 160-char message + STOP footer = 2 GSM segments per recipient.
  const q = computeCampaignQuote({
    messageText: "x".repeat(160),
    contacts: contacts(1932),
    usedCredits: 39,
    billable: true
  });
  assert.equal(q.segmentsPerMessage, 2);
  assert.equal(q.totalCredits, 3864);
  assert.equal(q.includedRemaining, 461);
  assert.equal(q.overageCredits, 3403);
  assert.equal(q.overageCents, 3403 * 3);
  assert.equal(q.overageDollars, 102.09);
  assert.equal(q.willSkipBeyondIncluded, false);
});

test("quote: longest first name drives segment count (upper bound)", () => {
  const list = contacts(10, "Al");
  list.push({ id: 99, firstName: "Alexandria".repeat(8), phone: "+15559999999", email: null });
  const q = computeCampaignQuote({
    messageText: "Hi {{first_name}}, " + "y".repeat(120),
    contacts: list,
    usedCredits: 0,
    billable: true
  });
  // Rendered with the 80-char name the body truncates at 160 + footer = 2 segments.
  assert.equal(q.segmentsPerMessage, 2);
  assert.equal(q.recipientCount, 11);
});

test("quote: emoji copy quotes UCS-2 segments", () => {
  const q = computeCampaignQuote({
    messageText: "🎄 " + "z".repeat(150),
    contacts: contacts(10),
    usedCredits: 0,
    billable: true
  });
  assert.equal(q.encoding, "ucs2");
  assert.equal(q.segmentsPerMessage, 3);
});

test("quote: smart quotes normalize to GSM before counting", () => {
  const q = computeCampaignQuote({
    messageText: "It’s our “biggest” sale — don’t miss it… " + "w".repeat(110),
    contacts: contacts(10),
    usedCredits: 0,
    billable: true
  });
  assert.equal(q.encoding, "gsm7");
});

test("quote: non-billable account flags skip-beyond-included", () => {
  const q = computeCampaignQuote({
    messageText: "x".repeat(160),
    contacts: contacts(400),
    usedCredits: 450,
    billable: false
  });
  assert.equal(q.totalCredits, 800);
  assert.equal(q.overageCredits, 750);
  assert.equal(q.willSkipBeyondIncluded, true);
});

test("quote: used credits beyond included leave zero remaining", () => {
  const q = computeCampaignQuote({
    messageText: "Hi!",
    contacts: contacts(10),
    usedCredits: 1971,
    billable: true
  });
  assert.equal(q.includedRemaining, 0);
  assert.equal(q.overageCredits, 10);
});

test("quote: Scale tier (Castle-like) — 1,971 used of 10,000, no overage", () => {
  // Castle Nail Bar on Scale: December usage 1,971 credits, then a
  // 1,932-recipient 2-segment campaign. All inside the 10,000 included.
  const q = computeCampaignQuote({
    messageText: "x".repeat(160),
    contacts: contacts(1932),
    usedCredits: 1971,
    includedCredits: 10000,
    billable: true
  });
  assert.equal(q.includedCredits, 10000);
  assert.equal(q.includedRemaining, 8029);
  assert.equal(q.totalCredits, 3864);
  assert.equal(q.overageCredits, 0);
  assert.equal(q.overageCents, 0);
  assert.equal(q.willSkipBeyondIncluded, false);
});

test("quote: Growth tier overage past 1,500 included credits", () => {
  const q = computeCampaignQuote({
    messageText: "x".repeat(160),
    contacts: contacts(400),
    usedCredits: 1400,
    includedCredits: 1500,
    billable: true
  });
  assert.equal(q.totalCredits, 800);
  assert.equal(q.includedRemaining, 100);
  assert.equal(q.overageCredits, 700);
  assert.equal(q.overageCents, 700 * 3);
});
