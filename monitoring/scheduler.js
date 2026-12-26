// Per-site scheduler: each site is checked every `intervalMs`, at most `concurrency` checks run at once,
// and a site is never checked again while its previous check is still running.
// Checks only run while the database is connected and this process holds the monitoring lease.
import { realClock } from "./lease.js";

const MINUTE_MS = 60_000;

export function abortReason(reason) {
  const err = new Error(`check aborted: ${reason}`);
  err.name = "AbortError";
  err.reason = reason;
  return err;
}

export function createScheduler({
  loadSites, // async () => [{ _id, website, userId }]
  runCheck, // async (site, signal) => any; site = { key, id, website, userId, addedAt }
  isOwner = () => true,
  isDbReady = () => true,
  onSiteRemoved = () => {},
  intervalMs = 20000,
  concurrency = 20,
  refreshMs = 15000,
  tickMs = 1000,
  newSiteJitterMs = 2000,
  clock = realClock,
  random = Math.random,
  log = console
}) {
  const sites = new Map(); // key -> { site, nextDueAt }
  const inFlight = new Map(); // key -> { controller, promise }
  const completions = []; // timestamps of finished checks (last minute)
  const lagSamples = []; // [time, lagMs] (last minute)

  let running = false;
  let tickTimer = null;
  let loadedOnce = false;
  let refreshing = null;
  let nextRefreshAt = 0;
  let paused = true;
  let lastTickAt = null;

  const keyOf = doc => `${doc.userId}|${doc.website}`;

  function prune(now) {
    while (completions.length && completions[0] <= now - MINUTE_MS) completions.shift();
    while (lagSamples.length && lagSamples[0][0] <= now - MINUTE_MS) lagSamples.shift();
  }

  async function refresh() {
    const now = clock.now();
    try {
      const docs = await loadSites();
      const seen = new Set();
      const firstLoad = !loadedOnce;
      for (const doc of docs || []) {
        if (!doc || typeof doc.website !== "string" || !doc.website || !doc.userId) continue;
        const key = keyOf(doc);
        seen.add(key);
        const site = { key, id: doc._id, website: doc.website, userId: doc.userId, addedAt: doc.addedAt };
        const existing = sites.get(key);
        if (existing) {
          existing.site = site;
        } else {
          // Spread the first load over a full interval to avoid a thundering herd; new sites start within a couple of seconds
          const jitter = firstLoad ? random() * intervalMs : random() * Math.min(newSiteJitterMs, intervalMs);
          sites.set(key, { site, nextDueAt: now + jitter });
        }
      }
      for (const key of [...sites.keys()]) {
        if (seen.has(key)) continue;
        sites.delete(key);
        inFlight.get(key)?.controller.abort(abortReason("removed"));
        try {
          onSiteRemoved(key);
        } catch {
          // ignore
        }
      }
      loadedOnce = true;
      nextRefreshAt = clock.now() + refreshMs;
    } catch (err) {
      log.warn?.(`⚠️ Site list refresh failed: ${err.message}`);
      nextRefreshAt = clock.now() + Math.min(refreshMs, 5000);
    }
  }

  function launch(entry, now) {
    const { site } = entry;
    lagSamples.push([now, Math.max(0, now - entry.nextDueAt)]);
    entry.nextDueAt += intervalMs;
    if (entry.nextDueAt <= now) entry.nextDueAt = now + intervalMs; // fell behind: skip missed runs, don't burst

    const controller = new AbortController();
    const promise = Promise.resolve()
      .then(() => runCheck(site, controller.signal))
      .catch(err => {
        if (!controller.signal.aborted) log.error?.(`❌ Check failed for ${site.website}: ${err?.message || err}`);
      })
      .finally(() => {
        inFlight.delete(site.key);
        completions.push(clock.now());
      });
    inFlight.set(site.key, { controller, promise });
  }

  function tick() {
    const now = clock.now();
    lastTickAt = now;
    prune(now);

    if (!isDbReady() || !isOwner()) {
      paused = true;
      return;
    }

    if (paused) {
      paused = false;
      // Resuming after a DB outage or lease change: spread overdue sites instead of firing them all at once
      for (const entry of sites.values()) {
        if (entry.nextDueAt <= now) entry.nextDueAt = now + random() * intervalMs;
      }
    }

    if (!refreshing && now >= nextRefreshAt) {
      refreshing = refresh().finally(() => {
        refreshing = null;
        // start newly due sites right away instead of waiting for the next tick
        if (running && isDbReady() && isOwner()) dispatch(clock.now());
      });
    }
    dispatch(now);
  }

  function dispatch(now) {
    if (!loadedOnce) return;
    const due = [];
    for (const entry of sites.values()) {
      if (entry.nextDueAt <= now && !inFlight.has(entry.site.key)) due.push(entry);
    }
    due.sort((a, b) => a.nextDueAt - b.nextDueAt);
    for (const entry of due) {
      if (inFlight.size >= concurrency) break;
      launch(entry, now);
    }
  }

  function loop() {
    if (!running) return;
    try {
      tick();
    } catch (err) {
      log.error?.("❌ Scheduler tick failed:", err.message);
    }
    tickTimer = clock.setTimeout(loop, tickMs);
  }

  function abortAll(reason = "aborted") {
    for (const { controller } of inFlight.values()) controller.abort(abortReason(reason));
  }

  function waitFor(promise, ms) {
    return new Promise(resolve => {
      const timer = clock.setTimeout(() => resolve(false), ms);
      promise.then(() => {
        clock.clearTimeout(timer);
        resolve(true);
      });
    });
  }

  return {
    start() {
      if (running) return;
      running = true;
      loop();
    },

    // Stop scheduling; wait for running checks, then abort whatever is left after timeoutMs
    async stop({ timeoutMs = 20000 } = {}) {
      running = false;
      if (tickTimer) clock.clearTimeout(tickTimer);
      tickTimer = null;
      const pending = () => Promise.allSettled([...inFlight.values()].map(f => f.promise));
      const startedWith = inFlight.size;
      const finished = await waitFor(pending(), timeoutMs);
      if (!finished) {
        const left = inFlight.size;
        abortAll("shutdown");
        await waitFor(pending(), 2000);
        return { waitedFor: startedWith, aborted: left };
      }
      if (refreshing) await refreshing;
      return { waitedFor: startedWith, aborted: 0 };
    },

    abortAll,

    refreshSoon() {
      nextRefreshAt = 0;
    },

    // test helper: run one tick now
    tick,

    stats() {
      const now = clock.now();
      prune(now);
      return {
        sites: sites.size,
        inFlight: inFlight.size,
        checksLastMinute: completions.length,
        maxLagMs: Math.round(lagSamples.reduce((m, [, lag]) => Math.max(m, lag), 0)),
        lastTickAgoMs: lastTickAt === null ? null : Math.round(now - lastTickAt),
        paused
      };
    }
  };
}
