// Five-minute summaries against a real MongoDB: history fill for 1, 5 and 10 websites compared with an independent
// calculation, gaps, restarts, duplicate runs, isolation, deletion, indexes, and unchanged uptime statistics.
// Runs only when TEST_MONGO_URI is set and its database name contains "test"; uses its own database next to that one
// (dropped at the end), because user deletion and the orphan cleanup work on whole collections.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import Log from "../models/Log.js";
import Site from "../models/Site.js";
import User from "../models/User.js";
import SiteRollup from "../models/SiteRollup.js";
import { createMongoRollupStore, createRollupJob } from "../monitoring/rollupJob.js";
import { createMonitoringService } from "../services/monitoringService.js";
import { cleanupOrphanedData } from "../utils/orphanCleanup.js";

const uri = process.env.TEST_MONGO_URI;
const target = (() => {
  try {
    const url = new URL(uri);
    const name = url.pathname.replace(/^\//, "");
    if (!/test/i.test(name)) return null;
    url.pathname = `/${name}_rollup_test`;
    return url.toString();
  } catch {
    return null;
  }
})();

const quiet = { log() {}, warn() {}, error() {} };
const MIN = 60_000;
const FIVE = 5 * MIN;
const DAY = 24 * 60 * MIN;
const NOW = Math.floor(Date.now() / FIVE) * FIVE + 2 * MIN; // real time, so the TTL index does not remove test data
const END = Math.floor((NOW - MIN) / FIVE) * FIVE; // end of the last period that may be summarised
const id = () => new mongoose.Types.ObjectId();

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

// A check every 20 s with all kinds of failures, two monitoring gaps, records without source (first third) and
// records sent through /collect
function history(r, site, days) {
  const logs = [];
  const from = NOW - days * DAY;
  for (let t = from; t < NOW; t += 20_000) {
    const age = (t - from) / (NOW - from);
    if ((age > 0.2 && age < 0.25) || (age > 0.6 && age < 0.61)) continue;
    const x = r();
    const base = { website: site.website, userId: site.userId, timestamp: new Date(t + Math.floor(r() * 1000)), responseTime: Math.round(50 + r() * 900) };
    if (age > 0.33) base.source = "monitor";
    logs.push(
      x < 0.02 ? { ...base, messagetype: "down", success: false, statusCode: 503, errorType: "server_error" }
        : x < 0.04 ? { ...base, messagetype: "warn", success: false, statusCode: 404, errorType: "client_error" }
        : x < 0.05 ? { ...base, messagetype: "down", success: false, errorType: "timeout", responseTime: 15000 }
        : x < 0.06 ? { ...base, messagetype: "down", success: false, errorType: "down", responseTime: 2 }
        : { ...base, messagetype: "up", success: true, statusCode: 200 }
    );
    if (r() < 0.03) logs.push({ ...base, source: "collect", messagetype: "up", success: true, statusCode: 200, responseTime: 99999 });
  }
  return logs;
}

// Written separately from utils/rollup.js on purpose: groups by plain filters over the known test data
function expected(logs) {
  const groups = new Map();
  for (const l of logs) {
    const t = l.timestamp.getTime();
    if (l.source === "collect" || t >= END) continue;
    const key = t - (t % FIVE);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(l);
  }
  const rank = (list, p) => {
    if (!list.length) return null;
    const v = [...list].sort((a, b) => a - b);
    const i = p * (v.length - 1);
    const low = v[Math.trunc(i)];
    const high = v[Math.min(Math.trunc(i) + 1, v.length - 1)];
    return Math.round((low * (1 - (i % 1)) + high * (i % 1)) * 10) / 10;
  };
  return [...groups].sort((a, b) => a[0] - b[0]).map(([start, g]) => {
    const okTimes = g.filter(l => l.statusCode === 200).map(l => l.responseTime);
    return {
      start, checks: g.length, ok: okTimes.length,
      clientErrors: g.filter(l => l.statusCode === 404).length,
      serverErrors: g.filter(l => l.statusCode === 503).length,
      timeouts: g.filter(l => l.errorType === "timeout").length,
      connectionErrors: g.filter(l => l.errorType === "down").length,
      other: 0, p50: rank(okTimes, 0.5), p90: rank(okTimes, 0.9), unverified: g.filter(l => !l.source).length
    };
  });
}

describe("five-minute summaries (MongoDB)", { skip: target ? false : "set TEST_MONGO_URI to a database whose name contains 'test'" }, () => {
  before(async () => {
    await mongoose.connect(target, { serverSelectionTimeoutMS: 5000 });
    await mongoose.connection.dropDatabase();
    await Promise.all([Log.createIndexes(), Site.createIndexes()]);
  });
  after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  beforeEach(() => Promise.all([Log, Site, User, SiteRollup].map(M => M.deleteMany({}))));

  const mongoStore = () => createMongoRollupStore({ Log, Site, SiteRollup });
  const makeJob = (options = {}) => createRollupJob({ store: mongoStore(), pauseMs: 0, wallNow: () => new Date(NOW), log: quiet, ...options });
  async function seed(sites, days, seedValue = 1) {
    const r = rng(seedValue);
    const data = new Map();
    await Site.insertMany(sites);
    for (const site of sites) {
      const logs = history(r, site, days);
      await Log.collection.insertMany(logs);
      data.set(site, logs);
    }
    return data;
  }
  const newSite = (website, userId = id()) => ({ _id: id(), website, userId, addedAt: new Date(NOW - 40 * DAY) });
  const stored = async site =>
    (await SiteRollup.find({ website: site.website, userId: site.userId }).sort({ start: 1 }).lean())
      .map(({ _id, userId, website, expiresAt, start, ...rest }) => ({ start: start.getTime(), ...rest }));
  async function assertCorrect(data) {
    for (const [site, logs] of data) assert.deepEqual(await stored(site), expected(logs), site.website);
  }

  for (const [count, days] of [[1, 28], [5, 4], [10, 4]]) {
    test(`history of ${count} website(s), ${days} days: every summary equals an independent calculation`, async () => {
      const data = await seed(Array.from({ length: count }, (_, i) => newSite(`https://site-${i}.test/`)), days, count);
      await makeJob().runOnce();
      await assertCorrect(data);
      const all = await SiteRollup.find().lean();
      assert.ok(all.every(r => r.ok + r.clientErrors + r.serverErrors + r.timeouts + r.connectionErrors + r.other === r.checks));
      assert.ok(all.every(r => r.expiresAt - r.start === 30 * DAY));
    });
  }

  test("two processes at the same time, repeated runs and restarts give each summary once", async () => {
    const data = await seed([newSite("https://a.test/"), newSite("https://b.test/")], 4);
    await Promise.all([makeJob().runOnce(), makeJob().runOnce(), makeJob().runOnce()]);
    await assertCorrect(data);
    const ids = (await SiteRollup.find().sort({ _id: 1 }).lean()).map(r => String(r._id));
    await makeJob().runOnce();
    await assertCorrect(data);
    assert.deepEqual((await SiteRollup.find().sort({ _id: 1 }).lean()).map(r => String(r._id)), ids, "rows are updated, not replaced");
  });

  test("a process stopped in the middle of the history continues where it was", async () => {
    const data = await seed([newSite("https://a.test/")], 6);
    const store = mongoStore();
    let writes = 0;
    const job = makeJob({ store: { ...store, write: async (s, rows) => {
      if (++writes === 3) {
        await store.write(s, rows.slice(0, 50)); // killed after part of the batch
        throw new Error("killed");
      }
      return store.write(s, rows);
    } } });
    await job.runOnce();
    const partial = await SiteRollup.countDocuments();
    assert.ok(partial > 288 && partial < 1000, `partial: ${partial}`);
    let reads = 0;
    const second = mongoStore();
    await makeJob({ store: { ...second, readLogs: (...a) => (reads++, second.readLogs(...a)) } }).runOnce();
    await assertCorrect(data);
    assert.ok(reads <= 5, `does not start from the beginning (${reads} reads)`);
  });

  test("the same URL of two users stays separate", async () => {
    const data = await seed([newSite("https://shared.test/"), newSite("https://shared.test/")], 2);
    await makeJob().runOnce();
    await assertCorrect(data);
  });

  test("deleting a website removes its summaries, also while the job is working on it", async () => {
    const [mine, theirs] = [newSite("https://shared.test/"), newSite("https://shared.test/")];
    const data = await seed([mine, theirs], 3);
    const service = createMonitoringService({ Log, Site, SiteRollup });
    const store = mongoStore();
    let deleted = false;
    await makeJob({ store: { ...store, write: async (s, rows) => {
      if (!deleted && String(s._id) === String(mine._id)) {
        deleted = true;
        assert.equal((await service.removeSite(mine.website, mine.userId)).success, true);
      }
      return store.write(s, rows);
    } } }).runOnce();
    assert.deepEqual(await stored(mine), []);
    assert.deepEqual(await stored(theirs), expected(data.get(theirs)));
    await service.removeSite(theirs.website, theirs.userId);
    assert.equal(await SiteRollup.countDocuments(), 0);
  });

  test("deleting a user removes that user's summaries; the orphan cleanup removes leftovers only", async () => {
    const hidden = console.log;
    console.log = () => {};
    try {
      const make = n => User.create({ username: `user${n}`, name: `user${n}`, email: `user${n}@example.test`, password: "Not-a-real-1-password" });
      const [u1, u2] = [await make(1), await make(2)];
      const [s1, s2] = [newSite("https://a.test/", u1._id), newSite("https://a.test/", u2._id)];
      const data = await seed([s1, s2], 1);
      await makeJob().runOnce();
      await User.findByIdAndDelete(u1._id);
      assert.deepEqual(await stored(s1), []);
      assert.deepEqual(await stored(s2), expected(data.get(s2)));

      await SiteRollup.collection.insertOne({ userId: id(), website: "https://left.test/", start: new Date(END), expiresAt: new Date(NOW + DAY) });
      await cleanupOrphanedData();
      assert.equal(await SiteRollup.countDocuments({ website: "https://left.test/" }), 0);
      assert.deepEqual(await stored(s2), expected(data.get(s2)));
    } finally {
      console.log = hidden;
    }
  });

  test("indexes: unique per period, automatic expiry, and every query of the job uses an index without sorting", async () => {
    const [site] = (await seed([newSite("https://a.test/")], 1)).keys();
    await makeJob().runOnce();
    const indexes = await SiteRollup.collection.indexes();
    assert.ok(indexes.some(i => i.unique && JSON.stringify(i.key) === '{"userId":1,"website":1,"start":1}'));
    assert.ok(indexes.some(i => i.expireAfterSeconds === 0 && i.key.expiresAt === 1));
    const one = await SiteRollup.findOne().lean();
    delete one._id;
    await assert.rejects(SiteRollup.collection.insertOne(one), { code: 11000 });

    const of = { userId: site.userId, website: site.website };
    const range = { ...of, timestamp: { $gte: new Date(NOW - DAY), $lt: new Date(NOW) }, source: { $ne: "collect" } };
    for (const query of [Log.find(range).sort({ timestamp: 1 }), Log.findOne(range).sort({ timestamp: 1 }), SiteRollup.findOne(of).sort({ start: -1 })]) {
      const plan = JSON.stringify((await query.explain("queryPlanner")).queryPlanner?.winningPlan);
      assert.match(plan, /IXSCAN/);
      assert.doesNotMatch(plan, /"SORT"|COLLSCAN/);
    }
  });

  test("the logs and the uptime statistics are exactly the same before and after", async () => {
    const userId = id();
    const sites = [newSite("https://a.test/", userId), newSite("https://b.test/", userId)];
    await seed(sites, 8);
    const service = createMonitoringService({ Log, Site, SiteRollup, useAggregation: true });
    const now = new Date(NOW);
    const snapshot = async () => ({
      logs: await Log.countDocuments(),
      stats: await service.getStats(userId, undefined, now),
      details: await Promise.all(sites.flatMap(s => ["24h", "7d", "30d"].flatMap(range => [
        service.getReport(userId, s.website, range, now), service.getIncidents(userId, s.website, range, now)
      ])))
    });
    const first = await snapshot();
    assert.ok(sites.every(s => first.stats[s.website].totalChecks > 4000));
    await makeJob().runOnce();
    assert.ok((await SiteRollup.countDocuments()) > 1000);
    assert.deepEqual(await snapshot(), first);
  });
});
