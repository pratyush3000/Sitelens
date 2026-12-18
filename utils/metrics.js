// Site statistics: ONE definition shared by the dashboard cards, the site details panel, the incident timeline,
// the timeframe report (and its PDF) and the daily report email.
//
// Every check is put in one of three classes (the same rules everywhere):
//   OUTAGE        "down" that is not a 4xx: HTTP 5xx, DNS or connection failure, no answer within the check deadline
//                 (timeout). Starts or continues an incident.
//   AVAILABLE     the site answered: "up" (2xx/3xx, 401/403 blocked), success === true, or a 4xx page error.
//                 Ends an incident.
//   INCONCLUSIVE  anything else: timeouts stored by older versions as "warn". Neither starts nor ends an incident.
// "Successful" checks (used for response times and slow requests): messagetype "up" or success === true.
//
// Time-based uptime, with monitoring gaps kept apart:
//   monitored period = from the window start (if the site was already monitored before it) or from the first
//   check inside the window, until now. Time before monitoring started is not part of it.
//   Each check vouches for the site's state (the last decisive class; inconclusive checks keep the previous one) only for a
//   grace period: gapThresholdFor(interval) = 3 check intervals, at least 60 s. Any longer stretch without a check
//   (worker stopped or restarting, service asleep, database unreachable...) is UNKNOWN time, never up or down time.
//   up + down + unknown = monitored period, and   uptime % = up / (up + down)   (observed time only).
//
// The work is split in two steps so MongoDB can do the heavy part:
//   1. a raw per-site summary of the checks inside the window. Built by summarizeLogs() here (in memory) or by the
//      aggregation in utils/siteStatsQuery.js. Both produce the same shape; a real-MongoDB test checks they agree.
//   2. finalizeSiteStats(): uptime, coverage and incidents from the raw summary. Always this one function.

export const OUTAGE = -1;
export const INCONCLUSIVE = 0;
export const AVAILABLE = 1;
export const MAX_INCIDENTS = 50;
export const LATENCY_POINTS = 50;
// A window counts as fully covered when the first check came within this time of the window start
export const COVERAGE_TOLERANCE_MS = 60 * 1000;
export const MIN_GAP_THRESHOLD_MS = 60 * 1000;
export const DEFAULT_GAP_THRESHOLD_MS = MIN_GAP_THRESHOLD_MS;

// How long one check vouches for the site's state: 3 check intervals (a missed check or a worker takeover is not
// a gap), never less than 60 s
export function gapThresholdFor(intervalMs) {
  const n = Number(intervalMs);
  return Math.max(MIN_GAP_THRESHOLD_MS, Number.isFinite(n) && n > 0 ? 3 * n : 0);
}

const ts = log => new Date(log.timestamp).getTime();
const isNum = v => typeof v === "number" && !Number.isNaN(v);

// 4xx page error; statusCode is checked too because logs written before errorType was in the schema lack it
export function isClientError(log) {
  return log.errorType === "client_error" || (isNum(log.statusCode) && log.statusCode >= 400 && log.statusCode < 500);
}

export function isSuccessful(log) {
  return log.messagetype === "up" || log.success === true;
}

export function classifyLog(log) {
  if (log.messagetype === "down" && !isClientError(log)) return OUTAGE;
  if (isSuccessful(log) || isClientError(log)) return AVAILABLE;
  return INCONCLUSIVE;
}

export const REPORT_RANGES = {
  "24h": { ms: 24 * 60 * 60 * 1000, label: "last 24 hours" },
  "7d": { ms: 7 * 24 * 60 * 60 * 1000, label: "last 7 days" },
  "30d": { ms: 30 * 24 * 60 * 60 * 1000, label: "last 30 days" }
};

export function resolveReportRange(range, now = new Date()) {
  const key = REPORT_RANGES[range] ? range : "24h";
  return { range: key, startTime: new Date(now.getTime() - REPORT_RANGES[key].ms), timeframeLabel: REPORT_RANGES[key].label };
}

// "45 s", "3 min", "2 h 5 min", "3 days 4 h"
export function formatDuration(ms) {
  if (!isNum(ms) || ms < 0) return null;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} days ${h % 24} h` : `${d} days`;
}

// ---------------- step 1 (in memory): raw summary of one site's checks inside the window ----------------
export function summarizeLogs(logs, { slowThreshold = 2000, now = new Date(), maxIncidents = MAX_INCIDENTS, gapThresholdMs = DEFAULT_GAP_THRESHOLD_MS } = {}) {
  const sorted = [...logs].sort((a, b) => ts(a) - ts(b));
  const raw = {
    total: sorted.length,
    successes: 0,
    inconclusive: 0,
    rtSum: 0,
    rtCount: 0,
    rtMin: null,
    rtMax: null,
    slowRequests: 0,
    serverErrors: 0,
    clientErrors: 0,
    firstAt: sorted.length ? new Date(ts(sorted[0])) : null,
    lastAt: sorted.length ? new Date(ts(sorted[sorted.length - 1])) : null,
    lastRating: sorted.length ? sorted[sorted.length - 1].rating ?? null : null,
    sslExpiryDays: null,
    lastResponseTime: null,
    dnsSum: 0,
    dnsCount: 0,
    statusCodes: {},
    latencyHistory: [],
    incidentCount: 0,
    incidents: [],
    firstDecisive: null,
    // time attribution (ms) of the in-window checks, see finalizeSiteStats
    upMs: 0,
    downMs: 0,
    unknownMs: 0,
    nullCovMs: 0, // covered by a check, but no decisive state yet in the window (resolved with the prior state)
    nullUnkMs: 0, // the unknown part of that same stretch
    lastState: null
  };

  const nowMs = new Date(now).getTime();
  const all = [];
  let current = null;
  let state = null; // last decisive class so far (inconclusive checks keep it)
  for (let i = 0; i < sorted.length; i++) {
    const log = sorted[i];
    const cls = classifyLog(log);
    const at = new Date(ts(log));
    const ok = isSuccessful(log);
    const rt = ok && isNum(log.responseTime) ? log.responseTime : null;

    if (ok) raw.successes++;
    if (cls === INCONCLUSIVE) raw.inconclusive++;
    if (rt !== null) {
      raw.rtSum += rt;
      raw.rtCount++;
      raw.rtMin = raw.rtMin === null ? rt : Math.min(raw.rtMin, rt);
      raw.rtMax = raw.rtMax === null ? rt : Math.max(raw.rtMax, rt);
      if (rt > slowThreshold) raw.slowRequests++;
      raw.lastResponseTime = rt;
      raw.latencyHistory.push({ time: at, latency: rt });
    }
    if (isNum(log.statusCode)) {
      if (log.statusCode >= 500) raw.serverErrors++;
      else if (log.statusCode >= 400) raw.clientErrors++;
      if (log.statusCode > 0) raw.statusCodes[log.statusCode] = (raw.statusCodes[log.statusCode] || 0) + 1;
    }
    if (isNum(log.sslExpiryDays)) raw.sslExpiryDays = log.sslExpiryDays;
    if (isNum(log.dnsResolutionTime)) {
      raw.dnsSum += log.dnsResolutionTime;
      raw.dnsCount++;
    }

    if (cls !== INCONCLUSIVE && raw.firstDecisive === null) raw.firstDecisive = { at, cls };
    if (cls !== INCONCLUSIVE) state = cls;
    if (cls === OUTAGE) {
      if (!current) {
        current = { startedAt: at, lastFailedAt: at, recoveredAt: null, failedChecks: 0, lastError: null, lastStatusCode: null, downMs: 0, gapMs: 0 };
        all.push(current);
      }
      current.failedChecks++;
      current.lastFailedAt = at;
      current.lastError = log.error ?? null;
      current.lastStatusCode = isNum(log.statusCode) ? log.statusCode : null;
    } else if (cls === AVAILABLE && current) {
      current.recoveredAt = at;
      current = null;
    }

    // Time from this check to the next one (or to now): covered for at most the grace period, the rest is unknown
    const nextMs = i + 1 < sorted.length ? ts(sorted[i + 1]) : nowMs;
    const span = Math.max(0, nextMs - at.getTime());
    const cov = Math.min(span, gapThresholdMs);
    const unk = span - cov;
    raw.unknownMs += unk;
    if (state === AVAILABLE) raw.upMs += cov;
    else if (state === OUTAGE) {
      raw.downMs += cov;
      current.downMs += cov;
      current.gapMs += unk;
    } else {
      raw.nullCovMs += cov;
      raw.nullUnkMs += unk;
    }
  }
  raw.lastState = state;

  raw.latencyHistory = raw.latencyHistory.slice(-LATENCY_POINTS);
  raw.incidentCount = all.length;
  raw.incidents = all.reverse().slice(0, maxIncidents); // newest first
  return raw;
}

// Prior state from the logs BEFORE the window: was the site monitored, when was the last check, and what was the
// last decisive state (OUTAGE / AVAILABLE / null when only timeouts or nothing)?
export function priorStateFromLogs(logsBeforeWindow) {
  const sorted = [...logsBeforeWindow].sort((a, b) => ts(b) - ts(a)); // newest first
  const lastDecisive = sorted.find(l => classifyLog(l) !== INCONCLUSIVE);
  const state = lastDecisive ? classifyLog(lastDecisive) : null;
  return {
    exists: sorted.length > 0,
    lastAt: sorted.length ? new Date(ts(sorted[0])) : null,
    state,
    inOutage: state === OUTAGE
  };
}

export const NO_PRIOR = Object.freeze({ exists: false, lastAt: null, state: null, inOutage: false });

// ---------------- step 2: final statistics (the only place uptime, gaps, coverage and incidents are computed) ----------------
const pct = (part, whole) => (whole > 0 ? parseFloat(((part / whole) * 100).toFixed(2)) : 0);

export function finalizeSiteStats(raw, { windowStart, now = new Date(), prior = NO_PRIOR, rangeLabel = "last 24 hours", gapThresholdMs = DEFAULT_GAP_THRESHOLD_MS }) {
  const startMs = new Date(windowStart).getTime();
  const nowMs = new Date(now).getTime();
  const windowMs = nowMs - startMs;

  if (!raw || raw.total === 0) {
    return {
      hasData: false,
      totalChecks: 0,
      successes: 0,
      failures: 0,
      inconclusiveChecks: 0,
      uptime: null,
      uptimePercent: null,
      averageResponseTime: null,
      lastResponseTime: null,
      minResponseTime: null,
      maxResponseTime: null,
      slowRequests: 0,
      serverErrors: 0,
      clientErrors: 0,
      sslExpiryDays: null,
      statusCodes: {},
      latencyHistory: [],
      lastRating: null,
      avgDnsTime: null,
      downtimeEvents: 0,
      totalIncidents: 0,
      totalDowntimeMs: 0,
      totalDowntime: 0,
      upMs: 0,
      downMs: 0,
      unknownMs: 0,
      upPercent: 0,
      downPercent: 0,
      unknownPercent: 0,
      monitoringGapLabel: null,
      recentDowntimes: [],
      incidents: [],
      monitoredSince: null,
      monitoredMs: 0,
      windowMs,
      fullyCovered: false,
      coverageLabel: `No checks in the ${rangeLabel}`
    };
  }

  const firstMs = new Date(raw.firstAt).getTime();
  const monitoredFromMs = prior.exists ? startMs : firstMs;
  const monitoredMs = Math.max(0, nowMs - monitoredFromMs);
  const fullyCovered = prior.exists || firstMs - startMs <= COVERAGE_TOLERANCE_MS;

  // The stretch from the window start to the first check in the window (only when monitoring had already started):
  // the last check before the window still vouches for it up to the grace period, the rest is a gap.
  const headMs = prior.exists ? Math.max(0, firstMs - startMs) : 0;
  const priorLastMs = prior.lastAt ? new Date(prior.lastAt).getTime() : null;
  const headCov = priorLastMs === null ? 0 : Math.min(headMs, Math.max(0, Math.min(firstMs, priorLastMs + gapThresholdMs) - startMs));
  const headUnk = headMs - headCov;
  // Before the first decisive check of the window the state is the one carried over from before the window
  const carried = prior.exists ? prior.state ?? null : null;
  const preCov = headCov + raw.nullCovMs;
  const preUnk = headUnk + raw.nullUnkMs;

  const upMs = raw.upMs + (carried === AVAILABLE ? preCov : 0);
  const downMs = raw.downMs + (carried === OUTAGE ? preCov : 0);
  const unknownMs = raw.unknownMs + headUnk + (carried === null ? preCov : 0);

  // Incidents found inside the window (newest first)
  const incidents = raw.incidents.map(i => ({ ...i, startedBeforeWindow: false }));
  let incidentCount = raw.incidentCount;

  // An outage that was already going on when the window started
  if (carried === OUTAGE) {
    const fd = raw.firstDecisive;
    if (fd && fd.cls === OUTAGE) {
      // the oldest incident in the window is that outage: it started before the window
      if (incidents.length === incidentCount && incidents.length > 0) {
        const oldest = incidents[incidents.length - 1];
        oldest.startedAt = new Date(startMs);
        oldest.startedBeforeWindow = true;
        oldest.downMs += preCov;
        oldest.gapMs += preUnk;
      }
    } else {
      // recovered at the first answer inside the window, or still ongoing if nothing decisive happened
      incidentCount++;
      if (incidents.length < MAX_INCIDENTS) {
        incidents.push({
          startedAt: new Date(startMs),
          lastFailedAt: null,
          recoveredAt: fd ? new Date(fd.at) : null,
          failedChecks: 0,
          lastError: null,
          lastStatusCode: null,
          downMs: preCov,
          gapMs: preUnk,
          startedBeforeWindow: true
        });
      }
    }
  }

  // Uptime over the time we actually observed. With no observed time at all (a single check right now), fall back
  // to the latest known state; with no known state, uptime is unknown (null).
  const lastState = raw.lastState ?? carried;
  const observedMs = upMs + downMs;
  let uptimeRounded;
  if (observedMs > 0) uptimeRounded = Math.min(100, Math.max(0, parseFloat(((upMs / observedMs) * 100).toFixed(2))));
  else uptimeRounded = lastState === AVAILABLE ? 100 : lastState === OUTAGE ? 0 : null;

  const decorated = incidents.map(i => {
    const end = i.recoveredAt ? new Date(i.recoveredAt).getTime() : nowMs;
    const durationMs = Math.max(0, end - new Date(i.startedAt).getTime());
    return {
      ...i,
      ongoing: !i.recoveredAt,
      durationMs, // wall-clock length, start to recovery (or now)
      duration: formatDuration(durationMs),
      gapLabel: i.gapMs > 0 ? `${formatDuration(i.gapMs)} of it without checks (state unknown)` : null,
      // compatibility with the previous incident shape
      timestamp: i.startedAt,
      error: i.lastError ?? (i.lastStatusCode ? `HTTP ${i.lastStatusCode}` : null)
    };
  });

  return {
    hasData: true,
    totalChecks: raw.total,
    successes: raw.successes,
    failures: raw.total - raw.successes,
    inconclusiveChecks: raw.inconclusive,
    uptime: uptimeRounded,
    uptimePercent: uptimeRounded === null ? null : uptimeRounded.toFixed(2),
    averageResponseTime: raw.rtCount > 0 ? Math.round(raw.rtSum / raw.rtCount) : null,
    lastResponseTime: raw.lastResponseTime,
    minResponseTime: raw.rtMin,
    maxResponseTime: raw.rtMax,
    slowRequests: raw.slowRequests,
    serverErrors: raw.serverErrors,
    clientErrors: raw.clientErrors,
    sslExpiryDays: raw.sslExpiryDays,
    statusCodes: raw.statusCodes,
    latencyHistory: raw.latencyHistory,
    lastRating: raw.lastRating,
    avgDnsTime: raw.dnsCount > 0 ? Math.round(raw.dnsSum / raw.dnsCount) : null,
    downtimeEvents: incidentCount,
    totalIncidents: incidentCount,
    // observed downtime only; time without checks during an outage is in unknownMs
    totalDowntimeMs: downMs,
    totalDowntime: Math.round(downMs / 60000), // minutes
    upMs,
    downMs,
    unknownMs,
    // shares of the monitored period (they add up to 100)
    upPercent: pct(upMs, monitoredMs),
    downPercent: pct(downMs, monitoredMs),
    unknownPercent: pct(unknownMs, monitoredMs),
    monitoringGapLabel: unknownMs > 0 ? `No checks for ${formatDuration(unknownMs)} (monitoring gap, state unknown)` : null,
    recentDowntimes: decorated.slice(0, 5).map(i => i.startedAt).reverse(),
    incidents: decorated,
    monitoredSince: new Date(monitoredFromMs),
    monitoredMs,
    windowMs,
    fullyCovered,
    coverageLabel: fullyCovered ? null : `Monitored for ${formatDuration(monitoredMs)} of the ${rangeLabel}`
  };
}

// In-memory convenience: all of one site's logs (any time) → final statistics for the window
export function computeSiteStatsFromLogs(logs, { windowStart, now = new Date(), slowThreshold = 2000, rangeLabel, gapThresholdMs = DEFAULT_GAP_THRESHOLD_MS } = {}) {
  const startMs = new Date(windowStart).getTime();
  const nowMs = new Date(now).getTime();
  const inside = logs.filter(l => ts(l) >= startMs && ts(l) <= nowMs);
  const before = logs.filter(l => ts(l) < startMs);
  const raw = summarizeLogs(inside, { slowThreshold, now, gapThresholdMs });
  return finalizeSiteStats(raw, { windowStart, now, prior: priorStateFromLogs(before), rangeLabel, gapThresholdMs });
}

function sslStatusFromDays(days) {
  if (typeof days !== "number") return "unknown";
  if (days <= 0) return "expired";
  if (days <= 30) return "expiring";
  return "valid";
}

// Timeframe report (and PDF) built from the final statistics
export function buildSiteReport(stats, { site, range, timeframeLabel, now = new Date() }) {
  const base = {
    success: true,
    site,
    range,
    timeframeLabel,
    hasData: stats.hasData,
    uptime: stats.uptime,
    avgResponseTime: stats.averageResponseTime,
    minResponseTime: stats.minResponseTime,
    maxResponseTime: stats.maxResponseTime,
    totalChecks: stats.totalChecks,
    totalIncidents: stats.totalIncidents,
    totalDowntime: stats.totalDowntime,
    totalDowntimeMs: stats.totalDowntimeMs,
    upMs: stats.upMs,
    downMs: stats.downMs,
    unknownMs: stats.unknownMs,
    upPercent: stats.upPercent,
    downPercent: stats.downPercent,
    unknownPercent: stats.unknownPercent,
    monitoringGapLabel: stats.monitoringGapLabel,
    slowRequests: stats.slowRequests,
    serverErrors: stats.serverErrors,
    clientErrors: stats.clientErrors,
    sslStatus: sslStatusFromDays(stats.sslExpiryDays),
    sslExpiryDays: stats.sslExpiryDays,
    monitoredSince: stats.monitoredSince,
    monitoredMs: stats.monitoredMs,
    fullyCovered: stats.fullyCovered,
    coverageLabel: stats.coverageLabel,
    generatedAt: new Date(now).toISOString()
  };
  if (!stats.hasData) return { ...base, summary: `${site} has no data for the selected timeframe.` };
  const n = stats.totalIncidents;
  const period = stats.fullyCovered ? `the ${timeframeLabel}` : `the ${formatDuration(stats.monitoredMs)} it was monitored`;
  const outages = `${n} outage${n !== 1 ? "s" : ""} totaling ${formatDuration(stats.totalDowntimeMs)} of observed downtime`;
  const gap = stats.unknownMs > 0 ? ` No checks ran for ${formatDuration(stats.unknownMs)}; that time is unknown and not counted as up or down.` : "";
  const uptime = stats.uptime === null
    ? `${site} had no observed up or down time over ${period}`
    : `${site} was up ${stats.uptime.toFixed(2)}% of the observed time over ${period}`;
  return { ...base, summary: `${uptime}, with ${outages}.${gap}` };
}
