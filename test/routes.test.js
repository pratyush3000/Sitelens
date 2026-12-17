// HTTP-level tests: real Express app + real JWT middleware + route modules, with in-memory models
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";

import { generateToken, authenticateToken } from "../utils/auth.js";
import { createMonitoringService } from "../services/monitoringService.js";
import { registerMonitoringRoutes } from "../routes/monitoringRoutes.js";
import { registerAdminRoutes } from "../routes/adminRoutes.js";
import { createFakeModel } from "./helpers/fakeModel.js";

process.env.JWT_SECRET = "route-test-secret-".padEnd(48, "z");

const ALICE = "aaaaaaaaaaaaaaaaaaaaaaaa";
const BOB = "bbbbbbbbbbbbbbbbbbbbbbbb";
const SHARED = "https://shared.example.com";
const minutesAgo = m => new Date(Date.now() - m * 60_000);

function seedLogs() {
  return [
    { userId: ALICE, website: SHARED, messagetype: "up", success: true, statusCode: 200, responseTime: 100, rating: "excellent", timestamp: minutesAgo(30) },
    { userId: ALICE, website: "https://alice-only.example.com", messagetype: "up", success: true, statusCode: 200, responseTime: 150, timestamp: minutesAgo(20) },
    { userId: BOB, website: SHARED, messagetype: "down", success: false, errorType: "down", error: "bob secret error", responseTime: 9000, timestamp: minutesAgo(25) },
    { userId: BOB, website: "https://bob-only.example.com", messagetype: "up", success: true, statusCode: 200, responseTime: 300, timestamp: minutesAgo(10) },
    { userId: BOB, website: "https://bob.example.com/blog", messagetype: "up", success: true, statusCode: 200, responseTime: 300, timestamp: minutesAgo(5) }
  ];
}
function seedSites() {
  return [
    { userId: ALICE, website: SHARED },
    { userId: ALICE, website: "https://alice-only.example.com" },
    { userId: BOB, website: SHARED },
    { userId: BOB, website: "https://bob-only.example.com" },
    { userId: BOB, website: "https://bob.example.com/blog" }
  ];
}

let server, baseUrl, Log, Site, adminCalls;

function buildApp() {
  Log = createFakeModel(seedLogs());
  Site = createFakeModel(seedSites());
  adminCalls = [];
  const service = createMonitoringService({ Log, Site });
  const app = express();
  app.use(express.json());
  registerMonitoringRoutes(app, {
    service,
    authenticateToken,
    addSite: async (url) => ({ success: true, message: "Monitoring started", url }),
    removeSite: (url, userId) => service.removeSite(url, userId)
  });
  registerAdminRoutes(app, {
    dataCleanup: { getCleanupStats: () => ({ totalEntries: 0 }), cleanupData: async () => adminCalls.push("cleanup") },
    cleanupOrphanedData: async () => adminCalls.push("orphans"),
    runAIVisibilityChecks: async () => adminCalls.push("ai"),
    getNotificationStats: async () => ({ pending: 2, sending: 0, sent: 7, failed: 1, expired: 0, oldestPendingAt: new Date(Date.now() - 90_000) })
  });
  return app;
}

async function call(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

const aliceToken = () => generateToken(ALICE);
const bobToken = () => generateToken(BOB);
const enc = s => encodeURIComponent(s);

describe("monitoring and admin routes", () => {
  before(async () => {
    server = buildApp().listen(0);
    await new Promise(r => server.once("listening", r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());
  beforeEach(() => {
    // fresh data for each test, same server
    Log.store.splice(0, Log.store.length, ...seedLogs());
    Site.store.splice(0, Site.store.length, ...seedSites());
    Log.calls.length = 0;
    Site.calls.length = 0;
    adminCalls.length = 0;
    delete process.env.ADMIN_API_KEY;
    delete process.env.CRON_API_KEY;
  });

  describe("authentication required", () => {
    for (const [method, path] of [
      ["GET", "/stats"],
      ["POST", "/collect"],
      ["POST", "/api/add-site"],
      ["POST", "/api/remove-site"],
      ["GET", `/api/incidents/${enc(SHARED)}`],
      ["GET", `/api/report/${enc(SHARED)}`],
      ["GET", `/api/report/${enc(SHARED)}/download`]
    ]) {
      test(`${method} ${path.split("/").slice(0, 3).join("/")} without a token → 401`, async () => {
        const { status } = await call(method, path, { body: method === "POST" ? {} : undefined });
        assert.equal(status, 401);
      });
    }
  });

  describe("user data isolation", () => {
    test("/stats returns only the caller's sites", async () => {
      const { status, body } = await call("GET", "/stats", { token: aliceToken() });
      assert.equal(status, 200);
      assert.deepEqual(Object.keys(body).sort(), ["https://alice-only.example.com", SHARED].sort());
      // Bob's DOWN log on the shared URL must not affect Alice's numbers
      assert.equal(body[SHARED].uptimePercent, "100.00");
      assert.equal(body[SHARED].failures, 0);
    });

    test("/stats ignores a huge limit and caps it", async () => {
      const { status } = await call("GET", "/stats?limit=99999999", { token: aliceToken() });
      assert.equal(status, 200);
      const findCall = Log.calls.filter(c => c.op === "find").at(-1);
      assert.equal(String(findCall.filter.userId), ALICE);
    });

    test("report for another user's site returns no data", async () => {
      const { body } = await call("GET", `/api/report/${enc("https://bob-only.example.com")}`, { token: aliceToken() });
      assert.equal(body.success, true);
      assert.match(body.summary, /no data/);
    });

    test("incidents only include the caller's logs", async () => {
      const alice = await call("GET", `/api/incidents/${enc(SHARED)}`, { token: aliceToken() });
      assert.deepEqual(alice.body.incidents, []);
      const bob = await call("GET", `/api/incidents/${enc(SHARED)}`, { token: bobToken() });
      assert.equal(bob.body.incidents.length, 1);
      assert.equal(bob.body.incidents[0].error, "bob secret error");
    });

    test("/collect stores the log for the authenticated user, ignoring a spoofed userId", async () => {
      const { status } = await call("POST", "/collect", {
        token: aliceToken(),
        body: { website: "https://spoof.example.com", userId: BOB, messagetype: "up", success: true }
      });
      assert.equal(status, 200);
      const stored = Log.store.find(l => l.website === "https://spoof.example.com");
      assert.equal(String(stored.userId), ALICE);
    });
  });

  describe("website deletion", () => {
    test("removing a shared URL deletes only the caller's site and logs", async () => {
      const { status, body } = await call("POST", "/api/remove-site", { token: aliceToken(), body: { url: "shared.example.com" } });
      assert.equal(status, 200);
      assert.equal(body.success, true);
      assert.equal(body.removedSite, true);
      assert.equal("candidates" in body, false, "internal candidates list is not exposed");

      assert.equal(Site.store.some(s => s.userId === ALICE && s.website === SHARED), false);
      assert.equal(Site.store.some(s => s.userId === BOB && s.website === SHARED), true, "Bob's site survives");
      assert.equal(Log.store.some(l => l.userId === BOB && l.website === SHARED), true, "Bob's logs survive");
    });

    test("a URL the caller does not monitor deletes nothing (no hostname fallback) → 404", async () => {
      // Alice does not monitor bob.example.com; an old hostname fallback used to delete by host
      const { status, body } = await call("POST", "/api/remove-site", { token: aliceToken(), body: { url: "https://bob.example.com/other" } });
      assert.equal(status, 404);
      assert.equal(body.success, false);
      assert.equal(body.removedSite, false);
      assert.match(body.message, /exact URL/);
      assert.equal(Site.store.some(s => s.website === "https://bob.example.com/blog"), true);
      assert.equal(Log.store.some(l => l.website === "https://bob.example.com/blog"), true);
    });

    test("another path on the caller's own host does not delete the caller's site", async () => {
      const { status, body } = await call("POST", "/api/remove-site", { token: bobToken(), body: { url: "https://bob.example.com/other" } });
      assert.equal(status, 404);
      assert.equal(body.removedSite, false);
      assert.equal(Site.store.some(s => s.website === "https://bob.example.com/blog"), true);
      assert.equal(Log.store.some(l => l.website === "https://bob.example.com/blog"), true);
    });

    describe("several URLs on the same domain", () => {
      const SAME_HOST = [
        "https://multi.example.com",          // root, legacy stored form (no trailing slash)
        "https://multi.example.com:8443/",
        "https://multi.example.com/api",
        "https://multi.example.com/API",
        "https://multi.example.com/api/health",
        "https://multi.example.com/api?v=2",
        "http://multi.example.com:8080/status"
      ];
      const seedMulti = () => {
        for (const owner of [ALICE, BOB]) {
          for (const website of SAME_HOST) {
            Site.store.push({ userId: owner, website });
            Log.store.push({ userId: owner, website, messagetype: "up", success: true, statusCode: 200, responseTime: 100, timestamp: minutesAgo(3) });
          }
        }
      };
      const remaining = owner => Site.store.filter(s => s.userId === owner && s.website.includes("multi.example.com")).map(s => s.website).sort();
      const remainingLogs = owner => Log.store.filter(l => l.userId === owner && l.website.includes("multi.example.com")).map(l => l.website).sort();

      for (const [input, target] of [
        ["https://multi.example.com/api", "https://multi.example.com/api"],
        ["https://multi.example.com/API", "https://multi.example.com/API"],
        ["https://multi.example.com/api?v=2", "https://multi.example.com/api?v=2"],
        ["https://multi.example.com/api/health", "https://multi.example.com/api/health"],
        ["https://multi.example.com:8443/", "https://multi.example.com:8443/"],
        ["MULTI.example.com:8443", "https://multi.example.com:8443/"],
        ["http://multi.example.com:8080/status", "http://multi.example.com:8080/status"],
        ["https://multi.example.com", "https://multi.example.com"],
        ["multi.example.com/", "https://multi.example.com"]
      ]) {
        test(`removing ${input} deletes only ${target}, only for the caller`, async () => {
          seedMulti();
          const { status, body } = await call("POST", "/api/remove-site", { token: aliceToken(), body: { url: input } });
          assert.equal(status, 200);
          assert.equal(body.success, true);
          assert.equal(body.removedSite, true);
          assert.equal(body.removedLogs, 1);
          const expected = SAME_HOST.filter(u => u !== target).sort();
          assert.deepEqual(remaining(ALICE), expected, "every other URL on the host is kept");
          assert.deepEqual(remainingLogs(ALICE), expected, "every other URL keeps its logs");
          assert.deepEqual(remaining(BOB), [...SAME_HOST].sort(), "the other user's copies are untouched");
          assert.deepEqual(remainingLogs(BOB), [...SAME_HOST].sort());
        });
      }

      for (const input of ["https://multi.example.com/ap", "https://multi.example.com/api/", "https://multi.example.com:9999/",
        "https://multi.example.com/api?v=3", "https://multi.example.com/Api", "http://multi.example.com/status", "https://multi.example.co"]) {
        test(`near-miss ${input} deletes nothing`, async () => {
          seedMulti();
          const { status, body } = await call("POST", "/api/remove-site", { token: aliceToken(), body: { url: input } });
          assert.equal(status, 404);
          assert.equal(body.success, false);
          assert.deepEqual(remaining(ALICE), [...SAME_HOST].sort());
          assert.deepEqual(remainingLogs(ALICE), [...SAME_HOST].sort());
        });
      }

      test("delete queries use only exact values (no regex, no pattern)", async () => {
        seedMulti();
        await call("POST", "/api/remove-site", { token: aliceToken(), body: { url: "https://multi.example.com/api" } });
        const deletes = [...Site.calls, ...Log.calls].filter(c => c.op === "deleteMany");
        assert.equal(deletes.length, 2);
        for (const { filter } of deletes) {
          assert.deepEqual(Object.keys(filter).sort(), ["userId", "website"]);
          assert.deepEqual(filter.website, { $in: ["https://multi.example.com/api"] });
          assert.equal(String(filter.userId), ALICE);
        }
      });
    });

    test("every delete query is scoped to the caller", async () => {
      await call("POST", "/api/remove-site", { token: aliceToken(), body: { url: "https://nothing-here.example.com" } });
      const deletes = [...Site.calls, ...Log.calls].filter(c => c.op === "deleteMany");
      assert.ok(deletes.length >= 2);
      for (const { filter } of deletes) assert.equal(String(filter.userId), ALICE);
    });

    test("missing URL → 400", async () => {
      const { status } = await call("POST", "/api/remove-site", { token: aliceToken(), body: {} });
      assert.equal(status, 400);
    });
  });

  describe("admin and cron endpoints", () => {
    const adminEndpoints = [["GET", "/cleanup-stats"], ["POST", "/cleanup"], ["POST", "/cleanup-orphans"], ["GET", "/admin/notifications"]];

    for (const [method, path] of adminEndpoints) {
      test(`${method} ${path} is disabled (503) when ADMIN_API_KEY is not set`, async () => {
        assert.equal((await call(method, path)).status, 503);
      });

      test(`${method} ${path} rejects a wrong key and a user JWT (401)`, async () => {
        process.env.ADMIN_API_KEY = "admin-key-123";
        assert.equal((await call(method, path, { headers: { "x-admin-key": "nope" } })).status, 401);
        assert.equal((await call(method, path, { token: aliceToken() })).status, 401);
      });
    }

    test("POST /cleanup runs with the correct admin key", async () => {
      process.env.ADMIN_API_KEY = "admin-key-123";
      const { status } = await call("POST", "/cleanup", { headers: { "x-admin-key": "admin-key-123" } });
      assert.equal(status, 200);
      assert.deepEqual(adminCalls, ["cleanup"]);
    });

    test("GET /admin/notifications returns outbox counts only (no addresses, websites or error texts)", async () => {
      process.env.ADMIN_API_KEY = "admin-key-123";
      const { status, body } = await call("GET", "/admin/notifications", { headers: { "x-admin-key": "admin-key-123" } });
      assert.equal(status, 200);
      assert.deepEqual(Object.keys(body).sort(), ["expired", "failed", "oldestPendingAgeMs", "pending", "sending", "sent"]);
      assert.equal(body.pending, 2);
      assert.equal(body.failed, 1);
      assert.ok(body.oldestPendingAgeMs >= 90_000);
    });

    test("POST /trigger-ai-checks is disabled without CRON_API_KEY and does not run", async () => {
      assert.equal((await call("POST", "/trigger-ai-checks")).status, 503);
      assert.deepEqual(adminCalls, []);
    });

    test("POST /trigger-ai-checks requires the x-cron-key header", async () => {
      process.env.CRON_API_KEY = "cron-key-456";
      assert.equal((await call("POST", "/trigger-ai-checks", { headers: { "x-cron-key": "bad" } })).status, 401);
      assert.equal((await call("POST", "/trigger-ai-checks", { headers: { "x-cron-key": "cron-key-456" } })).status, 200);
      assert.deepEqual(adminCalls, ["ai"]);
    });
  });
});
