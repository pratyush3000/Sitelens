// Dashboard and report queries at pilot scale: 5 and 10 websites with 30 days of checks every 20 s (realistic mix of
// answers, outages, timeouts and monitoring gaps). Checks that
//   - the MongoDB path gives exactly the same statistics as the in-memory calculation (24h, 7d, 30d),
//   - the query never sorts the logs in memory (MongoDB Atlas free/shared clusters allow 32 MB per in-memory sort
//     and no disk use: a sort of a large history fails there), i.e. the plan has no SORT stage and uses the index,
//   - nothing is truncated: every check of the window is counted.
// Runs only when TEST_MONGO_URI is set and its database name contains "test". Never point this at production.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import Log from "../models/Log.js";
import Site from "../models/Site.js";
import { createSiteStatsReader, buildSiteSummaryPipeline } from "../utils/siteStatsQuery.js";
import { createMonitoringService } from "../services/monitoringService.js";

const uri = process.env.TEST_MONGO_URI;
const dbName = (() => {
  try {
    return new URL(uri).pathname.replace(/^\//, "");
  } catch {
    return "";
  }
})();
const enabled = Boolean(uri) && /test/i.test(dbName);

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-12T12:00:00Z");
const SITES = Array.from({ length: 10 }, (_, i) => `https://pilot-customer-${i}.test/`);

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

// 30 days, one check every 20 s (+ up to 1 s jitter), sticky outages, rare multi-hour gaps
function* history(r, userId, website) {
  let down = false;
  for (let t = NOW.getTime() - 30 * DAY; t <= NOW.getTime(); t += 20_000 + (r() < 0.0005 ? Math.floor(r() * 3 * 3600_000) : 0)) {
    if (r() < 0.002) down = !down;
    const x = r();
    let d;
    if (down) {
      d = x < 0.6 ? { messagetype: "down", success: false, statusCode: 503, errorType: "server_error", error: "HTTP 503", responseTime: 80, rating: "critical" }
        : x < 0.8 ? { messagetype: "down", success: false, errorType: "timeout", error: "Check timed out after 15000ms", responseTime: 15000, rating: "concerning" }
        : { messagetype: "down", success: false, errorType: "down", error: "connect ECONNREFUSED", responseTime: 3, rating: "critical" };
    } else {
      d = x < 0.01 ? { messagetype: "warn", success: false, errorType: "timeout", error: "Check timed out after 15000ms", responseTime: 15000 } // stored by older versions
        : x < 0.02 ? { messagetype: "warn", success: false, statusCode: 404, errorType: "client_error", error: "HTTP 404", responseTime: 90 }
        : { messagetype: "up", success: true, statusCode: 200, responseTime: Math.round(60 + r() * 2500), rating: "excellent" };
    }
    yield { website, userId, timestamp: new Date(t + Math.floor(r() * 1000)), sslExpiryDays: 60, dnsResolutionTime: Math.round(r() * 40), ...d };
  }
}

const plain = v => JSON.parse(JSON.stringify(v));

describe("site statistics at pilot scale (10 sites x 30 days)", { skip: enabled ? false : "set TEST_MONGO_URI to a database whose name contains 'test'" }, () => {
  let conn, TestLog, TestSite, mongoReader, memoryReader;
  const userId = new mongoose.Types.ObjectId();
  const counts = new Map();

  before(async () => {
    conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
    TestLog = conn.model("Log", Log.schema);
    TestSite = conn.model("Site", Site.schema);
    await TestLog.init(); // the index must exist (it does in production)
    const r = rng(2026);
    for (const website of SITES) {
      let batch = [];
      let n = 0;
      for (const log of history(r, userId, website)) {
        batch.push(log);
        n++;
        if (batch.length === 10_000) {
          await TestLog.collection.insertMany(batch, { ordered: false });
          batch = [];
        }
      }
      if (batch.length) await TestLog.collection.insertMany(batch, { ordered: false });
      counts.set(website, n);
    }
    await TestSite.insertMany(SITES.map(website => ({ website, userId })));
    mongoReader = createSiteStatsReader({ Log: TestLog, useAggregation: true });
    memoryReader = createSiteStatsReader({ Log: TestLog, useAggregation: false });
  });

  after(async () => {
    await TestLog?.deleteMany({ userId });
    await TestSite?.deleteMany({ userId });
    await conn?.close();
  });

  test("the query plan has no in-memory sort and reads the index", async () => {
    const pipeline = buildSiteSummaryPipeline({ userId, website: SITES[0], start: new Date(NOW.getTime() - 30 * DAY), now: NOW });
    const plan = JSON.stringify(await TestLog.aggregate(pipeline).explain("queryPlanner"));
    assert.equal(/"stage":"SORT"/.test(plan), false, "no blocking SORT stage in the query layer");
    assert.equal(/"\$sort"/.test(plan), false, "no $sort stage in the pipeline");
    assert.ok(plan.includes("IXSCAN"), "the userId/website/timestamp index is used");
    const text = JSON.stringify(pipeline);
    assert.ok(!text.includes('"$sort"') && !text.includes("partitionBy"), "one website per query: no $sort and no partition sort");
  });

  for (const n of [5, 10]) {
    test(`dashboard (/stats, last 24 hours) with ${n} websites equals the in-memory calculation`, async () => {
      const websites = SITES.slice(0, n);
      const args = { userId, websites, onlyWebsites: true, start: new Date(NOW.getTime() - DAY), now: NOW, rangeLabel: "last 24 hours" };
      const [viaMongo, viaMemory] = [await mongoReader.statsForUser(args), await memoryReader.statsForUser(args)];
      assert.deepEqual(Object.keys(viaMongo).sort(), [...websites].sort());
      for (const w of websites) {
        assert.deepEqual(plain(viaMongo[w]), plain(viaMemory[w]), w);
        assert.ok(viaMongo[w].totalChecks > 3000, `${w}: about a day of checks is counted (4320 minus monitoring gaps)`);
      }
    });
  }

  for (const [range, ms] of [["24h", DAY], ["7d", 7 * DAY], ["30d", 30 * DAY]]) {
    test(`${range} report for each of 5 websites equals the in-memory calculation`, async () => {
      for (const website of SITES.slice(0, 5)) {
        const args = { userId, website, start: new Date(NOW.getTime() - ms), now: NOW, rangeLabel: range };
        const [a, b] = [await mongoReader.statsForSite(args), await memoryReader.statsForSite(args)];
        assert.deepEqual(plain(a), plain(b), `${website} ${range}`);
        assert.equal(a.upMs + a.downMs + a.unknownMs, a.monitoredMs, "up + down + unknown = monitored period");
        if (range === "30d") assert.equal(a.totalChecks, counts.get(website), "every stored check of the 30 days is counted (no truncation)");
      }
    });
  }

  test("the service (dashboard + 30-day report) works for 10 websites", async () => {
    const service = createMonitoringService({ Log: TestLog, Site: TestSite });
    const stats = await service.getStats(userId, undefined, NOW);
    assert.equal(Object.keys(stats).length, 10);
    for (const w of SITES) assert.equal(stats[w].hasData, true);
    const report = await service.getReport(userId, SITES[9], "30d", NOW);
    assert.equal(report.success, true);
    const incidents = await service.getIncidents(userId, SITES[9], "30d", NOW);
    assert.ok(incidents.totalIncidents > 0 && incidents.incidents.length <= 50);
  });
});
