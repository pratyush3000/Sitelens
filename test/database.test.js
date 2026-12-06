import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { connectDB, disconnectDB, isDbConnected } from "../db.js";

const quiet = { log() {}, warn() {}, error() {} };

function fakeMongoose(failures) {
  const connection = new EventEmitter();
  connection.readyState = 0;
  const calls = [];
  return {
    connection,
    calls,
    async connect(uri, options) {
      calls.push({ uri, options });
      if (calls.length <= failures) throw new Error("ECONNREFUSED");
      connection.readyState = 1;
    },
    async disconnect() {
      connection.readyState = 0;
      calls.push("disconnect");
    }
  };
}

describe("database connection", () => {
  test("retries with exponential backoff and then connects", async () => {
    const m = fakeMongoose(2);
    const sleeps = [];
    await connectDB({ uri: "mongodb://test", mongooseLib: m, sleep: async ms => sleeps.push(ms), log: quiet, baseDelayMs: 2000 });
    assert.equal(m.calls.length, 3);
    assert.deepEqual(sleeps, [2000, 4000]);
    assert.equal(m.calls[0].options.serverSelectionTimeoutMS, 10000);
    assert.equal(isDbConnected(m), true);
  });

  test("backoff is capped at 30 seconds", async () => {
    const m = fakeMongoose(10);
    const sleeps = [];
    await assert.rejects(connectDB({ mongooseLib: m, retries: 6, baseDelayMs: 5000, sleep: async ms => sleeps.push(ms), log: quiet, exitOnFailure: false }));
    assert.deepEqual(sleeps, [5000, 10000, 20000, 30000, 30000]);
  });

  test("web mode exits with code 1 after the last failed attempt", async () => {
    const m = fakeMongoose(99);
    const exits = [];
    await connectDB({ mongooseLib: m, retries: 2, sleep: async () => {}, log: quiet, exit: c => exits.push(c) });
    assert.deepEqual(exits, [1]);
  });

  test("worker mode throws instead of exiting so the lifecycle can clean up", async () => {
    const m = fakeMongoose(99);
    await assert.rejects(connectDB({ mongooseLib: m, retries: 1, sleep: async () => {}, log: quiet, exitOnFailure: false }), /ECONNREFUSED/);
  });

  test("disconnect closes an open connection; readiness follows the connection state", async () => {
    const m = fakeMongoose(0);
    await connectDB({ mongooseLib: m, log: quiet });
    m.connection.readyState = 0; // driver lost the connection
    assert.equal(isDbConnected(m), false);
    m.connection.readyState = 1; // reconnected
    assert.equal(isDbConnected(m), true);
    await disconnectDB(m);
    assert.equal(m.calls.at(-1), "disconnect");
    await disconnectDB(m); // already closed: no-op
    assert.equal(m.calls.filter(c => c === "disconnect").length, 1);
  });
});
