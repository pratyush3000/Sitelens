// Turns raw checks into five-minute summaries (models/SiteRollup.js), the base for anomaly detection.
//
// - Separate from the checker: it only reads stored logs, on its own timer, one small query at a time. A slow, failing
//   or hanging run delays only the next summary, never a check or an alert.
// - Runs only in the process that holds the monitoring lease.
// - History fill and live work are the same loop: every site moves forward from its last stored summary (or its oldest
//   log) up to now, at most one day per step, taking turns so one site's history does not hold up the others.
// - Safe to repeat: a summary is identified by user + website + start (unique) and always rebuilt completely from the
//   logs. Summaries are written oldest first, so after a crash the newest stored one shows where to continue.
// - Records sent by users through /collect are never used (Log.source). Checks stored before logs had a source are
//   used but counted in `unverified`, so later stages can decide how far to trust them.
// - Checks from before the website was added (Site.addedAt) are never used.
import { realClock } from "./lease.js";
import { BUCKET_MS, bucketStart, registeredFrom, summarizeInBuckets } from "../utils/rollup.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const LOG_FIELDS = "timestamp messagetype success statusCode errorType responseTime source";
const QUERY_LIMIT_MS = 15 * 1000; // the database gives up on a query after this time

export function createMongoRollupStore({ Log, Site, SiteRollup }) {
  const of = site => ({ userId: site.userId, website: site.website });
  const trusted = (site, from, to) => ({ ...of(site), timestamp: { $gte: new Date(from), $lt: new Date(to) }, source: { $ne: "collect" } });
  return {
    prepare: () => SiteRollup.createIndexes(), // the unique index must exist before the first write
    listSites: () => Site.find({}, { website: 1, userId: 1, addedAt: 1 }).maxTimeMS(QUERY_LIMIT_MS).lean(),
    async lastStart(site) {
      const row = await SiteRollup.findOne(of(site)).sort({ start: -1 }).select("start").maxTimeMS(QUERY_LIMIT_MS).lean();
      return row ? row.start.getTime() : null;
    },
    async firstLogAt(site, from, to) {
      const row = await Log.findOne(trusted(site, from, to)).sort({ timestamp: 1 }).select("timestamp").maxTimeMS(QUERY_LIMIT_MS).lean();
      return row ? row.timestamp.getTime() : null;
    },
    readLogs: (site, from, to) =>
      Log.find(trusted(site, from, to)).sort({ timestamp: 1 }).select(LOG_FIELDS).maxTimeMS(QUERY_LIMIT_MS).lean().cursor({ batchSize: 1000 }),
    write: (site, rows) =>
      SiteRollup.bulkWrite(
        rows.map(row => ({ updateOne: { filter: { ...of(site), start: row.start }, update: { $set: row }, upsert: true } })),
        { ordered: true } // oldest first: a failure can only leave the newest part missing
      ),
    siteExists: async site => Boolean(await Site.exists({ _id: site._id, ...of(site) })),
    removeSite: site => SiteRollup.deleteMany(of(site))
  };
}

export function createRollupJob({
  store,
  detector = null, // optional: { run(sites, active), reset() }, called after the summaries (monitoring/anomalyDetector.js)
  isOwner = () => true,
  isDbReady = () => true,
  retentionDays = 30,
  settleMs = 60 * 1000, // wait this long after a bucket ends, so its last checks are stored
  chunkMs = DAY_MS,
  pauseMs = 250, // between history steps
  startDelayMs = 30 * 1000,
  retryMs = 30 * 1000, // while this process may not run (no lease, no database)
  stopWaitMs = 3000,
  detectLimitMs = 2 * 60 * 1000, // the summaries do not wait longer for the anomaly check; it continues in the next run
  clock = realClock,
  wallNow = () => new Date(),
  log = console
}) {
  const retentionMs = retentionDays * DAY_MS;
  const next = new Map(); // site id -> start (ms) of the first bucket not summarised yet
  let prepared = false;
  let running = false;
  let stopping = false;
  let timer = null;
  let current = null;
  const active = () => !stopping && isOwner() && isDbReady();
  const sleep = ms => new Promise(resolve => clock.setTimeout(resolve, ms));

  // Move one site forward by at most one chunk. Returns true when it still has older logs to catch up with.
  async function step(site) {
    const id = String(site._id);
    const now = wallNow().getTime();
    const end = bucketStart(now - settleMs);
    // Logs are deleted after the retention time: only use buckets whose logs are all still there
    const oldest = Math.max(bucketStart(now - retentionMs) + 2 * BUCKET_MS, registeredFrom(site));
    const known = next.has(id);
    const last = known ? next.get(id) - BUCKET_MS : await store.lastStart(site);
    // Rebuild the last finished bucket too, in case one of its checks was stored late
    let from = Math.max(last ?? oldest, oldest);
    if (from >= end) return false;

    if (end - from > chunkMs || (!known && last === null)) {
      // Far behind (first run, long stop): jump over periods without checks instead of reading them day by day
      const first = await store.firstLogAt(site, from, end);
      if (first === null) {
        next.set(id, end);
        return false;
      }
      from = Math.max(from, bucketStart(first));
    }
    const to = Math.min(end, from + chunkMs);
    const rows = await summarizeInBuckets(store.readLogs(site, from, to));
    if (!active()) return false;
    if (rows.length) {
      await store.write(site, rows.map(r => ({ ...r, expiresAt: new Date(r.start.getTime() + retentionMs) })));
      // The site may have been deleted while we were working: its summaries must not come back
      if (!(await store.siteExists(site))) {
        await store.removeSite(site);
        next.delete(id);
        return false;
      }
    }
    next.set(id, to);
    return to < end;
  }

  // Anomaly check for the sites whose summaries are complete; the others catch up later. Never throws, and never holds
  // up the summaries for longer than detectLimitMs.
  let detecting = false;
  async function detect(sites) {
    if (!detector || detecting || !active()) return; // a hanging check is not started a second time
    let expired = false;
    let limit = null;
    const list = sites.filter(s => next.has(String(s._id))).map(site => ({ site, to: next.get(String(site._id)) }));
    detecting = true;
    const work = (async () => detector.run(list, () => !expired && active()))()
      .catch(err => log.warn?.(`⚠️ Anomaly check failed: ${err.message} (retried in the next run)`))
      .finally(() => (detecting = false));
    await Promise.race([work, new Promise(resolve => (limit = clock.setTimeout(resolve, detectLimitMs)))]);
    expired = true;
    clock.clearTimeout(limit);
    if (detecting) log.warn?.("⚠️ Anomaly check takes too long; it is stopped and continues in a later run");
  }

  // Bring every site up to date. Never throws. Returns false when this process may not run now.
  async function runOnce() {
    if (!active()) return false;
    try {
      if (!prepared) {
        await store.prepare();
        prepared = true;
      }
      const sites = await store.listSites();
      let queue = sites;
      const ids = new Set(queue.map(s => String(s._id)));
      for (const id of next.keys()) if (!ids.has(id)) next.delete(id);
      while (queue.length) {
        const behind = [];
        for (const site of queue) {
          if (!active()) return false;
          try {
            if (await step(site)) behind.push(site);
          } catch (err) {
            next.delete(String(site._id)); // read the real position from the database next time
            log.warn?.(`⚠️ Summary for ${site.website} failed: ${err.message} (retried in the next run)`);
          }
        }
        queue = behind;
        if (queue.length) await sleep(pauseMs);
      }
      await detect(sites);
      return active();
    } catch (err) {
      log.warn?.(`⚠️ Summary run failed: ${err.message} (retried in the next run)`);
      return true;
    }
  }

  function loop() {
    if (!running) return;
    current = runOnce().then(ran => {
      current = null;
      if (!running) return;
      const now = wallNow().getTime();
      const untilNext = BUCKET_MS - ((now - settleMs) % BUCKET_MS) + 1000; // just after the next bucket has settled
      timer = clock.setTimeout(loop, ran ? untilNext : retryMs);
    });
  }

  return {
    runOnce,
    // Another process may have worked on (or restarted) the summaries: read positions from the database again
    reset() {
      next.clear();
      detector?.reset();
    },
    start() {
      if (running) return;
      running = true;
      stopping = false;
      timer = clock.setTimeout(loop, startDelayMs);
    },
    // Stops after the current step; waits a short time only, unfinished work is redone by the next run
    async stop() {
      running = false;
      stopping = true;
      if (timer) clock.clearTimeout(timer);
      timer = null;
      if (!current) return;
      let limit = null;
      await Promise.race([current, new Promise(resolve => (limit = clock.setTimeout(resolve, stopWaitMs)))]);
      clock.clearTimeout(limit);
    }
  };
}
