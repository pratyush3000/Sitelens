// Site statistics (utils/metrics.js) and the service endpoints that use them.
// Each describe block maps to a confirmed bug from the Site Details investigation.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  computeSiteStatsFromLogs, summarizeLogs, finalizeSiteStats, buildSiteReport, resolveReportRange, formatDuration,
  classifyLog, gapThresholdFor, OUTAGE, AVAILABLE, INCONCLUSIVE, MAX_INCIDENTS
} from "../utils/metrics.js";
import { createMonitoringService } from "../services/monitoringService.js";
import { createFakeModel } from "./helpers/fakeModel.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = new Date("2026-11-30T10:00:00Z").getTime();
const at = min => new Date(T0 + min * MIN);
const up = (min, responseTime = 100, extra = {}) => ({ timestamp: at(min), messagetype: "up", success: true, statusCode: 200, responseTime, ...extra });
const s503 = (min, extra = {}) => ({ timestamp: at(min), messagetype: "down", success: false, statusCode: 503, errorType: "server_error", error: "HTTP 503", responseTime: 67, ...extra });
const netFail = min => ({ timestamp: at(min), messagetype: "down", success: false, errorType: "down", error: "connect ECONNREFUSED", responseTime: 5 });
// a timeout as stored by older versions ("warn": inconclusive)
const timeout = min => ({ timestamp: at(min), messagetype: "warn", success: false, errorType: "timeout", error: "Check timed out after 15000ms", responseTime: 15000 });
// a timeout as stored now (no answer within the deadline = failed check)
const hang = min => ({ timestamp: at(min), messagetype: "down", success: false, errorType: "timeout", error: "Check timed out after 15000ms (no answer to the GET request: connection, TLS or response headers stalled)", responseTime: 15000, rating: "concerning" });
const page404 = min => ({ timestamp: at(min), messagetype: "warn", success: false, statusCode: 404, errorType: "client_error", responseTime: 80 });
const blocked = min => ({ timestamp: at(min), messagetype: "up", success: true, statusCode: 403, errorType: "blocked", responseTime: 120 });
// 24-hour window ending at `nowMin`
const win = nowMin => ({ windowStart: new Date(at(nowMin).getTime() - DAY), now: at(nowMin) });
const every20s = (fromMin, toMin, make) => {
  const out = [];
  for (let m = fromMin; m <= toMin + 1e-9; m += 1 / 3) out.push(make(Math.round(m * 3) / 3));
  return out;
};

describe("check classes (one rule set everywhere)", () => {
  test("5xx, connection failures and timeouts are outages; 2xx/3xx, 401/403 and 4xx pages are available; old \"warn\" timeouts are inconclusive", () => {
    assert.equal(classifyLog(hang(0)), OUTAGE);
    assert.equal(classifyLog(s503(0)), OUTAGE);
    assert.equal(classifyLog(netFail(0)), OUTAGE);
    assert.equal(classifyLog(up(0)), AVAILABLE);
    assert.equal(classifyLog(blocked(0)), AVAILABLE);
    assert.equal(classifyLog(page404(0)), AVAILABLE);
    assert.equal(classifyLog(timeout(0)), INCONCLUSIVE);
  });
});

describe("hanging site (no answer within the check deadline)", () => {
  test("a hanging site is down: downtime, one incident with the timeout as its error, recovery on the next answer", () => {
    const s = computeSiteStatsFromLogs([...every20s(0, 10, m => up(m)), ...every20s(10 + 1 / 3, 20, hang), ...every20s(20 + 1 / 3, 30, m => up(m))], win(30));
    assert.equal(s.totalIncidents, 1);
    const [inc] = s.incidents;
    assert.equal(inc.failedChecks, 30);
    assert.equal(inc.ongoing, false);
    assert.equal(inc.recoveredAt.getTime(), at(20 + 1 / 3).getTime());
    assert.match(inc.error, /^Check timed out after 15000ms/);
    assert.ok(Math.abs(s.downMs - 10 * MIN) < 1000, `about 10 minutes of downtime (${s.downMs} ms)`);
    assert.equal(s.unknownMs, 0, "a timeout is observed time, not a monitoring gap");
    assert.equal(s.averageResponseTime, 100, "timeouts are not averaged into response times");
    assert.equal(s.slowRequests, 0);
  });

  test("old stored timeouts keep their old meaning (inconclusive) next to new ones", () => {
    const s = computeSiteStatsFromLogs([up(0), timeout(1), timeout(2), up(3), hang(4), hang(5), up(6)], win(7));
    assert.equal(s.totalIncidents, 1, "only the new timeouts form an incident");
    assert.equal(s.inconclusiveChecks, 2);
  });
});

describe("bug 1: uptime only counts the period the site was actually monitored", () => {
  test("a site monitored for 3 minutes that failed every check is 0% (was 99.80%)", () => {
    const s = computeSiteStatsFromLogs(every20s(0, 3, s503), win(3));
    assert.equal(s.uptime, 0);
    assert.equal(s.uptimePercent, "0.00");
    assert.equal(s.monitoredMs, 3 * MIN);
    assert.equal(s.fullyCovered, false);
    assert.equal(s.coverageLabel, "Monitored for 3 min of the last 24 hours");
  });

  test("time before the first check is not counted as uptime", () => {
    // added 60 minutes ago, one 6-minute outage -> 90%, not (1440 - 6) / 1440
    const logs = [...every20s(0, 20, m => up(m)), ...every20s(20 + 1 / 3, 26, s503), ...every20s(26 + 1 / 3, 60, m => up(m))];
    const s = computeSiteStatsFromLogs(logs, win(60));
    assert.equal(s.uptime, 90);
    assert.equal(s.coverageLabel, "Monitored for 1 h of the last 24 hours");
  });

  test("a site monitored before the window covers the whole window", () => {
    const logs = [...every20s(-1500, 10 - 1 / 3, m => up(m)), ...every20s(10, 30 - 1 / 3, s503), ...every20s(30, 60, m => up(m))];
    const s = computeSiteStatsFromLogs(logs, win(60));
    assert.equal(s.fullyCovered, true);
    assert.equal(s.coverageLabel, null);
    assert.equal(s.monitoredMs, DAY);
    assert.equal(s.unknownMs, 0);
    assert.equal(s.downMs, 20 * MIN);
    assert.equal(s.uptime, parseFloat((((DAY - 20 * MIN) / DAY) * 100).toFixed(2)));
  });

  test("a site monitored long ago but silent before the window: the silent part is unknown, not up", () => {
    const logs = [up(-2000), ...every20s(-60, 0, m => up(m))];
    const s = computeSiteStatsFromLogs(logs, win(0));
    assert.equal(s.monitoredMs, DAY);
    assert.equal(s.unknownMs, DAY - 60 * MIN);
    assert.equal(s.upMs, 60 * MIN);
    assert.equal(s.uptime, 100, "100% of the observed hour");
    assert.equal(s.unknownPercent, parseFloat((((DAY - 60 * MIN) / DAY) * 100).toFixed(2)));
    assert.match(s.monitoringGapLabel, /^No checks for 23 h \(monitoring gap/);
  });

  test("the report shows the monitored period when the range is not fully covered", () => {
    const now = at(3);
    const s = computeSiteStatsFromLogs(every20s(0, 3, s503), win(3));
    const r = buildSiteReport(s, { site: "https://httpbin.org/status/503", range: "24h", timeframeLabel: "last 24 hours", now });
    assert.equal(r.uptime, 0);
    assert.equal(r.coverageLabel, "Monitored for 3 min of the last 24 hours");
    assert.match(r.summary, /was up 0\.00% of the observed time over the 3 min it was monitored, with 1 outage totaling 3 min of observed downtime\.$/);
  });

  test("no checks at all: no data (not 100%)", () => {
    const s = computeSiteStatsFromLogs([], win(0));
    assert.equal(s.hasData, false);
    assert.equal(s.uptime, null);
    assert.equal(s.uptimePercent, null);
    const r = buildSiteReport(s, { site: "x", range: "24h", timeframeLabel: "last 24 hours" });
    assert.equal(r.uptime, null);
    assert.match(r.summary, /no data/);
  });
});

describe("bug 2: average response time uses successful checks only", () => {
  test("failed checks (fast 503s) are not averaged in", () => {
    const s = computeSiteStatsFromLogs([up(0, 100), s503(1), s503(2), up(3, 200)], win(4));
    assert.equal(s.averageResponseTime, 150);
    assert.equal(s.minResponseTime, 100);
    assert.equal(s.maxResponseTime, 200);
    assert.equal(s.lastResponseTime, 200);
    assert.deepEqual(s.latencyHistory.map(p => p.latency), [100, 200]);
  });

  test("no successful checks: average, min, max and last are null (shown as —), not 0 or 67", () => {
    const s = computeSiteStatsFromLogs(every20s(0, 3, s503), win(3));
    for (const k of ["averageResponseTime", "minResponseTime", "maxResponseTime", "lastResponseTime"]) assert.equal(s[k], null, k);
    assert.deepEqual(s.latencyHistory, []);
    const r = buildSiteReport(s, { site: "x", range: "24h", timeframeLabel: "last 24 hours" });
    assert.equal(r.avgResponseTime, null);
  });

  test("401/403 (blocked but answering) count as successful; 4xx pages and timeouts do not", () => {
    const s = computeSiteStatsFromLogs([up(0, 100), blocked(1), page404(2), timeout(3)], win(4));
    assert.equal(s.averageResponseTime, 110);
  });

  test("slow requests count successful checks over the threshold; a timeout is not a slow request", () => {
    const s = summarizeLogs([up(0, 2500), up(1, 500), timeout(2)], { slowThreshold: 2000, now: at(3) });
    assert.equal(s.slowRequests, 1);
    assert.equal(s.inconclusive, 1);
  });
});

describe("bug 4: incidents group consecutive failed checks", () => {
  test("a recovered outage is one incident with start, recovery, duration and failed-check count", () => {
    const s = computeSiteStatsFromLogs([up(0), s503(1), s503(2), s503(3), s503(4), up(5)], win(10));
    assert.equal(s.totalIncidents, 1);
    const [i] = s.incidents;
    assert.equal(i.startedAt.getTime(), at(1).getTime());
    assert.equal(i.recoveredAt.getTime(), at(5).getTime());
    assert.equal(i.failedChecks, 4);
    assert.equal(i.ongoing, false);
    assert.equal(i.durationMs, 4 * MIN);
    assert.equal(i.duration, "4 min");
    assert.equal(i.lastStatusCode, 503);
    assert.equal(i.error, "HTTP 503");
    assert.equal(s.totalDowntime, 4);
  });

  test("an ongoing outage has no recovery time and lasts until now", () => {
    const s = computeSiteStatsFromLogs([up(0), s503(1), s503(2), s503(3)], win(4));
    const [i] = s.incidents;
    assert.equal(i.ongoing, true);
    assert.equal(i.recoveredAt, null);
    assert.equal(i.durationMs, 3 * MIN);
    assert.equal(i.failedChecks, 3);
  });

  test("every check of one outage reports the same (correct) duration: there is one entry, not one per check", () => {
    const s = computeSiteStatsFromLogs([s503(1), s503(2), s503(3), up(4)], win(10));
    assert.equal(s.incidents.length, 1);
    assert.equal(s.incidents[0].durationMs, 3 * MIN);
  });

  test("separate outages are separate incidents, newest first", () => {
    const s = computeSiteStatsFromLogs([up(0), s503(1), up(2), netFail(5), netFail(6), up(7)], win(10));
    assert.equal(s.totalIncidents, 2);
    assert.deepEqual(s.incidents.map(i => i.startedAt.getTime()), [at(5).getTime(), at(1).getTime()]);
    assert.equal(s.incidents[0].lastStatusCode, null);
    assert.equal(s.incidents[0].error, "connect ECONNREFUSED");
  });

  test("timeouts neither split nor end an outage; a 4xx page ends it", () => {
    let s = computeSiteStatsFromLogs([s503(1), timeout(2), s503(3), up(4)], win(5));
    assert.equal(s.totalIncidents, 1);
    assert.equal(s.incidents[0].failedChecks, 2);
    assert.equal(s.incidents[0].recoveredAt.getTime(), at(4).getTime());
    s = computeSiteStatsFromLogs([s503(1), page404(2), s503(3)], win(4));
    assert.equal(s.totalIncidents, 2);
  });

  test("a long outage (5 hours, 900 failed checks) is still one incident with its real start", () => {
    const logs = [up(0), ...every20s(1, 300.67, s503), up(301)];
    const s = computeSiteStatsFromLogs(logs, win(310));
    assert.equal(s.totalIncidents, 1);
    assert.equal(s.incidents[0].failedChecks, 900);
    assert.equal(s.incidents[0].startedAt.getTime(), at(1).getTime());
    assert.equal(s.incidents[0].duration, "5 h");
  });

  test("an outage that started before the window and recovered inside it", () => {
    const logs = [up(-1500), s503(-1445), ...every20s(-1441, -1430 - 1 / 3, s503)];
    const w = win(0); // window starts at -1440
    const s = computeSiteStatsFromLogs([...logs, ...every20s(-1430, 0, m => up(m))], w);
    assert.equal(s.totalIncidents, 1);
    const [i] = s.incidents;
    assert.equal(i.startedBeforeWindow, true);
    assert.equal(i.startedAt.getTime(), w.windowStart.getTime());
    assert.equal(i.recoveredAt.getTime(), at(-1430).getTime());
    assert.equal(s.totalDowntimeMs, 10 * MIN);
  });

  test("an outage that started before the window and is still ongoing", () => {
    const s = computeSiteStatsFromLogs([up(-1500), s503(-1445), ...every20s(-1440 + 1 / 3, 0, s503)], win(0));
    assert.equal(s.totalIncidents, 1);
    assert.equal(s.incidents[0].startedBeforeWindow, true);
    assert.equal(s.incidents[0].ongoing, true);
    assert.equal(s.uptime, 0);
  });

  test("down before the window and only timeouts inside it: still one ongoing outage over the whole window", () => {
    const s = computeSiteStatsFromLogs([s503(-1445), timeout(-100), timeout(-50)], win(0));
    assert.equal(s.totalIncidents, 1);
    assert.equal(s.incidents[0].ongoing, true);
    assert.equal(s.uptime, 0);
  });

  test(`a flapping site keeps an exact total but lists only the newest ${MAX_INCIDENTS} incidents`, () => {
    const logs = [];
    for (let k = 0; k < 60; k++) logs.push(s503(k * 2), up(k * 2 + 1));
    const s = computeSiteStatsFromLogs(logs, win(200));
    assert.equal(s.totalIncidents, 60);
    assert.equal(s.incidents.length, MAX_INCIDENTS);
    assert.equal(s.incidents[0].startedAt.getTime(), at(118).getTime());
    assert.equal(s.totalDowntime, 60);
  });
});

describe("finding 3 + bug 5: one window and one definition for every number", () => {
  test("server errors, incidents and downtime events come from the same checks", () => {
    const s = computeSiteStatsFromLogs([up(0), s503(1), s503(2), s503(3), s503(4), up(5), netFail(7), up(8)], win(10));
    assert.equal(s.serverErrors, 4); // four HTTP 503 checks
    assert.equal(s.totalIncidents, 2); // one 503 outage + one connection failure
    assert.equal(s.downtimeEvents, s.totalIncidents);
    assert.equal(s.incidents.reduce((n, i) => n + i.failedChecks, 0), 5);
    assert.deepEqual(s.statusCodes, { 200: 3, 503: 4 });
  });

  test("finalizeSiteStats works on any raw summary with the same result as the in-memory helper", () => {
    const logs = [up(0, 90), s503(1), up(2, 110)];
    const w = win(3);
    const viaHelper = computeSiteStatsFromLogs(logs, w);
    const viaSteps = finalizeSiteStats(summarizeLogs(logs, { now: w.now }), { ...w, prior: { exists: false, inOutage: false } });
    assert.deepEqual(viaSteps, viaHelper);
  });
});

describe("service: dashboard, report and incidents share one 24-hour calculation", () => {
  const U1 = "u1";
  const now = at(0);
  function setup() {
    const logs = [
      // A: monitored for days, 3000 recent checks (more than the old shared 1000-check limit), one 503 outage
      up(-3000, 100, { website: "https://a.test/", userId: U1 }),
      ...every20s(-999.67, 0, m => ({ ...(m >= -30 && m < -20 ? s503(m) : up(m, 100)), website: "https://a.test/", userId: U1 })),
      // B: added 3 minutes ago, every check fails with 503 (the reported scenario)
      ...every20s(-3, 0, m => ({ ...s503(m), website: "https://httpbin.org/status/503", userId: U1 })),
      // another user's logs for the same URL must not count
      ...every20s(-60, 0, m => ({ ...up(m, 5), website: "https://httpbin.org/status/503", userId: "u2" }))
    ];
    const Log = createFakeModel(logs);
    const Site = createFakeModel([
      { website: "https://a.test/", userId: U1 },
      { website: "https://httpbin.org/status/503", userId: U1 },
      { website: "https://new.test:8443/Health?x=1", userId: U1 } // added, no checks yet
    ]);
    return createMonitoringService({ Log, Site, slowThreshold: 2000 });
  }

  test("/stats covers each site's own 24 hours with no shared check limit; sites with no checks show no data", async () => {
    const stats = await setup().getStats(U1, 1000, now);
    assert.deepEqual(Object.keys(stats).sort(), ["https://a.test/", "https://httpbin.org/status/503", "https://new.test:8443/Health?x=1"]);
    const a = stats["https://a.test/"];
    assert.equal(a.totalChecks, 3000);
    assert.equal(a.fullyCovered, true);
    assert.equal(a.serverErrors, 30);
    assert.equal(a.totalIncidents, 1);
    // A's checks start 1000 min before now: the 440 min before that (inside the window) have no checks → unknown
    assert.equal(a.downMs, 10 * MIN);
    assert.equal(Math.round(a.unknownMs / 1000), Math.round((DAY - 999.67 * MIN) / 1000));
    assert.equal(a.upMs + a.downMs + a.unknownMs, DAY);
    assert.equal(a.uptime, parseFloat(((a.upMs / (a.upMs + a.downMs)) * 100).toFixed(2)));
    assert.equal(a.uptime, 99);
    const b = stats["https://httpbin.org/status/503"];
    assert.equal(b.uptimePercent, "0.00");
    assert.equal(b.averageResponseTime, null);
    assert.equal(b.totalChecks, 10, "the other user's checks are not counted");
    assert.equal(b.coverageLabel, "Monitored for 3 min of the last 24 hours");
    const c = stats["https://new.test:8443/Health?x=1"];
    assert.equal(c.hasData, false);
    assert.equal(c.uptimePercent, null);
    assert.equal("incidents" in a, false, "/stats does not ship the incident list");
  });

  test("the 24h report and the incident timeline agree with /stats for the same site", async () => {
    const service = setup();
    const site = "https://httpbin.org/status/503";
    const [stats, report, inc] = await Promise.all([
      service.getStats(U1, undefined, now),
      service.getReport(U1, site, "24h", now),
      service.getIncidents(U1, site, "24h", now)
    ]);
    const s = stats[site];
    assert.equal(report.uptime, s.uptime);
    assert.equal(report.avgResponseTime, s.averageResponseTime);
    assert.equal(report.serverErrors, s.serverErrors);
    assert.equal(report.totalIncidents, s.totalIncidents);
    assert.equal(inc.totalIncidents, s.totalIncidents);
    assert.equal(inc.serverErrors, s.serverErrors);
    assert.equal(inc.incidents.length, 1);
    assert.equal(inc.incidents[0].failedChecks, 10);
    assert.equal(inc.incidents[0].ongoing, true);
  });

  test("other ranges use the same rules over a longer window", async () => {
    const r = await setup().getReport(U1, "https://a.test/", "7d", now);
    assert.equal(r.range, "7d");
    assert.equal(r.fullyCovered, false, "monitored since -3000 min, about 2 days of the 7");
    assert.equal(r.totalIncidents, 1);
  });

  test("another user's site gives no data", async () => {
    const r = await setup().getReport("u2", "https://a.test/", "24h", now);
    assert.equal(r.hasData, false);
    assert.equal(r.uptime, null);
  });
});

describe("helpers", () => {
  test("formatDuration", () => {
    assert.equal(formatDuration(45_000), "45 s");
    assert.equal(formatDuration(3 * MIN), "3 min");
    assert.equal(formatDuration(125 * MIN), "2 h 5 min");
    assert.equal(formatDuration(5 * 60 * MIN), "5 h");
    assert.equal(formatDuration(3 * DAY + 4 * 60 * MIN), "3 days 4 h");
    assert.equal(formatDuration(null), null);
  });

  test("unknown range falls back to 24h", () => {
    const { range, startTime } = resolveReportRange("1y", at(0));
    assert.equal(range, "24h");
    assert.equal(at(0).getTime() - startTime.getTime(), DAY);
  });
});

describe("monitoring gaps: time without checks is unknown, never up or down", () => {
  const without = (logs, ...mins) => logs.filter(l => !mins.some(m => Math.abs(l.timestamp.getTime() - at(m).getTime()) < 1000));
  const invariant = s => assert.equal(s.upMs + s.downMs + s.unknownMs, s.monitoredMs, "up + down + unknown = monitored period");

  test("grace period: 3 check intervals, at least 60 s", () => {
    assert.equal(gapThresholdFor(20_000), 60_000);
    assert.equal(gapThresholdFor(60_000), 180_000);
    assert.equal(gapThresholdFor(5_000), 60_000);
    assert.equal(gapThresholdFor(undefined), 60_000);
    assert.equal(gapThresholdFor("junk"), 60_000);
  });

  test("worker shutdown: no checks for the last 2 hours → 1 h 59 min unknown, not up", () => {
    const s = computeSiteStatsFromLogs(every20s(-1500, -120, m => up(m)), win(0));
    invariant(s);
    assert.equal(s.monitoredMs, DAY);
    assert.equal(s.unknownMs, 119 * MIN, "the last check vouches for 60 s only");
    assert.equal(s.upMs, DAY - 119 * MIN);
    assert.equal(s.downMs, 0);
    assert.equal(s.uptime, 100, "nothing observed was down");
    assert.equal(s.unknownPercent, parseFloat(((119 * MIN / DAY) * 100).toFixed(2)));
    assert.equal(s.monitoringGapLabel, "No checks for 1 h 59 min (monitoring gap, state unknown)");
    const r = buildSiteReport(s, { site: "x", range: "24h", timeframeLabel: "last 24 hours" });
    assert.equal(r.unknownMs, 119 * MIN);
    assert.match(r.summary, /No checks ran for 1 h 59 min; that time is unknown and not counted as up or down\.$/);
  });

  test("service sleep: a 5-hour hole in the middle of the window is unknown", () => {
    const logs = [...every20s(-1500, -600, m => up(m)), ...every20s(-300, 0, m => up(m))];
    const s = computeSiteStatsFromLogs(logs, win(0));
    invariant(s);
    assert.equal(s.unknownMs, 299 * MIN);
    assert.equal(s.upMs, DAY - 299 * MIN);
    assert.equal(s.uptime, 100);
    assert.equal(s.totalIncidents, 0, "a gap is not an outage");
  });

  test("service sleep while the site was down: only observed down time is downtime; the incident shows its gap", () => {
    const logs = [...every20s(-1500, -200 - 1 / 3, m => up(m)), ...every20s(-200, -180, s503), ...every20s(-60, 0, m => up(m))];
    const s = computeSiteStatsFromLogs(logs, win(0));
    invariant(s);
    assert.equal(s.downMs, 21 * MIN, "20 min of failing checks + 60 s grace after the last one");
    assert.equal(s.totalDowntimeMs, 21 * MIN);
    assert.equal(s.unknownMs, 119 * MIN);
    assert.equal(s.upMs, DAY - 140 * MIN);
    assert.equal(s.uptime, parseFloat((((DAY - 140 * MIN) / (DAY - 119 * MIN)) * 100).toFixed(2)));
    assert.equal(s.totalIncidents, 1);
    const [i] = s.incidents;
    assert.equal(i.startedAt.getTime(), at(-200).getTime());
    assert.equal(i.recoveredAt.getTime(), at(-60).getTime(), "recovery is only known at the next successful check");
    assert.equal(i.durationMs, 140 * MIN);
    assert.equal(i.downMs, 21 * MIN);
    assert.equal(i.gapMs, 119 * MIN);
    assert.equal(i.gapLabel, "1 h 59 min of it without checks (state unknown)");
  });

  test("long gap during an ongoing outage (worker stopped while the site was down)", () => {
    const logs = [...every20s(-1500, -100 - 1 / 3, m => up(m)), ...every20s(-100, -90, s503)];
    const s = computeSiteStatsFromLogs(logs, win(0));
    invariant(s);
    assert.equal(s.downMs, 11 * MIN);
    assert.equal(s.unknownMs, 89 * MIN);
    assert.equal(s.incidents[0].ongoing, true);
    assert.equal(s.incidents[0].gapMs, 89 * MIN);
  });

  test("worker takeover / restart within the grace period is not a gap", () => {
    const all = every20s(-1500, 0, m => up(m));
    const s60 = computeSiteStatsFromLogs(without(all, -100 + 1 / 3, -100 + 2 / 3), win(0)); // 60 s between checks
    invariant(s60);
    assert.equal(s60.unknownMs, 0);
    assert.equal(s60.monitoringGapLabel, null);
    const s80 = computeSiteStatsFromLogs(without(all, -100 + 1 / 3, -100 + 2 / 3, -99), win(0)); // 80 s
    invariant(s80);
    assert.equal(s80.unknownMs, 20_000, "only the part beyond 60 s is unknown");
  });

  test("a slower check interval gets a longer grace period", () => {
    const logs = every20s(-1500, 0, m => up(m)).filter((_, k) => k % 6 === 0); // one check every 2 minutes
    assert.ok(computeSiteStatsFromLogs(logs, win(0)).unknownMs > 0, "with the 60 s default, 2-minute spacing leaves gaps");
    const s = computeSiteStatsFromLogs(logs, { ...win(0), gapThresholdMs: gapThresholdFor(120_000) });
    assert.equal(s.unknownMs, 0);
  });

  test("silence at the window start after an outage: unknown, and the incident shows it was not observed", () => {
    const s = computeSiteStatsFromLogs([up(-1500), s503(-1445), ...every20s(-600, 0, m => up(m))], win(0));
    invariant(s);
    assert.equal(s.monitoredMs, DAY);
    assert.equal(s.unknownMs, 840 * MIN);
    assert.equal(s.downMs, 0, "nothing observed was down inside the window");
    assert.equal(s.totalIncidents, 1);
    const [i] = s.incidents;
    assert.equal(i.startedBeforeWindow, true);
    assert.equal(i.recoveredAt.getTime(), at(-600).getTime());
    assert.equal(i.gapMs, 840 * MIN);
    assert.equal(i.downMs, 0);
  });

  test("the last check before the window still vouches for its grace period", () => {
    const s = computeSiteStatsFromLogs([...every20s(-1500, -1440 - 1 / 3, s503), ...every20s(-1439, 0, s503)], win(0));
    invariant(s);
    assert.equal(s.unknownMs, 20_000, "head of 60 s: the check 20 s before the window covers 40 s of it, 20 s unknown");
    assert.equal(s.uptime, 0);
    assert.equal(s.incidents[0].startedBeforeWindow, true);
  });

  test("only timeouts and no known state: the time is unknown and uptime is unknown (null), not 100%", () => {
    const s = computeSiteStatsFromLogs(every20s(-10, 0, timeout), win(0));
    invariant(s);
    assert.equal(s.hasData, true);
    assert.equal(s.unknownMs, 10 * MIN);
    assert.equal(s.uptime, null);
    assert.equal(s.uptimePercent, null);
    assert.match(buildSiteReport(s, { site: "x", range: "24h", timeframeLabel: "last 24 hours" }).summary, /no observed up or down time/);
  });

  test("timeouts keep the previous state (an outage is not shortened by timeouts)", () => {
    const s = computeSiteStatsFromLogs([...every20s(-10, -5 - 1 / 3, s503), ...every20s(-5, 0, timeout)], win(0));
    invariant(s);
    assert.equal(s.downMs, 10 * MIN);
    assert.equal(s.uptime, 0);
  });

  test("a single check right now: no observed time yet, uptime follows its state", () => {
    assert.equal(computeSiteStatsFromLogs([up(0)], win(0)).uptime, 100);
    assert.equal(computeSiteStatsFromLogs([s503(0)], win(0)).uptime, 0);
  });

  test("up + down + unknown always equals the monitored period (random histories)", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const kinds = [m => up(m), s503, timeout, page404, netFail];
    for (let run = 0; run < 40; run++) {
      const logs = [];
      let m = -1500 - rnd() * 100;
      while (m < 0) {
        logs.push(kinds[Math.floor(rnd() * kinds.length)](m));
        m += rnd() < 0.05 ? rnd() * 300 : 1 / 3; // occasional long hole
      }
      const s = computeSiteStatsFromLogs(logs, win(0));
      invariant(s);
      assert.ok(Math.abs(s.upPercent + s.downPercent + s.unknownPercent - 100) < 0.05);
      for (const i of s.incidents) assert.ok(i.downMs + i.gapMs <= i.durationMs + 1, "an incident's down + gap fits in its duration");
    }
  });

  test("service: the dashboard reports up / down / unknown, and the check interval sets the grace period", async () => {
    const now = at(0);
    const logs = every20s(-1500, -120, m => ({ ...up(m), website: "https://a.test/", userId: "u1" }));
    const Site = createFakeModel([{ website: "https://a.test/", userId: "u1" }]);
    const fast = await createMonitoringService({ Log: createFakeModel(logs), Site }).getStats("u1", undefined, now);
    assert.equal(fast["https://a.test/"].unknownMs, 119 * MIN);
    const slow = await createMonitoringService({ Log: createFakeModel(logs), Site, checkIntervalMs: 10 * MIN }).getStats("u1", undefined, now);
    assert.equal(slow["https://a.test/"].unknownMs, 90 * MIN, "30-minute grace with a 10-minute interval");
  });
});
