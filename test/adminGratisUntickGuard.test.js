import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldBlockAutoReplyEnable } from "../src/businesses.js";

const now = new Date("2026-12-30T16:00:00Z");
// RORO-like: trial ended Dec 4, auto-reply on, no subscription.
const expiredOn = {
  accountId: "roro",
  trialEndsAt: "2026-12-04T00:00:00Z",
  subscribedAt: null,
  autoReplyEnabled: true,
  gratisAccess: true
};
const expiredOff = { ...expiredOn, autoReplyEnabled: false, gratisAccess: false };

test("admin unticking Gratis with auto-reply already on is not blocked", () => {
  assert.equal(
    shouldBlockAutoReplyEnable({
      existing: expiredOn,
      autoReplyEnabled: true, // Admin sends current checkbox state
      nextGratis: false, // the untick itself
      nextIsPro: false,
      now
    }),
    false
  );
});

test("enabling auto-reply false->true on expired non-gratis still blocked (TRIAL_ENDED)", () => {
  assert.equal(
    shouldBlockAutoReplyEnable({
      existing: expiredOff,
      autoReplyEnabled: true,
      nextGratis: false,
      nextIsPro: false,
      now
    }),
    true
  );
});

test("keeping auto-reply on while editing other fields (contact) is not blocked", () => {
  assert.equal(
    shouldBlockAutoReplyEnable({
      existing: { ...expiredOn, gratisAccess: false },
      autoReplyEnabled: true,
      nextGratis: false,
      nextIsPro: false,
      now
    }),
    false
  );
});

test("enabling with Gratis granted in same save is not blocked", () => {
  assert.equal(
    shouldBlockAutoReplyEnable({
      existing: expiredOff,
      autoReplyEnabled: true,
      nextGratis: true,
      nextIsPro: false,
      now
    }),
    false
  );
});

test("enabling while trial active / subscribed / Pro is not blocked", () => {
  for (const existing of [
    { ...expiredOff, trialEndsAt: "2027-01-15T00:00:00Z" },
    { ...expiredOff, subscribedAt: "2026-12-01T00:00:00Z" }
  ]) {
    assert.equal(
      shouldBlockAutoReplyEnable({ existing, autoReplyEnabled: true, nextGratis: false, nextIsPro: false, now }),
      false
    );
  }
  assert.equal(
    shouldBlockAutoReplyEnable({ existing: expiredOff, autoReplyEnabled: true, nextGratis: false, nextIsPro: true, now }),
    false
  );
});

test("turning auto-reply off or omitting it is never blocked", () => {
  for (const autoReplyEnabled of [false, undefined]) {
    assert.equal(
      shouldBlockAutoReplyEnable({ existing: expiredOff, autoReplyEnabled, nextGratis: false, nextIsPro: false, now }),
      false
    );
  }
});
