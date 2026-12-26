// Anomaly detection in shadow mode: results are only stored (models/SiteAnomaly.js), nothing is shown or sent.
//
// - Called by the summary job (monitoring/rollupJob.js) after its work, so it has the same protection: own timer, only
//   with the monitoring lease, and an error here never reaches checks, alerts or the summaries.
// - Reads five-minute summaries, never raw logs. The last 16 days stay in memory (about 65 kB per site), so a normal run
//   reads only the newest few per site.
// - Position, counters and events of a site are saved in one conditional update: it succeeds only when no other process
//   has moved the site forward meanwhile. Repeating work after a crash therefore gives the same result once.
// - Every site is judged only by its own summaries since it was added. Other sites matter for one thing: the mark
//   possible_shared_cause (see sharedAt), which never removes or changes a result.
import { BUCKET_MS, registeredFrom } from "../utils/rollup.js";
import { KINDS, LOOKBACK, WINDOW, DAY, SummaryWindow, applyVerdict, newState, toIndex, toMs } from "../utils/anomalyRules.js";

const QUERY_LIMIT_MS = 15 * 1000;
const RELOAD = 2; // summaries read again: the newest one may have been completed by a late check
const SHARED_MIN_HOSTS = 3;
const MAX_EVENTS = 200; // per site; keeps the document small. Open events count, but are never removed.
const ROW_FIELDS = "start checks ok clientErrors serverErrors timeouts connectionErrors p50 unverified -_id";

export function createMongoAnomalyStore({ Site, SiteRollup, SiteAnomaly }) {
  const of = site => ({ userId: site.userId, website: site.website });
  return {
    prepare: () => SiteAnomaly.createIndexes(),
    loadStates: ids => SiteAnomaly.find({ _id: { $in: ids } }).maxTimeMS(QUERY_LIMIT_MS).lean(),
    async firstVerified(site, from) {
      const row = await SiteRollup.findOne({ ...of(site), start: { $gte: new Date(from) }, unverified: 0 }).sort({ start: 1 }).select("start").maxTimeMS(QUERY_LIMIT_MS).lean();
      return row ? row.start.getTime() : null;
    },
    readRows: (site, from, to) =>
      SiteRollup.find({ ...of(site), start: { $gte: new Date(from), $lt: new Date(to) } }).select(ROW_FIELDS).maxTimeMS(QUERY_LIMIT_MS).lean().cursor({ batchSize: 1000 }),
    // previous = the evaluatedTo this work started from; null = first save. False when another process was faster or the
    // site was removed.
    async save(site, previous, doc) {
      if (previous) return (await SiteAnomaly.updateOne({ _id: site._id, evaluatedTo: previous }, { $set: doc }, { maxTimeMS: QUERY_LIMIT_MS })).matchedCount === 1;
      try {
        await SiteAnomaly.create({ _id: site._id, ...of(site), ...doc });
      } catch (err) {
        if (err?.code === 11000) return false;
        throw err;
      }
      // Removed while we were working? Later saves only update, so they cannot bring a deleted document back.
      if (await Site.exists({ _id: site._id, ...of(site) })) return true;
      await SiteAnomaly.deleteOne({ _id: site._id });
      return false;
    }
  };
}

const hostOf = website => {
  try {
    return new URL(website).host;
  } catch {
    return website;
  }
};
const breathe = () => new Promise(resolve => setImmediate(resolve)); // let checks and requests run in between

export function createAnomalyDetector({ store, checkIntervalMs = 20000, retentionDays = 30, wallNow = () => new Date(), log = console }) {
  const retentionMs = retentionDays * DAY * BUCKET_MS;
  const memory = new Map(); // site id -> { window, from, to (loaded range), saved, position, status..., events }
  let prepared = false;
  let stale = false;

  async function loadStates(sites, end) {
    const missing = sites.filter(s => !memory.has(String(s._id)));
    if (!missing.length) return;
    const docs = new Map((await store.loadStates(missing.map(s => s._id))).map(d => [String(d._id), d]));
    for (const site of missing) {
      const doc = docs.get(String(site._id));
      let position;
      try {
        // A new site starts at its first verified summary; at least one is evaluated, so that its status is stored
        if (doc) position = toIndex(doc.evaluatedTo.getTime());
        else position = Math.min(toIndex((await store.firstVerified(site, registeredFrom(site))) ?? end.get(site)), toIndex(end.get(site)) - 1);
      } catch (err) {
        log.warn?.(`⚠️ Anomaly check for ${site.website} failed: ${err.message} (retried in the next run)`);
        continue;
      }
      memory.set(String(site._id), {
        window: new SummaryWindow(checkIntervalMs),
        from: 0,
        to: 0,
        saved: doc ? doc.evaluatedTo : null,
        position,
        state: { ...newState(), ...doc?.state },
        events: doc?.events ?? [],
        dropped: doc?.eventsDropped ?? 0
      });
    }
  }

  // Make sure the window holds everything needed to judge [cursor, to)
  async function loadWindow(site, m, cursor, to) {
    const needed = cursor - LOOKBACK;
    const covered = m.to > 0 && m.from <= needed && m.to - WINDOW <= needed;
    if (covered && to <= m.to) return;
    const from = covered ? Math.min(m.to, cursor) - RELOAD : needed;
    if (!covered) m.from = needed;
    m.to = 0; // not valid until everything was read
    m.window.clear(covered ? from : to - WINDOW, to);
    for await (const row of store.readRows(site, Math.max(toMs(from), registeredFrom(site)), toMs(to))) m.window.put(row);
    m.to = to;
  }

  // Do most monitored hosts have this problem at the same moment? Counted per host: ten pages of one slow server are not
  // ten opinions about our own connection. Only the totals are used; nothing of other users is stored with a site.
  function sharedAt(kind, t, sites) {
    const hosts = new Map();
    for (const site of sites) {
      const m = memory.get(String(site._id));
      if (!m || t >= m.to) continue;
      const verdict = m.window.verdict(kind, t);
      if (verdict) hosts.set(hostOf(site.website), hosts.get(hostOf(site.website)) || verdict.bad);
    }
    const affected = [...hosts.values()].filter(Boolean).length;
    return { shared: affected >= SHARED_MIN_HOSTS && affected * 2 >= hosts.size, affected, compared: hosts.size };
  }

  async function save(site, m) {
    const now = wallNow().getTime();
    const keep = m.events.filter(e => !e.end || e.start.getTime() > now - retentionMs);
    // Too many: remove those that ended first. By end, not by start: a long event that has just ended is recent news.
    const closed = keep.filter(e => e.end).sort((a, b) => a.end - b.end);
    const removed = new Set(closed.slice(0, Math.max(0, keep.length - MAX_EVENTS)));
    m.dropped += removed.size;
    m.events = keep.filter(e => !removed.has(e));
    const normal = m.window.normal(m.position - 1);
    const evaluatedTo = new Date(toMs(m.position));
    const ok = await store.save(site, m.saved, {
      status: normal.ready ? "active" : "learning",
      historyDays: normal.historyDays,
      evaluatedTo,
      state: m.state,
      events: m.events,
      eventsDropped: m.dropped,
      expiresAt: new Date(evaluatedTo.getTime() + retentionMs)
    });
    if (ok) m.saved = evaluatedTo;
    else m.failed = true;
  }

  // sites: [{ site, to }], `to` = ms up to which the summaries are complete. active(): may this process still work?
  async function run(list, active) {
    try {
      await evaluate(list, active);
    } catch (err) {
      stale = true; // memory may be ahead of what is stored
      throw err;
    } finally {
      for (const [id, m] of memory) if (m.failed) memory.delete(id); // read the stored state again next time
    }
  }

  async function evaluate(list, active = () => true) {
    if (stale) memory.clear();
    stale = false;
    if (!prepared) {
      await store.prepare();
      prepared = true;
    }
    const ids = new Set(list.map(({ site }) => String(site._id)));
    for (const id of memory.keys()) if (!ids.has(id)) memory.delete(id);
    const end = new Map(list.map(({ site, to }) => [site, to]));
    let sites = [...end.keys()];
    await loadStates(sites, end);

    // All sites move forward together, at most one day at a time, so that they can be compared with each other
    for (;;) {
      if (!active()) return;
      const behind = sites.filter(s => {
        const m = memory.get(String(s._id));
        return m && !m.failed && m.position < toIndex(end.get(s));
      });
      if (!behind.length) return;
      const cursor = Math.min(...behind.map(s => memory.get(String(s._id)).position));
      const goal = cursor + DAY;
      for (const site of [...sites]) {
        const m = memory.get(String(site._id));
        try {
          if (m) await loadWindow(site, m, cursor, Math.min(goal, toIndex(end.get(site))));
        } catch (err) {
          memory.delete(String(site._id));
          sites = sites.filter(s => s !== site);
          log.warn?.(`⚠️ Anomaly check for ${site.website} failed: ${err.message} (retried in the next run)`);
        }
        await breathe();
      }
      const cache = new Map();
      const shared = (kind, t) => {
        const key = `${kind}${t}`;
        if (!cache.has(key)) cache.set(key, sharedAt(kind, t, sites));
        return cache.get(key);
      };
      const moved = [];
      for (const site of behind) {
        const m = memory.get(String(site._id));
        if (!m || m.position >= m.to) continue;
        for (; m.position < m.to; m.position++) {
          const t = m.position;
          for (const kind of KINDS) {
            const result = applyVerdict({
              kind, t, verdict: m.window.verdict(kind, t), state: m.state, events: m.events,
              shared: () => shared(kind, t), historyDays: m.window.normal(t).historyDays
            });
            if (result) m.news = [...(m.news ?? []), `${kind} ${result}`];
          }
          if (t % 48 === 0) await breathe();
        }
        moved.push(site);
      }
      for (const site of moved) {
        if (!active()) {
          stale = true; // evaluated but not saved: start again from what is stored
          return;
        }
        const m = memory.get(String(site._id));
        try {
          await save(site, m);
          if (m.news && !m.failed) log.log?.(`🔎 [anomaly shadow] ${site.website}: ${m.news.join(", ")}`);
          m.news = null;
        } catch (err) {
          m.failed = true; // no further work in this run, but still useful to compare the other sites with
          log.warn?.(`⚠️ Anomaly result for ${site.website} not saved: ${err.message} (retried in the next run)`);
        }
      }
    }
  }

  return { run, reset: () => (stale = true) };
}
