import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createHeartbeat, evaluateHeartbeat, getMonitoringHealth } from "../monitoring/heartbeat.js";

const quiet = { log() {}, warn() {}, error() {} };
const NOW = new Date(Date.UTC(2026, 11, 6, 12, 0, 0));

function fakeStatusModel(doc = null) {
  const calls = [];
  return {
    calls,
    doc,
    async updateOne(filter, update, options) { calls.push({ filter, update, options }); this.doc = { _id: filter._id, ...update.$set }; },
    findById(id) { return { lean: async () => (this.doc && this.doc._id === id ? { ...this.doc } : null) }; }
  };
}

describe("heartbeat evaluation", () => {
  test("healthy, stale and missing", () => {
    assert.equal(evaluateHeartbeat({ lastHeartbeatAt: new Date(NOW - 10_000) }, NOW, 90_000).status, "healthy");
    assert.equal(evaluateHeartbeat({ lastHeartbeatAt: new Date(NOW - 91_000) }, NOW, 90_000).status, "stale");
    assert.equal(evaluateHeartbeat(null, NOW).status, "missing");
    // outbox counts are stored in the heartbeat record for internal use but never returned by the public /health
    const pub = evaluateHeartbeat({ lastHeartbeatAt: new Date(NOW - 10_000), notifications: { pending: 3, failed: 1 } }, NOW, 90_000);
    assert.equal("notifications" in pub, false);
  });
});

describe("heartbeat writer", () => {
  test("only the lease holder writes, with scheduler stats and no secrets", async () => {
    const WorkerStatus = fakeStatusModel();
    let owner = false;
    const hb = createHeartbeat({
      WorkerStatus, ownerId: "host:1:abcd", mode: "worker", isOwner: () => owner,
      getStats: () => ({ sites: 3, inFlight: 1, checksLastMinute: 9, maxLagMs: 120 }),
      wallNow: () => NOW, commit: "0123456789abcdef", log: quiet
    });
    assert.equal(await hb.beat(), false);
    assert.equal(WorkerStatus.calls.length, 0);
    owner = true;
    assert.equal(await hb.beat(), true);
    const { $set } = WorkerStatus.calls[0].update;
    assert.equal($set.sites, 3);
    assert.equal($set.checksLastMinute, 9);
    assert.equal($set.commit, "0123456789ab");
    assert.equal(WorkerStatus.calls[0].options.upsert, true);
  });
});

describe("/health monitoring section", () => {
  test("reports healthy without exposing the owner id / hostname", async () => {
    const WorkerStatus = fakeStatusModel({ _id: "monitor", owner: "secret-host:1:abcd", mode: "worker", lastHeartbeatAt: new Date(NOW - 5000), sites: 2 });
    const h = await getMonitoringHealth({ WorkerStatus, configuredMode: "worker", now: NOW });
    assert.equal(h.status, "healthy");
    assert.equal(h.sites, 2);
    assert.equal(h.configuredMode, "worker");
    assert.doesNotMatch(JSON.stringify(h), /secret-host/);
  });

  test("reports stale when the worker stopped writing", async () => {
    const WorkerStatus = fakeStatusModel({ _id: "monitor", lastHeartbeatAt: new Date(NOW - 10 * 60_000) });
    assert.equal((await getMonitoringHealth({ WorkerStatus, configuredMode: "worker", now: NOW })).status, "stale");
  });

  test("reports unknown when the database is down or the lookup fails", async () => {
    const WorkerStatus = fakeStatusModel();
    assert.equal((await getMonitoringHealth({ WorkerStatus, configuredMode: "worker", isDbReady: () => false })).status, "unknown");
    const broken = { findById() { return { lean: async () => { throw new Error("x"); } }; } };
    assert.equal((await getMonitoringHealth({ WorkerStatus: broken, configuredMode: "worker" })).status, "unknown");
  });
});
