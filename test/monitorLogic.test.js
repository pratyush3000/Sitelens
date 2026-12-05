import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { normalizeUrl, buildUrlCandidates, classifyCheckResult, alertStateFromLog, getAlertTransition } from "../utils/monitorLogic.js";

describe("HTTP status classification", () => {
  const cases = [
    [200, "up", null, true, "up"],
    [301, "up", null, true, "up"],
    [401, "up", "blocked", true, "up"],
    [403, "up", "blocked", true, "up"],
    [404, "warn", "client_error", true, "up"],
    [429, "warn", "client_error", true, "up"],
    [500, "down", "server_error", false, "down"],
    [503, "down", "server_error", false, "down"]
  ];
  for (const [statusCode, messagetype, errorType, available, alertState] of cases) {
    test(`HTTP ${statusCode} → ${messagetype}${errorType ? ` (${errorType})` : ""}`, () => {
      const r = classifyCheckResult({ statusCode });
      assert.equal(r.messagetype, messagetype);
      assert.equal(r.errorType, errorType);
      assert.equal(r.available, available);
      assert.equal(r.alertState, alertState);
    });
  }

  test("4xx is never reported as downtime", () => {
    for (let code = 400; code < 500; code++) {
      const r = classifyCheckResult({ statusCode: code });
      assert.notEqual(r.messagetype, "down", `HTTP ${code}`);
      assert.notEqual(r.alertState, "down", `HTTP ${code}`);
    }
  });

  test("timeouts are inconclusive (no alert state)", () => {
    for (const error of [{ code: "ECONNABORTED", message: "timeout of 10000ms exceeded" }, { code: "ETIMEDOUT", message: "x" }]) {
      const r = classifyCheckResult({ error });
      assert.equal(r.errorType, "timeout");
      assert.equal(r.messagetype, "warn");
      assert.equal(r.alertState, null);
    }
  });

  test("DNS / connection failures are downtime", () => {
    for (const error of [{ code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND nope.invalid" }, { code: "ECONNREFUSED", message: "connect ECONNREFUSED" }]) {
      const r = classifyCheckResult({ error });
      assert.equal(r.messagetype, "down");
      assert.equal(r.errorType, "down");
      assert.equal(r.alertState, "down");
    }
  });
});

describe("URL normalization", () => {
  // A bare host keeps its root "/" (WHATWG URL always serializes an empty path as "/"); stored sites use this form
  const cases = [
    ["example.com", "https://example.com/"],
    ["  Example.COM/  ", "https://example.com/"],
    ["http://example.com/", "http://example.com/"],
    ["https://example.com/path?q=1#top", "https://example.com/path"],
    ["https://sub.example.com/a/b", "https://sub.example.com/a/b"]
  ];
  for (const [input, expected] of cases) {
    test(`${JSON.stringify(input)} → ${expected}`, () => assert.equal(normalizeUrl(input), expected));
  }

  test("rejects invalid input", () => {
    for (const bad of ["", "   ", null, undefined, 42, { $ne: null }, "https://exa mple.com"]) {
      assert.equal(normalizeUrl(bad), null, String(bad));
    }
  });

  test("removal candidates cover slash and protocol variants", () => {
    const c = buildUrlCandidates("example.com/");
    for (const v of ["https://example.com", "https://example.com/"]) assert.ok(c.includes(v), v);
    assert.deepEqual(buildUrlCandidates({ $ne: null }), []);
  });
});

describe("alert transition logic", () => {
  test("alerts once when a site goes down and once when it recovers", () => {
    const states = ["up", "down", "down", null, "down", "up", "up", "down", "up"];
    let previous = null;
    const alerts = [];
    for (const next of states) {
      const t = getAlertTransition(previous, next);
      if (t) alerts.push(t);
      if (next) previous = next;
    }
    assert.deepEqual(alerts, ["down", "recovered", "down", "recovered"]);
  });

  test("no recovery alert for a site that was never down", () => {
    assert.equal(getAlertTransition(null, "up"), null);
    assert.equal(getAlertTransition("up", "up"), null);
  });

  test("first check of a new site that is down sends an alert", () => {
    assert.equal(getAlertTransition(null, "down"), "down");
  });

  test("timeouts and 4xx do not trigger or clear a down alert", () => {
    assert.equal(getAlertTransition("up", classifyCheckResult({ error: { code: "ECONNABORTED" } }).alertState), null);
    assert.equal(getAlertTransition("up", classifyCheckResult({ statusCode: 404 }).alertState), null);
  });

  test("restores the previous state from the last stored log after a restart", () => {
    assert.equal(alertStateFromLog({ messagetype: "down" }), "down");
    assert.equal(alertStateFromLog({ messagetype: "up" }), "up");
    assert.equal(alertStateFromLog({ messagetype: "warn", errorType: "client_error" }), "up");
    assert.equal(alertStateFromLog({ messagetype: "warn", errorType: "timeout" }), null);
    assert.equal(alertStateFromLog(null), null);
    // still down after restart → no duplicate alert
    assert.equal(getAlertTransition(alertStateFromLog({ messagetype: "down" }), "down"), null);
  });
});
