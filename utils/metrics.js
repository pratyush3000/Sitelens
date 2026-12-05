// Pure metric calculations shared by /stats and the site report

const ts = log => new Date(log.timestamp).getTime();
const byTimeAsc = (a, b) => ts(a) - ts(b);

// 4xx page error; statusCode is checked too because logs written before errorType was in the schema lack it
function isClientError(log) {
  return log.errorType === "client_error" || (log.statusCode >= 400 && log.statusCode < 500);
}

// The site answered (2xx/3xx, blocked 401/403, or a 4xx page error)
function isAvailable(log) {
  return log.messagetype === "up" || log.success === true || isClientError(log);
}

// Genuine downtime (network failure or 5xx), never a 4xx
function isOutage(log) {
  return log.messagetype === "down" && !isClientError(log);
}

function average(values) {
  return values.length > 0 ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;
}

// Per-site stats for the dashboard cards. Logs may arrive in any order; they are sorted oldest → newest.
export function calculateSiteStats(logs, { slowThreshold = 2000 } = {}) {
  const sorted = [...logs].sort(byTimeAsc);

  let successes = 0, failures = 0, downtimeEvents = 0, slowRequests = 0, serverErrors = 0, clientErrors = 0;
  let sslExpiryDays = null;
  let inDowntime = false;
  const responseTimes = [];
  const latencyHistory = [];
  const statusCodes = {};
  const downtimeTimestamps = [];
  const dnsResolutionTimes = [];

  for (const log of sorted) {
    if (isAvailable(log)) {
      successes++;
      inDowntime = false;
    } else {
      failures++;
      if (!inDowntime) {
        downtimeEvents++;
        downtimeTimestamps.push(log.timestamp);
        inDowntime = true;
      }
    }
    if (typeof log.responseTime === "number") {
      responseTimes.push(log.responseTime);
      latencyHistory.push({ time: log.timestamp, latency: log.responseTime });
      if (log.responseTime > slowThreshold) slowRequests++;
    }
    if (log.statusCode) {
      statusCodes[log.statusCode] = (statusCodes[log.statusCode] || 0) + 1;
      if (log.statusCode >= 500) serverErrors++;
      else if (log.statusCode >= 400) clientErrors++;
    }
    if (log.sslExpiryDays !== undefined && log.sslExpiryDays !== null) {
      sslExpiryDays = log.sslExpiryDays;
    }
    if (typeof log.dnsResolutionTime === "number") {
      dnsResolutionTimes.push(log.dnsResolutionTime);
    }
  }

  const totalChecks = sorted.length;
  const lastLog = sorted[sorted.length - 1];

  return {
    totalChecks,
    successes,
    failures,
    downtimeEvents,
    uptimePercent: totalChecks > 0 ? ((successes / totalChecks) * 100).toFixed(2) : null,
    lastResponseTime: latencyHistory.length > 0 ? latencyHistory[latencyHistory.length - 1].latency : null,
    averageResponseTime: average(responseTimes),
    minResponseTime: responseTimes.length > 0 ? Math.min(...responseTimes) : null,
    maxResponseTime: responseTimes.length > 0 ? Math.max(...responseTimes) : null,
    slowRequests,
    serverErrors,
    clientErrors,
    sslExpiryDays,
    statusCodes,
    recentDowntimes: downtimeTimestamps.slice(-5),
    latencyHistory: latencyHistory.slice(-50), // most recent 50, oldest → newest (for charts)
    lastRating: lastLog?.rating || null,
    avgDnsTime: average(dnsResolutionTimes)
  };
}

// Group logs by website and compute stats for each
export function calculateStatsBySite(logs, options) {
  const grouped = {};
  for (const log of logs) {
    const site = log.website || "unknown";
    if (!grouped[site]) grouped[site] = [];
    grouped[site].push(log);
  }
  const result = {};
  for (const site in grouped) result[site] = calculateSiteStats(grouped[site], options);
  return result;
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

function sslStatusFromDays(days) {
  if (typeof days !== "number") return "unknown";
  if (days <= 0) return "expired";
  if (days <= 30) return "expiring";
  return "valid";
}

// Timeframe report using the fields the monitor actually stores (messagetype up/down/warn, responseTime, statusCode, sslExpiryDays)
export function computeSiteReport(logs, { site, range, startTime, now, timeframeLabel, slowThreshold = 2000 }) {
  if (logs.length === 0) {
    return {
      success: true,
      site,
      range,
      timeframeLabel,
      uptime: 100,
      avgResponseTime: 0,
      minResponseTime: 0,
      maxResponseTime: 0,
      totalIncidents: 0,
      totalDowntime: 0,
      slowRequests: 0,
      serverErrors: 0,
      clientErrors: 0,
      sslStatus: "unknown",
      sslExpiryDays: null,
      summary: `${site} has no data for the selected timeframe.`
    };
  }

  const sorted = [...logs].sort(byTimeAsc);
  const totalTime = now.getTime() - startTime.getTime();

  // An outage starts at the first "down" check and ends at the next check where the site answered.
  // Timeouts ("warn"/timeout) neither start nor end an outage.
  let downtimeMs = 0;
  let outages = 0;
  let downStart = null;
  for (const log of sorted) {
    if (isOutage(log)) {
      if (downStart === null) {
        downStart = ts(log);
        outages++;
      }
    } else if (downStart !== null && isAvailable(log)) {
      downtimeMs += ts(log) - downStart;
      downStart = null;
    }
  }
  if (downStart !== null) downtimeMs += now.getTime() - downStart;

  const uptime = totalTime > 0 ? Math.min(100, Math.max(0, ((totalTime - downtimeMs) / totalTime) * 100)) : 100;

  const responseTimes = sorted
    .filter(l => l.messagetype === "up" && typeof l.responseTime === "number")
    .map(l => l.responseTime);
  const slowRequests = sorted.filter(l => typeof l.responseTime === "number" && l.responseTime > slowThreshold).length;
  const serverErrors = sorted.filter(l => l.statusCode >= 500).length;
  const clientErrors = sorted.filter(l => l.statusCode >= 400 && l.statusCode < 500).length;

  const lastSsl = [...sorted].reverse().find(l => typeof l.sslExpiryDays === "number");
  const sslExpiryDays = lastSsl ? lastSsl.sslExpiryDays : null;
  const totalDowntime = Math.round(downtimeMs / 1000 / 60); // minutes

  return {
    success: true,
    site,
    range,
    timeframeLabel,
    uptime: parseFloat(uptime.toFixed(2)),
    avgResponseTime: average(responseTimes) ?? 0,
    minResponseTime: responseTimes.length > 0 ? Math.min(...responseTimes) : 0,
    maxResponseTime: responseTimes.length > 0 ? Math.max(...responseTimes) : 0,
    totalIncidents: outages,
    totalDowntime,
    slowRequests,
    serverErrors,
    clientErrors,
    sslStatus: sslStatusFromDays(sslExpiryDays),
    sslExpiryDays,
    summary: `${site} was up ${uptime.toFixed(1)}% over the ${timeframeLabel}, with ${outages} outage${outages !== 1 ? "s" : ""} totaling ${totalDowntime} minutes.`,
    generatedAt: now.toISOString()
  };
}
