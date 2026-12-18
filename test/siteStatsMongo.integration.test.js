// The MongoDB aggregation (used in production) must give exactly the same statistics as the in-memory calculation
// (used by the unit tests). Runs only when TEST_MONGO_URI is set and its database name contains "test".
// Never point this at production. Example: TEST_MONGO_URI=mongodb://localhost:27017/sitelens_test npm test
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import Log from "../models/Log.js";
import Site from "../models/Site.js";
import { createMonitoringService } from "../services/monitoringService.js";
import { createSiteStatsReader } from "../utils/siteStatsQuery.js";
import { MAX_INCIDENTS, gapThresholdFor } from "../utils/metrics.js";

const uri = process.env.TEST_MONGO_URI;
const dbName = (() => {
  try {
    return new URL(uri).pathname.replace(/^\//, "");
  } catch {
    return "";
  }
})();
const enabled = Boolean(uri) && /test/i.test(dbName);

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = new Date("2026-12-12T12:00:00Z");

// Small deterministic random generator so failures are reproducible
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const KINDS = {
  up: r => ({ messagetype: "up", success: true, statusCode: 200, responseTime: Math.round(50 + r() * 3000), rating: "excellent" }),
  redirect: r => ({ messagetype: "up", success: true, statusCode: 301, responseTime: Math.round(40 + r() * 200), rating: "acceptable" }),
  blocked: r => ({ messagetype: "up", success: true, statusCode: 403, errorType: "blocked", responseTime: Math.round(80 + r() * 100) }),
  s503: r => ({ messagetype: "down", success: false, statusCode: 503, errorType: "server_error", error: "HTTP 503", responseTime: Math.round(30 + r() * 90), rating: "critical" }),
  s500: () => ({ messagetype: "down", success: false, statusCode: 500, errorType: "server_error", error: "HTTP 500", responseTime: 70 }),
  net: () => ({ messagetype: "down", success: false, errorType: "down", error: "connect ECONNREFUSED", responseTime: 3 }),
  timeout: () => ({ messagetype: "warn", success: false, errorType: "timeout", error: "Check timed out after 15000ms", responseTime: 15000 }), // stored by older versions
  hang: () => ({ messagetype: "down", success: false, errorType: "timeout", error: "Check timed out after 15000ms (no answer to the GET request: connection, TLS or response headers stalled)", responseTime: 15000, rating: "concerning" }),
  page404: () => ({ messagetype: "warn", success: false, statusCode: 404, errorType: "client_error", error: "HTTP 404", responseTime: 90 }),
  legacy404: () => ({ messagetype: "down", success: false, statusCode: 404, responseTime: 90 }) // old log without errorType
};

// A check history between fromMin and toMin (relative to NOW), every 20 s, with sticky up/down phases
// pGap: chance after each check of a monitoring gap (worker stopped, service asleep) of up to maxGapMin minutes
function history(r, { userId, website, fromMin, toMin, pDown = 0.05, mix = true, pGap = 0, maxGapMin = 180, kinds = ["up", "up", "redirect", "blocked", "s503", "s500", "net", "timeout", "page404", "legacy404"] }) {
  const logs = [];
  let down = false;
  for (let t = NOW.getTime() + fromMin * MIN; t <= NOW.getTime() + toMin * MIN; t += 20_000 + (pGap > 0 && r() < pGap ? Math.floor(r() * maxGapMin * MIN) : 0)) {
    if (r() < pDown) down = !down;
    let kind = down ? (r() < 0.7 ? "s503" : r() < 0.5 ? "net" : "timeout") : kinds[Math.floor(r() * kinds.length)];
    if (mix && !down && (kind === "s503" || kind === "s500" || kind === "net") && r() < 0.8) kind = "up";
    const extra = r() < 0.5 ? { sslExpiryDays: Math.floor(r() * 90), dnsResolutionTime: Math.round(r() * 40) } : {};
    logs.push({ userId, website, timestamp: new Date(t + Math.floor(r() * 1000)), ...KINDS[kind](r), ...extra });
  }
  return logs;
}

const plain = v => JSON.parse(JSON.stringify(v));

describe("site statistics: MongoDB aggregation equals the in-memory calculation", { skip: enabled ? false : "set TEST_MONGO_URI to a database whose name contains 'test'" }, () => {
  let conn, TestLog, mongoReader, memoryReader;
  const u1 = new mongoose.Types.ObjectId();
  const u2 = new mongoose.Types.ObjectId();

  before(async () => {
    conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
    TestLog = conn.model("Log", Log.schema);
    await TestLog.deleteMany({ userId: { $in: [u1, u2] } });
    const r = rng(42);
    const logs = [
      // monitored for 3 days, random mix, sticky outages
      ...history(r, { userId: u1, website: "https://mixed.test/", fromMin: -3 * 1440, toMin: 0 }),
      // added 3 minutes ago, always 503 (the reported scenario)
      ...history(r, { userId: u1, website: "https://httpbin.org/status/503", fromMin: -3, toMin: 0, kinds: ["s503"], pDown: 0, mix: false }),
      // added 5 hours ago, only timeouts and 503s: no successful checks
      ...history(r, { userId: u1, website: "https://never-ok.test:8443/Health?x=1", fromMin: -300, toMin: 0, kinds: ["s503", "timeout"], pDown: 0, mix: false }),
      // flapping every check: more incidents than the list keeps
      ...history(r, { userId: u1, website: "https://flappy.test/", fromMin: -600, toMin: 0, kinds: ["up", "s503"], pDown: 0, mix: false }),
      // down since before the window, still down; only timeouts at the end
      ...history(r, { userId: u1, website: "https://long-outage.test/", fromMin: -2000, toMin: -1500, kinds: ["up"], pDown: 0, mix: false }),
      ...history(r, { userId: u1, website: "https://long-outage.test/", fromMin: -1499, toMin: -60, kinds: ["s503"], pDown: 0, mix: false }),
      ...history(r, { userId: u1, website: "https://long-outage.test/", fromMin: -59, toMin: 0, kinds: ["timeout"], pDown: 0, mix: false }),
      // stopped being monitored 2 days ago (no checks inside the window)
      ...history(r, { userId: u1, website: "https://gone.test/", fromMin: -4000, toMin: -2900 }),
      // monitoring gaps: random multi-hour holes (worker shutdowns, service sleep) and short ones (takeovers)
      ...history(r, { userId: u1, website: "https://gappy.test/", fromMin: -3 * 1440, toMin: 0, pGap: 0.004 }),
      ...history(r, { userId: u1, website: "https://short-gaps.test/", fromMin: -1500, toMin: 0, pGap: 0.02, maxGapMin: 2 }),
      // down, then the worker stopped for 3 hours while it was down, then back and recovered
      ...history(r, { userId: u1, website: "https://sleep-in-outage.test/", fromMin: -1500, toMin: -400, kinds: ["up"], pDown: 0, mix: false }),
      ...history(r, { userId: u1, website: "https://sleep-in-outage.test/", fromMin: -399, toMin: -380, kinds: ["s503"], pDown: 0, mix: false }),
      ...history(r, { userId: u1, website: "https://sleep-in-outage.test/", fromMin: -200, toMin: 0, kinds: ["up"], pDown: 0, mix: false }),
      // worker shut down 2 hours ago
      ...history(r, { userId: u1, website: "https://worker-stopped.test/", fromMin: -1500, toMin: -120, kinds: ["up"], pDown: 0, mix: false }),
      // another user, same URL as u1
      ...history(r, { userId: u2, website: "https://mixed.test/", fromMin: -1440, toMin: 0, kinds: ["s503"], pDown: 0, mix: false }),
      // timeouts as stored now (failed checks) mixed with answers, old "warn" timeouts and 503s, with gaps
      ...history(r, { userId: u1, website: "https://hangs.test/", fromMin: -3 * 1440, toMin: 0, kinds: ["up", "up", "hang", "hang", "timeout", "s503"], pDown: 0, mix: false, pGap: 0.002 })
    ];
    // insert in random order: the calculation must not depend on insertion order
    for (let i = logs.length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      [logs[i], logs[j]] = [logs[j], logs[i]];
    }
    await TestLog.insertMany(logs, { ordered: false });
    mongoReader = createSiteStatsReader({ Log: TestLog, slowThreshold: 2000, useAggregation: true });
    memoryReader = createSiteStatsReader({ Log: TestLog, slowThreshold: 2000, useAggregation: false });
  });

  after(async () => {
    await TestLog?.deleteMany({ userId: { $in: [u1, u2] } });
    await conn?.close();
  });

  for (const [label, rangeMs] of [["24 hours", DAY], ["7 days", 7 * DAY], ["30 days", 30 * DAY], ["10 minutes", 10 * MIN], ["5 hours", 5 * 60 * MIN]]) {
    test(`every site, window of ${label}`, async () => {
      const args = { userId: u1, websites: ["https://no-checks-yet.test/"], start: new Date(NOW.getTime() - rangeMs), now: NOW, rangeLabel: `last ${label}` };
      const viaMongo = await mongoReader.statsForUser(args);
      const viaMemory = await memoryReader.statsForUser(args);
      assert.deepEqual(Object.keys(viaMongo).sort(), Object.keys(viaMemory).sort());
      for (const site of Object.keys(viaMemory)) {
        assert.deepEqual(plain(viaMongo[site]), plain(viaMemory[site]), site);
        const st = viaMongo[site];
        assert.equal(st.upMs + st.downMs + st.unknownMs, st.monitoredMs, `${site}: up + down + unknown = monitored`);
      }
    });
  }

  test("a longer grace period (slower check interval) gives the same results on both paths", async () => {
    const g = gapThresholdFor(5 * MIN);
    const mongo = createSiteStatsReader({ Log: TestLog, gapThresholdMs: g, useAggregation: true });
    const memory = createSiteStatsReader({ Log: TestLog, gapThresholdMs: g, useAggregation: false });
    const args = { userId: u1, start: new Date(NOW.getTime() - 7 * DAY), now: NOW, rangeLabel: "last 7 days" };
    const [a, b] = [await mongo.statsForUser(args), await memory.statsForUser(args)];
    for (const site of Object.keys(b)) assert.deepEqual(plain(a[site]), plain(b[site]), site);
    assert.equal(a["https://short-gaps.test/"].unknownMs, 0, "2-minute holes are inside a 15-minute grace period");
  });

  test("one site at a time (report / incident timeline path)", async () => {
    for (const website of ["https://mixed.test/", "https://httpbin.org/status/503", "https://long-outage.test/", "https://gone.test/"]) {
      const args = { userId: u1, website, start: new Date(NOW.getTime() - DAY), now: NOW, rangeLabel: "last 24 hours" };
      assert.deepEqual(plain(await mongoReader.statsForSite(args)), plain(await memoryReader.statsForSite(args)), website);
    }
  });

  test("the scenarios behave as expected on the real database", async () => {
    const s = await mongoReader.statsForUser({ userId: u1, start: new Date(NOW.getTime() - DAY), now: NOW, rangeLabel: "last 24 hours" });
    const httpbin = s["https://httpbin.org/status/503"];
    assert.equal(httpbin.uptime, 0);
    assert.equal(httpbin.averageResponseTime, null);
    assert.equal(httpbin.coverageLabel, "Monitored for 3 min of the last 24 hours");
    assert.equal(httpbin.totalIncidents, 1);
    assert.equal(httpbin.incidents[0].ongoing, true);
    assert.equal(httpbin.serverErrors, httpbin.totalChecks);

    assert.equal(s["https://never-ok.test:8443/Health?x=1"].averageResponseTime, null);
    assert.equal(s["https://flappy.test/"].incidents.length, MAX_INCIDENTS);
    assert.ok(s["https://flappy.test/"].totalIncidents > MAX_INCIDENTS);

    const long = s["https://long-outage.test/"];
    assert.equal(long.totalIncidents, 1);
    assert.equal(long.incidents[0].startedBeforeWindow, true);
    assert.equal(long.incidents[0].ongoing, true);
    assert.equal(long.uptime, 0);

    assert.equal(s["https://gone.test/"], undefined, "no checks in the window and not in the site list");

    const stopped = s["https://worker-stopped.test/"];
    assert.equal(stopped.uptime, 100);
    assert.ok(Math.abs(stopped.unknownMs - 119 * MIN) < 2000, "the last 2 hours without checks are unknown");
    assert.match(stopped.monitoringGapLabel, /^No checks for 1 h 5\d min/);

    const sleep = s["https://sleep-in-outage.test/"];
    assert.equal(sleep.totalIncidents, 1);
    const [inc] = sleep.incidents;
    assert.ok(inc.gapMs > 170 * MIN, "the 3 hours asleep during the outage are a gap, not downtime");
    assert.ok(sleep.totalDowntimeMs < 25 * MIN, "only the observed ~20 minutes of failures are downtime");
    assert.ok(inc.durationMs > 190 * MIN, "the incident still spans start to recovery");

    const gappy = s["https://gappy.test/"];
    assert.ok(gappy.unknownMs > 0);
    assert.equal(s["https://mixed.test/"].fullyCovered, true);
  });

  test("site deletion on the real database: exact URL and owner only", async () => {
    const TestSite = conn.model("Site", Site.schema);
    const owner = new mongoose.Types.ObjectId();
    const other = new mongoose.Types.ObjectId();
    const urls = ["https://same.test", "https://same.test:8443/", "https://same.test/api", "https://same.test/API", "https://same.test/api?v=2", "http://same.test:8080/x"];
    try {
      for (const userId of [owner, other]) {
        await TestSite.insertMany(urls.map(website => ({ website, userId })));
        await TestLog.insertMany(urls.map(website => ({ website, userId, messagetype: "up", success: true, timestamp: NOW })));
      }
      const service = createMonitoringService({ Log: TestLog, Site: TestSite });
      const res = await service.removeSite("https://same.test/api", String(owner));
      assert.equal(res.success, true);
      assert.equal(res.removedLogs, 1);
      const left = (await TestSite.find({ userId: owner }).lean()).map(d => d.website).sort();
      assert.deepEqual(left, urls.filter(u => u !== "https://same.test/api").sort());
      assert.equal(await TestSite.countDocuments({ userId: other }), urls.length, "the other user's sites are untouched");
      assert.equal(await TestLog.countDocuments({ userId: other, website: /same\.test/ }), urls.length);

      const miss = await service.removeSite("https://same.test/ap", String(owner));
      assert.equal(miss.success, false);
      assert.equal(await TestSite.countDocuments({ userId: owner }), urls.length - 1);

      const root = await service.removeSite("same.test/", String(owner));
      assert.equal(root.removedSite, true, "the legacy slash-less root form is the same URL");
      assert.equal(await TestSite.countDocuments({ userId: owner }), urls.length - 2);
    } finally {
      await TestSite.deleteMany({ userId: { $in: [owner, other] } });
      await TestLog.deleteMany({ userId: { $in: [owner, other] } });
    }
  });

  test("a string user id (as it arrives from the login token) is matched; another user's id sees nothing", async () => {
    const viaString = await mongoReader.statsForSite({ userId: String(u2), website: "https://mixed.test/", start: new Date(NOW.getTime() - DAY), now: NOW });
    assert.equal(viaString.uptime, 0, "u2's copy of the URL is always 503");
    const stranger = await mongoReader.statsForUser({ userId: String(new mongoose.Types.ObjectId()), start: new Date(NOW.getTime() - DAY), now: NOW });
    assert.deepEqual(stranger, {});
    const invalid = await mongoReader.statsForUser({ userId: "not-an-id", start: new Date(NOW.getTime() - DAY), now: NOW });
    assert.deepEqual(invalid, {});
  });
});
