import { test } from "node:test";
import assert from "node:assert/strict";
import { adaptPlacesReview, isPlacesConfigured } from "../src/places.js";
import { isValidEmail, splitTeaser, buildUnlockEmail, TEASER_COUNT } from "../src/sampleReplies.js";

test("adaptPlacesReview bridges Places shape to GBP shape", () => {
  const r = adaptPlacesReview({
    rating: 1,
    text: { text: "  Waited an hour.  " },
    authorAttribution: { displayName: "Jamie Lee" }
  });
  assert.equal(r.starRating, "ONE");
  assert.equal(r.rating, 1);
  assert.equal(r.comment, "Waited an hour.");
  assert.equal(r.reviewer.displayName, "Jamie Lee");
});

test("adaptPlacesReview clamps ratings and handles missing fields", () => {
  assert.equal(adaptPlacesReview({ rating: 9 }).starRating, "FIVE");
  assert.equal(adaptPlacesReview({}).starRating, "FIVE");
  assert.equal(adaptPlacesReview(null).comment, "");
  assert.equal(adaptPlacesReview({ rating: 3, originalText: { text: "ok" } }).comment, "ok");
});

test("isPlacesConfigured reflects the env key", () => {
  assert.equal(isPlacesConfigured({}), false);
  assert.equal(isPlacesConfigured({ GOOGLE_PLACES_API_KEY: "  " }), false);
  assert.equal(isPlacesConfigured({ GOOGLE_PLACES_API_KEY: "k" }), true);
});

test("splitTeaser shows 2 free and locks the rest", () => {
  const pairs = [1, 2, 3, 4, 5].map((n) => ({ n }));
  const { teaser, lockedCount } = splitTeaser(pairs);
  assert.equal(teaser.length, TEASER_COUNT);
  assert.equal(lockedCount, 3);
  assert.deepEqual(splitTeaser([{ n: 1 }]), { teaser: [{ n: 1 }], lockedCount: 0 });
  assert.deepEqual(splitTeaser(null), { teaser: [], lockedCount: 0 });
});

test("isValidEmail accepts plausible addresses only", () => {
  assert.equal(isValidEmail("owner@salon.com"), true);
  assert.equal(isValidEmail("not-an-email"), false);
  assert.equal(isValidEmail("a@b"), false);
  assert.equal(isValidEmail("a b@c.com"), false);
  assert.equal(isValidEmail(""), false);
});

test("buildUnlockEmail contains every pair, trial line, and Replyr sign-off", () => {
  const { subject, text } = buildUnlockEmail({
    businessName: "Castle Nail Bar",
    pairs: [
      { reviewer: "Emma", rating: 5, review: "Great nails", reply: "Thank you, Emma!" },
      { reviewer: "Jo", rating: 2, review: "Long wait", reply: "Sorry, Jo — reach out via our listing." }
    ]
  });
  assert.match(subject, /Castle Nail Bar/);
  assert.match(text, /Great nails/);
  assert.match(text, /Long wait/);
  assert.match(text, /Castle Nail Bar \(Owner\)/);
  assert.match(text, /30-day trial/);
  assert.match(text, /— Replyr$/);
  assert.ok(!/Phillip/.test(text));
});
