import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createScheduler } from "../monitoring/scheduler.js";
import { createFakeClock } from "./helpers/fakeClock.js";

const quiet = { log() {}, warn() {}, error() {} };
const site = (n, userId = "u1") => ({ _id: `s${n}`, website: `https://site${n}.test/`, userId });

function setup({ sites = [site(1)], checkMs = 100, random = () => 0, ...opts } = {}) {
  const clock = createFakeClock(0);
  const list = [...sites];
  const runs = []; // { key, start, end, aborted }
  let active = 0;
  let maxActive = 0;
  const activeByKey = new Map();
  const state = { db: true, owner: true, checkMs, loadCalls: 0, loadFails: false };
  const removed = [];

  const scheduler = createScheduler({
    loadSites: async () => {
      state.loadCalls++;
      if (state.loadFails) throw new Error("db error");
      return list.map(s => ({ ...s }));
    },
    runCheck: async (s, signal) => {
      const run = { key: s.key, start: clock.now(), end: null, aborted: false };
      runs.push(run);
      active++;
      maxActive = Math.max(maxActive, active);
      activeByKey.set(s.key, (activeByKey.get(s.key) || 0) + 1);
      assert.equal(activeByKey.get(s.key), 1, `overlapping checks for ${s.key}`);
      try {
        await new Promise(resolve => {
          const t = clock.setTimeout(resolve, typeof state.checkMs === "function" ? state.checkMs(s) : state.checkMs);
          signal.addEventListener("abort", () => { clock.clearTimeout(t); run.aborted = true; resolve(); }, { once: true });
        });
      } finally {
        run.end = clock.now();
        active--;
        activeByKey.set(s.key, activeByKey.get(s.key) - 1);
      }
    },
    isOwner: () => state.owner,
    isDbReady: () => state.db,
    onSiteRemoved: key => removed.push(key),
    intervalMs: 20000,
    concurrency: 20,
    refreshMs: 15000,
    clock,
    random,
    log: quiet,
    ...opts
  });
  // stop() waits on (fake) timers, so keep the clock moving while it runs
  const stopAll = async (opts, advanceMs = 30_000) => {
    const stopping = scheduler.stop(opts);
    await clock.advance(advanceMs);
    return stopping;
  };
  return { clock, scheduler, stopAll, list, runs, state, removed, getMax: () => maxActive };
}

describe("scheduler cadence", () => {
  test("checks each site every 20 seconds", async () => {
    const { clock, scheduler, stopAll, runs } = setup();
    scheduler.start();
    await clock.advance(99_999);
    const starts = runs.map(r => r.start);
    assert.equal(starts[0], 0, "first check right after the site list loads");
    assert.equal(starts.length, 5);
    for (let i = 1; i < starts.length; i++) assert.equal(starts[i] - starts[i - 1], 20_000);
    await stopAll();
  });

  test("first load spreads sites across the interval (no thundering herd)", async () => {
    let i = 0;
    const sites = Array.from({ length: 10 }, (_, n) => site(n));
    const { clock, scheduler, stopAll, runs } = setup({ sites, random: () => (i++ % 10) / 10 });
    scheduler.start();
    await clock.advance(19_999);
    const seconds = new Set(runs.map(r => Math.floor(r.start / 2000)));
    assert.ok(seconds.size >= 8, `starts spread over the interval, got buckets ${[...seconds]}`);
    await stopAll();
  });
});

describe("concurrency and overlap", () => {
  test("never runs more than 20 checks at once, and 50 slow sites are all checked each interval", async () => {
    const sites = Array.from({ length: 50 }, (_, n) => site(n));
    const { clock, scheduler, stopAll, runs, getMax } = setup({ sites, checkMs: 5000 });
    scheduler.start();
    await clock.advance(20_000);
    assert.equal(getMax(), 20);
    assert.equal(new Set(runs.filter(r => r.start < 20_000).map(r => r.key)).size, 50);
    await clock.advance(100_000);
    assert.equal(getMax(), 20);
    await stopAll();
  });

  test("a site is never checked again while its previous check is still running", async () => {
    const { clock, scheduler, stopAll, runs } = setup({ checkMs: 45_000 });
    scheduler.start();
    await clock.advance(200_000);
    for (let i = 1; i < runs.length; i++) assert.ok(runs[i].start >= runs[i - 1].end, "no overlap");
    assert.ok(runs.length >= 4);
    await stopAll({ timeoutMs: 100 });
  });

  test("a run that falls behind skips missed slots instead of bursting", async () => {
    const { clock, scheduler, stopAll, runs } = setup({ checkMs: 70_000 });
    scheduler.start();
    await clock.advance(300_000);
    for (let i = 1; i < runs.length; i++) assert.ok(runs[i].start - runs[i - 1].start >= 20_000);
    await stopAll({ timeoutMs: 100 });
  });
});

describe("site list changes", () => {
  test("a newly added site is checked within a few seconds of refreshSoon()", async () => {
    const { clock, scheduler, stopAll, runs, list } = setup();
    scheduler.start();
    await clock.advance(30_000);
    list.push(site(2));
    scheduler.refreshSoon();
    await clock.advance(4000);
    assert.ok(runs.some(r => r.key === "u1|https://site2.test/"));
    await stopAll();
  });

  test("a removed site is dropped and its running check is aborted", async () => {
    const { clock, scheduler, stopAll, runs, list, removed } = setup({ checkMs: 10_000 });
    scheduler.start();
    await clock.advance(2000);
    assert.equal(runs.length, 1);
    list.length = 0;
    scheduler.refreshSoon();
    await clock.advance(2000);
    assert.equal(runs[0].aborted, true);
    assert.deepEqual(removed, ["u1|https://site1.test/"]);
    await clock.advance(60_000);
    assert.equal(runs.length, 1, "no further checks");
    assert.equal(scheduler.stats().sites, 0);
    await stopAll();
  });

  test("the same URL for two users is scheduled as two independent sites", async () => {
    const { clock, scheduler, stopAll, runs } = setup({ sites: [site(1, "u1"), site(1, "u2")] });
    scheduler.start();
    await clock.advance(10_000);
    assert.deepEqual(new Set(runs.map(r => r.key)), new Set(["u1|https://site1.test/", "u2|https://site1.test/"]));
    await stopAll();
  });

  test("a failed site-list refresh keeps the previous list and retries", async () => {
    const { clock, scheduler, stopAll, runs, state } = setup();
    scheduler.start();
    await clock.advance(5000);
    state.loadFails = true;
    await clock.advance(60_000);
    assert.ok(runs.length >= 3, "existing sites keep being checked");
    const calls = state.loadCalls;
    state.loadFails = false;
    await clock.advance(10_000);
    assert.ok(state.loadCalls > calls);
    await stopAll();
  });
});

describe("database disconnection and lease loss", () => {
  test("pauses while the database is disconnected and resumes after it reconnects", async () => {
    const sites = Array.from({ length: 10 }, (_, n) => site(n));
    const { clock, scheduler, stopAll, runs, state } = setup({ sites, random: Math.random });
    scheduler.start();
    await clock.advance(30_000);
    state.db = false;
    const before = runs.length;
    const loadsBefore = state.loadCalls;
    await clock.advance(120_000);
    assert.equal(runs.length, before, "no checks while disconnected");
    assert.equal(state.loadCalls, loadsBefore, "no site-list queries while disconnected");
    assert.equal(scheduler.stats().paused, true);

    state.db = true;
    const resumedAt = clock.now();
    await clock.advance(1000);
    assert.ok(runs.filter(r => r.start >= resumedAt).length < 10, "overdue sites are spread out, not all fired at once");
    await clock.advance(20_000);
    assert.equal(new Set(runs.filter(r => r.start >= resumedAt).map(r => r.key)).size, 10, "all sites checked again");
    await stopAll();
  });

  test("runs nothing without the lease, and abortAll() cancels in-flight checks", async () => {
    const { clock, scheduler, stopAll, runs, state } = setup({ checkMs: 10_000 });
    state.owner = false;
    scheduler.start();
    await clock.advance(60_000);
    assert.equal(runs.length, 0);
    state.owner = true;
    await clock.advance(2000);
    assert.equal(runs.length, 1);
    state.owner = false;
    scheduler.abortAll("lease_lost");
    await clock.advance(1);
    assert.equal(runs[0].aborted, true);
    await clock.advance(60_000);
    assert.equal(runs.length, 1);
    await stopAll();
  });
});

describe("stop", () => {
  test("waits for running checks to finish", async () => {
    const { clock, scheduler, stopAll, runs } = setup({ checkMs: 3000 });
    scheduler.start();
    await clock.advance(1500);
    const stopping = scheduler.stop({ timeoutMs: 20_000 });
    await clock.advance(5000);
    const result = await stopping;
    assert.deepEqual(result, { waitedFor: 1, aborted: 0 });
    assert.equal(runs[0].aborted, false);
    await clock.advance(60_000);
    assert.equal(runs.length, 1, "no new checks after stop");
  });

  test("aborts checks that are still running after the timeout", async () => {
    const { clock, scheduler, stopAll, runs } = setup({ checkMs: 60_000 });
    scheduler.start();
    await clock.advance(1500);
    const stopping = scheduler.stop({ timeoutMs: 5000 });
    await clock.advance(6000);
    const result = await stopping;
    assert.equal(result.aborted, 1);
    assert.equal(runs[0].aborted, true);
  });

  test("reports stats", async () => {
    const { clock, scheduler, stopAll } = setup({ sites: [site(1), site(2)] });
    scheduler.start();
    await clock.advance(45_000);
    const s = scheduler.stats();
    assert.equal(s.sites, 2);
    assert.ok(s.checksLastMinute >= 4);
    assert.ok(s.maxLagMs <= 1000);
    await stopAll();
  });
});
