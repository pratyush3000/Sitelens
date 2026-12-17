// Alert outbox: duplicates, time limits, retries, ordering of DOWN / RECOVERED, restarts and lease handling.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  createNotificationQueue, createMemoryNotificationStore, notificationKey, safeErrorText, RETRY_DELAYS_MS
} from "../monitoring/notificationQueue.js";
import { createFakeClock } from "./helpers/fakeClock.js";

const quiet = { log() {}, warn() {}, error() {} };
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 12, 12, 0);

function world({ deliver, ownerId = "A", store = createMemoryNotificationStore(), clock = createFakeClock(0), ...opts } = {}) {
  const delivered = [];
  const state = { owner: true, db: true };
  const queue = createNotificationQueue({
    store,
    ownerId,
    clock,
    wallNow: () => new Date(T0 + clock.now()),
    isOwner: () => state.owner,
    isDbReady: () => state.db,
    deliver: deliver || (async (row, { downOutcome }) => delivered.push([row.type, downOutcome ?? null])),
    log: quiet,
    ...opts
  });
  return { queue, store, clock, delivered, state };
}

const START = new Date(T0 - 10 * MIN);
const down = (extra = {}) => ({ type: "down", userId: "u1", website: "https://a.test/", episodeStart: START, detectedAt: new Date(START.getTime() + 20_000), error: "HTTP 503", statusCode: 503, ...extra });
const recovered = (extra = {}) => ({ ...down(), type: "recovered", detectedAt: new Date(T0 - 1000), ...extra });
const row = (store, type) => store.rows.find(r => r.type === type);

describe("outbox: queuing and duplicates", () => {
  test("the same alert of the same outage is stored once, however often it is queued", async () => {
    const { queue, store } = world();
    assert.deepEqual(await queue.enqueue(down()), { key: notificationKey("down", "u1", "https://a.test/", START), queued: true, duplicate: false });
    assert.equal((await queue.enqueue(down())).duplicate, true);
    assert.equal((await queue.enqueue(down({ detectedAt: new Date(T0) }))).duplicate, true, "re-detected later: same outage, same key");
    assert.equal(store.rows.length, 1);
    await queue.enqueue(down({ episodeStart: new Date(T0) }));
    assert.equal(store.rows.length, 2, "a new outage is a new alert");
  });

  test("a queued alert is sent once and marked sent", async () => {
    const { queue, store, clock, delivered } = world();
    queue.start();
    await queue.enqueue(down());
    await clock.advance(10);
    assert.deepEqual(delivered, [["down", null]]);
    assert.equal(row(store, "down").status, "sent");
    assert.equal(row(store, "down").attempts, 1);
    await clock.advance(10 * MIN);
    assert.equal(delivered.length, 1, "never sent twice");
    await queue.stop();
  });

  test("two senders sharing the outbox (lease handover overlap) deliver each alert once", async () => {
    const store = createMemoryNotificationStore();
    const clock = createFakeClock(0);
    const sends = [];
    const deliver = async row => { sends.push(row.key); await clock.sleep(500); };
    const a = world({ store, clock, ownerId: "A", deliver });
    const b = world({ store, clock, ownerId: "B", deliver });
    for (let i = 0; i < 5; i++) await a.queue.enqueue(down({ website: `https://s${i}.test/` }));
    a.queue.start();
    b.queue.start();
    await clock.advance(10_000);
    assert.equal(sends.length, 5);
    assert.equal(new Set(sends).size, 5);
    assert.ok(store.rows.every(r => r.status === "sent"));
    await Promise.all([a.queue.stop(), b.queue.stop()]);
  });
});

describe("outbox: slow and failing email never block, and are retried", () => {
  test("the retry list has exactly the delays that are used", () => {
    assert.deepEqual(RETRY_DELAYS_MS.map(d => d / MIN), [1, 2, 5, 15]);
  });

  test("a send that hangs is cut off at the time limit and retried later", async () => {
    let calls = 0;
    const { queue, store, clock } = world({ deliver: () => { calls++; return new Promise(() => {}); } });
    queue.start();
    await queue.enqueue(down());
    await clock.advance(19_000);
    assert.equal(row(store, "down").status, "sending");
    await clock.advance(1_000); // 20 s limit
    const r = row(store, "down");
    assert.equal(r.status, "pending");
    assert.equal(r.attempts, 1);
    assert.match(r.lastError, /timed out after 20000 ms/);
    assert.equal(new Date(r.nextAttemptAt).getTime(), T0 + 20_000 + RETRY_DELAYS_MS[0]);
    await clock.advance(RETRY_DELAYS_MS[0] + 5_000);
    assert.equal(calls, 2, "retried after 1 minute");
    await clock.advance(20_000);
    const s = queue.stop();
    await clock.advance(20_000);
    await s;
  });

  test("failures follow the retry schedule (1, 2, 5, 15 min) and give up after 5 attempts", async () => {
    const times = [];
    const { queue, store, clock } = world({ deliver: async () => { times.push(clock.now()); throw new Error("connect ETIMEDOUT smtp.gmail.com for owner@example.test"); } });
    queue.start();
    await queue.enqueue(down());
    await clock.advance(2 * 60 * MIN);
    const gaps = times.slice(1).map((t, i) => Math.round((t - times[i]) / MIN));
    assert.deepEqual(gaps, [1, 2, 5, 15]);
    const r = row(store, "down");
    assert.equal(r.status, "failed");
    assert.equal(r.attempts, 5);
    assert.doesNotMatch(r.lastError, /@/, "no email address is stored");
    assert.match(r.lastError, /ETIMEDOUT/);
    await queue.stop();
  });

  test("a permanent failure (owner has no email) is not retried", async () => {
    let calls = 0;
    const { queue, store, clock } = world({ deliver: async () => { calls++; throw Object.assign(new Error("site owner has no email address"), { permanent: true }); } });
    queue.start();
    await queue.enqueue(down());
    await clock.advance(60 * MIN);
    assert.equal(calls, 1);
    assert.equal(row(store, "down").status, "failed");
    await queue.stop();
  });

  test("a failing alert does not hold up other alerts", async () => {
    const delivered = [];
    const { queue, clock } = world({
      deliver: async r => {
        if (r.website === "https://broken.test/") throw new Error("boom");
        delivered.push(r.website);
      }
    });
    await queue.enqueue(down({ website: "https://broken.test/" }));
    await queue.enqueue(down({ website: "https://fine.test/", detectedAt: new Date(START.getTime() + 40_000) }));
    queue.start();
    await clock.advance(1000);
    assert.deepEqual(delivered, ["https://fine.test/"]);
    await queue.stop();
  });

  test("error text never contains email addresses", () => {
    assert.equal(safeErrorText(new Error("550 rejected: bob@example.test, x@y.z")), "550 rejected: <address>, <address>");
    assert.equal(safeErrorText(new Error("x".repeat(1000))).length, 300);
  });
});

describe("outbox: RECOVERED only after its DOWN", () => {
  test("RECOVERED waits while the DOWN of the same outage is still being retried, then follows it", async () => {
    let failDown = 2;
    const order = [];
    const { queue, store, clock } = world({
      deliver: async (r, { downOutcome }) => {
        if (r.type === "down" && failDown-- > 0) throw new Error("smtp down");
        order.push([r.type, downOutcome ?? null, Math.round(clock.now() / 1000)]);
      }
    });
    queue.start();
    await queue.enqueue(down());
    await clock.advance(1000);
    await queue.enqueue(recovered());
    await clock.advance(30_000);
    assert.equal(row(store, "recovered").status, "pending", "not sent while the DOWN is pending");
    assert.equal(row(store, "recovered").attempts, 0, "waiting is not a failed attempt");
    await clock.advance(10 * MIN);
    assert.deepEqual(order.map(o => o.slice(0, 2)), [["down", null], ["recovered", "sent"]]);
    assert.ok(order[1][2] > order[0][2], "RECOVERED after DOWN");
    await queue.stop();
  });

  for (const recoverAfterMin of [0.1, 0.5, 2, 20]) {
    test(`recovery ${recoverAfterMin} min after the DOWN, email broken: RECOVERED keeps its full own schedule`, async () => {
      const at = { down: [], recovered: [] };
      const { queue, store, clock } = world({ deliver: async r => { at[r.type].push(clock.now()); throw new Error("smtp down"); } });
      queue.start();
      await queue.enqueue(down());
      await clock.advance(recoverAfterMin * MIN);
      await queue.enqueue(recovered());
      await clock.advance(24 * 60 * MIN - 5 * MIN);
      const gaps = list => list.slice(1).map((t, i) => Math.round((t - list[i]) / MIN));
      assert.deepEqual(gaps(at.down), [1, 2, 5, 15]);
      assert.deepEqual(gaps(at.recovered), [1, 2, 5, 15], "first attempt plus four retries of its own");
      assert.ok(at.recovered[0] > at.down.at(-1), "starts only after the DOWN is settled");
      const r = row(store, "recovered");
      assert.deepEqual([r.status, r.attempts, r.claims, r.lastError], ["failed", 5, 5, "smtp down"]);
      await queue.stop();
    });
  }

  test("quick recovery, email back just before the last attempt: the outage summary is still delivered", async () => {
    const sent = [];
    const { queue, clock } = world({
      deliver: async (r, { downOutcome }) => {
        if (clock.now() < 40 * MIN) throw new Error("smtp down");
        sent.push([r.type, downOutcome]);
      }
    });
    queue.start();
    await queue.enqueue(down());
    await clock.advance(MIN / 2);
    await queue.enqueue(recovered());
    await clock.advance(3 * 60 * MIN);
    assert.deepEqual(sent, [["recovered", "failed"]]);
    await queue.stop();
  });

  test("DOWN failed for good: RECOVERED is sent as an outage summary (downOutcome failed)", async () => {
    const { queue, store, clock, delivered } = world({
      deliver: async (r, { downOutcome }) => {
        if (r.type === "down") throw new Error("smtp down");
        delivered.push([r.type, downOutcome]);
      }
    });
    queue.start();
    await queue.enqueue(down());
    await clock.advance(1000);
    await queue.enqueue(recovered());
    await clock.advance(2 * 60 * MIN);
    assert.equal(row(store, "down").status, "failed");
    assert.deepEqual(delivered, [["recovered", "failed"]]);
    assert.equal(row(store, "recovered").downOutcome, "failed");
    await queue.stop();
  });

  test("DOWN expired (older than 24 h): it is not sent, and RECOVERED is sent as an outage summary", async () => {
    const { queue, store, clock, delivered } = world();
    const oldStart = new Date(T0 - 30 * 60 * MIN);
    await queue.enqueue(down({ episodeStart: oldStart, detectedAt: new Date(oldStart.getTime() + 20_000) }));
    await queue.enqueue(recovered({ episodeStart: oldStart, detectedAt: new Date(T0 - 1000) }));
    queue.start();
    await clock.advance(5000);
    assert.equal(row(store, "down").status, "expired");
    assert.deepEqual(delivered, [["recovered", "expired"]]);
    await queue.stop();
  });

  test("RECOVERED for an outage whose DOWN was never queued (e.g. before this version) is an outage summary", async () => {
    const { queue, clock, delivered } = world();
    await queue.enqueue(recovered());
    queue.start();
    await clock.advance(1000);
    assert.deepEqual(delivered, [["recovered", "missing"]]);
    await queue.stop();
  });

  test("both alerts older than 24 h: nothing is sent", async () => {
    const { queue, store, clock, delivered } = world();
    const oldStart = new Date(T0 - 50 * 60 * MIN);
    await queue.enqueue(down({ episodeStart: oldStart, detectedAt: oldStart }));
    await queue.enqueue(recovered({ episodeStart: oldStart, detectedAt: new Date(T0 - 25 * 60 * MIN) }));
    queue.start();
    await clock.advance(5000);
    assert.deepEqual(delivered, []);
    assert.deepEqual(store.rows.map(r => r.status), ["expired", "expired"]);
    await queue.stop();
  });
});

describe("outbox: restarts and lease", () => {
  test("alerts queued before a restart are sent by the next process", async () => {
    const store = createMemoryNotificationStore();
    const clock = createFakeClock(0);
    const first = world({ store, clock, ownerId: "A" });
    await first.queue.enqueue(down()); // process A dies before its loop ever ran
    const second = world({ store, clock, ownerId: "B" });
    second.queue.start();
    await clock.advance(1000);
    assert.deepEqual(second.delivered, [["down", null]]);
    assert.equal(row(store, "down").status, "sent");
    await second.queue.stop();
  });

  test("a process that dies while sending: the next one sends after the 60 s lock expires; the dead one cannot overwrite it", async () => {
    const store = createMemoryNotificationStore();
    const clock = createFakeClock(0);
    let releaseA;
    const a = world({ store, clock, ownerId: "A", deliver: () => new Promise(resolve => { releaseA = resolve; }), sendTimeoutMs: 10 * 60 * MIN });
    a.queue.start();
    await a.queue.enqueue(down());
    await clock.advance(1000);
    assert.equal(row(store, "down").lockedBy, "A");
    a.state.owner = false; // A is frozen / gone

    const b = world({ store, clock, ownerId: "B" });
    b.queue.start();
    await clock.advance(30_000);
    assert.deepEqual(b.delivered, [], "locked by A");
    await clock.advance(40_000);
    assert.deepEqual(b.delivered, [["down", null]], "taken over after the lock expired");
    releaseA(); // A wakes up and finishes: its result is ignored (it no longer holds the lock)
    await clock.advance(10);
    assert.equal(row(store, "down").status, "sent");
    assert.equal(row(store, "down").attempts, 1);
    await b.queue.stop();
  });

  test("an alert whose sending keeps being interrupted is eventually marked failed", async () => {
    const store = createMemoryNotificationStore();
    const clock = createFakeClock(0);
    await world({ store, clock }).queue.enqueue(down());
    for (let i = 0; i < 9; i++) {
      const w = world({ store, clock, ownerId: `P${i}`, deliver: () => new Promise(() => {}), sendTimeoutMs: 10 * 60 * MIN });
      w.queue.start();
      await clock.advance(61_000);
      w.state.owner = false;
    }
    const last = world({ store, clock, ownerId: "Z" });
    last.queue.start();
    await clock.advance(61_000);
    assert.equal(row(store, "down").status, "failed");
    assert.match(row(store, "down").lastError, /interrupted too many times/);
    await last.queue.stop();
  });

  test("a process without the monitoring lease, or without a database, sends nothing", async () => {
    const { queue, clock, delivered, state } = world();
    state.owner = false;
    queue.start();
    await queue.enqueue(down());
    await clock.advance(30_000);
    assert.deepEqual(delivered, []);
    state.owner = true;
    state.db = false;
    await clock.advance(30_000);
    assert.deepEqual(delivered, []);
    state.db = true;
    await clock.advance(6_000);
    assert.deepEqual(delivered, [["down", null]]);
    await queue.stop();
  });

  test("stop() waits for the email being sent, at most the send time limit", async () => {
    const { queue, clock, store } = world({ deliver: () => new Promise(() => {}) });
    queue.start();
    await queue.enqueue(down());
    await clock.advance(1000);
    let stopped = false;
    const s = queue.stop().then(() => { stopped = true; });
    await clock.advance(10_000);
    assert.equal(stopped, false);
    await clock.advance(10_000);
    await s;
    assert.equal(stopped, true);
    assert.equal(row(store, "down").status, "pending", "unsent alert stays queued for the next process");
  });
});

describe("outbox: counts for internal diagnostics", () => {
  test("pending / sending / sent / failed / expired counts and the oldest pending alert", async () => {
    const { queue, store } = world();
    await queue.enqueue(down());
    await queue.enqueue(down({ website: "https://b.test/" }));
    store.rows[1].status = "sent";
    const c = await queue.refreshCounts(true);
    assert.equal(c.pending, 1);
    assert.equal(c.sent, 1);
    assert.equal(c.sending, 0);
    assert.equal(c.failed, 0);
    assert.equal(c.expired, 0);
    assert.equal(new Date(c.oldestPendingAt).getTime(), START.getTime() + 20_000);
    assert.deepEqual(Object.keys(c).sort(), ["expired", "failed", "oldestPendingAt", "pending", "sending", "sent", "updatedAt"]);
  });
});
