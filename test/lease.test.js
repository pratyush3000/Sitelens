import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { Lease, createMongoLeaseStore } from "../monitoring/lease.js";
import { createFakeClock } from "./helpers/fakeClock.js";
import { createMemoryLeaseStore } from "./helpers/memoryLeaseStore.js";

const quiet = { log() {}, warn() {}, error() {} };
const OPTS = { ttlMs: 30000, renewMs: 5000, validityMs: 20000, safetyMs: 1000 };

function setup() {
  const clock = createFakeClock(1_000_000);
  const store = createMemoryLeaseStore({ now: clock.now });
  const make = (ownerId, extra = {}) => {
    const events = [];
    const lease = new Lease({
      store, ownerId, clock, log: quiet, ...OPTS,
      onAcquired: e => events.push(["acquired", e]),
      onLost: r => events.push(["lost", r]),
      ...extra
    });
    return { lease, events };
  };
  return { clock, store, make };
}

describe("lease acquisition and renewal", () => {
  test("acquires an empty lease immediately with epoch 1 and keeps it by renewing", async () => {
    const { clock, store, make } = setup();
    const a = make("A");
    a.lease.start();
    await clock.advance(0);
    assert.equal(a.lease.isOwner(), true);
    assert.equal(a.lease.epoch, 1);
    await clock.advance(120_000);
    assert.equal(a.lease.isOwner(), true);
    assert.equal(store.doc.owner, "A");
    assert.deepEqual(a.events, [["acquired", 1]]);
  });

  test("a second worker cannot take a lease that is being renewed", async () => {
    const { clock, make } = setup();
    const a = make("A");
    const b = make("B");
    a.lease.start();
    await clock.advance(0);
    b.lease.start();
    await clock.advance(300_000);
    assert.equal(a.lease.isOwner(), true);
    assert.equal(b.lease.isOwner(), false);
    assert.deepEqual(b.events, []);
  });

  test("release on stop lets another worker take over at its next attempt, with a new epoch", async () => {
    const { clock, make } = setup();
    const a = make("A");
    const b = make("B");
    a.lease.start();
    await clock.advance(0);
    b.lease.start();
    await clock.advance(1000);
    await a.lease.stop();
    assert.equal(a.lease.isOwner(), false);
    await clock.advance(5000);
    assert.equal(b.lease.isOwner(), true);
    assert.equal(b.lease.epoch, 2);
  });

  test("stop() during an in-flight renewal never leaves the lease held", async () => {
    const { clock, store, make } = setup();
    let releaseReply;
    store.beforeReply = () => new Promise(r => { releaseReply = r; });
    const a = make("A");
    a.lease.start();
    await clock.advance(0);
    const stopping = a.lease.stop();
    releaseReply();
    await stopping;
    assert.equal(a.lease.isOwner(), false);
    assert.ok(store.doc.expiresAt <= clock.now(), "released (expired) in the store");
    await clock.advance(60_000);
    assert.equal(a.lease.isOwner(), false, "no re-acquire after stop");
  });

  test("rejects unsafe timing configuration", () => {
    const store = createMemoryLeaseStore({ now: () => 0 });
    assert.throws(() => new Lease({ store, ttlMs: 20000, validityMs: 20000, renewMs: 5000 }));
    assert.throws(() => new Lease({ store, ttlMs: 30000, validityMs: 20000, renewMs: 20000 }));
  });
});

describe("ownership window", () => {
  test("is measured from the last SUCCESSFUL renewal; failed renewals do not extend it", async () => {
    const { clock, store, make } = setup();
    const a = make("A");
    a.lease.start();
    await clock.advance(0);
    const lastSuccess = clock.now();
    store.fail = () => true;
    await clock.advance(19_900);
    assert.equal(a.lease.isOwner(), true, "still inside the 20s window");
    await clock.advance(100);
    assert.equal(clock.now() - lastSuccess, 20_000);
    assert.equal(a.lease.isOwner(), false, "window ended exactly 20s after the last successful renewal");
    assert.deepEqual(a.events.at(-1), ["lost", "expired"]);
  });

  test("a slow renewal reply cannot push the window past the server-side expiry", async () => {
    const { clock, store, make } = setup();
    const a = make("A");
    a.lease.start();
    await clock.advance(0);
    // Next renewal: request applied immediately (server expiry = sentAt + 30s) but the reply takes 12s
    store.beforeReply = () => clock.sleep(12_000);
    const sentAt = clock.now() + 5000;
    await clock.advance(5000 + 12_000);
    const serverExpiry = store.doc.expiresAt;
    assert.equal(serverExpiry, sentAt + 30_000);
    assert.equal(a.lease.validUntil, sentAt + 29_000, "min(received + 20s, sent + ttl - 1s)");
    assert.ok(a.lease.validUntil < serverExpiry);
  });

  test("a reply that arrives after the safe window is treated as lost ownership", async () => {
    const { clock, store, make } = setup();
    const a = make("A");
    a.lease.start();
    await clock.advance(0);
    store.beforeReply = () => clock.sleep(29_500);
    await clock.advance(5000 + 29_500);
    assert.equal(a.lease.isOwner(), false);
    assert.ok(a.events.some(([e]) => e === "lost"));
  });

  test("losing the lease to another owner fires onLost('taken')", async () => {
    const { clock, store, make } = setup();
    const a = make("A");
    a.lease.start();
    await clock.advance(0);
    store.doc = { owner: "Z", epoch: 9, expiresAt: clock.now() + 60_000 }; // e.g. clock skew or manual takeover
    await clock.advance(5000);
    assert.equal(a.lease.isOwner(), false);
    assert.deepEqual(a.events.at(-1), ["lost", "taken"]);
  });
});

describe("crash recovery", () => {
  test("a hung worker stops trusting ownership before a replacement can acquire", async () => {
    const { clock, store, make } = setup();
    const a = make("A");
    const b = make("B");
    a.lease.start();
    await clock.advance(0);
    const crashAt = clock.now();
    store.beforeApply = owner => (owner === "A" ? new Promise(() => {}) : undefined); // A's requests never complete
    b.lease.start();
    let aLostAt = null;
    let bGotAt = null;
    for (let i = 0; i < 600; i++) {
      await clock.advance(100);
      assert.ok(!(a.lease.isOwner() && b.lease.isOwner()), `two owners at t+${clock.now() - crashAt}`);
      if (aLostAt === null && !a.lease.isOwner()) aLostAt = clock.now();
      if (bGotAt === null && b.lease.isOwner()) bGotAt = clock.now();
    }
    assert.ok(aLostAt - crashAt <= 20_000, "A stops within the 20s window");
    assert.ok(bGotAt >= crashAt + 30_000, "B only acquires after the server-side expiry");
    assert.ok(bGotAt - crashAt <= 35_000, "B takes over within ttl + renew interval");
    assert.equal(b.lease.epoch, 2);
  });
});

describe("competing workers (randomised)", () => {
  test("never more than one owner, and an owner's lease is always live in the store", async () => {
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const { clock, store, make } = setup();
    store.beforeApply = () => clock.sleep(Math.floor(rand() * 4000));
    store.beforeReply = () => clock.sleep(Math.floor(rand() * (rand() < 0.05 ? 25_000 : 3000)));
    store.fail = () => rand() < 0.1;
    const workers = ["A", "B", "C"].map(id => make(id).lease);
    workers.forEach(w => w.start());
    let ownedSteps = 0;
    for (let i = 0; i < 6000; i++) {
      await clock.advance(100);
      const owners = workers.filter(w => w.isOwner());
      assert.ok(owners.length <= 1, `owners: ${owners.map(o => o.ownerId)}`);
      if (owners.length === 1) {
        ownedSteps++;
        assert.equal(store.doc.owner, owners[0].ownerId);
        assert.ok(store.doc.expiresAt > clock.now(), "owner's lease not expired on the server");
      }
    }
    assert.ok(ownedSteps > 3000, `someone should own the lease most of the time (owned ${ownedSteps}/6000 steps)`);
    const stopping = Promise.all(workers.map(w => w.stop()));
    await clock.advance(60_000); // let in-flight (simulated slow) requests finish
    await stopping;
    assert.ok(workers.every(w => !w.isOwner()));
  });
});

describe("MongoDB lease store", () => {
  const fakeCollection = handler => {
    const calls = [];
    return {
      calls,
      async findOneAndUpdate(filter, update, options) { calls.push({ op: "findOneAndUpdate", filter, update, options }); return handler(); },
      async updateOne(filter, update) { calls.push({ op: "updateOne", filter, update }); return { modifiedCount: 1 }; }
    };
  };

  test("a returned document owned by someone else is not treated as acquired", async () => {
    const col = fakeCollection(() => ({ _id: "monitor", owner: "B", epoch: 3 }));
    assert.deepEqual(await createMongoLeaseStore({ getCollection: () => col }).tryAcquire("A", 30000), { acquired: false });
  });

  test("request shape: plain _id filter (MongoDB forbids $expr in upserts), conditional pipeline update, upsert", async () => {
    const col = fakeCollection(() => ({ _id: "monitor", owner: "A", epoch: 1 }));
    const store = createMongoLeaseStore({ getCollection: () => col });
    const res = await store.tryAcquire("A", 30000);
    assert.equal(res.acquired, true);
    const { filter, update, options } = col.calls[0];
    assert.deepEqual(filter, { _id: "monitor" }, "no $expr in an upsert filter");
    assert.ok(Array.isArray(update), "aggregation pipeline update");
    assert.deepEqual(update[0].$set.__take.$or[0], { $eq: ["$owner", "A"] });
    assert.deepEqual(update[1].$set.expiresAt, { $cond: ["$__take", { $add: ["$$NOW", 30000] }, "$expiresAt"] });
    assert.equal(options.upsert, true);
    assert.equal(options.returnDocument, "after");
  });

  test("accepts the older { value, ok } driver result shape", async () => {
    const col = fakeCollection(() => ({ value: { owner: "A", epoch: 2 }, ok: 1 }));
    const res = await createMongoLeaseStore({ getCollection: () => col }).tryAcquire("A", 30000);
    assert.equal(res.acquired, true);
    assert.equal(res.epoch, 2);
  });

  test("duplicate key (held by someone else) means not acquired; other errors propagate", async () => {
    const dup = fakeCollection(() => { throw Object.assign(new Error("E11000"), { code: 11000 }); });
    assert.deepEqual(await createMongoLeaseStore({ getCollection: () => dup }).tryAcquire("A", 30000), { acquired: false });
    const down = fakeCollection(() => { throw new Error("network"); });
    await assert.rejects(createMongoLeaseStore({ getCollection: () => down }).tryAcquire("A", 30000), /network/);
  });

  test("release only expires the lease if we still own it", async () => {
    const col = fakeCollection(() => null);
    await createMongoLeaseStore({ getCollection: () => col }).release("A");
    assert.deepEqual(col.calls[0].filter, { _id: "monitor", owner: "A" });
    assert.deepEqual(col.calls[0].update, [{ $set: { expiresAt: "$$NOW" } }]);
  });
});
