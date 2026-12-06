// Runs the lease against a REAL MongoDB, only when TEST_MONGO_URI is set and its database name contains "test".
// Never point this at production. Example: TEST_MONGO_URI=mongodb://localhost:27017/sitelens_test npm test
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import { Lease, createMongoLeaseStore } from "../monitoring/lease.js";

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

describe("lease on a real MongoDB", { skip: enabled ? false : "set TEST_MONGO_URI to a database whose name contains 'test'" }, () => {
  let conn;
  const name = `lease_it_${Date.now()}`;
  const store = () => createMongoLeaseStore({ getCollection: () => conn.db.collection("workerleases_it"), name });

  before(async () => {
    conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
  });
  after(async () => {
    await conn?.db.collection("workerleases_it").deleteMany({ _id: name });
    await conn?.close();
  });

  test("first acquire inserts, a competitor is refused, release allows takeover with a new epoch", async () => {
    const s = store();
    const a = await s.tryAcquire("A", 30000);
    assert.equal(a.acquired, true);
    assert.equal(a.epoch, 1);
    assert.deepEqual(await s.tryAcquire("B", 30000), { acquired: false });
    const renewed = await s.tryAcquire("A", 30000);
    assert.equal(renewed.epoch, 1, "renewal keeps the epoch");
    await s.release("A");
    const b = await s.tryAcquire("B", 30000);
    assert.equal(b.acquired, true);
    assert.equal(b.epoch, 2);
  });

  test("an expired lease can be taken over", async () => {
    const s = store();
    await s.release("B");
    await s.tryAcquire("C", 300);
    await new Promise(r => setTimeout(r, 600));
    const d = await s.tryAcquire("D", 30000);
    assert.equal(d.acquired, true);
  });

  test("a refused attempt leaves the holder's lease untouched (owner, epoch, expiry)", async () => {
    const s = store();
    const col = conn.db.collection("workerleases_it");
    await col.deleteMany({ _id: name });
    await s.tryAcquire("H", 30000);
    const before = await col.findOne({ _id: name });
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(await s.tryAcquire("X", 30000), { acquired: false });
    const after = await col.findOne({ _id: name });
    assert.deepEqual(after, before);
    assert.equal(Object.keys(after).includes("__take"), false, "helper field is not stored");
  });

  test("10 workers racing: exactly one acquires", async () => {
    const s = store();
    await conn.db.collection("workerleases_it").deleteMany({ _id: name });
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => s.tryAcquire(`W${i}`, 30000)));
    assert.equal(results.filter(r => r.acquired).length, 1);
  });

  test("Lease class against MongoDB: acquire, then release on stop", async () => {
    await conn.db.collection("workerleases_it").deleteMany({ _id: name });
    const lease = new Lease({ store: store(), ownerId: "L1", log: quiet });
    lease.start();
    try {
      for (let i = 0; i < 50 && !lease.isOwner(); i++) await new Promise(r => setTimeout(r, 100));
      assert.equal(lease.isOwner(), true);
    } finally {
      await lease.stop(); // always stop, or the retry timer keeps the test process alive
    }
    const doc = await conn.db.collection("workerleases_it").findOne({ _id: name });
    assert.ok(doc.expiresAt <= new Date(), "released");
  });
});
