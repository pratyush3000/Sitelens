// DOWN / RECOVERED alerts when the server restarts between or during outages.
// Time is simulated: Date follows the fake clock, so stored checks have realistic, different timestamps.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { createChecker } from "../monitoring/checker.js";
import { createMonitoringRuntime } from "../monitoring/runtime.js";
import { createMemoryNotificationStore, createNotificationQueue } from "../monitoring/notificationQueue.js";
import { createMonitoringService } from "../services/monitoringService.js";
import { createFakeModel } from "./helpers/fakeModel.js";
import { createFakeClock } from "./helpers/fakeClock.js";
import { createMemoryLeaseStore } from "./helpers/memoryLeaseStore.js";

const quiet = { log() {}, warn() {}, error() {} };
const START = Date.UTC(2026, 11, 6, 12);
const CHECK = 20_000;
const A = "https://a.test/";
const RealDate = globalThis.Date;
let clock;
const now = () => START + clock.now();

before(() => {
  globalThis.Date = class extends RealDate {
    constructor(...args) { args.length ? super(...args) : super(now()); }
    static now() { return now(); }
  };
});
after(() => { globalThis.Date = RealDate; });
beforeEach(() => { clock = createFakeClock(0); });

// Independent calculation: two failures in a row = DOWN, the next answer = RECOVERED; both belong to the first failure
function expectedAlerts(logs) {
  const alerts = [];
  let failures = [];
  for (const l of logs) {
    if (l.messagetype === "down") {
      failures.push(l.timestamp.getTime());
      if (failures.length === 2) alerts.push(`down ${failures[0]}`);
    } else {
      if (failures.length >= 2) alerts.push(`recovered ${failures[0]}`);
      failures = [];
    }
  }
  return alerts;
}
const alertsIn = store => store.rows.map(r => `${r.type} ${r.episodeStart.getTime()}`);

describe("whole monitoring runtime with emails", () => {
  // steps: [HTTP status, how many checks], "restart" = the process ends and a new one starts, or a function that changes
  // the stored records
  async function play(...steps) {
    const Log = createFakeModel();
    const own = []; // what SiteLens itself measured, whatever happens to the stored records
    const { create } = Log;
    Log.create = async doc => { own.push({ ...doc }); return create(doc); };
    const Site = createFakeModel([{ _id: "s1", website: A, userId: "u1", addedAt: new RealDate(START - 1000) }]);
    const leaseStore = createMemoryLeaseStore({ now: clock.now });
    const notificationStore = createMemoryNotificationStore();
    const mails = [];
    let status = 200;
    let n = 0;
    const start = () => {
      const rt = createMonitoringRuntime({
        mode: "embedded",
        config: {
          interval: CHECK, concurrency: 5, checkTimeoutMs: 15000, siteRefreshMs: 15000, sslRefreshMs: 6 * 3600_000, downConfirmations: 2,
          shutdownTimeoutMs: 20000, leaseTtlMs: 30000, leaseRenewMs: 5000, leaseValidityMs: 20000, heartbeatMs: 10000, reportHour: 23, reportMinute: 59, slowThreshold: 2000
        },
        emailConfig: { user: "m@example.test", pass: "x", service: "gmail" },
        models: {
          Log, Site, User: createFakeModel([{ _id: "u1", email: "u1@example.test" }]),
          DailyReport: { updateOne: async () => ({ upsertedCount: 0 }) }, WorkerStatus: { updateOne: async () => {} }
        },
        leaseStore, notificationStore, isDbReady: () => true, clock, wallNow: () => new Date(), random: () => 0, ownerId: `p${++n}`, log: quiet,
        http: async () => ({ status, data: { destroy() {} } }), resolveDns: async () => 3, sslLookup: async () => 60,
        createTransport: () => ({ sendMail: async m => { mails.push(/RECOVERED/i.test(m.subject) ? "recovered" : /DOWN/i.test(m.subject) ? "down" : m.subject); } }),
        makePdf: async () => Buffer.from(""), makeChart: async () => null
      });
      rt.start();
      return rt;
    };
    const stop = async rt => {
      const stopped = rt.stop();
      await clock.advance(1000);
      await stopped;
    };
    let rt = start();
    await clock.advance(1000);
    for (const step of steps) {
      if (typeof step === "function") {
        await step(Log);
      } else if (step === "restart") {
        await stop(rt);
        rt = start();
        await clock.advance(1000);
      } else {
        [status] = step;
        await clock.advance(step[1] * CHECK);
      }
    }
    await stop(rt);
    // Every alert belongs to the right outage, and each one was sent exactly once
    assert.deepEqual(alertsIn(notificationStore), expectedAlerts(own));
    assert.ok(notificationStore.rows.every(r => r.status === "sent"));
    assert.equal(mails.length, notificationStore.rows.length);
    return mails;
  }
  const outage = ["down", "recovered"];

  test("DOWN, RECOVERED, DOWN, restart, RECOVERED: the second recovery is reported too", async () => {
    assert.deepEqual(await play([503, 6], [200, 2], [503, 3], "restart", [200, 3]), [...outage, ...outage]);
  });

  test("several outages and recoveries within the last 10 checks", async () => {
    assert.deepEqual(await play([503, 3], [200, 1], [503, 2], [200, 1], [503, 2], "restart", [200, 2]), [...outage, ...outage, ...outage]);
    // One failed check in between is not an outage
    clock = createFakeClock(0);
    assert.deepEqual(await play([503, 4], [200, 1], [503, 1], [200, 1], [503, 3], "restart", [200, 2]), [...outage, ...outage]);
  });

  test("still down after the restart: no second DOWN and no RECOVERED", async () => {
    assert.deepEqual(await play([200, 3], [503, 4], "restart", [503, 20], "restart", [503, 3]), ["down"]);
    // The same when an earlier outage is among the last checks
    clock = createFakeClock(0);
    assert.deepEqual(await play([503, 4], [200, 2], [503, 3], "restart", [503, 20]), [...outage, "down"]);
  });

  test("a normal recovery after a restart, also of a long outage and with several restarts", async () => {
    assert.deepEqual(await play([200, 3], [503, 3], "restart", [200, 3]), outage);
    clock = createFakeClock(0);
    assert.deepEqual(await play([200, 3], [503, 40], "restart", [503, 2], "restart", [200, 3]), outage);
  });

  test("no duplicate RECOVERED when the server restarts again after the recovery", async () => {
    assert.deepEqual(
      await play([503, 6], [200, 2], [503, 3], "restart", [200, 1], "restart", [200, 1], "restart", [200, 15], "restart", [200, 2]),
      [...outage, ...outage]
    );
  });

  // Records a customer sends through POST /collect, one per `step` ms, the newest `age` ms old (negative: in the future)
  const collect = (messagetype, count = 1, { age = 0, step = 5000 } = {}) => async Log => {
    const service = createMonitoringService({ Log, Site: createFakeModel() });
    for (let k = 0; k < count; k++) {
      const up = messagetype === "up";
      await service.collectLog({ website: A, source: "monitor", messagetype, success: up, statusCode: up ? 200 : 500, responseTime: 10, timestamp: now() - age - k * step }, "u1");
    }
  };

  test("DOWN records sent by a customer, then a restart: no alert for a healthy website", async () => {
    for (const records of [collect("down", 1), collect("down", 5), collect("down", 30), collect("down", 12, { age: -3600_000 })]) {
      clock = createFakeClock(0);
      assert.deepEqual(await play([200, 12], records, "restart", [200, 3]), []);
      // One real failure after the restart is still only one
      clock = createFakeClock(0);
      assert.deepEqual(await play([200, 12], records, "restart", [503, 1], [200, 3]), []);
      // A real outage is still found, with its own start
      clock = createFakeClock(0);
      assert.deepEqual(await play([200, 12], records, "restart", [503, 3], [200, 2]), outage);
    }
  });

  test("UP records sent by a customer during a real outage, then a restart: no second DOWN, one RECOVERED", async () => {
    for (const records of [collect("up", 1), collect("up", 30), collect("up", 12, { age: -3600_000 }), collect("up", 3, { age: 30_000 })]) {
      for (const failures of [3, 25]) {
        clock = createFakeClock(0);
        assert.deepEqual(await play([200, 3], [503, failures], records, "restart", [503, 4], [200, 3]), outage);
        clock = createFakeClock(0);
        assert.deepEqual(await play([200, 3], [503, failures], records, "restart", [200, 3]), outage);
      }
    }
  });

  test("several outages and restarts with customer records of both kinds in between", async () => {
    assert.deepEqual(
      await play([503, 4], collect("up"), "restart", [503, 2], [200, 2], collect("down", 4), "restart", [200, 2], [503, 3], collect("up", 12), "restart", [200, 1], collect("down", 2), "restart", [200, 3]),
      [...outage, ...outage]
    );
  });

  test("customer records stay stored and still count in the customer's own statistics", async () => {
    let stats;
    await play([200, 6], collect("down", 3), "restart", [200, 2], async Log => {
      assert.equal(Log.store.filter(l => l.source === "collect").length, 3);
      stats = (await createMonitoringService({ Log, Site: createFakeModel([{ website: A, userId: "u1" }]) }).getStats("u1"))[A];
    });
    assert.equal(stats.failures, 3);
    assert.ok(stats.totalIncidents >= 1);
  });

  describe("records stored before they had a source", () => {
    const forgetSource = Log => Log.store.forEach(l => delete l.source); // everything so far was written by the old version
    const old = (...args) => async Log => { await collect(...args)(Log); forgetSource(Log); };

    test("an outage that SiteLens had reported continues: no second DOWN, RECOVERED for the right outage", async () => {
      for (const failures of [3, 25]) {
        clock = createFakeClock(0);
        assert.deepEqual(await play([200, 3], [503, failures], forgetSource, "restart", [200, 3]), outage);
        clock = createFakeClock(0);
        assert.deepEqual(await play([200, 3], [503, failures], forgetSource, "restart", [503, 25], "restart", [503, 2], [200, 3]), outage);
      }
    });

    test("they cannot start or end an outage: they may be a customer's records", async () => {
      assert.deepEqual(await play([200, 5], old("down", 8), "restart", [200, 3]), []);
      clock = createFakeClock(0);
      assert.deepEqual(await play([200, 5], old("down", 8), "restart", [503, 1], [200, 3]), []);
      clock = createFakeClock(0);
      assert.deepEqual(await play([200, 3], [503, 4], old("up", 8), "restart", [503, 4], [200, 3]), outage);
    });

    test("an outage that was already reported as recovered stays closed", async () => {
      assert.deepEqual(await play([503, 4], [200, 3], forgetSource, "restart", [200, 3], "restart", [200, 2]), outage);
      clock = createFakeClock(0);
      assert.deepEqual(await play([503, 4], [200, 3], forgetSource, "restart", [503, 3], "restart", [200, 2]), [...outage, ...outage]);
    });

    test("they are neither changed nor deleted", async () => {
      let before;
      await play([200, 1], [503, 4], [200, 3], old("down", 2), Log => { before = JSON.stringify(Log.store); }, "restart", [503, 3], "restart", [200, 2], Log => {
        assert.equal(JSON.stringify(Log.store.slice(0, JSON.parse(before).length)), before);
      });
    });
  });
});

describe("checker", () => {
  const site = { id: "s1", key: "u1|a", website: A, userId: "u1" };
  function setup() {
    const Log = createFakeModel();
    const Site = createFakeModel([{ _id: "s1", website: A, userId: "u1" }]);
    const store = createMemoryNotificationStore();
    const mails = [];
    const queue = createNotificationQueue({ store, ownerId: "A", deliver: async row => { mails.push(row.type); }, wallNow: () => new Date(), clock, log: quiet });
    const state = { status: 200, queued: 0 };
    const make = () => createChecker({
      Log, Site, clock, openOutage: queue.openOutage, log: quiet, resolveDns: async () => 1, sslLookup: async () => 60,
      enqueueAlert: a => { state.queued++; return queue.enqueue(a); },
      http: async () => {
        if (state.status === "timeout") throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
        return { status: state.status, data: { destroy() {} } };
      }
    });
    return { Log, store, queue, mails, state, make };
  }

  test("restarting at any moment gives exactly the same alerts as never restarting, whatever customers send (200 random histories)", async () => {
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    let total = 0;
    for (let n = 0; n < 200; n++) {
      const statuses = [];
      while (statuses.length < 40) {
        const status = [200, 404, 503, 503, "timeout"][Math.floor(random() * 5)];
        for (let k = 1 + Math.floor(random() ** 2 * 14); k > 0; k--) statuses.push(status);
      }
      const restartChance = [0, 1, 0.2][n % 3]; // never, before every check, now and then
      const { Log, store, state, make } = setup();
      let checker = make();
      for (const status of statuses) {
        await clock.advance(CHECK);
        if (random() < restartChance) checker = make();
        if (random() < 0.3) {
          const up = random() < 0.5;
          Log.store.push({
            website: A, userId: "u1", source: "collect", messagetype: up ? "up" : "down", success: up, statusCode: up ? 200 : 500,
            timestamp: new Date(now() + Math.round((random() - 0.7) * 300_000))
          });
        }
        state.status = status;
        assert.equal((await checker.check(site)).saved, true);
      }
      const expected = expectedAlerts(Log.store.filter(l => l.source === "monitor"));
      assert.deepEqual(alertsIn(store), expected, statuses.join(" "));
      assert.equal(state.queued, expected.length, "no alert was even attempted twice");
      total += expected.length;
    }
    assert.ok(total > 400, `${total} alerts`);
  });

  test("outbox cannot be read when it is needed: nothing is guessed, the next check tries again", async () => {
    const { Log, store, state, queue } = setup();
    let failing = true;
    const checker = createChecker({
      Log, Site: createFakeModel([{ _id: "s1", website: A, userId: "u1" }]), clock, log: quiet, resolveDns: async () => 1, sslLookup: async () => 60,
      enqueueAlert: queue.enqueue, http: async () => ({ status: state.status, data: { destroy() {} } }),
      openOutage: async s => { if (failing) throw new Error("connection lost"); return queue.openOutage(s); }
    });
    await queue.enqueue({ type: "down", userId: "u1", website: A, episodeStart: new Date(now() - 60_000), detectedAt: new Date(now() - 40_000) });
    await assert.rejects(checker.check(site), /connection lost/);
    assert.deepEqual([Log.store.length, store.rows.length], [0, 1]);
    failing = false;
    assert.equal((await checker.check(site)).transition, "recovered");
    assert.deepEqual(alertsIn(store), [`down ${now() - 60_000}`, `recovered ${now() - 60_000}`]);
  });

  test("RECOVERED queued, but the check not stored before a crash: still only one email", async () => {
    const { Log, store, queue, mails, state, make } = setup();
    let checker = make();
    const run = async status => {
      await clock.advance(CHECK);
      state.status = status;
      return checker.check(site);
    };
    for (const status of [503, 503, 503, 503, 503, 503, 503, 503, 200, 503, 503]) await run(status);
    checker = make();
    Log.failCreate = true;
    assert.equal((await run(200)).saved, false);
    Log.failCreate = false;
    checker = make(); // the restarted process sees the site as still down and detects the recovery again
    assert.equal((await run(200)).transition, "recovered");
    await run(200);
    assert.deepEqual(alertsIn(store), expectedAlerts(Log.store));
    await queue.drain();
    assert.deepEqual(mails, ["down", "recovered", "down", "recovered"]);
  });
});
