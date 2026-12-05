import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isMetaEventsConfigured,
  buildMetaEventPayload,
  sendMetaEvent,
  fireMetaTrialStart
} from "../src/metaEvents.js";
import { sha256Hex } from "../src/gaEvents.js";

const ENV = { META_PIXEL_ID: "123456789012345", META_CAPI_ACCESS_TOKEN: "token-xyz" };
const BUSINESS = { accountId: "98765" };

function captureFetch(calls, ok = true) {
  return async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { ok, status: ok ? 200 : 500 };
  };
}

test("isMetaEventsConfigured: needs a valid pixel ID and a token", () => {
  assert.equal(isMetaEventsConfigured(ENV), true);
  assert.equal(isMetaEventsConfigured({}), false);
  assert.equal(isMetaEventsConfigured({ META_PIXEL_ID: "123456789012345" }), false);
  assert.equal(isMetaEventsConfigured({ META_CAPI_ACCESS_TOKEN: "x" }), false);
  assert.equal(isMetaEventsConfigured({ META_PIXEL_ID: "not-a-number", META_CAPI_ACCESS_TOKEN: "x" }), false);
});

test("buildMetaEventPayload: StartTrial shape, event_id = accountId, value 19 USD", () => {
  const payload = buildMetaEventPayload({ business: BUSINESS, eventTime: 1796400000, env: {} });
  assert.equal(payload.data.length, 1);
  const evt = payload.data[0];
  assert.equal(evt.event_name, "StartTrial");
  assert.equal(evt.event_time, 1796400000);
  assert.equal(evt.event_id, "98765");
  assert.equal(evt.action_source, "website");
  assert.equal(evt.event_source_url, "https://replyr.pro/welcome");
  assert.deepEqual(evt.custom_data, { value: 19, currency: "USD" });
  assert.deepEqual(evt.user_data.external_id, [sha256Hex("98765")]);
});

test("buildMetaEventPayload: email is hashed (trimmed, lowercased), never raw", () => {
  const payload = buildMetaEventPayload({
    business: BUSINESS,
    userEmail: "  Owner@Example.com ",
    env: {}
  });
  assert.deepEqual(payload.data[0].user_data.em, [sha256Hex("owner@example.com")]);
  assert.ok(!JSON.stringify(payload).includes("Owner@Example.com"));
  assert.ok(!JSON.stringify(payload).includes("owner@example.com"));
});

test("buildMetaEventPayload: no email means no em key", () => {
  const payload = buildMetaEventPayload({ business: BUSINESS, env: {} });
  assert.ok(!("em" in payload.data[0].user_data));
});

test("buildMetaEventPayload: test_event_code only when the env var is set", () => {
  const withCode = buildMetaEventPayload({
    business: BUSINESS,
    env: { META_CAPI_TEST_EVENT_CODE: "TEST123" }
  });
  assert.equal(withCode.test_event_code, "TEST123");
  const without = buildMetaEventPayload({ business: BUSINESS, env: {} });
  assert.ok(!("test_event_code" in without));
});

test("sendMetaEvent: skips silently when CAPI env vars are unset", async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return { ok: true };
  };
  const noToken = await sendMetaEvent({
    business: BUSINESS,
    env: { META_PIXEL_ID: "123456789012345" },
    fetchImpl,
    logger: null
  });
  assert.deepEqual(noToken, { sent: false, reason: "not-configured" });
  const noPixel = await sendMetaEvent({
    business: BUSINESS,
    env: { META_CAPI_ACCESS_TOKEN: "token-xyz" },
    fetchImpl,
    logger: null
  });
  assert.deepEqual(noPixel, { sent: false, reason: "not-configured" });
  assert.equal(called, false);
});

test("sendMetaEvent: posts to the pixel's v21.0 events URL, token in the body only", async () => {
  const calls = [];
  const res = await sendMetaEvent({
    business: BUSINESS,
    userEmail: "owner@example.com",
    env: ENV,
    fetchImpl: captureFetch(calls),
    logger: null
  });
  assert.deepEqual(res, { sent: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://graph.facebook.net/v21.0/123456789012345/events");
  assert.ok(!calls[0].url.includes("token-xyz"));
  assert.equal(calls[0].body.access_token, "token-xyz");
  assert.equal(calls[0].body.data[0].event_name, "StartTrial");
  assert.equal(calls[0].body.data[0].event_id, "98765");
});

test("sendMetaEvent: test_event_code rides along when configured", async () => {
  const calls = [];
  await sendMetaEvent({
    business: BUSINESS,
    env: { ...ENV, META_CAPI_TEST_EVENT_CODE: "TEST123" },
    fetchImpl: captureFetch(calls),
    logger: null
  });
  assert.equal(calls[0].body.test_event_code, "TEST123");
});

test("sendMetaEvent: HTTP failure is swallowed, reported as not sent", async () => {
  const calls = [];
  const res = await sendMetaEvent({
    business: BUSINESS,
    env: ENV,
    fetchImpl: captureFetch(calls, false),
    logger: null
  });
  assert.deepEqual(res, { sent: false, reason: "http-500" });
});

test("sendMetaEvent: network failure is swallowed, reported as not sent", async () => {
  const res = await sendMetaEvent({
    business: BUSINESS,
    env: ENV,
    fetchImpl: async () => {
      throw new Error("boom");
    },
    logger: null
  });
  assert.deepEqual(res, { sent: false, reason: "error" });
});

test("fireMetaTrialStart: StartTrial with event_id = accountId, value 19 USD", async () => {
  const calls = [];
  const res = await fireMetaTrialStart(BUSINESS, {
    userEmail: "owner@example.com",
    env: ENV,
    fetchImpl: captureFetch(calls),
    logger: null
  });
  assert.deepEqual(res, { sent: true });
  const evt = calls[0].body.data[0];
  assert.equal(evt.event_name, "StartTrial");
  assert.equal(evt.event_id, "98765");
  assert.equal(evt.custom_data.value, 19);
  assert.equal(evt.custom_data.currency, "USD");
  assert.deepEqual(evt.user_data.em, [sha256Hex("owner@example.com")]);
});
