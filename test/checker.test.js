import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { createChecker, probe } from "../monitoring/checker.js";
import { createFakeModel } from "./helpers/fakeModel.js";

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
    assert.equal(r.logData.messagetype, "warn");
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
function setup({ statuses = [], owner = true, logs = [], siteExists = true, confirmations = 2 } = {}) {
  const website = "https://example.test/";
  const Log = createFakeModel(logs.map(l => ({ website, userId: "u1", ...l })));
  const Site = createFakeModel(siteExists ? [{ _id: "s1", website, userId: "u1" }] : []);
  const queue = [...statuses];
  const alerts = [];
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
    notifySiteOwner: async (userId, site, transition) => alerts.push(transition),
    downConfirmations: confirmations,
    log: quiet
  });
  const run = (signal) => checker.check({ key: "u1|" + website, id: "s1", website, userId: "u1" }, signal);
  return { checker, run, Log, Site, alerts, state };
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

  test("a failed log save sends no alert", async () => {
    const { run, Log, alerts } = setup({ statuses: [500, 500] });
    Log.failCreate = true;
    await run(); await run();
    assert.deepEqual(alerts, []);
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

  test("network errors count as down; timeouts are inconclusive", async () => {
    const timeout = Object.assign(new Error("timeout of 1ms exceeded"), { code: "ECONNABORTED" });
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    // each failing check consumes two entries: HEAD throws, then the GET fallback throws
    const { run, alerts, Log } = setup({ statuses: [refused, refused, timeout, timeout, refused, refused, timeout, timeout, 200] });
    await run(); // down 1
    await run(); // timeout: inconclusive, does not reset the count
    assert.deepEqual(alerts, []);
    await run(); // down 2 -> confirmed
    assert.deepEqual(alerts, ["down"]);
    await run(); // timeout during outage: nothing
    assert.equal(Log.store.at(-1).errorType, "timeout");
    await run(); // up
    assert.deepEqual(alerts, ["down", "recovered"]);
  });

  test("after a restart, one stored down log + one new down check confirms DOWN", async () => {
    const { run, alerts } = setup({
      statuses: [500],
      logs: [{ messagetype: "up", statusCode: 200, timestamp: new Date(1000) }, { messagetype: "down", statusCode: 500, timestamp: new Date(2000) }]
    });
    await run();
    assert.deepEqual(alerts, ["down"]);
  });

  test("after a restart during a confirmed outage, no repeated DOWN; recovery is still sent", async () => {
    const { run, alerts } = setup({
      statuses: [500, 200],
      logs: [{ messagetype: "down", statusCode: 500, timestamp: new Date(1000) }, { messagetype: "down", statusCode: 500, timestamp: new Date(2000) }]
    });
    await run();
    assert.deepEqual(alerts, []);
    await run();
    assert.deepEqual(alerts, ["recovered"]);
  });

  test("alerts are skipped if ownership is lost between saving and notifying", async () => {
    const { run, alerts, state, checker } = setup({ statuses: [500, 500] });
    await run();
    const original = checker.alertStates;
    assert.ok(original.size === 1);
    // lose ownership right after the save of the 2nd check
    const realIsOwner = state.owner;
    let calls = 0;
    Object.defineProperty(state, "owner", { get: () => (++calls <= 1 ? realIsOwner : false) });
    const r = await run();
    assert.equal(r.saved, true);
    assert.equal(r.alertSkipped, "not_owner");
    assert.deepEqual(alerts, []);
  });
});
