import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { createChecker, probe } from "../monitoring/checker.js";
import { createFakeModel } from "./helpers/fakeModel.js";
import { createNotificationQueue, createMemoryNotificationStore } from "../monitoring/notificationQueue.js";

const quiet = { log() {}, warn() {}, error() {} };

// ---------------- real HTTP against a local server ----------------
describe("probe against a real local server", () => {
  let server;
  let base;
  const stats = { endlessBytes: 0, endlessClosedAt: null, endlessStartedAt: null };

  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/ok") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        return res.end(req.method === "HEAD" ? undefined : "ok");
      }
      if (req.url === "/endless") {
        // Rejects HEAD; GET streams a body forever unless the client hangs up
        if (req.method === "HEAD") {
          res.writeHead(405);
          return res.end();
        }
        stats.endlessStartedAt = Date.now();
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        const chunk = Buffer.alloc(64 * 1024, 120);
        const timer = setInterval(() => {
          if (res.destroyed || res.writableEnded) return;
          res.write(chunk);
          stats.endlessBytes += chunk.length;
        }, 5);
        res.on("close", () => {
          clearInterval(timer);
          stats.endlessClosedAt = Date.now();
        });
        return;
      }
      if (req.url === "/hang") return; // never responds
      if (req.url === "/missing") {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(500);
      res.end();
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  });

  test("HEAD success is used directly", async () => {
    const r = await probe(`${base}/ok`);
    assert.equal(r.statusCode, 200);
    assert.equal(r.method, "HEAD");
  });

  test("HEAD rejected (405) falls back to GET and stops downloading the body right after the headers", async () => {
    const r = await probe(`${base}/endless`);
    assert.equal(r.statusCode, 200);
    assert.equal(r.method, "GET");
    // wait until the server notices the client hung up
    for (let i = 0; i < 100 && stats.endlessClosedAt === null; i++) await new Promise(res => setTimeout(res, 20));
    assert.ok(stats.endlessClosedAt !== null, "connection closed by the client");
    assert.ok(stats.endlessClosedAt - stats.endlessStartedAt < 1000, "closed within a second");
    const bytesAtClose = stats.endlessBytes;
    await new Promise(res => setTimeout(res, 200));
    assert.equal(stats.endlessBytes, bytesAtClose, "server stopped sending");
    assert.ok(bytesAtClose < 5 * 1024 * 1024, `downloaded far less than the endless body (${bytesAtClose} bytes)`);
  });

  test("the overall check deadline turns a hanging site into a timeout", async () => {
    const Log = createFakeModel();
    const Site = createFakeModel([{ _id: "s1", website: `${base}/hang`, userId: "u1" }]);
    const checker = createChecker({ Log, Site, checkTimeoutMs: 300, resolveDns: async () => 1, log: quiet });
    const started = Date.now();
    const r = await checker.check({ key: "k", id: "s1", website: `${base}/hang`, userId: "u1" });
    assert.ok(Date.now() - started < 2000, "returned promptly");
    assert.equal(r.saved, true);
    assert.equal(r.logData.errorType, "timeout");
    assert.equal(r.logData.messagetype, "down");
    assert.equal(r.logData.success, false);
  });

  test("an aborted check (lease lost / shutdown) cancels the request and saves nothing", async () => {
    const Log = createFakeModel();
    const Site = createFakeModel([{ _id: "s1", website: `${base}/hang`, userId: "u1" }]);
    const checker = createChecker({ Log, Site, checkTimeoutMs: 10_000, resolveDns: async () => 1, log: quiet });
    const controller = new AbortController();
    setTimeout(() => controller.abort(Object.assign(new Error("lease"), { reason: "lease_lost" })), 100);
    const started = Date.now();
    const r = await checker.check({ key: "k", id: "s1", website: `${base}/hang`, userId: "u1" }, controller.signal);
    assert.ok(Date.now() - started < 2000);
    assert.equal(r.skipped, "lease_lost");
    assert.equal(Log.store.length, 0);
  });
});

// ---------------- logic with fake HTTP ----------------
function setup({ statuses = [], owner = true, logs = [], siteExists = true, confirmations = 2, failEnqueue = 0 } = {}) {
  const website = "https://example.test/";
  const Log = createFakeModel(logs.map(l => ({ website, userId: "u1", ...l })));
  const Site = createFakeModel(siteExists ? [{ _id: "s1", website, userId: "u1" }] : []);
  const queue = [...statuses];
  // The real outbox (in memory, sender loop not started): alerts = queued alert types in order
  const store = createMemoryNotificationStore();
  const outbox = createNotificationQueue({ store, deliver: async () => {}, ownerId: "test", log: quiet });
  const alerts = [];
  let enqueueFailures = failEnqueue;
  const enqueueAlert = async event => {
    if (enqueueFailures > 0) {
      enqueueFailures--;
      throw new Error("simulated outbox write failure");
    }
    const r = await outbox.enqueue(event);
    if (r.queued) alerts.push(event.type);
    return r;
  };
  const state = { owner };
  const fakeHttp = async ({ method }) => {
    const next = queue.shift();
    if (next instanceof Error) throw next;
    // HEAD and GET answer the same so a >= 400 HEAD falls back to an identical GET
    if (method === "HEAD" && next >= 400) queue.unshift(next);
    return { status: next, data: { destroy() {} } };
  };
  const checker = createChecker({
    Log,
    Site,
    http: fakeHttp,
    resolveDns: async () => 5,
    sslLookup: async () => 90,
    isOwner: () => state.owner,
    enqueueAlert,
    downConfirmations: confirmations,
    log: quiet
  });
  const run = (signal) => checker.check({ key: "u1|" + website, id: "s1", website, userId: "u1" }, signal);
  return { checker, run, Log, Site, alerts, state, store };
}

describe("checker: saving and guards", () => {
  test("stores a log with classification, rating, DNS time and owner", async () => {
    const { run, Log } = setup({ statuses: [200] });
    const r = await run();
    assert.equal(r.saved, true);
    const saved = Log.store.at(-1);
    assert.equal(saved.messagetype, "up");
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.userId, "u1");
    assert.equal(saved.dnsResolutionTime, 5);
    assert.equal(saved.rating, "excellent");
  });

  test("a 404 is stored as a client error, not downtime", async () => {
    const { run, Log, alerts } = setup({ statuses: [404, 404, 404] });
    await run(); await run(); await run();
    assert.equal(Log.store.at(-1).errorType, "client_error");
    assert.deepEqual(alerts, []);
  });

  test("does not save or alert when this process no longer owns the lease", async () => {
    const { run, Log, alerts } = setup({ statuses: [500, 500], owner: false });
    assert.equal((await run()).skipped, "not_owner");
    assert.equal((await run()).skipped, "not_owner");
    assert.equal(Log.store.length, 0);
    assert.deepEqual(alerts, []);
  });

  test("does not save a log for a site that was removed during the check", async () => {
    const { run, Log } = setup({ statuses: [200], siteExists: false });
    assert.equal((await run()).skipped, "removed");
    assert.equal(Log.store.length, 0);
  });

  test("an already-aborted signal does nothing", async () => {
    const { run, Log } = setup({ statuses: [200] });
    const c = new AbortController();
    c.abort();
    assert.equal((await run(c.signal)).skipped, "aborted");
    assert.equal(Log.store.length, 0);
  });

  test("a failed log save: the alert is queued once and re-detecting it on the next check adds no duplicate", async () => {
    const { run, Log, alerts, store } = setup({ statuses: [500, 500, 500, 500] });
    await run(); // down 1 (saved)
    Log.failCreate = true;
    const r = await run(); // down 2: DOWN queued, then the log save fails
    assert.equal(r.saved, false);
    assert.deepEqual(alerts, ["down"]);
    Log.failCreate = false;
    await run(); // detects the same change again (state was not advanced): same key, no second row
    await run();
    assert.deepEqual(alerts, ["down"]);
    assert.equal(store.rows.length, 1);
  });

  test("an outbox write failure is retried on the next check (no lost alert, no duplicate)", async () => {
    const { run, alerts, store, Log } = setup({ statuses: [500, 500, 500, 500], failEnqueue: 1 });
    await run();
    const r = await run(); // DOWN detected, outbox write fails
    assert.equal(r.saved, true);
    assert.equal(r.alertQueueFailed, "down");
    assert.deepEqual(alerts, []);
    await run(); // detected again and queued
    await run();
    assert.deepEqual(alerts, ["down"]);
    assert.equal(store.rows.length, 1);
    assert.equal(store.rows[0].episodeStart.getTime(), Log.store[0].timestamp.getTime(), "the outage starts at its first failed check");
  });
});

describe("checker: alert confirmation", () => {
  test("DOWN is sent only after two consecutive failed checks; one success recovers", async () => {
    const { run, alerts } = setup({ statuses: [200, 500, 500, 500, 200, 200] });
    const transitions = [];
    for (let i = 0; i < 6; i++) transitions.push((await run()).transition);
    assert.deepEqual(transitions, [null, null, "down", null, "recovered", null]);
    assert.deepEqual(alerts, ["down", "recovered"]);
  });

  test("a single failed check between successes sends nothing", async () => {
    const { run, alerts } = setup({ statuses: [200, 500, 200, 500, 200] });
    for (let i = 0; i < 5; i++) await run();
    assert.deepEqual(alerts, []);
  });

  test("network errors and timeouts count as down; two in a row confirm DOWN, one answer recovers", async () => {
    const timeout = Object.assign(new Error("timeout of 1ms exceeded"), { code: "ECONNABORTED" });
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    // each failing check consumes two entries: HEAD throws, then the GET fallback throws
    const { run, alerts, Log } = setup({ statuses: [timeout, timeout, 200, refused, refused, timeout, timeout, timeout, timeout, 200] });
    await run(); // timeout: down 1
    assert.deepEqual(alerts, []);
    await run(); // up: count reset
    await run(); // refused: down 1
    assert.deepEqual(alerts, [], "a single failed check sends nothing");
    await run(); // timeout: down 2 -> confirmed
    assert.deepEqual(alerts, ["down"]);
    assert.equal(Log.store.at(-1).errorType, "timeout");
    assert.equal(Log.store.at(-1).messagetype, "down");
    await run(); // timeout during the outage: no second DOWN
    assert.deepEqual(alerts, ["down"]);
    await run(); // up
    assert.deepEqual(alerts, ["down", "recovered"]);
  });

  test("after a restart, one stored down log + one new down check confirms DOWN", async () => {
    const { run, alerts } = setup({
      statuses: [500],
      logs: [{ source: "monitor", messagetype: "up", statusCode: 200, timestamp: new Date(1000) }, { source: "monitor", messagetype: "down", statusCode: 500, timestamp: new Date(2000) }]
    });
    await run();
    assert.deepEqual(alerts, ["down"]);
  });

  test("after a restart during a confirmed outage, no repeated DOWN; recovery is still sent", async () => {
    const { run, alerts } = setup({
      statuses: [500, 200],
      logs: [{ source: "monitor", messagetype: "down", statusCode: 500, timestamp: new Date(1000) }, { source: "monitor", messagetype: "down", statusCode: 500, timestamp: new Date(2000) }]
    });
    await run();
    assert.deepEqual(alerts, []);
    await run();
    assert.deepEqual(alerts, ["recovered"]);
  });

  test("losing ownership before saving: nothing saved and nothing queued", async () => {
    const { run, alerts, state, Log } = setup({ statuses: [500, 500] });
    await run();
    state.owner = false;
    const r = await run();
    assert.equal(r.skipped, "not_owner");
    assert.equal(Log.store.length, 1);
    assert.deepEqual(alerts, []);
  });

  test("DOWN and RECOVERED of one outage carry the same outage start (first failed check)", async () => {
    const { run, store, Log } = setup({ statuses: [200, 500, 500, 500, 200] });
    for (let i = 0; i < 5; i++) await run();
    const firstDown = Log.store.find(l => l.messagetype === "down").timestamp.getTime();
    assert.deepEqual(store.rows.map(r => [r.type, r.episodeStart.getTime()]), [["down", firstDown], ["recovered", firstDown]]);
  });

  test("after a restart in a long outage (more than 10 stored failures), RECOVERED still matches the original outage start", async () => {
    const logs = [{ source: "monitor", messagetype: "up", statusCode: 200, timestamp: new Date(1000) }];
    for (let i = 0; i < 30; i++) logs.push({ source: "monitor", messagetype: "down", statusCode: 503, timestamp: new Date(2000 + i * 20_000) });
    const { run, store } = setup({ statuses: [503, 200], logs });
    await run(); // restored as confirmed down: no new DOWN
    assert.equal(store.rows.length, 0);
    await run(); // recovered
    assert.equal(store.rows.length, 1);
    assert.equal(store.rows[0].type, "recovered");
    assert.equal(store.rows[0].episodeStart.getTime(), 2000, "found the first failure of the outage, beyond the 10 replayed logs");
  });

});
