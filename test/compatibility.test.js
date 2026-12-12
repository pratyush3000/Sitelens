// Regressions found in the Phase 0 review: real schema behavior and logs written before errorType was stored
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import Log from "../models/Log.js";
import { computeSiteStatsFromLogs } from "../utils/metrics.js";
import { alertStateFromLog, getAlertTransition } from "../utils/monitorLogic.js";
import { createRateLimiter } from "../utils/rateLimit.js";
import { runMiddleware } from "./helpers/fakeModel.js";

describe("real Log schema (no database needed)", () => {
  test("keeps errorType instead of silently dropping it", () => {
    const doc = new Log({ website: "https://x.test/", userId: "aaaaaaaaaaaaaaaaaaaaaaaa", messagetype: "warn", success: false, statusCode: 404, errorType: "client_error" });
    assert.equal(doc.errorType, "client_error");
    assert.equal(doc.validateSync(), undefined);
  });

  test("still accepts existing log documents without errorType", () => {
    const doc = new Log({ website: "https://x.test/", userId: "aaaaaaaaaaaaaaaaaaaaaaaa", messagetype: "up", success: true, statusCode: 200, responseTime: 120 });
    assert.equal(doc.validateSync(), undefined);
  });
});

describe("logs without errorType (stored before the schema fix)", () => {
  const at = min => new Date(Date.UTC(2026, 10, 30, 10, min));
  const legacy404 = min => ({ timestamp: at(min), messagetype: "down", success: false, statusCode: 404, responseTime: 90 });

  test("a 4xx identified only by statusCode counts as available, not downtime", () => {
    const s = computeSiteStatsFromLogs([legacy404(1), legacy404(2)], { windowStart: at(0), now: at(2) });
    assert.equal(s.uptimePercent, "100.00");
    assert.equal(s.downtimeEvents, 0);
    assert.equal(s.clientErrors, 2);
  });

  test("a 4xx identified only by statusCode neither starts nor prolongs an outage", () => {
    // checks 10 minutes apart: a 15-minute grace period keeps the whole stretch observed (no monitoring gap)
    const r = computeSiteStatsFromLogs([legacy404(10), { timestamp: at(20), messagetype: "down", success: false, responseTime: 9000 }, legacy404(30)],
      { windowStart: at(0), now: at(60), gapThresholdMs: 30 * 60_000 });
    assert.equal(r.totalIncidents, 1);
    assert.equal(r.totalDowntime, 10);
    assert.equal(r.unknownMs, 0);
  });

  test("restoring alert state from a statusCode-only 4xx log gives 'up' (no false recovery email)", () => {
    const restored = alertStateFromLog({ messagetype: "down", statusCode: 404 });
    assert.equal(restored, "up");
    assert.equal(getAlertTransition(restored, "up"), null);
  });
});

describe("login limiter keyed by IP + email", () => {
  test("blocks repeated attempts on one account without blocking other accounts behind the same IP", async () => {
    const limiter = createRateLimiter({ windowMs: 60_000, max: 2, keyFn: req => `${req.ip}|${req.body.email}` });
    const req = email => ({ ip: "10.0.0.1", body: { email } });
    assert.equal((await runMiddleware(limiter, req("a@x.test"))).nextCalled, true);
    assert.equal((await runMiddleware(limiter, req("a@x.test"))).nextCalled, true);
    assert.equal((await runMiddleware(limiter, req("a@x.test"))).nextCalled, false);
    assert.equal((await runMiddleware(limiter, req("b@x.test"))).nextCalled, true);
  });
});
