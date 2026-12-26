// The alert outbox on a real MongoDB: unique alert keys, atomic claiming by competing senders, lock expiry, counts.
// Runs only when TEST_MONGO_URI is set and its database name contains "test". Never point this at production.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import Log from "../models/Log.js";
import Notification from "../models/Notification.js";
import Site from "../models/Site.js";
import { createChecker } from "../monitoring/checker.js";
import { createMongoNotificationStore, createNotificationQueue } from "../monitoring/notificationQueue.js";

const uri = process.env.TEST_MONGO_URI;
const dbName = (() => {
  try {
    return new URL(uri).pathname.replace(/^\//, "");
  } catch {
    return "";
  }
})();
const enabled = Boolean(uri) && /test/i.test(dbName);
const quiet = { log() {}, warn() {}, error() {} };
const realClock = { now: () => Date.now(), setTimeout, clearTimeout };

describe("notification outbox on a real MongoDB", { skip: enabled ? false : "set TEST_MONGO_URI to a database whose name contains 'test'" }, () => {
  let conn, Model, store;
  const userId = new mongoose.Types.ObjectId();
  const START = new Date(Date.now() - 10 * 60_000);
  const queueFor = (ownerId, deliver, opts = {}) =>
    createNotificationQueue({ store, ownerId, deliver, clock: realClock, log: quiet, pollMs: 50, ...opts });
  const down = (website, extra = {}) => ({ type: "down", userId, website, episodeStart: START, detectedAt: new Date(START.getTime() + 20_000), ...extra });

  before(async () => {
    conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
    Model = conn.model("Notification", Notification.schema);
    await Model.deleteMany({});
    await Model.init(); // unique key index
    store = createMongoNotificationStore(Model);
  });
  after(async () => {
    await Model?.deleteMany({});
    await conn?.close();
  });

  test("the unique key index refuses a second copy of the same alert", async () => {
    const q = queueFor("A", async () => {});
    assert.equal((await q.enqueue(down("https://dup.test/"))).queued, true);
    assert.equal((await q.enqueue(down("https://dup.test/", { detectedAt: new Date() }))).duplicate, true);
    assert.equal(await Model.countDocuments({ website: "https://dup.test/" }), 1);
  });

  test("competing senders: every alert is delivered exactly once", async () => {
    await Model.deleteMany({});
    const producer = queueFor("P", async () => {});
    for (let i = 0; i < 30; i++) await producer.enqueue(down(`https://race${i}.test/`));
    const deliveries = [];
    const deliver = async row => {
      deliveries.push(row.key);
      await new Promise(r => setTimeout(r, 5));
    };
    const senders = ["A", "B", "C", "D", "E"].map(id => queueFor(id, deliver));
    await Promise.all(senders.map(s => s.drain()));
    await Promise.all(senders.map(s => s.drain()));
    assert.equal(deliveries.length, 30);
    assert.equal(new Set(deliveries).size, 30);
    assert.equal(await Model.countDocuments({ status: "sent" }), 30);
  });

  test("a lock left by a dead sender expires and the alert is taken over; the dead sender cannot overwrite the result", async () => {
    await Model.deleteMany({});
    const producer = queueFor("P", async () => {});
    await producer.enqueue(down("https://lock.test/"));
    const claimedByDead = await store.claim({ now: new Date(), ownerId: "dead", lockMs: 300 });
    assert.equal(claimedByDead.lockedBy, "dead");

    const sends = [];
    const b = queueFor("B", async row => sends.push(row.key));
    await b.drain();
    assert.deepEqual(sends, [], "still locked");
    await new Promise(r => setTimeout(r, 350));
    await b.drain();
    assert.equal(sends.length, 1, "taken over after the lock expired");
    assert.equal(await store.finish(claimedByDead.key, "dead", { status: "failed" }), false, "stale owner is ignored");
    assert.equal((await Model.findOne({ key: claimedByDead.key }).lean()).status, "sent");
  });

  test("RECOVERED waits for its DOWN on the real store, then follows it", async () => {
    await Model.deleteMany({});
    let failDown = true;
    const order = [];
    const q = queueFor("A", async (row, { downOutcome }) => {
      if (row.type === "down" && failDown) throw new Error("smtp down");
      order.push([row.type, downOutcome ?? null]);
    }, { retryDelaysMs: [200, 200, 200, 200] });
    await q.enqueue(down("https://order.test/"));
    await q.enqueue({ ...down("https://order.test/"), type: "recovered", detectedAt: new Date() });
    await q.drain();
    assert.deepEqual(order, []);
    assert.equal((await Model.findOne({ type: "recovered" }).lean()).status, "pending");
    failDown = false;
    await new Promise(r => setTimeout(r, 250));
    await q.drain();
    await new Promise(r => setTimeout(r, 1100));
    await q.drain();
    assert.deepEqual(order, [["down", null], ["recovered", "sent"]]);
  });

  test("waiting for the DOWN uses up nothing on the real store: RECOVERED still gets all its attempts", async () => {
    await Model.deleteMany({});
    const attempts = { down: 0, recovered: 0 };
    const q = queueFor("A", async row => { attempts[row.type]++; throw new Error("smtp down"); }, { retryDelaysMs: [1, 1, 1, 1] });
    await q.enqueue(down("https://wait.test/"));
    await q.enqueue({ ...down("https://wait.test/"), type: "recovered", detectedAt: new Date() });
    const isDown = { type: "down" };
    await Model.updateOne(isDown, { $set: { nextAttemptAt: new Date(Date.now() + 60_000) } }); // the DOWN is waiting for a retry
    for (let i = 0; i < 12; i++) {
      await q.drain();
      const r = await Model.findOneAndUpdate({ type: "recovered" }, { $set: { nextAttemptAt: new Date(0) } }, { new: true }).lean();
      assert.deepEqual([r.status, r.attempts, r.claims], ["pending", 0, 0]);
    }
    await Model.updateOne(isDown, { $set: { nextAttemptAt: new Date(0) } });
    for (let i = 0; i < 80 && (await Model.countDocuments({ status: "failed" })) < 2; i++) {
      await q.drain();
      await new Promise(r => setTimeout(r, 50));
    }
    assert.deepEqual(attempts, { down: 5, recovered: 5 });
    assert.equal(await Model.countDocuments({ status: "failed" }), 2);
  });

  test("open outage: exact website and user, newest outage, closed by its RECOVERED, read from the index", async () => {
    await Model.deleteMany({});
    const q = queueFor("A", async () => {});
    const X = "https://x.test/";
    const at = min => new Date(START.getTime() + min * 60_000);
    const start = async (extra = {}) => (await q.openOutage({ userId, website: X, ...extra }))?.getTime() ?? null;
    assert.equal(await start(), null);
    // Similar websites, also one that contains the separator of the key, and another user
    for (const website of ["https://x.test/shop", "https://x.test", "https://x.test/|2099", "https://xx.test/"]) await q.enqueue(down(website, { episodeStart: at(9) }));
    await q.enqueue(down(X, { userId: new mongoose.Types.ObjectId(), episodeStart: at(9) }));
    assert.equal(await start(), null);

    await q.enqueue(down(X));
    assert.equal(await start(), START.getTime());
    assert.equal(await start({ userId: String(userId) }), START.getTime());
    assert.equal(await start({ since: at(-1) }), START.getTime());
    assert.equal(await start({ since: at(1) }), null, "older than the current website");
    await q.enqueue({ ...down(X), type: "recovered" });
    assert.equal(await start(), null);
    await q.enqueue(down(X, { episodeStart: at(5) }));
    assert.equal(await start(), at(5).getTime());

    const prefix = `down|${userId}|${X}|`;
    const plan = JSON.stringify((await Model.find({ key: { $gte: prefix, $lt: `${prefix}~` }, website: X }).sort({ key: -1 }).limit(1).explain("executionStats")));
    assert.match(plan, /IXSCAN/);
    assert.doesNotMatch(plan, /COLLSCAN|"SORT"/);
  });

  test("restarts with customer records and records without a source: the same alerts as from our own checks alone", async () => {
    await Model.deleteMany({});
    const Logs = conn.model("Log", Log.schema);
    const Sites = conn.model("Site", Site.schema);
    const website = "https://restart.test/";
    const base = Date.now() - 3600_000;
    const time = min => new Date(base + min * 60_000);
    const record = (min, up, source) => ({
      website, userId, timestamp: time(min), messagetype: up ? "up" : "down", success: up, statusCode: up ? 200 : 503, responseTime: 5, ...(source && { source })
    });
    const range = (from, to, ...rest) => Array.from({ length: to - from }, (_, k) => record(from + k, ...rest));
    const q = queueFor("A", async () => {});
    const alerts = async () => (await Model.find().sort({ episodeStart: 1, type: 1 }).lean()).map(r => [r.type, r.episodeStart.getTime()]);
    // stored: records before the restart; reported: DOWN alerts that were sent; then a new process checks the website
    async function restart({ stored, reported = [], statuses }) {
      await Promise.all([Model.deleteMany({}), Logs.deleteMany({ website }), Sites.deleteMany({ website })]);
      const doc = await Sites.create({ website, userId, addedAt: time(-60) });
      await Logs.collection.insertMany(stored);
      for (const min of reported) await q.enqueue({ type: "down", userId, website, episodeStart: time(min), detectedAt: time(min + 1) });
      let status;
      const checker = createChecker({
        Log: Logs, Site: Sites, enqueueAlert: q.enqueue, openOutage: q.openOutage, log: quiet,
        http: async () => ({ status, data: { destroy() {} } }), resolveDns: async () => 1, sslLookup: async () => 60
      });
      for (status of statuses) {
        assert.equal((await checker.check({ id: doc._id, key: "k", website, userId, addedAt: doc.addedAt })).saved, true);
        await new Promise(r => setTimeout(r, 3)); // different timestamps
      }
      return alerts();
    }
    try {
      const near = list => list.map(([type, t]) => [type, Math.round((t - base) / 60_000)]);
      // Healthy; a customer sends 12 DOWN records
      assert.deepEqual(await restart({ stored: [...range(0, 12, true, "monitor"), ...range(12, 24, false, "collect")], statuses: [200, 200] }), []);
      // Down and reported; a customer sends 12 UP records
      assert.deepEqual(
        near(await restart({ stored: [...range(0, 5, true, "monitor"), ...range(5, 30, false, "monitor"), ...range(30, 42, true, "collect")], reported: [5], statuses: [503, 200, 200] })),
        [["down", 5], ["recovered", 5]]
      );
      // Everything stored by the old version: a reported outage goes on, an unreported "outage" proves nothing
      assert.deepEqual(near(await restart({ stored: [...range(0, 5, true), ...range(5, 30, false)], reported: [5], statuses: [503, 503, 200] })), [["down", 5], ["recovered", 5]]);
      assert.deepEqual(await restart({ stored: [...range(0, 5, true), ...range(5, 30, false)], statuses: [200, 200] }), []);
      assert.equal(await Logs.countDocuments({ website }), 32, "all records are still there");
    } finally {
      await Promise.all([Logs.deleteMany({ website }), Sites.deleteMany({ website })]);
    }
  });

  test("counts by status for internal diagnostics", async () => {
    await Model.deleteMany({});
    const q = queueFor("A", async () => {});
    await q.enqueue(down("https://c1.test/"));
    await q.enqueue(down("https://c2.test/"));
    await q.drain();
    await q.enqueue(down("https://c3.test/"));
    const c = await store.counts();
    assert.equal(c.sent, 2);
    assert.equal(c.pending, 1);
    assert.equal(c.failed, 0);
    assert.ok(c.oldestPendingAt instanceof Date);
  });
});
