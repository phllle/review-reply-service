import { test } from "node:test";
import assert from "node:assert/strict";
import { smsUsageCapParam } from "../src/db.js";

const INT4_MAX = 2147483647;

test("smsUsageCapParam: uncapped (billable) sentinel fits Postgres INTEGER", () => {
  const cap = smsUsageCapParam(Infinity);
  assert.ok(Number.isInteger(cap));
  assert.ok(cap <= INT4_MAX, `cap ${cap} overflows int4 sms_count`);
  assert.ok(cap > 10000, "sentinel must exceed every tier allowance");
});

test("smsUsageCapParam: finite caps pass through, junk floors at 0", () => {
  assert.equal(smsUsageCapParam(500), 500);
  assert.equal(smsUsageCapParam(10000), 10000);
  assert.equal(smsUsageCapParam(0), 0);
  assert.equal(smsUsageCapParam(undefined), 0);
  assert.equal(smsUsageCapParam("bogus"), 0);
});

import { SMS_USAGE_RESERVE_SQL } from "../src/db.js";

test("reserve SQL casts every parameter occurrence (42P08 guard)", () => {
  const bare = SMS_USAGE_RESERVE_SQL.match(/\$\d+(?!::)/g);
  assert.equal(bare, null, `uncast parameters: ${bare}`);
  assert.ok(!SMS_USAGE_RESERVE_SQL.includes("::bigint"));
});
