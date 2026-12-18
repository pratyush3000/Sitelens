// Hanging websites, against real local sockets: a site that accepts the connection and never answers, a TLS
// handshake that never completes (connection phase), response headers that stall halfway (response phase), and a
// server that hangs on HEAD but answers GET. Checks that every check ends at its deadline as a failed "timeout"
// check, that the sockets are closed, that two failed checks in a row queue one DOWN alert, that the next answer
// queues RECOVERED, that the outbox delivers both, and that a hanging site does not hold up the other sites.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";

import { createChecker } from "../monitoring/checker.js";
import { createScheduler } from "../monitoring/scheduler.js";
import { createNotificationQueue, createMemoryNotificationStore } from "../monitoring/notificationQueue.js";
import { createFakeModel } from "./helpers/fakeModel.js";

const quiet = { log() {}, warn() {}, error() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const TIMEOUT = 600; // check deadline used in these tests (production: 15000 ms)

async function waitUntil(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(10);
  }
  return fn();
}

// TCP server that records its connections. onConnection(socket) decides what to (not) send.
async function tcpServer(onConnection) {
  const sockets = new Set();
  const stats = { opened: 0, closed: 0 };
  const server = net.createServer(socket => {
    stats.opened++;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.resume(); // read (and ignore) what the client sends, so the server notices when the client hangs up
    socket.on("close", () => {
      stats.closed++;
      sockets.delete(socket);
    });
    onConnection(socket);
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return {
    port: server.address().port,
    stats,
    open: () => sockets.size,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise(r => server.close(r));
    }
  };
}

function setupChecker(website, { checkTimeoutMs = TIMEOUT } = {}) {
  const Log = createFakeModel();
  const Site = createFakeModel([{ _id: "s1", website, userId: "u1" }]);
  const store = createMemoryNotificationStore();
  const delivered = [];
  const outbox = createNotificationQueue({ store, ownerId: "test", log: quiet, deliver: async row => delivered.push(row.type) });
  const checker = createChecker({ Log, Site, checkTimeoutMs, resolveDns: async () => 1, enqueueAlert: e => outbox.enqueue(e), log: quiet });
  const site = { key: "k1", id: "s1", website, userId: "u1" };
  return { Log, outbox, delivered, run: () => checker.check(site) };
}

describe("hanging websites (real sockets)", () => {
  const servers = [];
  after(async () => {
    for (const s of servers) await s.close();
  });

  test("a site that accepts connections but never responds: failed timeout check at the deadline, sockets closed", async () => {
    const srv = await tcpServer(() => {}); // reads nothing, writes nothing
    servers.push(srv);
    const { run } = setupChecker(`http://127.0.0.1:${srv.port}/`);
    const started = Date.now();
    const r = await run();
    const took = Date.now() - started;
    assert.ok(took >= TIMEOUT - 50 && took < TIMEOUT + 1000, `ended at the deadline (${took} ms)`);
    assert.equal(r.saved, true);
    assert.equal(r.logData.messagetype, "down");
    assert.equal(r.logData.success, false);
    assert.equal(r.logData.errorType, "timeout");
    assert.match(r.logData.error, /^Check timed out after 600ms \(no answer to the HEAD or GET request: connection, TLS or response headers stalled\)$/);
    assert.ok(srv.stats.opened >= 2, "HEAD and the GET fallback both connected");
    assert.ok(await waitUntil(() => srv.open() === 0, 2000), "every socket was closed by the checker");
  });

  test("connection phase: a TLS handshake that never completes is a timeout, and the socket is closed", async () => {
    const srv = await tcpServer(() => {}); // accepts TCP, never sends a TLS ServerHello
    servers.push(srv);
    const { run } = setupChecker(`https://127.0.0.1:${srv.port}/`);
    const started = Date.now();
    const r = await run();
    assert.ok(Date.now() - started < TIMEOUT + 1000);
    assert.equal(r.logData.errorType, "timeout");
    assert.equal(r.logData.messagetype, "down");
    assert.ok(await waitUntil(() => srv.open() === 0, 2000), "socket closed");
  });

  test("response phase: headers that stop halfway are a timeout, and the socket is closed", async () => {
    const srv = await tcpServer(socket => {
      socket.once("data", () => socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n")); // headers never finish
    });
    servers.push(srv);
    const { run } = setupChecker(`http://127.0.0.1:${srv.port}/`);
    const r = await run();
    assert.equal(r.logData.errorType, "timeout");
    assert.equal(r.logData.messagetype, "down");
    assert.ok(await waitUntil(() => srv.open() === 0, 2000), "socket closed");
  });

  test("a server that hangs on HEAD but answers GET is up, not down", async () => {
    const server = http.createServer((req, res) => {
      if (req.method === "HEAD") return; // hangs
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    servers.push({ close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); } });
    const { run } = setupChecker(`http://127.0.0.1:${server.address().port}/`, { checkTimeoutMs: 900 });
    const r = await run();
    assert.equal(r.logData.messagetype, "up");
    assert.equal(r.logData.statusCode, 200);
    assert.ok(r.logData.responseTime < 300, "response time is the GET's, not the HEAD wait");
  });

  test("a slow but healthy site (answers after 2/3 of the deadline) is up, not down", async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(req.method);
      setTimeout(() => {
        res.writeHead(200);
        res.end();
      }, 400); // deadline 600 ms; a GET is started next to HEAD after 200 ms and would also take 400 ms
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    servers.push({ close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); } });
    const { run } = setupChecker(`http://127.0.0.1:${server.address().port}/`);
    const r = await run();
    assert.equal(r.logData.messagetype, "up", "HEAD keeps its whole deadline: no false DOWN for a slow site");
    assert.equal(r.logData.statusCode, 200);
    assert.ok(r.logData.responseTime >= 380 && r.logData.responseTime < 600, `HEAD's own response time (${r.logData.responseTime} ms)`);
    assert.deepEqual(seen, ["HEAD", "GET"], "the GET was started next to the slow HEAD");
  });

  test("two hanging checks in a row queue one DOWN alert; the next answer queues RECOVERED; the outbox delivers both", async () => {
    let hang = true;
    const server = http.createServer((req, res) => {
      if (hang) return;
      res.writeHead(200);
      res.end();
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    servers.push({ close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); } });
    const { run, outbox, delivered, Log } = setupChecker(`http://127.0.0.1:${server.address().port}/`);

    const first = await run();
    assert.equal(first.transition, null, "one failed check is not an outage yet");
    const second = await run();
    assert.equal(second.transition, "down", "second consecutive failed check confirms DOWN");
    const third = await run();
    assert.equal(third.transition, null, "no repeated DOWN while still hanging");
    hang = false;
    const fourth = await run();
    assert.equal(fourth.transition, "recovered");
    assert.equal(fourth.logData.messagetype, "up");
    assert.deepEqual(Log.store.map(l => l.errorType ?? "ok"), ["timeout", "timeout", "timeout", "ok"]);

    await outbox.drain();
    assert.deepEqual(delivered, ["down", "recovered"], "DOWN then RECOVERED delivered once each");
    await outbox.drain();
    assert.deepEqual(delivered, ["down", "recovered"], "nothing sent twice");
  });

  test("one hanging site does not hold up the other sites", async () => {
    const hanging = await tcpServer(() => {});
    servers.push(hanging);
    const fast = http.createServer((req, res) => {
      res.writeHead(200);
      res.end();
    });
    await new Promise(r => fast.listen(0, "127.0.0.1", r));
    servers.push({ close: async () => { fast.closeAllConnections(); await new Promise(r => fast.close(r)); } });
    const fastUrl = i => `http://127.0.0.1:${fast.address().port}/site-${i}`;

    const docs = [{ _id: "h", website: `http://127.0.0.1:${hanging.port}/`, userId: "u1" }, ...[1, 2, 3, 4].map(i => ({ _id: `f${i}`, website: fastUrl(i), userId: "u1" }))];
    const Log = createFakeModel();
    const Site = createFakeModel(docs);
    // Deadline longer than the check interval: the hanging check is still running when the others are due again
    const checker = createChecker({ Log, Site, checkTimeoutMs: 1500, resolveDns: async () => 1, log: quiet });
    const scheduler = createScheduler({
      loadSites: async () => docs,
      runCheck: (site, signal) => checker.check(site, signal),
      intervalMs: 200,
      tickMs: 10,
      concurrency: 20,
      random: () => 0,
      log: quiet
    });
    scheduler.start();
    await sleep(1300);
    const during = Log.store.length;
    const hangingDone = Log.store.filter(l => l.website === docs[0].website).length;
    for (let i = 1; i <= 4; i++) {
      const n = Log.store.filter(l => l.website === fastUrl(i)).length;
      assert.ok(n >= 4, `fast site ${i} kept being checked every 200 ms while the hanging check was running (${n} checks)`);
    }
    assert.equal(hangingDone, 0, "the hanging check had not finished yet");
    assert.equal(scheduler.stats().inFlight <= 5, true);
    assert.ok(during > 0);
    await sleep(600);
    assert.equal(Log.store.filter(l => l.website === docs[0].website && l.errorType === "timeout").length, 1, "then it ended as a timeout");
    await scheduler.stop({ timeoutMs: 3000 });
    assert.ok(await waitUntil(() => hanging.open() === 0, 2000), "no socket left open");
  });
});
