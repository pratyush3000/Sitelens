// Anomaly detection in shadow mode against a real MongoDB: raw logs -> summaries -> stored results.
// Runs only when TEST_MONGO_URI is set and its database name contains "test"; uses its own database next to that one
// (dropped at the end), because user deletion and the orphan cleanup work on whole collections.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import Log from "../models/Log.js";
import Site from "../models/Site.js";
import User from "../models/User.js";
import SiteRollup from "../models/SiteRollup.js";
import SiteAnomaly from "../models/SiteAnomaly.js";
import { createMongoRollupStore, createRollupJob } from "../monitoring/rollupJob.js";
import { createAnomalyDetector, createMongoAnomalyStore } from "../monitoring/anomalyDetector.js";
import { createMonitoringService } from "../services/monitoringService.js";
import { cleanupOrphanedData } from "../utils/orphanCleanup.js";

const uri = process.env.TEST_MONGO_URI;
const target = (() => {
  try {
    const url = new URL(uri);
    const name = url.pathname.replace(/^\//, "");
    if (!/test/i.test(name)) return null;
    url.pathname = `/${name}_anomaly_test`;
    return url.toString();
  } catch {
    return null;
  }
})();

const quiet = { log() {}, warn() {}, error() {} };
const FIVE = 5 * 60_000;
const DAY = 24 * 3600_000;
const END = Math.floor(Date.now() / FIVE) * FIVE; // real time, so the TTL index does not remove test data
const NOW = END + 60_000;
const id = () => new mongoose.Types.ObjectId();
const newSite = (website, userId = id()) => ({ _id: id(), website, userId, addedAt: new Date(NOW - 40 * DAY) });

// One check a minute is enough here (interval 60 s); change(age in ms before END, n) alters a check, null = not monitored
function logsOf(site, days, change = () => ({})) {
  const logs = [];
  for (let t = END - days * DAY, n = 0; t < END; t += 60_000, n++) {
    const x = change(END - t, n);
    if (x) logs.push({
      website: site.website, userId: site.userId, timestamp: new Date(t), source: "monitor",
      messagetype: "up", success: true, statusCode: 200, responseTime: 180 + (n * 7) % 40, ...x
    });
  }
  return logs;
}
const http = (statusCode, more = {}) => ({
  messagetype: statusCode >= 500 ? "down" : "warn", success: false, statusCode, errorType: statusCode >= 500 ? "server_error" : "client_error", ...more
});
const timeout = { messagetype: "down", success: false, statusCode: undefined, errorType: "timeout", responseTime: 15000 };
const recent = hours => age => age <= hours * 3600_000;

describe("anomaly detection in shadow mode (MongoDB)", { skip: target ? false : "set TEST_MONGO_URI to a database whose name contains 'test'" }, () => {
  before(async () => {
    await mongoose.connect(target, { serverSelectionTimeoutMS: 5000 });
    await mongoose.connection.dropDatabase();
    await Promise.all([Log.createIndexes(), Site.createIndexes()]);
  });
  after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  beforeEach(() => Promise.all([Log, Site, User, SiteRollup, SiteAnomaly].map(M => M.deleteMany({}))));

  const anomalyStore = () => createMongoAnomalyStore({ Site, SiteRollup, SiteAnomaly });
  function makeJob({ now = NOW, store = anomalyStore() } = {}) {
    const wallNow = () => new Date(now);
    return createRollupJob({
      store: createMongoRollupStore({ Log, Site, SiteRollup }),
      detector: createAnomalyDetector({ store, checkIntervalMs: 60_000, wallNow, log: quiet }),
      pauseMs: 0, wallNow, log: quiet
    });
  }
  async function seed(...entries) {
    await Site.insertMany(entries.map(([site]) => site));
    for (const [, logs] of entries) if (logs.length) await Log.collection.insertMany(logs);
  }
  const resultOf = site => SiteAnomaly.findById(site._id).lean();
  const summary = async site => (await resultOf(site)).events.map(e => e.kind).sort();

  test("each kind of problem is found on the right website of the right user, from raw logs", async () => {
    const last = recent(1.5);
    const cases = {
      healthy: [() => ({}), []],
      slowdown: [age => (last(age) ? { responseTime: 900 } : {}), ["slowdown"]],
      http500: [(age, n) => (last(age) && n % 4 === 0 ? http(503) : {}), ["server_errors"]],
      timeouts: [(age, n) => (last(age) && n % 4 === 0 ? timeout : {}), ["server_errors"]],
      notFound: [(age, n) => (last(age) && n % 4 === 0 ? http(404) : {}), ["client_errors"]],
      isolated: [(age, n) => (n % 50 === 0 ? { responseTime: 9000 } : {}), []],
      gap: [age => (age > 1 * DAY && age < 1.5 * DAY ? null : {}), []],
      complete: [age => (last(age) ? http(503) : {}), []] // DOWN is reported by the normal alerts
    };
    const sites = Object.keys(cases).map(name => newSite(`https://${name}.test/`));
    await seed(...sites.map((s, i) => [s, logsOf(s, 5, Object.values(cases)[i][0])]));
    await makeJob().runOnce();
    for (const [i, name] of Object.keys(cases).entries()) {
      const doc = await resultOf(sites[i]);
      assert.deepEqual(doc.events.map(e => e.kind), cases[name][1], name);
      assert.equal(doc.status, "active", name);
      assert.deepEqual([doc.website, String(doc.userId)], [sites[i].website, String(sites[i].userId)]);
      assert.equal(doc.expiresAt - doc.evaluatedTo, 30 * DAY);
    }
  });

  test("the same URL of two users: separate results", async () => {
    const [a, b] = [newSite("https://shared.test/"), newSite("https://shared.test/")];
    await seed([a, logsOf(a, 5, age => (recent(1)(age) ? { responseTime: 900 } : {}))], [b, logsOf(b, 5)]);
    await makeJob().runOnce();
    assert.deepEqual([await summary(a), await summary(b)], [["slowdown"], []]);
  });

  test("two customers slow at the same time: every event is stored, marked, with its own baseline", async () => {
    const slow = factor => age => (recent(1)(age) ? { responseTime: 900 * factor } : factor > 1 ? { responseTime: 200 * factor } : {});
    const [a, healthy] = [newSite("https://a.test/"), newSite("https://healthy.test/")];
    const customerB = id();
    const b = [1, 2, 3].map(n => newSite(`https://b${n}.test/`, customerB));
    await seed([a, logsOf(a, 5, slow(1))], ...b.map(s => [s, logsOf(s, 5, slow(10))]), [healthy, logsOf(healthy, 5)]);
    await makeJob().runOnce();
    for (const s of [a, ...b]) {
      const { events, userId } = await resultOf(s);
      assert.deepEqual(events.map(e => [e.kind, e.cause]), [["slowdown", "possible_shared_cause"]], s.website);
      assert.ok(events[0].sharedFor > 0);
      assert.ok(Math.abs(events[0].normal - (s === a ? 200 : 2000)) < 20, `${s.website}: ${events[0].normal}`);
      assert.equal(String(userId), String(s.userId));
    }
    assert.deepEqual(await summary(healthy), []);
    // Nothing that names another customer or website is stored with a result
    const text = JSON.stringify(await resultOf(a));
    for (const s of [...b, healthy]) assert.ok(!text.includes(s.website) && !text.includes(String(s.userId)));
  });

  test("deleted and added again while old records remain: learning starts from zero", async () => {
    const [old, other] = [newSite("https://again.test/"), newSite("https://again.test/")]; // the same URL of another user
    const change = age => (recent(1)(age) ? { responseTime: 900 } : {});
    await seed([old, logsOf(old, 5, change)], [other, logsOf(other, 5, change)]);
    await makeJob().runOnce();
    assert.deepEqual([(await resultOf(old)).status, await summary(old)], ["active", ["slowdown"]]);
    const otherBefore = await resultOf(other);

    // The database fails after the website itself was deleted: logs, summaries and the old result stay
    const failing = { deleteMany: async () => { throw new Error("connection lost"); } };
    await assert.rejects(createMonitoringService({ Log: failing, Site, SiteRollup, SiteAnomaly }).removeSite(old.website, old.userId));
    const service = createMonitoringService({ Log, Site, SiteRollup, SiteAnomaly });
    await service.addSite(old.website, old.userId);
    const again = await Site.findOne({ website: old.website, userId: old.userId }).lean();
    assert.notEqual(String(again._id), String(old._id));
    assert.ok(Date.now() - again.addedAt < 60_000);
    const count = await SiteRollup.countDocuments({ userId: old.userId });
    assert.ok(count > 1000);
    // Adding removes the old checks; put them back, so that this test shows that even remaining ones are not used
    assert.equal(await Log.countDocuments({ userId: old.userId }), 0);
    assert.ok((await Log.countDocuments({ userId: other.userId })) > 5000);
    await Log.collection.insertMany(logsOf(old, 5, change));

    await makeJob().runOnce(); // just added: nothing to judge, old summaries not used
    assert.notEqual((await resultOf(again))?.status, "active");

    for (const [days, status, events] of [[1, "learning", []], [4, "active", ["slowdown"]]]) {
      await Site.updateOne({ _id: again._id }, { $set: { addedAt: new Date(END - days * DAY - 30_000) } }); // as if added earlier
      await SiteAnomaly.deleteOne({ _id: again._id });
      await makeJob().runOnce();
      const doc = await resultOf(again);
      assert.deepEqual([doc.status, doc.historyDays, doc.events.map(e => e.kind)], [status, days, events]);
      await makeJob().runOnce(); // a restarted process
      assert.deepEqual(await resultOf(again), doc);
    }
    await makeJob().runOnce();
    assert.deepEqual(await resultOf(other), otherBefore);
  });

  test("old logs without a source and /collect records never cause a detection", async () => {
    const problem = (age, n) => (recent(3)(age) ? (n % 2 ? http(503) : { responseTime: 5000 }) : {});
    const [legacy, legacyBase, collected, fresh] = ["legacy", "legacy-base", "collected", "fresh"].map(n => newSite(`https://${n}.test/`));
    await seed(
      [legacy, logsOf(legacy, 6, (age, n) => ({ ...problem(age, n), source: undefined }))], // nothing verified
      [legacyBase, logsOf(legacyBase, 6, (age, n) => ({ ...problem(age, n), ...(age > 1 * DAY ? { source: undefined } : {}) }))], // 1 verified day
      [collected, logsOf(collected, 6)],
      [fresh, logsOf(fresh, 1, problem)]
    );
    const service = createMonitoringService({ Log, Site });
    for (let k = 1; k <= 120; k++) {
      await service.collectLog({ website: collected.website, source: "monitor", messagetype: "down", success: false, statusCode: 500, timestamp: END - k * 20_000 }, collected.userId);
    }
    await makeJob().runOnce();
    for (const s of [legacy, legacyBase, fresh]) {
      const doc = await resultOf(s);
      assert.deepEqual([doc.status, doc.events.length], ["learning", 0], s.website);
    }
    const doc = await resultOf(collected);
    assert.deepEqual([doc.status, doc.events.length], ["active", 0]);
  });

  test("restarts, simultaneous processes and repeated runs give one identical result", async () => {
    const sites = [newSite("https://a.test/"), newSite("https://b.test/")];
    const x = (age, n) => (age < 1.2 * DAY && age > 1.1 * DAY ? { responseTime: 900 } : recent(2)(age) && n % 5 === 0 ? http(500) : {});
    await seed(...sites.map(s => [s, logsOf(s, 6, x)]));
    const all = () => SiteAnomaly.find().sort({ _id: 1 }).lean();
    await makeJob().runOnce();
    const expected = await all();
    assert.deepEqual(expected[0].events.map(e => [e.kind, Boolean(e.end)]), [["slowdown", true], ["server_errors", false]]);

    await SiteAnomaly.deleteMany({});
    await Promise.all([makeJob().runOnce(), makeJob().runOnce(), makeJob().runOnce()]);
    await makeJob().runOnce();
    assert.deepEqual(await all(), expected);

    // A new process every half hour, some of them killed before saving
    await SiteAnomaly.deleteMany({});
    for (let now = NOW - 6 * 3600_000, k = 0; now <= NOW; now += 30 * 60_000, k++) {
      const store = anomalyStore();
      if (k % 3 === 1) store.save = async () => { throw new Error("killed"); };
      await makeJob({ now, store }).runOnce();
    }
    assert.deepEqual(await all(), expected);
  });

  test("deleting a website or user removes the results, also during a run; orphans are cleaned up", async () => {
    const hidden = console.log;
    console.log = () => {};
    try {
      const make = n => User.create({ username: `user${n}`, email: `user${n}@example.test`, password: "Not-a-real-1-password" });
      const [u1, u2] = [await make(1), await make(2)];
      const [a, b, c] = [newSite("https://a.test/", u1._id), newSite("https://b.test/", u2._id), newSite("https://a.test/", u2._id)];
      await seed(...[a, b, c].map(s => [s, logsOf(s, 1)]));
      const service = createMonitoringService({ Log, Site, SiteRollup, SiteAnomaly });

      const store = anomalyStore();
      const save = store.save;
      store.save = async (s, ...rest) => {
        if (s.website === b.website) await service.removeSite(b.website, u2._id); // removed while being evaluated
        return save(s, ...rest);
      };
      await makeJob({ store }).runOnce();
      assert.equal(await resultOf(b), null);
      assert.ok((await resultOf(a)) && (await resultOf(c)));

      await User.findByIdAndDelete(u1._id);
      assert.equal(await resultOf(a), null);
      await SiteAnomaly.collection.insertOne({ userId: id(), website: "https://left.test/", expiresAt: new Date(NOW + DAY) });
      await cleanupOrphanedData();
      assert.deepEqual((await SiteAnomaly.find().lean()).map(d => String(d._id)), [String(c._id)]);
      await service.removeSite(c.website, u2._id);
      assert.equal(await SiteAnomaly.countDocuments(), 0);
    } finally {
      console.log = hidden;
    }
  });

  test("raw logs are not read, queries use the index, and uptime, reports and logs stay the same", async () => {
    const userId = id();
    const site = newSite("https://a.test/", userId);
    await seed([site, logsOf(site, 5, (age, n) => (recent(2)(age) && n % 4 === 0 ? http(503) : {}))]);
    const service = createMonitoringService({ Log, Site, SiteRollup, SiteAnomaly });
    const now = new Date(NOW);
    const snapshot = async () => ({
      logs: await Log.countDocuments(),
      stats: await service.getStats(userId, undefined, now),
      reports: await Promise.all(["24h", "7d"].flatMap(r => [service.getReport(userId, site.website, r, now), service.getIncidents(userId, site.website, r, now)]))
    });
    const first = await snapshot();
    const job = makeJob();
    await job.runOnce();
    assert.deepEqual(await summary(site), ["server_errors"]);
    assert.deepEqual(await snapshot(), first);
    const names = (await mongoose.connection.db.listCollections().toArray()).map(c => c.name);
    assert.ok(!names.includes("notifications"), "nothing was queued for sending");

    const range = { userId, website: site.website, start: { $gte: new Date(NOW - DAY), $lt: now } };
    for (const query of [SiteRollup.find(range), SiteRollup.findOne({ userId, website: site.website, start: { $gte: new Date(NOW - 40 * DAY) }, unverified: 0 }).sort({ start: 1 })]) {
      const plan = JSON.stringify((await query.explain("queryPlanner")).queryPlanner.winningPlan);
      assert.match(plan, /IXSCAN/);
      assert.doesNotMatch(plan, /"SORT"|COLLSCAN/);
    }
    assert.ok((await SiteAnomaly.collection.indexes()).some(i => i.expireAfterSeconds === 0 && i.key.expiresAt === 1));
  });
});
