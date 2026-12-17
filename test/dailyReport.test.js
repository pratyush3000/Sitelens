import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createNotifier, isReportDue, utcDateKey, alertEmail } from "../monitoring/notifier.js";
import { createFakeModel } from "./helpers/fakeModel.js";
import { intInRange } from "../utils/env.js";

const quiet = { log() {}, warn() {}, error() {} };

// Shared "collection" with MongoDB upsert semantics: { userId, date } is unique, $setOnInsert only on insert
function createDailyReportStore() {
  const rows = [];
  const key = f => `${f.userId}|${f.date}`;
  return {
    rows,
    async updateOne(filter, update, options = {}) {
      const existing = rows.find(r => key(r) === key(filter));
      if (existing) {
        Object.assign(existing, update.$set || {});
        return { matchedCount: 1, upsertedCount: 0 };
      }
      if (!options.upsert) return { matchedCount: 0, upsertedCount: 0 };
      rows.push({ ...filter, ...(update.$setOnInsert || {}), ...(update.$set || {}) });
      return { matchedCount: 0, upsertedCount: 1 };
    }
  };
}

const USERS = [
  { _id: "u1", email: "alice@example.test" },
  { _id: "u2", email: "bob@example.test" },
  { _id: "u3" } // no email
];
const SITES = [
  { _id: "s1", userId: "u1", website: "https://alice-shop.test/" },
  { _id: "s2", userId: "u2", website: "https://bob-blog.test/" },
  { _id: "s3", userId: "u2", website: "https://bob-api.test/" },
  { _id: "s4", userId: "u3", website: "https://carol.test/" }
];
const DUE = new Date(Date.UTC(2026, 11, 6, 21, 30));

function setup({ dailyReport = createDailyReportStore(), sendMail, createTransport } = {}) {
  const sent = [];
  const at = m => new Date(DUE.getTime() - m * 60_000);
  const logs = [
    { website: "https://alice-shop.test/", userId: "u1", messagetype: "up", success: true, statusCode: 200, responseTime: 100, timestamp: at(30) },
    { website: "https://bob-blog.test/", userId: "u2", messagetype: "up", success: true, statusCode: 200, responseTime: 300, timestamp: at(30) },
    { website: "https://bob-api.test/", userId: "u2", messagetype: "down", success: false, statusCode: 500, responseTime: 50, timestamp: at(20) },
    // the same URL owned by another user must not leak into alice's report
    { website: "https://alice-shop.test/", userId: "u2", messagetype: "down", success: false, statusCode: 503, timestamp: at(10) }
  ];
  const notifier = createNotifier({
    emailConfig: { user: "monitor@example.test", pass: "x", service: "gmail" },
    User: createFakeModel(USERS),
    Site: createFakeModel(SITES),
    Log: createFakeModel(logs),
    DailyReport: dailyReport,
    createTransport: createTransport || (() => ({ sendMail: sendMail || (async m => { sent.push(m); return { messageId: "1" }; }) })),
    makePdf: async () => Buffer.from("pdf"),
    makeChart: async () => null,
    reportHour: 21,
    reportMinute: 13,
    log: quiet
  });
  return { notifier, sent, dailyReport };
}

describe("daily report schedule", () => {
  test("is due only after the configured UTC time", () => {
    assert.equal(isReportDue(new Date(Date.UTC(2026, 0, 1, 21, 12)), 21, 13), false);
    assert.equal(isReportDue(new Date(Date.UTC(2026, 0, 1, 21, 13)), 21, 13), true);
    assert.equal(isReportDue(new Date(Date.UTC(2026, 0, 1, 23, 59)), 21, 13), true);
    assert.equal(utcDateKey(new Date(Date.UTC(2026, 0, 1, 23, 59))), "2026-01-01");
  });

  test("in IST: the default 21:13 UTC is 02:43 IST the next morning; 9:00 PM IST is 15:30 UTC", () => {
    const ist = (y, mo, d, h, mi) => new Date(Date.UTC(y, mo, d, h, mi) - 330 * 60_000); // IST wall time -> instant
    assert.equal(isReportDue(ist(2026, 11, 7, 2, 42), 21, 13), false, "02:42 IST");
    assert.equal(isReportDue(ist(2026, 11, 7, 2, 43), 21, 13), true, "02:43 IST");
    assert.equal(utcDateKey(ist(2026, 11, 7, 2, 43)), "2026-12-06", "counted as the UTC day 6 Dec");
    assert.equal(isReportDue(ist(2026, 11, 6, 20, 59), 15, 30), false, "8:59 PM IST");
    assert.equal(isReportDue(ist(2026, 11, 6, 21, 0), 15, 30), true, "9:00 PM IST");
  });

  test("REPORT_HOUR / REPORT_MINUTE parsing accepts 0 and rejects out-of-range values", () => {
    assert.equal(intInRange("0", 0, 23, 21), 0);
    assert.equal(intInRange(" 15 ", 0, 23, 21), 15);
    assert.equal(intInRange(undefined, 0, 59, 13), 13);
    assert.equal(intInRange("", 0, 59, 13), 13);
    assert.equal(intInRange("24", 0, 23, 21), 21);
    assert.equal(intInRange("9.5", 0, 23, 21), 21);
    assert.equal(intInRange("abc", 0, 59, 13), 13);
  });

  test("nothing is sent before the report time", async () => {
    const { notifier, sent } = setup();
    const r = await notifier.runDailyReports(new Date(Date.UTC(2026, 11, 6, 20, 0)));
    assert.equal(r.due, false);
    assert.equal(sent.length, 0);
  });
});

describe("per-user daily reports", () => {
  test("each user receives only their own sites", async () => {
    const { notifier, sent } = setup();
    const r = await notifier.runDailyReports(DUE);
    assert.equal(r.sent, 2);
    assert.equal(r.skipped, 1, "user without email is skipped");

    const alice = sent.find(m => m.to === "alice@example.test");
    const bob = sent.find(m => m.to === "bob@example.test");
    assert.ok(alice && bob);
    assert.match(alice.html, /alice-shop\.test/);
    assert.doesNotMatch(alice.html, /bob-/);
    assert.match(alice.html, /Uptime: 100\.00%/, "u2's down log for the same URL is not counted for u1");
    assert.match(bob.html, /bob-blog\.test/);
    assert.match(bob.html, /bob-api\.test/);
    assert.doesNotMatch(bob.html, /alice-shop/);
    assert.ok(sent.every(m => m.to !== undefined && !/carol/.test(m.html)));
  });

  test("uses the dashboard's definitions: monitored period, successful-only response time, no data", async () => {
    const { notifier, sent } = setup();
    await notifier.runDailyReports(DUE);
    const bob = sent.find(m => m.to === "bob@example.test");
    // bob-api: one HTTP 500 check 20 minutes ago -> 0% over the 20 minutes it was monitored, no successful checks
    const api = bob.html.split("bob-api.test/")[1];
    assert.match(api, /Monitored for 20 min of the last 24 hours/);
    assert.match(api, /Uptime: 0\.00% of the observed time/);
    // a single check 20 minutes ago vouches for 60 s; the remaining 19 minutes had no checks
    assert.match(api, /Up 0 s \/ Down 1 min \/ Unknown \(no checks\) 19 min/);
    assert.match(api, /No checks for 19 min \(monitoring gap, state unknown\)/);
    assert.match(api, /Avg Response: — \(no successful checks\)/);
    assert.match(bob.html.split("bob-api.test/")[0], /Avg Response: 300 ms/);
  });

  test("does not send twice on the next run or after a restart (new notifier, same collection)", async () => {
    const shared = createDailyReportStore();
    const first = setup({ dailyReport: shared });
    await first.notifier.runDailyReports(DUE);
    assert.equal(first.sent.length, 2);

    await first.notifier.runDailyReports(new Date(DUE.getTime() + 60_000));
    assert.equal(first.sent.length, 2, "same process, next minute");

    const restarted = setup({ dailyReport: shared });
    const r = await restarted.notifier.runDailyReports(new Date(DUE.getTime() + 120_000));
    assert.equal(restarted.sent.length, 0, "restarted process sends nothing");
    assert.equal(r.already, 3);
    assert.deepEqual(shared.rows.map(x => x.status).sort(), ["sent", "sent", "skipped"]);
  });

  test("two processes running at the same moment still send one report per user", async () => {
    const shared = createDailyReportStore();
    const a = setup({ dailyReport: shared });
    const b = setup({ dailyReport: shared });
    await Promise.all([a.notifier.runDailyReports(DUE), b.notifier.runDailyReports(DUE)]);
    assert.equal(a.sent.length + b.sent.length, 2);
  });

  test("the next UTC day gets a new report", async () => {
    const shared = createDailyReportStore();
    const { notifier, sent } = setup({ dailyReport: shared });
    await notifier.runDailyReports(DUE);
    await notifier.runDailyReports(new Date(DUE.getTime() + 24 * 3600_000));
    assert.equal(sent.length, 4);
  });

  test("a failed send is recorded and not retried (at most once)", async () => {
    const shared = createDailyReportStore();
    const { notifier } = setup({ dailyReport: shared, sendMail: async () => { throw new Error("smtp down"); } });
    const r = await notifier.runDailyReports(DUE);
    assert.equal(r.failed, 2);
    assert.ok(shared.rows.filter(x => x.status === "failed").length === 2);
    const again = setup({ dailyReport: shared });
    await again.notifier.runDailyReports(new Date(DUE.getTime() + 60_000));
    assert.equal(again.sent.length, 0);
  });
});

describe("alert emails", () => {
  const row = (type, extra = {}) => ({
    type, userId: "u1", website: "https://x.test/<script>", episodeStart: new Date("2026-12-12T12:40:42Z"),
    detectedAt: new Date("2026-12-12T12:41:02Z"), error: "<b>boom</b>", responseTime: 5, ...extra
  });

  test("go to the site owner with escaped HTML", async () => {
    const { notifier, sent } = setup();
    await notifier.sendAlert(row("down"));
    assert.equal(sent[0].to, "alice@example.test");
    assert.doesNotMatch(sent[0].html, /<script>|<b>/);
    assert.match(sent[0].subject, /Down Alert/);
    assert.match(sent[0].html, /First failed check: 2026-12-12T12:40:42/);
  });

  test("an owner without an email gets nothing, and it is a permanent failure (no retries)", async () => {
    const { notifier, sent } = setup();
    await assert.rejects(notifier.sendAlert(row("down", { userId: "u3" })), err => err.permanent === true);
    assert.equal(sent.length, 0);
  });

  test("a mail server failure is reported to the caller (the outbox retries it)", async () => {
    const { notifier } = setup({ createTransport: () => ({ sendMail: async () => { throw new Error("connect ETIMEDOUT for bob@example.test"); } }) });
    await assert.rejects(notifier.sendAlert(row("down")), /ETIMEDOUT/);
  });

  test("the mail transport gets short time limits instead of the 2-minute defaults", async () => {
    let options;
    const { notifier } = setup({ createTransport: o => { options = o; return { sendMail: async () => {} }; } });
    await notifier.sendAlert(row("down"));
    assert.equal(options.connectionTimeout, 15000);
    assert.equal(options.greetingTimeout, 15000);
    assert.equal(options.socketTimeout, 15000);
  });

  test("RECOVERED after a delivered DOWN is a normal recovery email", () => {
    const e = alertEmail(row("recovered", { detectedAt: new Date("2026-12-12T13:40:42Z") }), { downOutcome: "sent" });
    assert.match(e.subject, /^✅ Website Recovered/);
    assert.match(e.body, /Down since: 2026-12-12T12:40:42.000Z \(1 h\)/);
  });

  for (const [outcome, why] of [["failed", /could not be delivered\./], ["expired", /could not be delivered in time/], ["missing", /no record of sending it/]]) {
    test(`RECOVERED whose DOWN alert was ${outcome} becomes an outage summary`, () => {
      const e = alertEmail(row("recovered", { detectedAt: new Date("2026-12-12T13:40:42Z") }), { downOutcome: outcome });
      assert.match(e.subject, /^⚠️ Outage summary \(now recovered\)/);
      assert.match(e.body, /Outage started: 2026-12-12T12:40:42.000Z/);
      assert.match(e.body, /Duration: 1 h/);
      assert.match(e.body, /You did not receive a DOWN alert for this outage because/);
      assert.match(e.body, why);
    });
  }
});
