// Dashboard auto-refresh and login handling. Runs the real dashboard/script.js in a Node vm with a minimal fake
// browser (no new dependencies): temporary errors must never stop auto-refresh; a rejected login logs out.
// The expired-login tests talk to a real HTTP server with the real login check (utils/auth.js), not to made-up replies.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import express from "express";
import jwt from "jsonwebtoken";

import { authenticateToken, generateToken } from "../utils/auth.js";
import { createMonitoringService } from "../services/monitoringService.js";
import { registerMonitoringRoutes } from "../routes/monitoringRoutes.js";
import { createFakeModel } from "./helpers/fakeModel.js";

const SOURCE = fs.readFileSync(new URL("../dashboard/script.js", import.meta.url), "utf8");

function fakeElement(id = "") {
  const classes = new Set(id === "authModal" || id === "dashboard" ? ["hidden"] : []);
  const el = {
    id,
    innerText: "",
    textContent: "",
    innerHTML: "",
    value: "",
    style: {},
    dataset: {},
    children: [],
    classList: {
      add: c => classes.add(c),
      remove: c => classes.delete(c),
      toggle: (c, on) => ((on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c)),
      contains: c => classes.has(c)
    },
    appendChild(child) { el.children.push(child); return child; },
    addEventListener() {},
    querySelector: () => fakeElement(),
    querySelectorAll: () => [],
    getContext: () => ({})
  };
  return el;
}

// routes: made-up replies per path. origin: send the requests to this real server instead.
function browser({ token = "tok", routes = {}, origin = null }) {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, fakeElement(id));
    return elements.get(id);
  };
  const storage = new Map(token ? [["authToken", token]] : []);
  const intervals = new Map();
  const timeouts = [];
  let seq = 0;
  const requests = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    document: {
      getElementById: get,
      createElement: () => fakeElement(),
      addEventListener() {},
      querySelector: () => fakeElement(),
      querySelectorAll: () => []
    },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k)
    },
    alert() {},
    confirm: () => true,
    setInterval: (fn, ms) => { const id = ++seq; intervals.set(id, { fn, ms }); return id; },
    clearInterval: id => intervals.delete(id),
    setTimeout: (fn, ms) => { const id = ++seq; timeouts.push({ id, fn, ms }); return id; },
    clearTimeout: id => { const i = timeouts.findIndex(t => t.id === id); if (i >= 0) timeouts.splice(i, 1); },
    AbortController,
    fetch: async (url, opts = {}) => {
      requests.push(url);
      if (origin) return fetch(origin + url, opts);
      const handler = routes[url.split("?")[0]];
      if (!handler) return { ok: true, status: 200, json: async () => ({}) };
      const aborted = new Promise((_, reject) => opts.signal?.addEventListener("abort", () => reject(opts.signal.reason)));
      const r = await Promise.race([handler(opts), aborted]);
      if (r instanceof Error) throw r;
      return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
    },
    Chart: function Chart() { return { destroy() {} }; },
    Date,
    URLSearchParams,
    encodeURIComponent
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(SOURCE, context);
  const run = code => vm.runInContext(code, context);
  return { context, run, get, storage, intervals, timeouts, requests };
}

const settle = () => new Promise(r => setImmediate(r));
async function settleAll() {
  for (let i = 0; i < 10; i++) await settle();
}
const me = { "/api/auth/me": () => ({ status: 200, body: { success: true, user: { username: "alice" } } }) };
const STATS = { "https://a.test/": { hasData: true, uptimePercent: "100.00", upMs: 1000, downMs: 0, unknownMs: 0, averageResponseTime: 50, slowRequests: 0, serverErrors: 0 } };

describe("dashboard auto-refresh", () => {
  test("a server error keeps the refresh timer running and shows a retry note; the next success clears it", async () => {
    let mode = "ok";
    const b = browser({
      routes: {
        ...me,
        "/stats": () => (mode === "ok" ? { status: 200, body: STATS } : { status: 503, body: { error: "unavailable" } })
      }
    });
    await settleAll();
    assert.equal(b.intervals.size, 1, "auto-refresh started after login");
    assert.doesNotMatch(b.get("lastUpdated").innerText, /retrying/);

    mode = "error";
    await b.run("loadStats()");
    assert.equal(b.intervals.size, 1, "a 503 does not stop auto-refresh");
    assert.match(b.get("lastUpdated").innerText, /connection problem, retrying/);
    assert.equal(b.storage.get("authToken"), "tok", "still logged in");

    mode = "ok";
    await b.run("loadStats()");
    assert.doesNotMatch(b.get("lastUpdated").innerText, /retrying/);
    assert.equal(b.intervals.size, 1);
  });

  test("a network error (server asleep / restarting) keeps the timer and the login", async () => {
    let fail = false;
    const b = browser({ routes: { ...me, "/stats": () => (fail ? new TypeError("Failed to fetch") : { status: 200, body: STATS }) } });
    await settleAll();
    fail = true;
    for (let i = 0; i < 3; i++) await b.run("loadStats()");
    assert.equal(b.intervals.size, 1);
    assert.equal(b.storage.get("authToken"), "tok");
    assert.match(b.get("lastUpdated").innerText, /retrying/);
  });

  test("the timer callback itself keeps working after an error (the timer is never cleared by errors)", async () => {
    let calls = 0;
    const b = browser({ routes: { ...me, "/stats": () => (++calls === 2 ? { status: 500 } : { status: 200, body: STATS }) } });
    await settleAll();
    const [{ fn }] = [...b.intervals.values()];
    fn(); await settleAll(); // error
    fn(); await settleAll(); // success
    assert.equal(calls, 3);
    assert.equal(b.intervals.size, 1);
  });

  test("a request that never gets an answer is given up after 15 s: retry note, then the next refresh works", async () => {
    let hang = false;
    let calls = 0;
    const b = browser({ routes: { ...me, "/stats": () => { calls++; return hang ? new Promise(() => {}) : { status: 200, body: STATS }; } } });
    await settleAll();
    assert.equal(b.timeouts.filter(t => t.ms === 15000).length, 0, "no time limit left over after a normal refresh");
    const [{ fn: tick }] = [...b.intervals.values()];

    hang = true;
    tick(); await settleAll();
    tick(); await settleAll();
    assert.equal(calls, 2, "no second request while one is open");
    const limit = b.timeouts.find(t => t.ms === 15000);
    assert.ok(limit, "the request has a time limit");
    limit.fn(); await settleAll(); // 15 s are over
    assert.match(b.get("lastUpdated").innerText, /connection problem, retrying/);
    assert.equal(b.storage.get("authToken"), "tok", "still logged in");
    assert.equal(b.intervals.size, 1);

    hang = false;
    tick(); await settleAll();
    assert.equal(calls, 3, "the next refresh is made");
    assert.doesNotMatch(b.get("lastUpdated").innerText, /retrying/);
  });

  test("a 401 is an authentication problem: auto-refresh stops, the login is removed and the user is told", async () => {
    let expired = false;
    const b = browser({ routes: { ...me, "/stats": () => (expired ? { status: 401, body: { error: "Invalid token" } } : { status: 200, body: STATS }) } });
    await settleAll();
    expired = true;
    await b.run("loadStats()");
    assert.equal(b.intervals.size, 0, "refresh stopped");
    assert.equal(b.storage.has("authToken"), false);
    assert.equal(b.get("authModal").classList.contains("hidden"), false, "login form shown");
    assert.match(b.get("loginError").textContent, /session has expired/);
  });

  test("overlapping refreshes are skipped while one is still running", async () => {
    let release;
    let calls = 0;
    const b = browser({ routes: { ...me, "/stats": () => { calls++; return new Promise(r => { release = () => r({ status: 200, body: STATS }); }); } } });
    await settleAll(); // first refresh in flight
    await b.run("loadStats()");
    await b.run("loadStats()");
    assert.equal(calls, 1);
    release();
    await settleAll();
  });
});

describe("expired or invalid login, with the real server check", () => {
  const USER = "aaaaaaaaaaaaaaaaaaaaaaaa";
  let server, origin, stats403, deleted;
  const expiredToken = () => jwt.sign({ userId: USER }, process.env.JWT_SECRET, { expiresIn: -10, algorithm: "HS256" });
  const until = async fn => {
    for (let i = 0; i < 300 && !fn(); i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(fn(), "condition not reached");
  };
  const assertLoggedOut = b => {
    assert.equal(b.storage.has("authToken"), false, "saved login removed");
    assert.equal(b.intervals.size, 0, "auto-refresh stopped");
    assert.equal(b.get("authModal").classList.contains("hidden"), false, "login form shown");
    assert.notEqual(b.get("authModal").style.display, "none", "login form not hidden by an inline style");
    assert.equal(b.get("dashboard").classList.contains("hidden"), true, "dashboard hidden");
    assert.match(b.get("loginError").textContent, /session has expired/);
  };

  before(async () => {
    process.env.JWT_SECRET = "dashboard-test-secret-".padEnd(48, "z");
    const app = express();
    app.use(express.json());
    app.get("/api/auth/me", authenticateToken, (req, res) => (deleted
      ? res.status(404).json({ success: false, message: "User not found" })
      : res.json({ success: true, user: { username: "alice" } })));
    app.get("/stats", (req, res, next) => (stats403 ? res.status(403).json(stats403) : next()));
    const service = createMonitoringService({ Log: createFakeModel([]), Site: createFakeModel([]) });
    registerMonitoringRoutes(app, { service, authenticateToken, addSite: async () => ({ success: true }), removeSite: async () => ({ success: true }) });
    app.use((req, res) => res.json({ success: true, history: [], monitors: [] }));
    server = await new Promise(r => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => { server.closeAllConnections(); server.close(); });

  async function openDashboard() {
    const b = browser({ token: generateToken(USER), origin });
    await until(() => b.intervals.size === 1 && /\d/.test(b.get("lastUpdated").innerText));
    return b;
  }

  test("the real server answers an expired login with 403 and the message the dashboard looks for", async () => {
    const res = await fetch(origin + "/stats", { headers: { Authorization: `Bearer ${expiredToken()}` } });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).message, "Invalid or expired token");
  });

  for (const [name, bad] of [["expired", expiredToken], ["invalid", () => "not-a-token"]]) {
    test(`login becomes ${name} while the dashboard is open: logged out with a message`, async () => {
      const b = await openDashboard();
      b.storage.set("authToken", bad());
      await b.run("loadStats()");
      assertLoggedOut(b);
    });

    test(`page opened with an ${name} login: login form with a message, no endless retry`, async () => {
      const b = browser({ token: bad(), origin });
      await until(() => !b.storage.has("authToken"));
      await settleAll();
      assertLoggedOut(b);
      assert.equal(b.timeouts.some(t => t.ms === 5000), false, "no retry scheduled");
    });
  }

  test("after a login through the form, an expired login still shows the login form", async () => {
    const b = await openDashboard();
    b.get("authModal").style.display = "none"; // what handleLogin() does
    b.storage.set("authToken", expiredToken());
    await b.run("loadStats()");
    assertLoggedOut(b);
  });

  test("other actions log out too (adding a site)", async () => {
    const b = await openDashboard();
    b.storage.set("authToken", expiredToken());
    b.get("siteInput").value = "https://a.test/";
    await b.run("addSite()");
    assertLoggedOut(b);
  });

  test("a 403 about something else does not log out", async () => {
    const b = await openDashboard();
    for (const body of [{ success: false, message: "Signups are currently closed." }, {}]) {
      stats403 = body;
      await b.run("loadStats()");
      assert.equal(b.storage.has("authToken"), true, "still logged in");
      assert.equal(b.intervals.size, 1);
      assert.match(b.get("lastUpdated").innerText, /retrying/);
    }
    stats403 = null;
    await b.run("loadStats()");
    assert.doesNotMatch(b.get("lastUpdated").innerText, /retrying/);
  });

  test("a late rejection of an old login does not end a new one", async () => {
    let release;
    const b = browser({ routes: { ...me, "/stats": () => new Promise(r => { release = () => r({ status: 403, body: { message: "Invalid or expired token" } }); }) } });
    await settleAll();
    b.storage.set("authToken", "new-login");
    release();
    await settleAll();
    assert.equal(b.storage.get("authToken"), "new-login");
    assert.equal(b.intervals.size, 1);
  });

  test("page opened with the login of a deleted account: login form, no endless retry", async () => {
    deleted = true;
    const b = browser({ token: generateToken(USER), origin });
    await until(() => !b.storage.has("authToken"));
    deleted = false;
    assertLoggedOut(b);
  });
});

describe("site details: one set of figures for the chosen timeframe", () => {
  const USER = "cccccccccccccccccccccccc";
  const SITE = "https://shop.example/";
  const ago = m => new Date(Date.now() - m * 60_000);
  let server, origin;
  const seen = [];

  before(async () => {
    process.env.JWT_SECRET = "dashboard-test-secret-".padEnd(48, "z");
    const logs = [];
    for (let m = 3 * 24 * 60; m >= 0; m -= 30) {
      const down = m >= 2 * 24 * 60 && m < 2 * 24 * 60 + 90; // one 90-minute outage two days ago
      logs.push({ userId: USER, website: SITE, messagetype: down ? "down" : "up", success: !down, statusCode: down ? 503 : 200,
        errorType: down ? "server_error" : undefined, responseTime: down ? 900 : 120, rating: "excellent", sslExpiryDays: 80, dnsResolutionTime: 7, timestamp: ago(m) });
    }
    const app = express();
    app.use((req, res, next) => { seen.push(req.url); next(); });
    const service = createMonitoringService({ Log: createFakeModel(logs), Site: createFakeModel([{ userId: USER, website: SITE }]) });
    registerMonitoringRoutes(app, { service, authenticateToken, addSite: async () => ({ success: true }), removeSite: async () => ({ success: true }) });
    app.use((req, res) => res.json({ success: true, history: [], monitors: [], user: { username: "carol" } }));
    server = await new Promise(r => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => { server.closeAllConnections(); server.close(); });

  const until = async fn => {
    for (let i = 0; i < 300 && !fn(); i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(fn(), "condition not reached");
  };
  const count = (text, part) => text.split(part).length - 1;

  async function openDetails() {
    const b = browser({ token: generateToken(USER), origin });
    await until(() => b.intervals.size === 1);
    seen.length = 0;
    b.run(`showDrawer(${JSON.stringify(SITE)})`);
    await until(() => /Uptime \(24h\)/.test(b.get("siteStats").innerHTML) && /outage|No outages/.test(b.get("incidentTimeline").innerHTML));
    return b;
  }

  test("no repeated figures: the old report cards are gone; cards, coverage, chart and timeline remain", async () => {
    const b = await openDetails();
    const page = b.get("drawerContent").innerHTML;
    const cards = b.get("siteStats").innerHTML;
    assert.doesNotMatch(page, /Timeframe Report|reportSummary/);
    for (const label of ["Uptime (24h)", "Avg Response", "Min / Max", "Incidents", "Up / Down / Unknown (24h)", "Server Errors", "Slow Requests", "SSL", "DNS Time (24h)"]) {
      assert.equal(count(cards, label + "<"), 1, label + " shown exactly once");
    }
    assert.match(page, /data-range="24h"[\s\S]*data-range="7d"[\s\S]*data-range="30d"[\s\S]*Download PDF/, "timeframe selector and PDF button");
    assert.match(page, /latencyChart/, "response time chart");
    assert.match(page, /incidentTimeline/, "incident timeline");
    assert.match(b.get("siteCoverage").innerHTML, /Monitored for/, "monitoring coverage");
    assert.ok(seen.some(u => u.startsWith("/api/report/") && u.endsWith("range=24h")));
    assert.ok(seen.some(u => u.startsWith("/api/incidents/") && u.endsWith("range=24h")));
  });

  test("changing the timeframe updates the cards, coverage, incident timeline and the PDF range", async () => {
    const b = await openDetails();
    assert.match(b.get("incidentTimeline").innerHTML, /No outages in the last 24 hours/);
    assert.match(b.get("siteStats").innerHTML, /Incidents<\/div><div class="drawer-stat-value">0</);
    seen.length = 0;
    await b.run("loadSiteReport(currentDrawerSite, '7d')");
    await until(() => /last 7 days/.test(b.get("incidentTimeline").innerHTML));
    const cards = b.get("siteStats").innerHTML;
    assert.match(cards, /Uptime \(7d\)/);
    assert.match(cards, /Incidents<\/div><div class="drawer-stat-value">1</, "the outage of two days ago is counted");
    assert.match(b.get("incidentTimeline").innerHTML, /1 outage in the last 7 days/);
    assert.match(b.get("siteCoverage").innerHTML, /Monitored for .* of the last 7 days/, "only 3 of the 7 days were monitored");
    assert.ok(seen.includes(`/api/report/${encodeURIComponent(SITE)}?range=7d`));
    assert.ok(seen.includes(`/api/incidents/${encodeURIComponent(SITE)}?range=7d`));
    assert.equal(b.run("getCurrentReportRange()"), "7d", "the PDF button downloads the chosen timeframe");
  });

  test("the chart says it shows the latest checks, not the chosen timeframe; the selected button is marked", async () => {
    const b = await openDetails();
    const page = b.get("drawerContent").innerHTML;
    assert.match(page, /Response Time · latest \d+ checks/);
    assert.match(page, /not a 24h, 7d or 30d trend and does not change with the timeframe/);
    assert.match(page, /data-range="24h"[^>]*|aria-pressed="true" data-range="24h"/);
    assert.match(page, /aria-pressed="true" data-range="24h"/);
    assert.match(page, /aria-pressed="false" data-range="7d"/);
  });

  test("an answer for an earlier choice that arrives late does not replace the current one", async () => {
    const answers = {};
    const b = browser({ routes: {
      ...me,
      "/stats": () => ({ status: 200, body: { [SITE]: { hasData: true, latencyHistory: [], sslExpiryDays: 80, avgDnsTime: 7 } } }),
      [`/api/report/${encodeURIComponent(SITE)}`]: () => new Promise(r => { answers.report = answers.report || []; answers.report.push(r); }),
      [`/api/incidents/${encodeURIComponent(SITE)}`]: () => new Promise(r => { answers.inc = answers.inc || []; answers.inc.push(r); })
    } });
    await settleAll();
    b.run(`showDrawer(${JSON.stringify(SITE)})`); await settleAll(); // 24h requested
    b.run("loadSiteReport(currentDrawerSite, '30d')"); await settleAll();
    b.run("loadSiteReport(currentDrawerSite, '7d')"); await settleAll();
    const report = range => ({ status: 200, body: { success: true, range, timeframeLabel: range, hasData: true, uptime: 99, totalIncidents: 0, fullyCovered: true, unknownMs: 0 } });
    const inc = label => ({ status: 200, body: { success: true, timeframeLabel: label, incidents: [], totalIncidents: 0 } });
    answers.report[2](report("7d")); answers.inc[2](inc("last 7 days")); await settleAll();
    answers.report[1](report("30d")); answers.inc[1](inc("last 30 days")); answers.report[0](report("24h")); answers.inc[0](inc("last 24 hours")); await settleAll();
    assert.match(b.get("siteStats").innerHTML, /Uptime \(7d\)/);
    assert.match(b.get("incidentTimeline").innerHTML, /last 7 days/);
    assert.equal(b.run("getCurrentReportRange()"), "7d");
  });

  test("a report that fails says so instead of showing old figures", async () => {
    const b = browser({ routes: { ...me,
      "/stats": () => ({ status: 200, body: { [SITE]: { hasData: true, latencyHistory: [] } } }),
      [`/api/report/${encodeURIComponent(SITE)}`]: () => ({ status: 500, body: { success: false } })
    } });
    await settleAll();
    await b.run(`showDrawer(${JSON.stringify(SITE)})`); await settleAll();
    assert.match(b.get("siteStats").innerHTML, /Could not load the 24h figures/);
  });
});

describe("dashboard startup login check", () => {
  test("a startup check that never gets an answer is given up after 15 s and retried", async () => {
    const b = browser({ routes: { "/api/auth/me": () => new Promise(() => {}) } });
    await settleAll();
    b.timeouts.find(t => t.ms === 15000).fn();
    await settleAll();
    assert.equal(b.storage.get("authToken"), "tok");
    assert.match(b.get("loginError").textContent, /Retrying/);
    assert.ok(b.timeouts.some(t => t.ms === 5000), "retry scheduled");
  });

  test("a network error at startup keeps the saved login and retries in 5 s", async () => {
    const b = browser({ routes: { "/api/auth/me": () => new TypeError("Failed to fetch") } });
    await settleAll();
    assert.equal(b.storage.get("authToken"), "tok");
    assert.match(b.get("loginError").textContent, /Retrying/);
    assert.ok(b.timeouts.some(t => t.ms === 5000), "retry scheduled");
  });

  test("a server error at startup also keeps the login", async () => {
    const b = browser({ routes: { "/api/auth/me": () => ({ status: 502 }) } });
    await settleAll();
    assert.equal(b.storage.get("authToken"), "tok");
  });

  test("a 401 at startup removes the saved login", async () => {
    const b = browser({ routes: { "/api/auth/me": () => ({ status: 401, body: { success: false } }) } });
    await settleAll();
    assert.equal(b.storage.has("authToken"), false);
    assert.equal(b.intervals.size, 0);
    assert.match(b.get("loginError").textContent, /session has expired/);
  });
});
