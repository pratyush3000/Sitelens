// End-to-end (in memory): lease + scheduler + checker + heartbeat wired by createMonitoringRuntime.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createMonitoringRuntime } from "../monitoring/runtime.js";
import { createMonitoringService } from "../services/monitoringService.js";
import { createFakeModel } from "./helpers/fakeModel.js";
import { createFakeClock } from "./helpers/fakeClock.js";
import { createMemoryLeaseStore } from "./helpers/memoryLeaseStore.js";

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
  const make = name => createMonitoringRuntime({
    mode: name,
    config: CONFIG,
    emailConfig: { user: "m@example.test", pass: "x", service: "gmail" },
    models,
    leaseStore,
    isDbReady: () => db.ready,
    http: async () => ({ status: 200, data: { destroy() {} } }),
    resolveDns: async () => 3,
    sslLookup: async () => 60,
    createTransport: () => ({ sendMail: async m => sentMail.push(m) }),
    makePdf: async () => Buffer.from(""),
    makeChart: async () => null,
    clock,
    wallNow: () => new Date(Date.UTC(2026, 11, 6, 12, 0) + clock.now()),
    random: () => 0,
    ownerId: name,
    log: quiet
  });
  return { clock, leaseStore, models, sentMail, db, make };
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
