import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { calculateSiteStats, calculateStatsBySite, computeSiteReport, resolveReportRange } from "../utils/metrics.js";
import { createMonitoringService } from "../services/monitoringService.js";
import { createFakeModel } from "./helpers/fakeModel.js";

const T0 = new Date("2026-11-30T10:00:00Z").getTime();
const at = min => new Date(T0 + min * 60_000);
const up = (min, responseTime, extra = {}) => ({ timestamp: at(min), messagetype: "up", success: true, statusCode: 200, responseTime, ...extra });
const down = (min, extra = {}) => ({ timestamp: at(min), messagetype: "down", success: false, errorType: "down", responseTime: 5000, ...extra });

describe("stats calculations (/stats)", () => {
  test("uses the newest log for 'last' values even when logs arrive newest-first", () => {
    const newestFirst = [up(3, 300, { rating: "acceptable" }), up(2, 200), up(1, 100, { rating: "excellent" })];
    const s = calculateSiteStats(newestFirst);
    assert.equal(s.lastResponseTime, 300);
    assert.equal(s.lastRating, "acceptable");
    assert.equal(s.minResponseTime, 100);
    assert.equal(s.maxResponseTime, 300);
    assert.equal(s.averageResponseTime, 200);
  });

  test("latencyHistory is chronological and keeps the most recent 50 points", () => {
    const logs = Array.from({ length: 60 }, (_, i) => up(i, 1000 + i)).reverse();
    const { latencyHistory } = calculateSiteStats(logs);
    assert.equal(latencyHistory.length, 50);
    assert.equal(latencyHistory[0].latency, 1010);
    assert.equal(latencyHistory.at(-1).latency, 1059);
    for (let i = 1; i < latencyHistory.length; i++) {
      assert.ok(new Date(latencyHistory[i].time) > new Date(latencyHistory[i - 1].time));
    }
  });

  test("4xx responses count as available, 5xx and network errors do not", () => {
    const logs = [
      up(1, 100),
      { timestamp: at(2), messagetype: "warn", success: false, errorType: "client_error", statusCode: 404, responseTime: 120 },
      { timestamp: at(3), messagetype: "down", success: false, errorType: "server_error", statusCode: 503, responseTime: 90 },
      down(4)
    ];
    const s = calculateSiteStats(logs);
    assert.equal(s.successes, 2);
    assert.equal(s.failures, 2);
    assert.equal(s.uptimePercent, "50.00");
    assert.equal(s.clientErrors, 1);
    assert.equal(s.serverErrors, 1);
  });

  test("downtime events count outages, not failed checks", () => {
    const s = calculateSiteStats([up(1, 100), down(2), down(3), down(4), up(5, 100), down(6)]);
    assert.equal(s.downtimeEvents, 2);
    assert.equal(s.recentDowntimes.length, 2);
  });

  test("slow requests use the configured threshold", () => {
    const s = calculateSiteStats([up(1, 1500), up(2, 2500)], { slowThreshold: 1000 });
    assert.equal(s.slowRequests, 2);
    assert.equal(calculateSiteStats([up(1, 1500), up(2, 2500)]).slowRequests, 1);
  });

  test("groups logs by website", () => {
    const result = calculateStatsBySite([{ ...up(1, 100), website: "a" }, { ...up(2, 200), website: "b" }]);
    assert.deepEqual(Object.keys(result).sort(), ["a", "b"]);
  });

  test("service.getStats fetches newest logs first, then reports them chronologically", async () => {
    const userId = "u1";
    const logs = Array.from({ length: 5 }, (_, i) => ({ ...up(i, 100 * (i + 1)), website: "https://x.test", userId }));
    const service = createMonitoringService({ Log: createFakeModel(logs), Site: createFakeModel() });
    const stats = await service.getStats(userId, 3); // only the 3 newest logs: 300, 400, 500
    const s = stats["https://x.test"];
    assert.equal(s.totalChecks, 3);
    assert.equal(s.lastResponseTime, 500);
    assert.deepEqual(s.latencyHistory.map(p => p.latency), [300, 400, 500]);
  });
});

describe("report calculations (/api/report/:site)", () => {
  const now = at(60);
  const startTime = at(0);
  const opts = { site: "https://x.test", range: "24h", startTime, now, timeframeLabel: "test window" };

  test("reads responseTime / statusCode / sslExpiryDays (the stored field names)", () => {
    const r = computeSiteReport([
      up(10, 100, { sslExpiryDays: 40 }),
      up(20, 300, { sslExpiryDays: 12 }),
      { timestamp: at(30), messagetype: "down", success: false, errorType: "server_error", statusCode: 500, responseTime: 50 },
      up(40, 2500)
    ], opts);
    assert.equal(r.avgResponseTime, 967); // (100 + 300 + 2500) / 3, rounded
    assert.equal(r.minResponseTime, 100);
    assert.equal(r.maxResponseTime, 2500);
    assert.equal(r.slowRequests, 1);
    assert.equal(r.serverErrors, 1);
    assert.equal(r.sslExpiryDays, 12);
    assert.equal(r.sslStatus, "expiring");
  });

  test("an outage ends when the site comes back up", () => {
    const r = computeSiteReport([up(0, 100), down(10), down(11), down(12), up(20, 100), up(30, 100)], opts);
    assert.equal(r.totalIncidents, 1, "three down checks are one outage");
    assert.equal(r.totalDowntime, 10);
    assert.equal(r.uptime, parseFloat(((50 / 60) * 100).toFixed(2)));
  });

  test("an ongoing outage counts until now", () => {
    const r = computeSiteReport([up(0, 100), down(50)], opts);
    assert.equal(r.totalIncidents, 1);
    assert.equal(r.totalDowntime, 10);
  });

  test("timeouts neither start nor end an outage", () => {
    const timeout = min => ({ timestamp: at(min), messagetype: "warn", success: false, errorType: "timeout", responseTime: 10000 });
    const r = computeSiteReport([up(0, 100), timeout(5), down(10), timeout(15), up(20, 100)], opts);
    assert.equal(r.totalIncidents, 1);
    assert.equal(r.totalDowntime, 10);
  });

  test("a 4xx page error is not downtime but ends an outage (site is answering)", () => {
    const r = computeSiteReport([
      down(10),
      { timestamp: at(15), messagetype: "warn", success: false, errorType: "client_error", statusCode: 404, responseTime: 80 }
    ], opts);
    assert.equal(r.totalDowntime, 5);
    assert.equal(r.clientErrors, 1);
    assert.equal(r.serverErrors, 0);
  });

  test("logs in any order give the same result", () => {
    const logs = [up(0, 100), down(10), up(20, 100)];
    assert.deepEqual(computeSiteReport([...logs].reverse(), opts), computeSiteReport(logs, opts));
  });

  test("empty window keeps the previous response shape", () => {
    const r = computeSiteReport([], opts);
    assert.equal(r.uptime, 100);
    assert.equal(r.totalIncidents, 0);
    assert.equal(r.sslStatus, "unknown");
    assert.match(r.summary, /no data/);
  });

  test("unknown range falls back to 24h", () => {
    const { range, startTime: s } = resolveReportRange("1y", now);
    assert.equal(range, "24h");
    assert.equal(now.getTime() - s.getTime(), 24 * 60 * 60 * 1000);
  });
});
