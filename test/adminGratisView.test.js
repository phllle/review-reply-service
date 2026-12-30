import { test } from "node:test";
import assert from "node:assert/strict";
import { adminBusinessView } from "../src/businesses.js";
import { adminScript } from "../src/views/adminPage.js";

const envGratis = (accountId) => accountId === "env-acct";
const noEnv = () => false;

test("adminBusinessView: env-listed account with stored flag off stays unticked, gratisEnv separate", () => {
  const view = adminBusinessView(
    { accountId: "env-acct", locationId: "loc1", gratisAccess: false },
    envGratis
  );
  assert.equal(view.gratisAccess, false);
  assert.equal(view.gratisEnv, true);
});

test("adminBusinessView: stored flag on, not env-listed", () => {
  const view = adminBusinessView(
    { accountId: "plain-acct", locationId: "loc1", gratisAccess: true },
    envGratis
  );
  assert.equal(view.gratisAccess, true);
  assert.equal(view.gratisEnv, false);
});

test("adminBusinessView: neither stored nor env", () => {
  const view = adminBusinessView(
    { accountId: "plain-acct", locationId: "loc1", gratisAccess: false },
    noEnv
  );
  assert.equal(view.gratisAccess, false);
  assert.equal(view.gratisEnv, false);
});

test("adminBusinessView: missing stored flag coerces to false, other fields preserved", () => {
  const view = adminBusinessView(
    { accountId: "env-acct", locationId: "loc1", name: "RORO-like" },
    envGratis
  );
  assert.equal(view.gratisAccess, false);
  assert.equal(view.gratisEnv, true);
  assert.equal(view.name, "RORO-like");
});

test("admin page script: status is Complimentary for stored OR env gratis", () => {
  const script = adminScript(false);
  assert.match(script, /if \(b\.gratisAccess \|\| b\.gratisEnv\) return \{ status: "gratis"/);
});

test("admin page script: checkbox reflects stored flag and env label renders when gratisEnv", () => {
  const script = adminScript(false);
  assert.ok(script.includes('(b.gratisAccess ? "checked" : "")'));
  assert.ok(script.includes('data-field=\\"gratisAccess\\"'));
  assert.ok(script.includes('b.gratisEnv ? " <span class=\\"gratis-env\\"'));
  assert.ok(script.includes("REPLYR_GRATIS_ACCOUNT_IDS"));
});
