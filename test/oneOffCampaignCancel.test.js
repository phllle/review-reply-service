import { test } from "node:test";
import assert from "node:assert/strict";

// No Postgres in the test env: db functions take an injectable query runner.
// The fake below implements the table semantics the SQL declares; separate
// assertions pin the SQL guards themselves so the fake can't drift from prod.
delete process.env.DATABASE_URL;

const { listScheduledProOneOffCampaigns, cancelProOneOffCampaign } = await import("../src/db.js");
const { renderProPage, proScript } = await import("../src/views/proPage.js");

function fakeDb(rows) {
  const calls = [];
  const runQuery = async (text, params) => {
    calls.push({ text, params });
    if (/UPDATE pro_one_off_campaigns SET status = 'cancelled'/.test(text)) {
      const [id, accountId] = params;
      const row = rows.find((r) => r.id === id && r.account_id === accountId && r.status === "scheduled");
      if (!row) return { rows: [] };
      row.status = "cancelled";
      return { rows: [{ ...row }] };
    }
    if (/FROM pro_one_off_campaigns/.test(text)) {
      const [accountId] = params;
      const out = rows
        .filter((r) => r.account_id === accountId && r.status === "scheduled")
        .sort((a, b) => a.send_date.localeCompare(b.send_date) || a.id - b.id)
        .map((r) => ({ ...r }));
      return { rows: out };
    }
    throw new Error("unexpected query: " + text);
  };
  return { runQuery, calls };
}

function row(overrides = {}) {
  return {
    id: 1,
    account_id: "acct1",
    send_date: "2026-12-20",
    subject: "Holiday gift cards",
    send_email: true,
    send_sms: true,
    status: "scheduled",
    created_at: "2026-12-19T16:00:00.000Z",
    ...overrides
  };
}

test("cancel SQL is atomic and scoped: id + account + still scheduled", async () => {
  const { runQuery, calls } = fakeDb([row()]);
  await cancelProOneOffCampaign(1, "acct1", runQuery);
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /SET status = 'cancelled'/);
  assert.match(calls[0].text, /WHERE id = \$1 AND account_id = \$2 AND status = 'scheduled'/);
  assert.deepEqual(calls[0].params, [1, "acct1"]);
});

test("cancel: scheduled campaign cancels and returns the row", async () => {
  const rows = [row()];
  const { runQuery } = fakeDb(rows);
  const cancelled = await cancelProOneOffCampaign(1, "acct1", runQuery);
  assert.equal(cancelled.id, 1);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.sendDate, "2026-12-20");
  assert.equal(cancelled.subject, "Holiday gift cards");
  assert.equal(cancelled.sendEmail, true);
  assert.equal(cancelled.sendSms, true);
  assert.equal(rows[0].status, "cancelled");
});

test("cancel: already-sent campaign is not cancellable", async () => {
  const rows = [row({ status: "sent" })];
  const { runQuery } = fakeDb(rows);
  assert.equal(await cancelProOneOffCampaign(1, "acct1", runQuery), null);
  assert.equal(rows[0].status, "sent");
});

test("cancel: already-cancelled campaign returns null", async () => {
  const { runQuery } = fakeDb([row({ status: "cancelled" })]);
  assert.equal(await cancelProOneOffCampaign(1, "acct1", runQuery), null);
});

test("cancel: another account's campaign cannot be cancelled", async () => {
  const rows = [row({ account_id: "acct2" })];
  const { runQuery } = fakeDb(rows);
  assert.equal(await cancelProOneOffCampaign(1, "acct1", runQuery), null);
  assert.equal(rows[0].status, "scheduled");
});

test("list: only scheduled campaigns for the account, soonest first", async () => {
  const rows = [
    row({ id: 3, send_date: "2026-12-25", subject: "Later" }),
    row({ id: 1, send_date: "2026-12-20", subject: "Sooner" }),
    row({ id: 2, send_date: "2026-12-19", status: "sent", subject: "Already sent" }),
    row({ id: 4, send_date: "2026-12-19", status: "cancelled", subject: "Cancelled" }),
    row({ id: 5, account_id: "acct2", send_date: "2026-12-19", subject: "Other account" })
  ];
  const { runQuery, calls } = fakeDb(rows);
  const campaigns = await listScheduledProOneOffCampaigns("acct1", runQuery);
  assert.deepEqual(campaigns.map((c) => c.id), [1, 3]);
  assert.deepEqual(campaigns.map((c) => c.subject), ["Sooner", "Later"]);
  assert.match(calls[0].text, /WHERE account_id = \$1 AND status = 'scheduled'/);
  assert.match(calls[0].text, /ORDER BY send_date ASC/);
  assert.deepEqual(calls[0].params, ["acct1"]);
});

test("list: empty when nothing scheduled", async () => {
  const { runQuery } = fakeDb([row({ status: "sent" })]);
  assert.deepEqual(await listScheduledProOneOffCampaigns("acct1", runQuery), []);
});

test("pro page: scheduled campaigns list with cancel wired up", () => {
  const html = renderProPage({ accountId: "acct1", birthday: null, escapeHtml: (s) => String(s) });
  assert.match(html, /Scheduled campaigns/);
  assert.match(html, /id="oneoff-scheduled-list"/);
  const script = proScript();
  assert.match(script, /\/pro\/one-off\/list\?accountId=/);
  assert.match(script, /\/cancel/);
  assert.match(script, /Cancel this campaign\? It will not be sent\./);
  assert.match(script, /No scheduled campaigns\./);
});
