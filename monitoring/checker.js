// One website check: HTTP probe + DNS timing, stored as a Log, with confirmed up/down alerts to the site owner.
//
// - HEAD first; if the server rejects HEAD (>= 400) or HEAD fails, a GET is sent as a stream and closed as soon as
//   the headers arrive, so the body is never downloaded. Response time is time-to-headers.
// - The whole check (HTTP + DNS) shares one deadline (checkTimeoutMs). Hitting it is recorded as a timeout.
// - If the caller aborts (lease lost, site removed, shutdown) the check is dropped: nothing is saved and no alert is sent.
// - Before saving, the site must still exist and this process must still own the monitoring lease.
import axios from "axios";
import dns from "dns";
import sslChecker from "ssl-checker";

import { classifyCheckResult, advanceAlertState, restoreAlertState } from "../utils/monitorLogic.js";
import { PERFORMANCE_THRESHOLDS } from "../config.js";
import { realClock } from "./lease.js";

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

function timeoutError(ms) {
  const err = new Error(`Check timed out after ${ms}ms`);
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
export async function probe(url, { http = axios.request, signal, clock = realClock } = {}) {
  let headError = null;
  let start = clock.now();
  try {
    const head = await http({ method: "HEAD", url, signal, headers: REQUEST_HEADERS, validateStatus: () => true, maxRedirects: 5 });
    if (head.status < 400) return { statusCode: head.status, responseTime: Math.round(clock.now() - start), method: "HEAD" };
  } catch (err) {
    if (signal?.aborted) throw err;
    headError = err;
  }

  // Many servers reject HEAD: confirm with a GET, but stop reading as soon as the headers arrive
  start = clock.now();
  const res = await http({
    method: "GET",
    url,
    signal,
    headers: REQUEST_HEADERS,
    validateStatus: () => true,
    maxRedirects: 5,
    responseType: "stream",
    decompress: false
  });
  const responseTime = Math.round(clock.now() - start);
  try {
    res.data?.destroy?.();
  } catch {
    // ignore
  }
  return { statusCode: res.status, responseTime, method: "GET", headError };
}

export function createChecker({
  Log,
  Site,
  isOwner = () => true,
  notifySiteOwner = async () => {},
  http = axios.request,
  resolveDns = resolveDnsTimed,
  sslLookup = defaultSslLookup,
  clock = realClock,
  checkTimeoutMs = 15000,
  sslRefreshMs = 6 * 60 * 60 * 1000,
  downConfirmations = 2,
  log = console
}) {
  const alertStates = new Map(); // site key -> { confirmed, consecutiveDown }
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

    try {
      try {
        const r = await probe(website, { http, signal: combined, clock });
        statusCode = r.statusCode;
        responseTime = r.responseTime;
      } catch (err) {
        requestError = deadline.signal.aborted && !signal.aborted ? timeoutError(checkTimeoutMs) : err;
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
      timestamp: new Date()
    };
    if (result.errorType) logData.errorType = result.errorType;
    if (requestError) logData.error = requestError.message || String(requestError);
    else if (statusCode >= 400) logData.error = `HTTP ${statusCode}`;
    if (typeof dnsResolutionTime === "number") logData.dnsResolutionTime = dnsResolutionTime;
    if (statusCode !== null) {
      const days = sslDaysFor(website);
      if (typeof days === "number") logData.sslExpiryDays = days;
    }

    // Restore confirmation state after a restart from the latest stored logs (before saving this one)
    if (!alertStates.has(key)) {
      const recent = await Log.find({ website, userId }).sort({ timestamp: -1 }).limit(10).lean();
      if (!alertStates.has(key)) alertStates.set(key, restoreAlertState(recent, { confirmations: downConfirmations }));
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

    try {
      await Log.create(logData);
    } catch (err) {
      log.error?.(`❌ Failed saving log for ${website}: ${err.message}`);
      return { saved: false, logData };
    }

    const { state, transition } = advanceAlertState(alertStates.get(key), result.alertState, { confirmations: downConfirmations });
    alertStates.set(key, state);

    if (result.errorType && result.errorType !== "blocked") {
      log.warn?.(`[${result.errorType.toUpperCase()}] ${website}: ${logData.error || statusCode}`);
    }

    if (transition) {
      if (!isOwner() || signal.aborted) return { saved: true, logData, transition: null, alertSkipped: "not_owner" };
      try {
        await notifySiteOwner(userId, website, transition, {
          ts: logData.timestamp.toISOString(),
          error: logData.error,
          respTime: responseTime
        });
      } catch (err) {
        log.error?.(`❌ Alert failed for ${website}: ${err.message}`);
      }
    }
    return { saved: true, logData, transition };
  }

  return {
    check,
    forget(key) {
      alertStates.delete(key);
    },
    alertStates
  };
}
