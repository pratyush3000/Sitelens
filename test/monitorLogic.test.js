import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { normalizeUrl, exactUrlForms, classifyCheckResult, alertStateFromLog, getAlertTransition, advanceAlertState, restoreAlertState, safeErrorMessage } from "../utils/monitorLogic.js";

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

  test("timeouts (no answer within the deadline) are failed checks", () => {
    for (const error of [
      { code: "ECONNABORTED", message: "timeout of 10000ms exceeded" },
      { code: "ETIMEDOUT", message: "x" },
      { message: "Check timed out after 15000ms (no answer to the GET request: connection, TLS or response headers stalled)" }
    ]) {
      const r = classifyCheckResult({ error });
      assert.equal(r.errorType, "timeout");
      assert.equal(r.messagetype, "down");
      assert.equal(r.success, false);
      assert.equal(r.alertState, "down");
    }
  });

  test("error text is stored without credentials or query strings, on one short line", () => {
    assert.equal(safeErrorMessage(new Error("failed https://bob:s3cret@site.test/a?token=abc\nnext")), "failed https://site.test/a?… next");
    assert.equal(safeErrorMessage("connect ECONNREFUSED 127.0.0.1:443"), "connect ECONNREFUSED 127.0.0.1:443");
    assert.ok(safeErrorMessage("x".repeat(1000)).length <= 300);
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
  // Only scheme + hostname are lowercased; port, path case and query are kept; fragment, default ports and credentials dropped
  const cases = [
    ["example.com", "https://example.com/"],
    ["  Example.COM/  ", "https://example.com/"],
    ["http://example.com/", "http://example.com/"],
    ["HTTPS://WWW.Example.COM/", "https://www.example.com/"],
    ["https://sub.example.com/a/b", "https://sub.example.com/a/b"],
    // ports
    ["http://127.0.0.1:61681/status/503", "http://127.0.0.1:61681/status/503"],
    ["example.com:8443", "https://example.com:8443/"],
    ["https://Example.com:8443/Health", "https://example.com:8443/Health"],
    ["https://example.com:443/x", "https://example.com/x"], // default port is the same URL
    ["http://example.com:80/x", "http://example.com/x"],
    ["http://example.com:443/x", "http://example.com:443/x"], // not the default for http: kept
    ["http://[::1]:3000/ok", "http://[::1]:3000/ok"],
    // path casing
    ["https://example.com/Status/Health", "https://example.com/Status/Health"],
    ["https://EXAMPLE.com/API/V1/Ping", "https://example.com/API/V1/Ping"],
    ["https://example.com/a/", "https://example.com/a/"], // trailing slash on a path is kept
    // query parameters
    ["https://example.com/path?q=1#top", "https://example.com/path?q=1"],
    ["https://example.com/?Token=AbC&x=1", "https://example.com/?Token=AbC&x=1"],
    ["https://example.com/search?q=Hello%20World", "https://example.com/search?q=Hello%20World"],
    ["https://example.com:8080/Path?Key=Val", "https://example.com:8080/Path?Key=Val"],
    // fragments and credentials are not stored
    ["https://example.com/page#Section", "https://example.com/page"],
    ["https://user:secret@example.com/x", "https://example.com/x"]
  ];
  for (const [input, expected] of cases) {
    test(`${JSON.stringify(input)} → ${expected}`, () => assert.equal(normalizeUrl(input), expected));
  }

  test("is idempotent (normalizing a stored URL does not change it)", () => {
    for (const [, expected] of cases) assert.equal(normalizeUrl(expected), expected);
  });

  test("different ports, path casing or queries stay different sites", () => {
    const urls = ["https://a.com/x", "https://a.com:8443/x", "https://a.com/X", "https://a.com/x?id=1", "https://a.com/x?id=2"];
    assert.equal(new Set(urls.map(normalizeUrl)).size, urls.length);
  });

  test("rejects invalid input", () => {
    for (const bad of ["", "   ", null, undefined, 42, { $ne: null }, "https://exa mple.com", "http://", "https://:8080/"]) {
      assert.equal(normalizeUrl(bad), null, String(bad));
    }
  });

  test("removal forms: one URL only (raw, normalized, and the slash-less root form)", () => {
    assert.deepEqual(exactUrlForms("example.com/").sort(), ["example.com/", "https://example.com", "https://example.com/"].sort());
    assert.deepEqual(exactUrlForms("https://example.com").sort(), ["https://example.com", "https://example.com/"].sort());
    assert.deepEqual(exactUrlForms({ $ne: null }), []);
    assert.deepEqual(exactUrlForms("   "), []);
    assert.deepEqual(exactUrlForms("https://exa mple.com"), []);
  });

  test("removal forms never widen to other ports, paths, path case, queries or the bare host", () => {
    const forms = exactUrlForms("Example.com:8443/Health?Key=1");
    assert.deepEqual(forms.sort(), ["Example.com:8443/Health?Key=1", "https://example.com:8443/Health?Key=1"].sort());
    for (const other of ["https://example.com", "https://example.com/", "https://example.com:8443", "https://example.com:8443/",
      "https://example.com:8443/Health", "https://example.com:8443/health?Key=1", "https://example.com/Health?Key=1"]) {
      assert.equal(forms.includes(other), false, other);
    }
    const path = exactUrlForms("https://example.com/blog");
    assert.deepEqual(path, ["https://example.com/blog"], "a path URL has exactly one form");
    assert.deepEqual(exactUrlForms("http://127.0.0.1:61681/status/503"), ["http://127.0.0.1:61681/status/503"]);
    assert.equal(exactUrlForms("https://example.com/?a=1").includes("https://example.com"), false, "root with a query is not the root");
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

  test("4xx does not trigger or clear a down alert; a timeout counts as down", () => {
    assert.equal(classifyCheckResult({ error: { code: "ECONNABORTED" } }).alertState, "down");
    assert.equal(getAlertTransition("up", classifyCheckResult({ statusCode: 404 }).alertState), null);
  });

  test("restores the previous state from the last stored log after a restart", () => {
    assert.equal(alertStateFromLog({ messagetype: "down" }), "down");
    assert.equal(alertStateFromLog({ messagetype: "up" }), "up");
    assert.equal(alertStateFromLog({ messagetype: "warn", errorType: "client_error" }), "up");
    assert.equal(alertStateFromLog({ messagetype: "warn", errorType: "timeout" }), null, "timeout stored by an older version");
    assert.equal(alertStateFromLog({ messagetype: "down", errorType: "timeout" }), "down", "timeout stored now");
    assert.equal(alertStateFromLog(null), null);
    // still down after restart → no duplicate alert
    assert.equal(getAlertTransition(alertStateFromLog({ messagetype: "down" }), "down"), null);
  });
});

// ---------------- Phase 1A: alert confirmation ----------------

describe("advanceAlertState (2 confirmations)", () => {
  const run = seq => {
    let state;
    return seq.map(s => {
      const r = advanceAlertState(state, s, { confirmations: 2 });
      state = r.state;
      return r.transition;
    });
  };

  test("first down is pending, second confirms", () => {
    assert.deepEqual(run(["up", "down", "down"]), [null, null, "down"]);
  });
  test("no repeated DOWN while still down", () => {
    assert.deepEqual(run(["down", "down", "down", "down"]), [null, "down", null, null]);
  });
  test("one up recovers a confirmed outage", () => {
    assert.deepEqual(run(["down", "down", "up"]), [null, "down", "recovered"]);
  });
  test("an unconfirmed blip never alerts and never 'recovers'", () => {
    assert.deepEqual(run(["up", "down", "up", "down", "up"]), [null, null, null, null, null]);
  });
  test("inconclusive (null) results neither count nor reset", () => {
    assert.deepEqual(run(["down", null, "down"]), [null, null, "down"]);
  });
  test("confirmations: 1 alerts immediately", () => {
    assert.equal(advanceAlertState(undefined, "down", { confirmations: 1 }).transition, "down");
  });
});

describe("restoreAlertState", () => {
  const log = (messagetype, statusCode, t = 0) => ({ messagetype, statusCode, timestamp: new Date(t) });
  test("two stored down logs = confirmed down, with the start of the outage", () => {
    assert.deepEqual(restoreAlertState([log("down", 500, 3000), log("down", 500, 2000), log("up", 200, 1000)]),
      { confirmed: "down", consecutiveDown: 2, downSince: new Date(2000) });
  });
  test("one stored down log after an up = pending", () => {
    assert.deepEqual(restoreAlertState([log("down", 500, 2000), log("up", 200, 1000)]), { confirmed: "up", consecutiveDown: 1, downSince: new Date(2000) });
  });
  test("no history = unknown", () => {
    assert.deepEqual(restoreAlertState([]), { confirmed: null, consecutiveDown: 0, downSince: null });
  });
  test("stored 4xx counts as up", () => {
    assert.deepEqual(restoreAlertState([log("down", 404)]), { confirmed: "up", consecutiveDown: 0, downSince: null });
  });
  test("timeouts inside an outage keep its start", () => {
    const r = restoreAlertState([log("down", 500, 4000), log("warn", null, 3000), log("down", 500, 2000), log("up", 200, 1000)]);
    assert.deepEqual(r, { confirmed: "down", consecutiveDown: 2, downSince: new Date(2000) });
  });
});

describe("outage identity (episodeStart)", () => {
  test("DOWN and RECOVERED of one outage share its start; the next outage gets a new start", () => {
    let st;
    const step = (a, t) => {
      const r = advanceAlertState(st, a, { confirmations: 2, at: new Date(t) });
      st = r.state;
      return r.transition ? [r.transition, r.episodeStart.getTime()] : null;
    };
    assert.equal(step("down", 100), null);
    assert.deepEqual(step("down", 120), ["down", 100]);
    assert.equal(step("down", 140), null);
    assert.equal(step(null, 160), null, "timeout");
    assert.deepEqual(step("up", 180), ["recovered", 100]);
    assert.equal(step("down", 200), null);
    assert.deepEqual(step("down", 220), ["down", 200], "a new outage");
  });
});
