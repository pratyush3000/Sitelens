// One website check: HTTP probe + DNS timing, stored as a Log. Confirmed DOWN / RECOVERED changes are added to the
// notification outbox (monitoring/notificationQueue.js); the check never waits for an email to be sent.
//
// - HEAD first; if the server rejects HEAD (>= 400) or HEAD fails, a GET is sent as a stream and closed as soon as
//   the headers arrive, so the body is never downloaded. Response time is time-to-headers.
// - The whole check (HTTP + DNS) shares one deadline (checkTimeoutMs). Hitting it (connection, TLS handshake or
//   response headers stalled) is a failed check (errorType "timeout"), confirmed like any other failure: two in a row
//   send a DOWN alert. The abort closes the request and its socket. If HEAD has not answered after a third of the
//   budget, a GET runs next to it and the first answer wins (see probe()).
// - If the caller aborts (lease lost, site removed, shutdown) the check is dropped: nothing is saved and no alert is sent.
// - Before saving, the site must still exist and this process must still own the monitoring lease.
import axios from "axios";
import dns from "dns";
import sslChecker from "ssl-checker";

import { classifyCheckResult, advanceAlertState, restoreAlertState, alertStateFromLog, safeErrorMessage } from "../utils/monitorLogic.js";
import { PERFORMANCE_THRESHOLDS } from "../config.js";
import { realClock } from "./lease.js";

const RESTORE_LOGS = 10;
// Stored logs that count as "site answered" for alerts (alertStateFromLog() === "up")
const AVAILABLE_FILTER = [{ messagetype: "up" }, { errorType: "client_error" }, { statusCode: { $gte: 400, $lt: 500 } }];

const REQUEST_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.5",
  "Accept-Encoding": "gzip, deflate",
  Connection: "keep-alive"
};

export function evaluateResponse({ responseTime = 0, statusCode = 0 }) {
  const { excellent, acceptable, concerning } = PERFORMANCE_THRESHOLDS;
  if (statusCode >= 500) return "critical";
  if (statusCode >= 400) return "concerning";
  if (responseTime > concerning.maxResponseTime) return "concerning";
  if (responseTime > acceptable.maxResponseTime) return "acceptable";
  if (responseTime > excellent.maxResponseTime) return "acceptable";
  return "excellent";
}

function timeoutError(ms, stage) {
  const which = { HEAD: "the HEAD request", GET: "the GET request", "HEAD+GET": "the HEAD or GET request" }[stage];
  const waiting = which ? ` (no answer to ${which}: connection, TLS or response headers stalled)` : "";
  const err = new Error(`Check timed out after ${ms}ms${waiting}`);
  err.code = "ETIMEDOUT";
  return err;
}

// DNS lookup that is cancelled when the signal aborts. Returns elapsed ms.
export async function resolveDnsTimed(hostname, { signal, timeoutMs = 5000, now = () => performance.now() } = {}) {
  const resolver = new dns.promises.Resolver({ timeout: Math.max(1, Math.min(timeoutMs, 5000)), tries: 1 });
  const onAbort = () => resolver.cancel();
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  signal?.addEventListener("abort", onAbort, { once: true });
  const start = now();
  try {
    await resolver.resolve(hostname);
    return now() - start;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

async function defaultSslLookup(hostname) {
  const result = await sslChecker(hostname, { method: "GET", timeout: 5000 });
  return result?.daysRemaining ?? null;
}

// Probe a URL. Returns { statusCode, responseTime, method }. Throws on network errors / abort.
// HEAD first. If HEAD has not answered after headTimeoutMs, a GET is started next to it (HEAD keeps running) and the
// first usable answer wins: a server that hangs on HEAD but answers GET is not reported as down, and a slow site that
// answers HEAD late still has the caller's whole deadline. If HEAD fails or is rejected (>= 400), the GET decides.
// progress.stage tells the caller which request(s) were waiting when the deadline hit.
export async function probe(url, { http = axios.request, signal, clock = realClock, headTimeoutMs = null, progress = {} } = {}) {
  const head = new AbortController();
  const get = new AbortController();
  const withCaller = own => (signal ? AbortSignal.any([signal, own.signal]) : own.signal);
  const headStart = clock.now();
  let getPromise = null;
  let headPending = true;

  // Many servers reject HEAD: confirm with a GET, but stop reading as soon as the headers arrive
  const runGet = () => {
    if (!getPromise) {
      progress.stage = headPending ? "HEAD+GET" : "GET";
      const getStart = clock.now();
      getPromise = http({
        method: "GET",
        url,
        signal: withCaller(get),
        headers: REQUEST_HEADERS,
        validateStatus: () => true,
        maxRedirects: 5,
        responseType: "stream",
        decompress: false
      }).then(res => {
        const responseTime = Math.round(clock.now() - getStart);
        try {
          res.data?.destroy?.();
        } catch {
          // ignore
        }
        return { statusCode: res.status, responseTime, method: "GET" };
      });
      getPromise.catch(() => {}); // handled where it is awaited
    }
    return getPromise;
  };

  const headOk = h => Boolean(h.res) && h.res.status < 400;
  progress.stage = "HEAD";
  const headDone = http({ method: "HEAD", url, signal: withCaller(head), headers: REQUEST_HEADERS, validateStatus: () => true, maxRedirects: 5 })
    .then(res => ({ res, responseTime: Math.round(clock.now() - headStart) }), err => ({ err }))
    .then(h => {
      headPending = false;
      if (getPromise && !headOk(h) && !signal?.aborted) progress.stage = "GET"; // only the GET can still answer
      return h;
    });
  const headResult = h => ({ statusCode: h.res.status, responseTime: h.responseTime, method: "HEAD" });

  let hedgeTimer = null;
  const hedge = new Promise(resolve => {
    if (headTimeoutMs > 0) hedgeTimer = clock.setTimeout(() => resolve("hedge"), headTimeoutMs);
  });
  try {
    let first = await Promise.race([headDone, hedge]);
    if (first === "hedge") {
      // HEAD is slow: run a GET next to it, first usable answer wins
      const viaGet = runGet().then(g => ({ get: g }), err => ({ getErr: err }));
      first = await Promise.race([headDone, viaGet]);
      if (first.get) return first.get;
      if (first.getErr) {
        if (signal?.aborted) throw first.getErr;
        const h = await headDone; // the GET failed: HEAD may still answer
        if (headOk(h)) return headResult(h);
        throw first.getErr;
      }
      // HEAD finished first (handled below)
    }
    if (headOk(first)) return headResult(first);
    if (first.err && signal?.aborted) throw first.err;
    return await runGet();
  } finally {
    if (hedgeTimer !== null) clock.clearTimeout(hedgeTimer);
    // the request that was not used is cancelled (a finished request is not affected)
    head.abort(new Error("probe finished"));
    get.abort(new Error("probe finished"));
  }
}

export function createChecker({
  Log,
  Site,
  isOwner = () => true,
  enqueueAlert = async () => ({ queued: true }), // adds a DOWN / RECOVERED alert to the outbox (never sends email)
  openOutage = async () => null, // start of the outage whose DOWN is in the outbox without a RECOVERED, or null
  http = axios.request,
  resolveDns = resolveDnsTimed,
  sslLookup = defaultSslLookup,
  clock = realClock,
  checkTimeoutMs = 15000,
  sslRefreshMs = 6 * 60 * 60 * 1000,
  downConfirmations = 2,
  log = console
}) {
  const alertStates = new Map(); // site key -> { confirmed, consecutiveDown, downSince, siteId }
  const sslCache = new Map(); // hostname -> { days, checkedAt, pending }

  function sslDaysFor(website) {
    let hostname;
    try {
      const u = new URL(website);
      if (u.protocol !== "https:") return null;
      hostname = u.hostname;
    } catch {
      return null;
    }
    const entry = sslCache.get(hostname);
    const stale = !entry || clock.now() - entry.checkedAt >= sslRefreshMs;
    if (stale && !entry?.pending) {
      // Refresh in the background so the check deadline is not spent on TLS inspection
      const next = { days: entry?.days ?? null, checkedAt: entry?.checkedAt ?? -Infinity, pending: true };
      sslCache.set(hostname, next);
      Promise.resolve()
        .then(() => sslLookup(hostname))
        .then(days => sslCache.set(hostname, { days: typeof days === "number" ? days : null, checkedAt: clock.now(), pending: false }))
        .catch(err => {
          log.warn?.(`⚠️ SSL check failed for ${hostname}: ${err.message}`);
          sslCache.set(hostname, { days: next.days, checkedAt: clock.now(), pending: false });
        });
    }
    return entry?.days ?? null;
  }

  async function check(site, signal = new AbortController().signal) {
    if (signal.aborted) return { skipped: "aborted" };
    const { website, userId, key } = site;
    const siteId = String(site.id);

    // One deadline for the whole check
    const deadline = new AbortController();
    const deadlineAt = clock.now() + checkTimeoutMs;
    const timer = clock.setTimeout(() => deadline.abort(timeoutError(checkTimeoutMs)), checkTimeoutMs);
    const combined = AbortSignal.any([signal, deadline.signal]);

    let statusCode = null;
    let responseTime = null;
    let requestError = null;
    let dnsResolutionTime = null;
    const started = clock.now();
    const progress = {}; // which request was waiting when the deadline hit

    try {
      try {
        const r = await probe(website, { http, signal: combined, clock, headTimeoutMs: Math.floor(checkTimeoutMs / 3), progress });
        statusCode = r.statusCode;
        responseTime = r.responseTime;
      } catch (err) {
        requestError = deadline.signal.aborted && !signal.aborted ? timeoutError(checkTimeoutMs, progress.stage) : err;
        responseTime = Math.round(clock.now() - started);
      }
      if (signal.aborted) return { skipped: signal.reason?.reason || "aborted" };

      // DNS timing with whatever budget is left
      const remaining = deadlineAt - clock.now();
      if (remaining > 0 && !combined.aborted) {
        try {
          dnsResolutionTime = await resolveDns(new URL(website).hostname, { signal: combined, timeoutMs: remaining });
        } catch {
          dnsResolutionTime = null;
        }
      }
    } finally {
      clock.clearTimeout(timer);
    }
    if (signal.aborted) return { skipped: signal.reason?.reason || "aborted" };

    const result = classifyCheckResult({ statusCode, error: requestError });
    const rating = result.errorType === "blocked" ? "acceptable"
      : result.errorType === "timeout" ? "concerning"
      : statusCode !== null ? evaluateResponse({ responseTime, statusCode })
      : "critical";

    const logData = {
      website,
      userId,
      messagetype: result.messagetype,
      success: result.success,
      statusCode,
      responseTime,
      rating,
      timestamp: new Date(),
      source: "monitor"
    };
    if (result.errorType) logData.errorType = result.errorType;
    if (requestError) logData.error = safeErrorMessage(requestError);
    else if (statusCode >= 400) logData.error = `HTTP ${statusCode}`;
    if (typeof dnsResolutionTime === "number") logData.dnsResolutionTime = dnsResolutionTime;
    if (statusCode !== null) {
      const days = sslDaysFor(website);
      if (typeof days === "number") logData.sslExpiryDays = days;
    }

    // Restore confirmation state after a restart from the latest stored logs (before saving this one)
    // Also when the state belongs to an earlier website with the same URL, which was deleted and added again
    if (alertStates.get(key)?.siteId !== siteId) {
      const restored = await restoreFromLogs(site);
      if (alertStates.get(key)?.siteId !== siteId) alertStates.set(key, { ...restored, siteId });
    }

    // Guards: dropped, removed, or no longer the lease holder -> do not write anything
    if (signal.aborted) return { skipped: signal.reason?.reason || "aborted" };
    const stillExists = await Site.exists(site.id ? { _id: site.id, userId, website } : { userId, website });
    if (!stillExists) {
      alertStates.delete(key);
      return { skipped: "removed" };
    }
    if (signal.aborted) return { skipped: signal.reason?.reason || "aborted" };
    if (!isOwner()) return { skipped: "not_owner" };

    const { state, transition, episodeStart } = advanceAlertState(alertStates.get(key), result.alertState, {
      confirmations: downConfirmations,
      at: logData.timestamp
    });

    // A state change is queued BEFORE the log is saved, and the in-memory state only moves on once both are stored.
    // If either write fails (or the process dies in between), the next check detects the same change for the same
    // outage, which has the same outbox key, so the alert is queued exactly once. The email itself is sent later by
    // the notification loop: this check never waits for email delivery.
    let queued = null;
    if (transition) {
      try {
        queued = await enqueueAlert({
          type: transition,
          userId,
          website,
          episodeStart: episodeStart ?? logData.timestamp,
          detectedAt: logData.timestamp,
          error: logData.error,
          statusCode,
          responseTime
        });
      } catch (err) {
        log.error?.(`❌ Could not queue ${transition.toUpperCase()} alert for ${website}: ${err.message} (retried on the next check)`);
        queued = false;
      }
    }

    try {
      await Log.create(logData);
    } catch (err) {
      log.error?.(`❌ Failed saving log for ${website}: ${err.message}`);
      return { saved: false, logData };
    }

    if (queued !== false) alertStates.set(key, { ...state, siteId });

    if (result.errorType && result.errorType !== "blocked") {
      log.warn?.(`[${result.errorType.toUpperCase()}] ${website}: ${logData.error || statusCode}`);
    }

    return { saved: true, logData, transition: queued === false ? null : transition, ...(queued === false && { alertQueueFailed: transition }) };
  }

  // Alert state from our own stored checks (source "monitor"). When the newest ones are all one long outage, it may have
  // started before them: look up its real first failed check so the RECOVERED alert matches the DOWN alert of the outage.
  // Not used:
  // - records from before the website was added: an old outage is not an outage of this website;
  // - records sent by a customer through /collect;
  // - records without a source (stored before logs had one): nothing in them proves who wrote them. For that time the
  //   alert outbox is the evidence, because only SiteLens writes to it.
  async function restoreFromLogs({ website, userId, addedAt }) {
    const since = addedAt ? { $gte: addedAt } : {};
    const own = { website, userId, source: "monitor" };
    const recent = await Log.find({ ...own, ...(addedAt && { timestamp: since }) }).sort({ timestamp: -1 }).limit(RESTORE_LOGS).lean();
    const state = restoreAlertState(recent, { confirmations: downConfirmations });
    // Any answer among them: the current outage started after it, and the replay already found that start. Looking further
    // back would find an earlier outage, whose RECOVERED was already sent, and the new one would be dropped as a duplicate.
    if (recent.some(l => alertStateFromLog(l) === "up")) return state;
    const oldest = recent[recent.length - 1];
    const complete = recent.length < RESTORE_LOGS; // there are no older checks of our own
    let lastUp = null;
    try {
      if (!complete) {
        lastUp = await Log.findOne({ ...own, timestamp: { ...since, $lt: oldest.timestamp }, $or: AVAILABLE_FILTER })
          .sort({ timestamp: -1 })
          .select("timestamp")
          .lean();
      }
    } catch (err) {
      log.warn?.(`⚠️ Could not look up the start of the outage for ${website}: ${err.message}`);
      return state;
    }
    if (!lastUp) {
      // The site never answered one of our own checks, so an outage may have started before the first of them. If this
      // cannot be read, the check fails and the next one tries again: guessing could repeat or lose an alert.
      const start = await openOutage({ website, userId, since: addedAt });
      if (start) return { confirmed: "down", consecutiveDown: Math.max(state.consecutiveDown, downConfirmations), downSince: new Date(start) };
    }
    if (complete) return state;
    try {
      const firstDown = await Log.findOne({
        ...own,
        messagetype: "down",
        timestamp: { ...(lastUp ? { $gt: lastUp.timestamp } : since), $lte: oldest.timestamp }
      })
        .sort({ timestamp: 1 })
        .select("timestamp")
        .lean();
      if (firstDown?.timestamp) state.downSince = new Date(firstDown.timestamp);
    } catch (err) {
      log.warn?.(`⚠️ Could not look up the start of the outage for ${website}: ${err.message}`);
    }
    return state;
  }

  return {
    check,
    forget(key) {
      alertStates.delete(key);
    },
    alertStates
  };
}
