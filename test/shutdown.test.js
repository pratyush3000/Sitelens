import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { runWorker } from "../monitoring/workerLifecycle.js";

const quiet = { log() {}, warn() {}, error() {} };

function setup({ connectFails = false, stopHangs = false } = {}) {
  const proc = new EventEmitter();
  const order = [];
  const exits = [];
  const timers = [];
  let resolveExit;
  const exited = new Promise(r => (resolveExit = r));
  const runtime = {
    start: () => order.push("start"),
    stop: async opts => {
      order.push(["stop", opts.timeoutMs]);
      if (stopHangs) await new Promise(() => {});
    }
  };
  const deps = {
    proc,
    exit: code => { exits.push(code); resolveExit(code); },
    connect: async () => { order.push("connect"); if (connectFails) throw new Error("no db"); },
    disconnect: async () => order.push("disconnect"),
    createRuntime: () => runtime,
    stopTimeoutMs: 20000,
    shutdownTimeoutMs: 25000,
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    log: quiet
  };
  return { proc, order, exits, exited, timers, deps };
}

describe("worker lifecycle", () => {
  test("SIGTERM: stop runtime (wait for checks, release lease), close MongoDB, exit 0", async () => {
    const s = setup();
    await runWorker(s.deps);
    assert.deepEqual(s.order, ["connect", "start"]);
    s.proc.emit("SIGTERM");
    assert.equal(await s.exited, 0);
    assert.deepEqual(s.order, ["connect", "start", ["stop", 20000], "disconnect"]);
  });

  test("a second signal does not start a second shutdown", async () => {
    const s = setup();
    await runWorker(s.deps);
    s.proc.emit("SIGTERM");
    s.proc.emit("SIGINT");
    await s.exited;
    await new Promise(r => setImmediate(r));
    assert.deepEqual(s.exits, [0]);
    assert.equal(s.order.filter(x => Array.isArray(x)).length, 1);
  });

  test("startup failure exits with code 1", async () => {
    const s = setup({ connectFails: true });
    await runWorker(s.deps);
    assert.equal(await s.exited, 1);
    assert.ok(!s.order.includes("start"));
    assert.ok(s.order.includes("disconnect"));
  });

  test("uncaught exception and unhandled rejection exit with code 1", async () => {
    for (const event of ["uncaughtException", "unhandledRejection"]) {
      const s = setup();
      await runWorker(s.deps);
      s.proc.emit(event, new Error("boom"));
      assert.equal(await s.exited, 1, event);
      assert.deepEqual(s.order.at(-2), ["stop", 5000], "shorter wait after a crash");
    }
  });

  test("a hung shutdown is forced to exit 1 after the shutdown timeout", async () => {
    const s = setup({ stopHangs: true });
    await runWorker(s.deps);
    s.proc.emit("SIGTERM");
    await new Promise(r => setImmediate(r));
    assert.equal(s.exits.length, 0);
    assert.equal(s.timers[0].ms, 25000);
    s.timers[0].fn(); // the forced-exit timer fires
    assert.deepEqual(s.exits, [1]);
  });
});
