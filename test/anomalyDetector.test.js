// Anomaly rules and detector in shadow mode, on synthetic summaries (no database).
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createAnomalyDetector } from "../monitoring/anomalyDetector.js";
import { binomialTail, DAY, SummaryWindow } from "../utils/anomalyRules.js";
import { BUCKET_MS } from "../utils/rollup.js";

const quiet = { log() {}, warn() {}, error() {} };
const T0 = Date.UTC(2026, 10, 1);
const at = i => new Date(T0 + i * BUCKET_MS);
const HOUR = 12;

function rng(seed) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One summary: 15 checks unless given; s = 5xx, t = timeouts, c = 4xx, n = connection failures
const row = (i, { p50 = 200, checks = 15, s = 0, t = 0, c = 0, n = 0, unverified = 0 } = {}) => ({
  start: at(i), checks, ok: checks - s - t - c - n, serverErrors: s, timeouts: t, connectionErrors: n, clientErrors: c,
  other: 0, p50: checks - s - t - c - n > 0 ? p50 : null, unverified
});
// days of slightly varying response times; change(i) returns differences, or null for "not monitored"
function series(days, change = () => ({}), { base = 200, seed = 1 } = {}) {
  const r = rng(seed);
  const rows = [];
  for (let i = 0; i < days * DAY; i++) {
    const normal = Math.round(base * (0.9 + 0.2 * r()));
    const x = change(i, normal, r);
    if (x) rows.push(row(i, { p50: normal, ...x }));
  }
  return rows;
}

// Same contract as createMongoAnomalyStore
function memoryStore(data) {
  const docs = new Map();
  const store = {
    docs, data, reads: 0, saves: 0, hook: null,
    async prepare() { await store.hook?.("prepare"); },
    async loadStates(ids) {
      await store.hook?.("loadStates");
      return ids.filter(id => docs.has(id)).map(id => structuredClone({ _id: id, ...docs.get(id) }));
    },
    async firstVerified(site) {
      return data.get(site)?.find(r => r.unverified === 0)?.start.getTime() ?? null;
    },
    async *readRows(site, from, to) {
      await store.hook?.("readRows", site);
      for (const r of data.get(site) ?? []) {
        if (r.start < from || r.start >= to) continue;
        store.reads++;
        yield r;
      }
    },
    async save(site, previous, doc) {
      await store.hook?.("save", site);
      const current = docs.get(site._id);
      if ((current?.evaluatedTo.getTime() ?? null) !== (previous?.getTime() ?? null)) return false;
      docs.set(site._id, structuredClone(doc));
      store.saves++;
      return true;
    }
  };
  return store;
}
const site = (n, host = `site-${n}.test`, userId = `u${n}`) => ({ _id: `s${n}`, website: `https://${host}/`, userId });
const detectorFor = (store, i) => createAnomalyDetector({ store, wallNow: () => at(i), log: quiet });
const listOf = (store, i) => [...store.data.keys()].map(s => ({ site: s, to: at(i).getTime() }));

async function detect(rows, days) {
  const s = site(1);
  const store = memoryStore(new Map([[s, rows]]));
  await detectorFor(store, days * DAY).run(listOf(store, days * DAY));
  return store.docs.get("s1");
}
const kinds = doc => doc.events.map(e => e.kind);
const index = date => (date - T0) / BUCKET_MS;

describe("normal behaviour gives no anomaly", () => {
  test("binomial tail equals direct calculation", () => {
    assert.ok(Math.abs(binomialTail(2, 3, 0.5) - 0.5) < 1e-12);
    assert.ok(Math.abs(binomialTail(1, 180, 0.005) - (1 - 0.995 ** 180)) < 1e-12);
    assert.equal(binomialTail(0, 10, 0.1), 1);
    assert.ok(binomialTail(150, 180, 0.005) < 1e-100 && binomialTail(700, 720, 0.9) < 1e-10);
  });

  test("steady, daily rhythm, nightly job, spikes and a few random errors: 20 days without events", async () => {
    const profiles = {
      steady: () => ({}),
      daily: (i, ms) => ({ p50: ms * (1 + 0.6 * Math.max(0, Math.sin((i % DAY) / DAY * 2 * Math.PI))) }),
      nightJob: (i, ms) => ({ p50: i % DAY >= 24 && i % DAY < 36 ? ms * 3 : ms }),
      isolatedSpikes: (i, ms, r) => ({ p50: r() < 0.01 ? ms * 8 : ms }),
      someErrors: (i, ms, r) => ({ s: r() < 0.05 ? 1 : 0, c: r() < 0.05 ? 1 : 0 })
    };
    for (const [name, change] of Object.entries(profiles)) {
      const doc = await detect(series(20, change), 20);
      assert.deepEqual(kinds(doc), [], name);
      assert.equal(doc.status, "active");
      assert.ok(doc.state.slowdown.judged > 3000, "it really was judged");
    }
  });

  test("two slow summaries in a row are not enough, three are", async () => {
    const slow = n => (i, ms) => ({ p50: i >= 10 * DAY && i < 10 * DAY + n ? ms * 4 : ms });
    assert.deepEqual(kinds(await detect(series(11, slow(2)), 11)), []);
    assert.deepEqual(kinds(await detect(series(11, slow(3)), 11)), ["slowdown"]);
  });
});

describe("slowdown", () => {
  test("a sudden slowdown is found after 15 minutes and ends after it is over", async () => {
    const start = 10 * DAY + 100;
    const doc = await detect(series(12, (i, ms) => ({ p50: i >= start && i < start + 24 ? ms * 3 : ms })), 12);
    assert.equal(doc.events.length, 1);
    const [e] = doc.events;
    assert.equal(e.kind, "slowdown");
    assert.equal(index(e.start), start);
    assert.equal(index(e.detectedAt), start + 3);
    assert.equal(index(e.end), start + 24);
    assert.equal(e.endReason, "recovered");
    assert.ok(e.normal > 190 && e.normal < 210 && e.observed > 500 && e.peak >= e.observed && e.limit === e.normal + 100);
    assert.equal(e.early, true, "less than 14 days of history");
    assert.equal(e.shared, false);
  });

  test("a lasting change becomes the new normal instead of an endless anomaly", async () => {
    const doc = await detect(series(20, (i, ms) => ({ p50: i >= 10 * DAY ? ms * 3 : ms })), 20);
    assert.deepEqual(doc.events.map(e => [e.kind, e.endReason]), [["slowdown", "new_normal"]]);
  });

  test("small changes stay below the limits (known, on purpose)", async () => {
    assert.deepEqual(kinds(await detect(series(12, (i, ms) => ({ p50: i >= 10 * DAY ? ms * 1.3 : ms })), 12)), []);
  });

  test("a slow drift of 1 % a day is not reported by this stage", async () => {
    assert.deepEqual(kinds(await detect(series(25, (i, ms) => ({ p50: ms * 1.01 ** (i / DAY) })), 25)), []);
  });
});

describe("errors", () => {
  const start = 8 * DAY + 50;
  const during = x => i => (i >= start && i < start + 24 ? x(i) : {});

  test("rising 5xx, timeouts and connection failures are one kind, 4xx another", async () => {
    for (const [name, x, kind] of [
      ["5xx", () => ({ s: 3 }), "server_errors"],
      ["timeouts", () => ({ t: 3 }), "server_errors"],
      ["connection", () => ({ n: 3 }), "server_errors"],
      ["4xx", () => ({ c: 3 }), "client_errors"],
      ["every page 404", () => ({ c: 15 }), "client_errors"]
    ]) {
      const doc = await detect(series(10, during(x)), 10);
      assert.deepEqual(kinds(doc), [kind], name);
      const [e] = doc.events;
      assert.equal(index(e.start), start, name);
      assert.ok(index(e.detectedAt) - start <= 6, `${name}: found after ${(index(e.detectedAt) - start) * 5} min`);
      assert.equal(e.endReason, "recovered", name);
      assert.ok(e.failures >= 6 && e.checks <= 180 && e.observed >= 0.03);
      if (kind === "server_errors") assert.equal(e.timeouts, name === "timeouts" ? e.failures : 0);
    }
  });

  test("both kinds at once give two separate events", async () => {
    const doc = await detect(series(10, during(() => ({ s: 3, c: 3 }))), 10);
    assert.deepEqual(kinds(doc).sort(), ["client_errors", "server_errors"]);
  });

  test("a site that always has some errors is judged by its own normal rate", async () => {
    const usual = i => (i % 3 === 0 ? { s: 1 } : {}); // 2.2 %
    assert.deepEqual(kinds(await detect(series(10, usual), 10)), []);
    assert.deepEqual(kinds(await detect(series(10, i => (i >= start ? { s: 4 } : usual(i))), 10)), ["server_errors"]);
  });

  test("one short burst and a complete outage (already reported as DOWN) are not error anomalies", async () => {
    assert.deepEqual(kinds(await detect(series(10, i => (i === start ? { s: 10 } : {})), 10)), []);
    assert.deepEqual(kinds(await detect(series(10, during(() => ({ s: 15 }))), 10)), []);
  });
});

describe("missing and untrusted data", () => {
  test("a new site stays in learning for 3 days, whatever happens", async () => {
    const doc = await detect(series(2.9, (i, ms) => (i > 2 * DAY ? { p50: ms * 10, s: 4, c: 4 } : {})), 2.9);
    assert.equal(doc.status, "learning");
    assert.deepEqual(doc.events, []);
    assert.equal((await detect(series(3.5), 3.5)).status, "active");
  });

  test("unverified summaries never start, support or end an anomaly, and do not count as history", async () => {
    const start = 10 * DAY;
    // 10 unverified days, then a clear problem
    const doc = await detect(series(11, (i, ms) => ({ unverified: i < start ? 15 : 0, p50: i < start ? ms : ms * 5, s: i < start ? 0 : 4 })), 11);
    assert.equal(doc.status, "learning");
    assert.deepEqual(doc.events, []);
    // A verified history and a problem seen only in unverified records; one unverified check is enough
    assert.deepEqual(kinds(await detect(series(11, (i, ms) => (i < start ? {} : { unverified: 1, p50: ms * 5, s: 4, c: 4 })), 11)), []);
    // Unverified records in between do not change the verified baseline
    const e = (await detect(series(11, (i, ms) => (i >= start && i < start + 20 ? { p50: ms * 3 } : i % 2 && i < 5 * DAY ? { unverified: 15, p50: 5000 } : {})), 11)).events;
    assert.equal(e.length, 1);
    assert.ok(e[0].normal < 210);
  });

  test("only unverified data: learning, and nothing is judged", async () => {
    const doc = await detect(series(20, () => ({ unverified: 15 })), 20);
    assert.equal(doc.status, "learning");
    assert.equal(doc.historyDays, 0);
    assert.equal(doc.state.slowdown.judged, 0);
  });

  test("gaps, Render sleep and slow checks right after waking up give no anomaly", async () => {
    // Every hour: 20 minutes asleep, then one slow period with failures
    const sleeping = (i, ms) => (i % 12 < 4 ? null : i % 12 === 4 ? { p50: ms * 10, t: 5 } : {});
    const doc = await detect(series(15, sleeping), 15);
    assert.deepEqual(doc.events, []);
    assert.equal(doc.status, "active");
    // Two days without monitoring
    assert.deepEqual((await detect(series(15, i => (i > 10 * DAY && i < 12 * DAY ? null : {})), 15)).events, []);
    // Slow periods separated by gaps are not "in a row"
    assert.deepEqual((await detect(series(11, (i, ms) => (i < 10 * DAY ? {} : i % 4 === 0 ? null : { p50: ms * 5 })), 11)).events, []);
    // Few checks are not enough
    assert.deepEqual((await detect(series(11, (i, ms) => (i < 10 * DAY ? {} : { checks: 7, p50: ms * 5, s: 2 })), 11)).events, []);
  });

  test("an anomaly that is cut off by a gap ends as no_data at the last known moment", async () => {
    const start = 10 * DAY;
    const doc = await detect(series(11, (i, ms) => (i < start ? {} : i < start + 6 ? { p50: ms * 5 } : null)), 11);
    assert.deepEqual(doc.events.map(e => [e.endReason, index(e.end)]), [["no_data", start + 6]]);
  });

  test("after a long stop a site learns again", async () => {
    assert.equal((await detect(series(26, i => (i > 10 * DAY && i < 25 * DAY ? null : {})), 26)).status, "learning");
  });
});

describe("several sites", () => {
  const start = 8 * DAY;
  async function together(sites, badIds, x) {
    const data = new Map(sites.map((s, n) => [s, series(9, (i, ms) => (badIds.includes(s._id) && i >= start && i < start + 12 ? x(ms) : {}), { seed: n + 1 })]));
    const store = memoryStore(data);
    await detectorFor(store, 9 * DAY).run(listOf(store, 9 * DAY));
    return store;
  }
  const five = [1, 2, 3, 4, 5].map(n => site(n));

  test("only the affected site of the affected user gets an event", async () => {
    const store = await together(five, ["s3"], ms => ({ p50: ms * 4 }));
    for (const s of five) assert.equal(store.docs.get(s._id).events.length, s._id === "s3" ? 1 : 0);
    const [e] = store.docs.get("s3").events;
    assert.deepEqual([e.affected, e.compared], [1, 5]);
  });

  test("most sites at once: a SiteLens-side problem, nobody gets an event, but it is counted", async () => {
    for (const x of [ms => ({ p50: ms * 4 }), () => ({ t: 4 }), () => ({ c: 4 })]) {
      const store = await together(five, ["s1", "s2", "s3", "s4"], x);
      for (const s of five) assert.deepEqual(store.docs.get(s._id).events, [], s._id);
      assert.ok(Object.values(store.docs.get("s1").state).some(k => k.suppressed > 0));
    }
  });

  test("several pages of one host are one opinion: a slow customer server is not taken for our own problem", async () => {
    const pages = [1, 2, 3].map(n => site(n, `shop.test`));
    const store = await together([...pages, site(4), site(5)], ["s1", "s2", "s3"], ms => ({ p50: ms * 4 }));
    for (const p of pages) assert.equal(store.docs.get(p._id).events.length, 1);
  });

  test("one failing site does not stop the others and catches up later with the same result", async () => {
    const x = i => (i >= start && i < start + 12 ? { s: 4 } : {});
    const data = new Map([1, 2].map(n => [site(n), series(9, x)]));
    const store = memoryStore(data);
    const detector = detectorFor(store, 9 * DAY);
    store.hook = (name, s) => { if (name === "readRows" && s._id === "s1") throw new Error("query failed"); };
    await detector.run(listOf(store, 9 * DAY));
    assert.equal(store.docs.has("s1"), false);
    assert.equal(store.docs.get("s2").events.length, 1);
    store.hook = null;
    await detector.run(listOf(store, 9 * DAY));
    assert.deepEqual(store.docs.get("s1").events.map(e => index(e.start)), [start]);
  });
});

describe("restart, duplicate execution and lease changes", () => {
  const change = (i, ms, r) => ({
    p50: (i > 6 * DAY && i < 6 * DAY + 30) || i > 9 * DAY - 8 ? ms * 3 : ms,
    s: i > 7 * DAY && i < 7 * DAY + 30 ? 3 : r() < 0.02 ? 1 : 0
  });
  const data = () => new Map([[site(1), series(9, change)], [site(2), series(9, change, { seed: 5 })]]);
  const reference = async () => {
    const store = memoryStore(data());
    await detectorFor(store, 9 * DAY).run(listOf(store, 9 * DAY));
    return store.docs;
  };

  test("one long run, many short runs and a new process each time give identical results", async () => {
    const expected = await reference();
    assert.ok(expected.get("s1").events.length >= 3 && expected.get("s1").events.some(e => !e.end), "includes an open event");
    for (const restart of [false, true]) {
      const store = memoryStore(data());
      let detector = detectorFor(store, 9 * DAY);
      for (let i = 5 * DAY + 7; i < 9 * DAY; i += restart ? 41 : 5) {
        if (restart) detector = detectorFor(store, 9 * DAY);
        await detector.run(listOf(store, i));
      }
      await detector.run(listOf(store, 9 * DAY));
      assert.deepEqual(store.docs, expected, restart ? "restarts" : "short runs");
    }
  });

  test("repeating a run writes nothing; a normal run reads only the newest summaries", async () => {
    const store = memoryStore(data());
    const detector = detectorFor(store, 9 * DAY);
    await detector.run(listOf(store, 9 * DAY - 1));
    store.reads = store.saves = 0;
    await detector.run(listOf(store, 9 * DAY - 1));
    assert.deepEqual([store.reads, store.saves], [0, 0]);
    await detector.run(listOf(store, 9 * DAY));
    assert.deepEqual([store.reads, store.saves], [6, 2], "3 small rows and 1 update per site");
  });

  test("two processes at once: the slower one cannot overwrite or duplicate", async () => {
    const expected = await reference();
    const store = memoryStore(data());
    await Promise.all([1, 2, 3].map(() => detectorFor(store, 9 * DAY).run(listOf(store, 9 * DAY))));
    await detectorFor(store, 9 * DAY).run(listOf(store, 9 * DAY));
    assert.deepEqual(store.docs, expected);
  });

  test("a failed save or a lost lease in the middle repeats the work without duplicates", async () => {
    const expected = await reference();
    const store = memoryStore(data());
    const detector = detectorFor(store, 9 * DAY);
    let n = 0;
    store.hook = name => { if (name === "save" && ++n % 4 === 0) throw new Error("connection lost"); };
    for (let k = 0; k < 6; k++) await detector.run(listOf(store, 9 * DAY));
    store.hook = null;
    let calls = 0;
    await detector.run(listOf(store, 9 * DAY), () => ++calls < 2);
    detector.reset();
    await detector.run(listOf(store, 9 * DAY));
    assert.deepEqual(store.docs, expected);

    const lost = memoryStore(data());
    const second = detectorFor(lost, 9 * DAY);
    for (let allowed = 1; allowed < 30; allowed += 3) {
      let c = 0;
      await second.run(listOf(lost, 9 * DAY), () => ++c <= allowed);
    }
    await second.run(listOf(lost, 9 * DAY));
    assert.deepEqual(lost.docs, expected);
  });

  test("ended events older than the 30-day retention are removed", async () => {
    const store = memoryStore(new Map([[site(1), series(9, change)]]));
    await detectorFor(store, 9 * DAY).run(listOf(store, 9 * DAY - 1));
    const count = store.docs.get("s1").events.length;
    await detectorFor(store, 36.5 * DAY).run(listOf(store, 9 * DAY));
    const doc = store.docs.get("s1");
    assert.ok(doc.events.length < count);
    assert.ok(doc.events.every(e => !e.end || index(e.start) > 6.5 * DAY));
    assert.equal(doc.expiresAt - doc.evaluatedTo, 30 * DAY * BUCKET_MS);
  });
});

test("memory per site stays small", () => {
  const w = new SummaryWindow();
  const bytes = Object.values(w).reduce((s, v) => s + (v.byteLength ?? 0), 0);
  assert.ok(bytes < 70_000, `${bytes} bytes`);
});
