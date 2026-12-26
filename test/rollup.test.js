// Five-minute summaries: calculation, job behaviour and isolation from the checker (no database).
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { BUCKET_MS, percentile, checkCategory, summarizeInBuckets } from "../utils/rollup.js";
import { createRollupJob } from "../monitoring/rollupJob.js";
import { createMonitoringRuntime } from "../monitoring/runtime.js";
import { createMonitoringService } from "../services/monitoringService.js";
import { createMemoryNotificationStore } from "../monitoring/notificationQueue.js";
import { createFakeModel } from "./helpers/fakeModel.js";
import { createFakeClock, flush } from "./helpers/fakeClock.js";
import { createMemoryLeaseStore } from "./helpers/memoryLeaseStore.js";

const quiet = { log() {}, warn() {}, error() {} };
const DAY = 24 * 3600_000;
const T0 = Date.UTC(2026, 11, 20, 12, 0);
const up = (t, responseTime = 100, extra = {}) => ({ timestamp: new Date(t), messagetype: "up", success: true, statusCode: 200, responseTime, source: "monitor", ...extra });

describe("summary calculation", () => {
  test("every kind of check has exactly one category", () => {
    const cases = [
      [{ messagetype: "up", success: true, statusCode: 200 }, "ok"],
      [{ messagetype: "up", success: true, statusCode: 403 }, "ok"], // blocked, but the site answers
      [{ messagetype: "warn", success: false, statusCode: 404, errorType: "client_error" }, "clientErrors"],
      [{ messagetype: "down", success: false, statusCode: 404 }, "clientErrors"], // very old logs
      [{ messagetype: "down", success: false, statusCode: 503, errorType: "server_error" }, "serverErrors"],
      [{ messagetype: "down", success: false, errorType: "timeout" }, "timeouts"],
      [{ messagetype: "warn", success: false, errorType: "timeout" }, "timeouts"], // older versions
      [{ messagetype: "down", success: false, errorType: "down" }, "connectionErrors"],
      [{ messagetype: "warn", success: false }, "other"],
      [{}, "other"]
    ];
    for (const [log, expected] of cases) assert.equal(checkCategory(log), expected, JSON.stringify(log));
  });

  test("percentiles", () => {
    assert.equal(percentile([], 0.5), null);
    assert.equal(percentile([7], 0.9), 7);
    assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5);
    assert.equal(percentile([10, 20, 30, 40, 50], 0.9), 46);
  });

  test("a period without checks gives no summary; failed checks do not enter the response times", async () => {
    const rows = await summarizeInBuckets([
      up(T0, 100), up(T0 + 20_000, 300),
      { timestamp: new Date(T0 + 40_000), messagetype: "down", success: false, errorType: "timeout", responseTime: 15000, source: "monitor" },
      up(T0 + BUCKET_MS - 1, 200, { source: undefined }),
      // 10 minutes without monitoring
      { timestamp: new Date(T0 + 3 * BUCKET_MS), messagetype: "down", success: false, statusCode: 500, responseTime: 9, source: "monitor" }
    ]);
    assert.deepEqual(rows, [
      { start: new Date(T0), checks: 4, ok: 3, clientErrors: 0, serverErrors: 0, timeouts: 1, connectionErrors: 0, other: 0, unverified: 1, p50: 200, p90: 280 },
      { start: new Date(T0 + 3 * BUCKET_MS), checks: 1, ok: 0, clientErrors: 0, serverErrors: 1, timeouts: 0, connectionErrors: 0, other: 0, unverified: 0, p50: null, p90: null }
    ]);
  });
});

// In-memory store with the same contract as createMongoRollupStore
function memoryStore({ sites, logs }) {
  const rows = new Map(); // website|start -> row
  const store = {
    rows, sites, logs, calls: [], hook: null,
    async call(name, site) {
      store.calls.push(name);
      await store.hook?.(name, site);
    },
    prepare: () => store.call("prepare"),
    listSites: async () => (await store.call("listSites"), [...sites]),
    async lastStart(site) {
      await store.call("lastStart", site);
      const starts = store.of(site).map(r => r.start.getTime());
      return starts.length ? Math.max(...starts) : null;
    },
    select: (site, from, to) => (logs[site.website] ?? []).filter(l => l.timestamp >= from && l.timestamp < to),
    async firstLogAt(site, from, to) {
      await store.call("firstLogAt", site);
      return store.select(site, from, to)[0]?.timestamp.getTime() ?? null;
    },
    async *readLogs(site, from, to) {
      await store.call("readLogs", site);
      yield* store.select(site, from, to);
    },
    async write(site, newRows) {
      await store.call("write", site);
      for (const r of newRows) {
        if (store.failAfter != null && store.failAfter-- === 0) throw new Error("connection lost");
        rows.set(`${site.website}|${r.start.getTime()}`, r);
      }
    },
    siteExists: async site => (await store.call("siteExists", site), sites.includes(site)),
    removeSite: async site => { for (const k of rows.keys()) if (k.startsWith(site.website + "|")) rows.delete(k); },
    of: site => [...rows].filter(([k]) => k.startsWith(site.website + "|")).map(([, r]) => r)
  };
  return store;
}
const checks = (from, to, step = 60_000) => Array.from({ length: Math.ceil((to - from) / step) }, (_, i) => up(from + i * step, 100 + (i % 7)));
const total = store => [...store.rows.values()].reduce((s, r) => s + r.checks, 0);
const site = n => ({ _id: `s${n}`, website: `https://${n}.test/`, userId: `u${n}` });

function setup({ sites = [site(1)], logs, ...options }) {
  const state = { now: T0, owner: true, db: true };
  const store = memoryStore({ sites, logs });
  const make = () => createRollupJob({
    store, pauseMs: 0, isOwner: () => state.owner, isDbReady: () => state.db, wallNow: () => new Date(state.now), log: quiet, ...options
  });
  return { state, store, make };
}

describe("summary job", () => {
  test("fills the history, then continues; repeating a run changes nothing", async () => {
    const logs = { "https://1.test/": checks(T0 - 3 * DAY, T0 + 3600_000) };
    const { state, store, make } = setup({ logs });
    const job = make();
    state.now = T0 + 90_000;
    await job.runOnce();
    assert.equal(store.rows.size, 3 * 288);
    assert.equal(total(store), 3 * 1440);
    const before = JSON.stringify([...store.rows]);
    await job.runOnce();
    await make().runOnce(); // a restarted process
    assert.equal(JSON.stringify([...store.rows]), before);
    state.now += 2 * BUCKET_MS;
    await job.runOnce();
    assert.equal(total(store), 3 * 1440 + 10, "only finished five-minute periods are added");
  });

  test("a period is summarised only after it ended and had time to settle", async () => {
    const { state, store, make } = setup({ logs: { "https://1.test/": checks(T0, T0 + BUCKET_MS) } });
    state.now = T0 + BUCKET_MS + 59_000;
    await make().runOnce();
    assert.equal(store.rows.size, 0);
    state.now += 1000;
    await make().runOnce();
    assert.equal(store.rows.size, 1);
  });

  test("a check that was stored late is still counted", async () => {
    const website = "https://1.test/";
    const { state, store, make } = setup({ logs: { [website]: checks(T0 - BUCKET_MS, T0) } });
    const job = make();
    state.now = T0 + 60_000;
    await job.runOnce();
    assert.equal(total(store), 5);
    store.logs[website].push(up(T0 - 1));
    state.now += BUCKET_MS;
    await job.runOnce();
    assert.equal(total(store), 6);
  });

  test("a crash in the middle of a write loses and duplicates nothing", async () => {
    const { store, make } = setup({ logs: { "https://1.test/": checks(T0 - 2 * DAY, T0 - 60_000) } });
    for (const failAfter of [100, 0, 250]) {
      store.failAfter = failAfter;
      await make().runOnce(); // stops with an error; the next one is a new process
    }
    store.failAfter = null;
    await make().runOnce();
    assert.equal(total(store), store.logs["https://1.test/"].filter(l => l.timestamp < T0 - BUCKET_MS).length);
  });

  test("long gaps are jumped over, not read day by day", async () => {
    const website = "https://1.test/";
    const logs = { [website]: [...checks(T0 - 28 * DAY, T0 - 28 * DAY + 3600_000), ...checks(T0 - 3600_000, T0 - 60_000)] };
    const { store, make } = setup({ logs });
    await make().runOnce();
    assert.equal(total(store), 60 + 55);
    assert.ok(store.calls.filter(c => c === "readLogs").length <= 3, "reads");
  });

  test("logs that are about to expire are not used, and summaries expire with the logs", async () => {
    const website = "https://1.test/";
    const { store, make } = setup({ logs: { [website]: checks(T0 - 40 * DAY, T0 - 60_000, 300_000) } });
    await make().runOnce();
    const starts = store.of({ website }).map(r => r.start.getTime());
    assert.equal(Math.min(...starts), T0 - 30 * DAY + 2 * BUCKET_MS);
    assert.ok(store.of({ website }).every(r => r.expiresAt - r.start === 30 * DAY));
  });

  test("checks and summaries from before the website was added are never used, also after a restart", async () => {
    const added = T0 - DAY - 100_000; // in the middle of a five-minute period
    const again = { ...site(1), addedAt: new Date(added) };
    const first = T0 - DAY; // the first full period after it
    const { state, store, make } = setup({ sites: [again], logs: { [again.website]: checks(T0 - 5 * DAY, T0 + 3600_000) } });
    const left = { start: new Date(T0 - 2 * DAY), checks: 7 }; // left behind by a failed deletion
    store.rows.set(`${again.website}|${T0 - 2 * DAY}`, left);
    const starts = () => store.of(again).filter(r => r !== left).map(r => r.start.getTime());
    await make().runOnce();
    assert.deepEqual([Math.min(...starts()), starts().length], [first, 287]);
    state.now += 6 * BUCKET_MS;
    await make().runOnce(); // a restarted process continues instead of starting again
    assert.deepEqual([Math.min(...starts()), starts().length], [first, 293]);
    assert.equal(left.checks, 7);
  });

  test("a website added a moment ago waits for its first full period", async () => {
    const again = { ...site(1), addedAt: new Date(T0 - 1000) };
    const { state, store, make } = setup({ sites: [again], logs: { [again.website]: checks(T0 - DAY, T0 + 3600_000) } });
    const job = make();
    state.now = T0 + 60_000;
    await job.runOnce();
    assert.equal(store.rows.size, 0);
    state.now += BUCKET_MS;
    await job.runOnce();
    assert.deepEqual(store.of(again).map(r => r.start.getTime()), [T0]);
  });

  test("one failing website does not stop the others and is retried", async () => {
    const sites = [site(1), site(2), site(3)];
    const logs = Object.fromEntries(sites.map(s => [s.website, checks(T0 - DAY, T0 - 60_000)]));
    const { store, make } = setup({ sites, logs });
    store.hook = (name, s) => { if (name === "readLogs" && s === sites[1]) throw new Error("query failed"); };
    const job = make();
    assert.equal(await job.runOnce(), true);
    assert.deepEqual(sites.map(s => store.of(s).length), [287, 0, 287]);
    store.hook = null;
    await job.runOnce();
    assert.deepEqual(sites.map(s => store.of(s).length), [287, 287, 287]);
  });

  test("a website deleted during its run leaves no summaries", async () => {
    const sites = [site(1), site(2)];
    const { store, make } = setup({ sites, logs: Object.fromEntries(sites.map(s => [s.website, checks(T0 - DAY, T0)])) });
    const [gone, kept] = [...sites];
    store.hook = (name, s) => { if (name === "write" && s === gone) sites.splice(0, 1); };
    await make().runOnce();
    assert.equal(store.of(gone).length, 0);
    assert.equal(store.of(kept).length, 287);
  });

  test("without the lease or the database nothing is read or written; losing the lease stops the run", async () => {
    const { state, store, make } = setup({ logs: { "https://1.test/": checks(T0 - 5 * DAY, T0) } });
    state.owner = false;
    assert.equal(await make().runOnce(), false);
    state.owner = true;
    state.db = false;
    assert.equal(await make().runOnce(), false);
    assert.deepEqual(store.calls, []);
    state.db = true;
    store.hook = name => { if (name === "readLogs") state.owner = false; };
    assert.equal(await make().runOnce(), false);
    assert.equal(store.rows.size, 0, "not written without ownership");
  });

  test("runs every five minutes on its own timer; stop() does not wait for a hanging database", async () => {
    const clock = createFakeClock(0);
    const { store, make } = setup({ logs: {}, clock, wallNow: () => new Date(T0 + clock.now()) });
    const job = make();
    job.start();
    await clock.advance(30 * 60_000);
    const runs = store.calls.filter(c => c === "listSites").length;
    assert.ok(runs >= 6 && runs <= 7, `runs: ${runs}`);
    store.hook = () => new Promise(() => {});
    await clock.advance(BUCKET_MS);
    let stopped = false;
    job.stop().then(() => (stopped = true));
    await clock.advance(3000);
    assert.equal(stopped, true);
    assert.equal(clock.pendingTimers(), 0);
  });
});

const untouchable = name => new Proxy({}, { get: (_, key) => { throw new Error(`${name}.${String(key)} was used`); } });

// Checks and alerts of a whole runtime, with the summary job in different states
async function runMonitoring({ anomalyMode, rollupStore, anomalyStore }) {
  const clock = createFakeClock(0);
  const sent = [];
  const status = { "https://a.test/": 200 };
  const wallNow = () => new Date(T0 + clock.now());
  const models = {
    Log: createFakeModel(),
    Site: createFakeModel([{ _id: "s1", website: "https://a.test/", userId: "u1" }, { _id: "s2", website: "https://b.test/", userId: "u2" }]),
    User: createFakeModel([{ _id: "u1", email: "u1@example.test" }, { _id: "u2", email: "u2@example.test" }]),
    DailyReport: { updateOne: async () => ({ upsertedCount: 0 }) },
    WorkerStatus: { async updateOne() {} },
    SiteRollup: untouchable("SiteRollup"),
    SiteAnomaly: untouchable("SiteAnomaly")
  };
  const rt = createMonitoringRuntime({
    mode: "embedded",
    config: {
      interval: 20000, concurrency: 20, checkTimeoutMs: 15000, siteRefreshMs: 15000, sslRefreshMs: 6 * 3600_000,
      downConfirmations: 2, shutdownTimeoutMs: 20000, leaseTtlMs: 30000, leaseRenewMs: 5000, leaseValidityMs: 20000,
      heartbeatMs: 10000, reportHour: 23, reportMinute: 59, slowThreshold: 2000, logRetentionDays: 30, anomalyMode
    },
    emailConfig: { user: "m@example.test", pass: "x", service: "gmail" },
    models, rollupStore, anomalyStore,
    leaseStore: createMemoryLeaseStore({ now: clock.now }),
    notificationStore: createMemoryNotificationStore(),
    isDbReady: () => true,
    http: async ({ url }) => ({ status: status[url] ?? 200, data: { destroy() {} } }),
    resolveDns: async () => 3,
    sslLookup: async () => 60,
    createTransport: () => ({ sendMail: async m => sent.push(`${clock.now()} ${m.to} ${m.subject}`) }),
    makePdf: async () => Buffer.from(""),
    makeChart: async () => null,
    clock, wallNow, random: () => 0, ownerId: "p1", log: quiet
  });
  rt.start();
  await clock.advance(6 * 60_000);
  status["https://a.test/"] = 503;
  await clock.advance(6 * 60_000);
  status["https://a.test/"] = 200;
  await clock.advance(6 * 60_000);
  const checkTimes = models.Log.store.map(l => `${l.website} ${l.messagetype}`);
  let stopped = false;
  rt.stop().then(() => (stopped = true));
  await clock.advance(10_000);
  await flush();
  assert.equal(stopped, true, "stops in time");
  return { sent, checkTimes, sources: new Set(models.Log.store.map(l => l.source)), rt };
}

describe("the summary job cannot disturb monitoring", () => {
  const failing = message => new Proxy({}, { get: () => () => { throw new Error(message); } });
  const hanging = new Proxy({}, { get: () => () => new Promise(() => {}) });

  test("off by default: no job, and the summary collection is never touched", async () => {
    for (const mode of [undefined, "off", "on"]) {
      const { rt, sources } = await runMonitoring({ anomalyMode: mode });
      assert.equal(rt.rollups, null);
      assert.deepEqual([...sources], ["monitor"], "own checks are marked");
    }
  });

  test("failing or hanging summaries: same checks, same DOWN and RECOVERED emails at the same moment", async () => {
    const reference = await runMonitoring({ anomalyMode: "off" });
    assert.equal(reference.sent.length, 2, "one DOWN and one RECOVERED email");
    for (const [name, rollupStore] of [["failing", failing("boom")], ["hanging", hanging], ["working", memoryStore({ sites: [site(1)], logs: {} })]]) {
      const run = await runMonitoring({ anomalyMode: "shadow", rollupStore });
      assert.ok(run.rt.rollups, name);
      assert.deepEqual(run.sent, reference.sent, name);
      assert.deepEqual(run.checkTimes, reference.checkTimes, name);
    }
  });

  test("failing or hanging anomaly detection: same checks and emails, and the summaries continue", async () => {
    const reference = await runMonitoring({ anomalyMode: "off" });
    for (const [name, anomalyStore] of [["failing", failing("boom")], ["hanging", hanging]]) {
      const used = [];
      const counted = new Proxy(anomalyStore, { get: (t, key) => (used.push(key), t[key]) });
      const rollupStore = memoryStore({ sites: [site(1)], logs: { "https://1.test/": checks(T0 - DAY, T0 + 3600_000) } });
      const run = await runMonitoring({ anomalyMode: "shadow", rollupStore, anomalyStore: counted });
      assert.ok(used.includes("prepare"), "detection was attempted");
      assert.deepEqual(run.sent, reference.sent, name);
      assert.deepEqual(run.checkTimes, reference.checkTimes, name);
      assert.ok(rollupStore.rows.has(`https://1.test/|${T0 + BUCKET_MS}`), `${name}: newer summaries were still written`);
    }
  });
});

describe("records sent through /collect and website removal", () => {
  test("a user cannot mark a record as one of our own checks", async () => {
    const Log = createFakeModel();
    const service = createMonitoringService({ Log, Site: createFakeModel() });
    await service.collectLog({ website: "https://a.test/", source: "monitor", messagetype: "up" }, "u1");
    assert.equal(Log.store[0].source, "collect");
  });

  test("removing a website deletes its summaries for this user only; a failure there does not fail the removal", async () => {
    const website = "https://a.test/";
    const Log = createFakeModel();
    const sites = () => createFakeModel([{ _id: "1", website, userId: "u1" }, { _id: "2", website, userId: "u2" }]);
    const SiteRollup = createFakeModel([{ website, userId: "u1" }, { website, userId: "u2" }, { website: "https://b.test/", userId: "u1" }]);
    const SiteAnomaly = createFakeModel(SiteRollup.store.map(r => ({ ...r })));
    const result = await createMonitoringService({ Log, Site: sites(), SiteRollup, SiteAnomaly }).removeSite(website, "u1");
    assert.deepEqual(SiteRollup.store.map(r => `${r.userId} ${r.website}`), ["u2 https://a.test/", "u1 https://b.test/"]);
    assert.deepEqual(SiteAnomaly.store, SiteRollup.store);

    const broken = { deleteMany: async () => { throw new Error("down"); } };
    const warn = console.warn;
    console.warn = () => {};
    try {
      assert.deepEqual(await createMonitoringService({ Log, Site: sites(), SiteRollup: broken, SiteAnomaly: broken }).removeSite(website, "u1"), result);
    } finally {
      console.warn = warn;
    }
  });
});
