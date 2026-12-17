// End-to-end (in memory): lease + scheduler + checker + heartbeat wired by createMonitoringRuntime.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createMonitoringRuntime } from "../monitoring/runtime.js";
import { createMonitoringService } from "../services/monitoringService.js";
import { createFakeModel } from "./helpers/fakeModel.js";
import { createFakeClock } from "./helpers/fakeClock.js";
import { createMemoryLeaseStore } from "./helpers/memoryLeaseStore.js";
import { createMemoryNotificationStore } from "../monitoring/notificationQueue.js";

const quiet = { log() {}, warn() {}, error() {} };
const CONFIG = {
  interval: 20000, concurrency: 20, checkTimeoutMs: 15000, siteRefreshMs: 15000, sslRefreshMs: 6 * 3600_000,
  downConfirmations: 2, shutdownTimeoutMs: 20000, leaseTtlMs: 30000, leaseRenewMs: 5000, leaseValidityMs: 20000,
  heartbeatMs: 10000, reportHour: 23, reportMinute: 59, slowThreshold: 2000
};

function world() {
  const clock = createFakeClock(0);
  const leaseStore = createMemoryLeaseStore({ now: clock.now });
  const models = {
    Log: createFakeModel(),
    Site: createFakeModel([
      { _id: "s1", website: "https://a.test/", userId: "u1" },
      { _id: "s2", website: "https://b.test/", userId: "u2" }
    ]),
    User: createFakeModel([{ _id: "u1", email: "u1@example.test" }, { _id: "u2", email: "u2@example.test" }]),
    DailyReport: { updateOne: async () => ({ upsertedCount: 0 }) },
    WorkerStatus: { doc: null, async updateOne(f, u) { this.doc = u.$set; } }
  };
  const sentMail = [];
  const db = { ready: true };
  const notificationStore = createMemoryNotificationStore(); // shared by all processes, like the MongoDB outbox
  const net = { status: {} }; // website -> HTTP status (default 200)
  const mail = { mode: "ok" }; // ok | hang | fail
  const make = name => createMonitoringRuntime({
    mode: name,
    config: CONFIG,
    emailConfig: { user: "m@example.test", pass: "x", service: "gmail" },
    models,
    leaseStore,
    isDbReady: () => db.ready,
    notificationStore,
    http: async ({ url }) => ({ status: net.status[url] ?? 200, data: { destroy() {} } }),
    resolveDns: async () => 3,
    sslLookup: async () => 60,
    createTransport: () => ({
      sendMail: async m => {
        if (mail.mode === "hang") return new Promise(() => {}); // like an unreachable mail server
        if (mail.mode === "fail") throw new Error("connect ECONNREFUSED");
        sentMail.push(m);
      }
    }),
    makePdf: async () => Buffer.from(""),
    makeChart: async () => null,
    clock,
    wallNow: () => new Date(Date.UTC(2026, 11, 6, 12, 0) + clock.now()),
    random: () => 0,
    ownerId: name,
    log: quiet
  });
  return { clock, leaseStore, models, sentMail, db, make, notificationStore, net, mail };
}

const A = "https://a.test/";
const checksOf = (w, site) => w.models.Log.store.filter(l => l.website === site).map(l => l.timestamp.getTime());
const subjects = w => w.sentMail.map(m => m.subject.replace(/: .*/, ""));
async function stopAll(w, ...rts) {
  const s = Promise.all(rts.map(rt => rt.stop()));
  await w.clock.advance(30_000);
  await s;
}

describe("monitoring runtime", () => {
  test("checks every site every 20s, writes a heartbeat, and stops cleanly", async () => {
    const w = world();
    const rt = w.make("worker");
    rt.start();
    await w.clock.advance(60_000);
    const perSite = site => w.models.Log.store.filter(l => l.website === site).length;
    assert.equal(perSite("https://a.test/"), 3, "t = 0, 20s, 40s");
    assert.equal(perSite("https://b.test/"), 3);
    assert.ok(w.models.Log.store.every(l => (l.website === "https://a.test/" ? l.userId === "u1" : l.userId === "u2")));
    assert.equal(w.models.WorkerStatus.doc.sites, 2);
    assert.equal(w.models.WorkerStatus.doc.mode, "worker");

    const stopping = rt.stop();
    await w.clock.advance(1000);
    await stopping;
    assert.ok(w.leaseStore.doc.expiresAt <= w.clock.now(), "lease released");
    const count = w.models.Log.store.length;
    await w.clock.advance(60_000);
    assert.equal(w.models.Log.store.length, count, "no checks after stop");
  });

  test("worker + embedded web running together never duplicate checks; the standby takes over after shutdown", async () => {
    const w = world();
    const worker = w.make("worker");
    const web = w.make("embedded");
    worker.start();
    await w.clock.advance(100);
    web.start();
    await w.clock.advance(100_000);
    const logsPerSite = w.models.Log.store.filter(l => l.website === "https://a.test/").length;
    assert.equal(logsPerSite, 5, "one log per 20s, not two");

    const stopping = worker.stop();
    await w.clock.advance(1000);
    await stopping;
    const before = w.models.Log.store.length;
    await w.clock.advance(60_000);
    assert.ok(w.models.Log.store.length > before, "embedded runtime took over");
    assert.equal(web.stats().isOwner, true);
    const s = web.stop();
    await w.clock.advance(1000);
    await s;
  });

  test("a database outage pauses checks and they resume after reconnecting", async () => {
    const w = world();
    const rt = w.make("worker");
    rt.start();
    await w.clock.advance(30_000);
    w.db.ready = false;
    w.leaseStore.fail = () => true; // the lease cannot be renewed either
    const before = w.models.Log.store.length;
    await w.clock.advance(120_000);
    assert.equal(w.models.Log.store.length, before, "nothing saved while disconnected");
    assert.equal(rt.stats().isOwner, false, "ownership expired");
    w.db.ready = true;
    w.leaseStore.fail = null;
    await w.clock.advance(40_000);
    assert.ok(w.models.Log.store.length >= before + 2, "checks resumed");
    const s = rt.stop();
    await w.clock.advance(1000);
    await s;
  });

  test("sites added and removed through the service are picked up without restarting", async () => {
    const w = world();
    const rt = w.make("worker");
    const service = createMonitoringService({ Log: w.models.Log, Site: w.models.Site });
    rt.start();
    await w.clock.advance(5000);
    const added = await service.addSite("C.test", "u1");
    assert.deepEqual(added, { success: true, message: "Monitoring started", url: "https://c.test/" });
    rt.refreshSoon();
    await w.clock.advance(4000);
    assert.ok(w.models.Log.store.some(l => l.website === "https://c.test/" && l.userId === "u1"));

    await service.removeSite("https://c.test/", "u1");
    rt.refreshSoon();
    await w.clock.advance(2000);
    const count = w.models.Log.store.filter(l => l.website === "https://c.test/").length;
    await w.clock.advance(60_000);
    assert.equal(w.models.Log.store.filter(l => l.website === "https://c.test/").length, count, "no checks after removal");
    const s = rt.stop();
    await w.clock.advance(1000);
    await s;
  });
});

describe("monitoringService.addSite", () => {
  test("normalizes, de-duplicates per user, and rejects bad input", async () => {
    const Site = createFakeModel();
    const service = createMonitoringService({ Log: createFakeModel(), Site });
    assert.equal((await service.addSite("Example.com", "u1")).url, "https://example.com/");
    await service.addSite("https://example.com/", "u1");
    await service.addSite("example.com", "u2");
    assert.equal(Site.store.length, 2, "one per user");
    assert.equal((await service.addSite("", "u1")).success, false);
    assert.equal((await service.addSite("example.com", null)).success, false);
    assert.equal((await service.addSite("http://", "u1")).success, false);
  });
});

describe("lease hand-back", () => {
  test("alert state is rebuilt from logs when the lease is re-acquired", async () => {
    const w = world();
    const rt = w.make("worker");
    rt.start();
    await w.clock.advance(1000);
    assert.ok(rt.checker.alertStates.size > 0);
    rt.lease.onAcquired(); // simulate losing and regaining the lease
    assert.equal(rt.checker.alertStates.size, 0);
    const s = rt.stop();
    await w.clock.advance(1000);
    await s;
  });
});

describe("alerts never block monitoring (notification outbox)", () => {
  test("a hanging mail server: the site is still checked every 20 s and the DOWN alert is retried", async () => {
    const w = world();
    w.net.status[A] = 503;
    w.mail.mode = "hang";
    const rt = w.make("embedded");
    rt.start();
    await w.clock.advance(5 * 60_000);
    // (check timestamps use the real clock, so compare counts against a healthy site checked on the same schedule)
    assert.equal(checksOf(w, A).length, 15, "one check every 20 s for 5 minutes: none missed while the email hangs");
    assert.equal(checksOf(w, A).length, checksOf(w, "https://b.test/").length);
    const row = w.notificationStore.rows.find(r => r.type === "down");
    assert.ok(row.attempts >= 2, "send attempts are cut off and retried");
    assert.match(row.lastError, /timed out/);
    assert.equal(w.notificationStore.rows.length, 1, "one DOWN alert for the outage");
    await stopAll(w, rt);
  });

  test("a failing mail server: monitoring is unaffected; once email works again the DOWN, then the RECOVERED, are delivered", async () => {
    const w = world();
    w.net.status[A] = 503;
    w.mail.mode = "fail";
    const rt = w.make("embedded");
    rt.start();
    await w.clock.advance(2 * 60_000);
    w.net.status[A] = 200; // recovers while the DOWN email is still failing
    await w.clock.advance(60_000);
    assert.deepEqual(w.sentMail, []);
    assert.equal(w.notificationStore.rows.find(r => r.type === "recovered").status, "pending", "RECOVERED waits for its DOWN");
    w.mail.mode = "ok";
    await w.clock.advance(10 * 60_000);
    assert.deepEqual(subjects(w).filter(s => /a\.test|Alert|Recovered/.test(s)), ["🚨 Website Down Alert", "✅ Website Recovered"]);
    assert.equal(checksOf(w, A).length, checksOf(w, "https://b.test/").length, "no missed checks");
    await stopAll(w, rt);
  });

  test("restart: an alert queued by a process that stopped before sending is sent once by the next process", async () => {
    const w = world();
    w.net.status[A] = 503;
    w.mail.mode = "hang";
    const first = w.make("old");
    first.start();
    await w.clock.advance(45_000); // DOWN confirmed and queued, email stuck
    await stopAll(w, first);
    assert.equal(w.sentMail.length, 0);
    w.mail.mode = "ok";
    const second = w.make("new");
    second.start();
    await w.clock.advance(5 * 60_000);
    const downs = w.sentMail.filter(m => /Down Alert: https:\/\/a\.test/.test(m.subject));
    assert.equal(downs.length, 1, "sent exactly once");
    assert.equal(w.notificationStore.rows.filter(r => r.type === "down").length, 1, "the new process did not queue it again");
    await stopAll(w, second);
  });

  test("restart during an outage, then recovery: one DOWN and one RECOVERED in total, in that order", async () => {
    const w = world();
    w.net.status[A] = 503;
    const first = w.make("old");
    first.start();
    await w.clock.advance(2 * 60_000);
    await stopAll(w, first);
    const second = w.make("new");
    second.start();
    await w.clock.advance(2 * 60_000);
    w.net.status[A] = 200;
    await w.clock.advance(2 * 60_000);
    const forA = w.sentMail.filter(m => m.subject.includes("https://a.test/")).map(m => m.subject.replace(/: .*/, ""));
    assert.deepEqual(forA, ["🚨 Website Down Alert", "✅ Website Recovered"]);
    const rows = w.notificationStore.rows.filter(r => r.website === A);
    assert.equal(new Set(rows.map(r => new Date(r.episodeStart).getTime())).size, 1, "both belong to the same outage");
    await stopAll(w, second);
  });

  test("two processes during a handover never produce duplicate alerts", async () => {
    const w = world();
    w.net.status[A] = 503;
    const a = w.make("A");
    const b = w.make("B");
    a.start();
    b.start();
    await w.clock.advance(2 * 60_000);
    const sa = a.stop();
    await w.clock.advance(30_000);
    await sa;
    w.net.status[A] = 200;
    await w.clock.advance(3 * 60_000);
    const forA = w.sentMail.filter(m => m.subject.includes("https://a.test/")).map(m => m.subject.replace(/: .*/, ""));
    assert.deepEqual(forA, ["🚨 Website Down Alert", "✅ Website Recovered"]);
    await stopAll(w, b);
  });

  test("internal diagnostics: the heartbeat record carries the outbox counts", async () => {
    const w = world();
    w.net.status[A] = 503;
    const rt = w.make("embedded");
    rt.start();
    await w.clock.advance(2 * 60_000);
    const n = w.models.WorkerStatus.doc.notifications;
    assert.equal(n.sent, 1);
    assert.equal(n.pending, 0);
    assert.equal(n.failed, 0);
    await stopAll(w, rt);
  });
});
