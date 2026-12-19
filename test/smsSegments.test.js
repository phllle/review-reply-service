import { test } from "node:test";
import assert from "node:assert/strict";
import { countSmsSegments, normalizeForSms } from "../src/smsSegments.js";

test("countSmsSegments: empty body is 0 segments", () => {
  assert.deepEqual(countSmsSegments(""), { segments: 0, encoding: "gsm7", units: 0 });
  assert.equal(countSmsSegments(null).segments, 0);
});

test("countSmsSegments: GSM-7 boundaries 160 / 161 / 306 / 307", () => {
  assert.equal(countSmsSegments("a".repeat(160)).segments, 1);
  assert.equal(countSmsSegments("a".repeat(161)).segments, 2);
  assert.equal(countSmsSegments("a".repeat(306)).segments, 2); // 2 × 153
  assert.equal(countSmsSegments("a".repeat(307)).segments, 3);
});

test("countSmsSegments: campaign body 160 chars + STOP footer = 2 segments", () => {
  const body = "a".repeat(160) + " Reply STOP to opt out.";
  const r = countSmsSegments(body);
  assert.equal(r.encoding, "gsm7");
  assert.equal(r.units, 183);
  assert.equal(r.segments, 2);
});

test("countSmsSegments: extension chars count double", () => {
  // 80 euro signs = 160 septets = 1 segment; 81 = 162 septets = 2.
  assert.equal(countSmsSegments("€".repeat(80)).segments, 1);
  assert.equal(countSmsSegments("€".repeat(81)).segments, 2);
  for (const ch of ["^", "{", "}", "\\", "[", "]", "~", "|"]) {
    assert.equal(countSmsSegments(ch).units, 2, ch);
    assert.equal(countSmsSegments(ch).encoding, "gsm7", ch);
  }
});

test("countSmsSegments: GSM accented chars stay GSM-7", () => {
  const r = countSmsSegments("Café — déjà vu".replace("—", "-"));
  assert.equal(r.encoding, "gsm7");
  assert.equal(r.segments, 1);
});

test("countSmsSegments: emoji forces UCS-2 (70 / 67 boundaries)", () => {
  assert.equal(countSmsSegments("🎄").encoding, "ucs2");
  assert.equal(countSmsSegments("a".repeat(69) + "é").encoding, "gsm7"); // é is GSM
  assert.equal(countSmsSegments("a".repeat(68) + "🎄").segments, 1); // 68 + 2 units = 70
  assert.equal(countSmsSegments("a".repeat(69) + "🎄").segments, 2); // 71 units
  assert.equal(countSmsSegments("a".repeat(132) + "🎄").segments, 2); // 134 = 2 × 67
  assert.equal(countSmsSegments("a".repeat(133) + "🎄").segments, 3); // 135 units
});

test("countSmsSegments: 183-char UCS-2 body = 3 segments (the Castle Christmas case)", () => {
  const body = "a".repeat(159) + "…" + " Reply STOP to opt out.";
  const r = countSmsSegments(body);
  assert.equal(r.encoding, "ucs2");
  assert.equal(r.segments, 3);
});

test("normalizeForSms: smart quotes, dashes, ellipsis, NBSP become GSM-safe", () => {
  assert.equal(normalizeForSms("It’s “great” — really…"), `It's "great" - really...`);
  assert.equal(normalizeForSms("a b"), "a b");
  assert.equal(normalizeForSms("en–dash"), "en-dash");
  const normalized = normalizeForSms("a".repeat(159) + "…" + " Reply STOP to opt out.");
  assert.equal(countSmsSegments(normalized).encoding, "gsm7");
});

test("normalizeForSms: leaves emoji and plain text alone", () => {
  assert.equal(normalizeForSms("Hi Maria! 🎄"), "Hi Maria! 🎄");
  assert.equal(normalizeForSms("plain text"), "plain text");
  assert.equal(normalizeForSms(""), "");
  assert.equal(normalizeForSms(null), "");
});
