// Loads site statistics for a time window. MongoDB does the heavy work (one aggregation per site returns a small
// summary instead of thousands of logs, without sorting them in memory), then utils/metrics.js finalizeSiteStats()
// computes uptime, coverage and incidents. With an in-memory model (tests) the same summary is built by summarizeLogs(); a real-MongoDB test
// (test/siteStatsMongo.integration.test.js) checks that both paths give identical results.
//
// Requires MongoDB 5.2+ ($setWindowFields, $top, $topN). Atlas runs 7.0/8.0.
import mongoose from "mongoose";
import {
  OUTAGE, INCONCLUSIVE, AVAILABLE, MAX_INCIDENTS, LATENCY_POINTS, DEFAULT_GAP_THRESHOLD_MS, NO_PRIOR,
  classifyLog, summarizeLogs, priorStateFromLogs, finalizeSiteStats
} from "./metrics.js";

const SUMMARY_FIELDS = "website userId messagetype success statusCode errorType responseTime rating sslExpiryDays dnsResolutionTime error timestamp";

// Logs that decide outage state (everything except inconclusive checks: old "warn" timeouts)
const DECISIVE_FILTER = {
  $or: [
    { messagetype: { $in: ["up", "down"] } },
    { success: true },
    { errorType: "client_error" },
    { statusCode: { $gte: 400, $lt: 500 } }
  ]
};

// How many per-site aggregations one request runs at the same time (keeps the connection pool free for monitoring)
const SITE_QUERY_CONCURRENCY = 3;

function toObjectId(id) {
  if (id instanceof mongoose.Types.ObjectId) return id;
  return mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(String(id)) : null;
}

// Aggregation that reproduces summarizeLogs() for ONE website of one user inside [start, now].
//
// Memory: MongoDB Atlas free/shared clusters allow at most 32 MB for an in-memory sort and do not allow spilling
// to disk. So this pipeline never sorts the logs in memory:
//   - it covers one website, so the only order needed is by timestamp, which the index
//     { userId: 1, website: 1, timestamp: -1 } already gives (read backwards): no SORT stage at all;
//   - a single $setWindowFields carries the running state with windows that only look backwards
//     ("unbounded" .. current/-1) or one check ahead ($shift), so it keeps only a few checks in memory;
//   - everything after it is $group / $top / $topN, which keep one small result per group, never the whole history.
// The result is one small document whatever the window (24h, 7d, 30d).
export function buildSiteSummaryPipeline({ userId, website, start, now, slowThreshold = 2000, maxIncidents = MAX_INCIDENTS, gapThresholdMs = DEFAULT_GAP_THRESHOLD_MS }) {
  const isNum = f => ({ $isNumber: f });
  const clientError = {
    $or: [
      { $eq: ["$errorType", "client_error"] },
      { $and: [isNum("$statusCode"), { $gte: ["$statusCode", 400] }, { $lt: ["$statusCode", 500] }] }
    ]
  };
  const ok = { $or: [{ $eq: ["$messagetype", "up"] }, { $eq: ["$success", true] }] };
  // classifyLog(): OUTAGE / AVAILABLE / INCONCLUSIVE
  const cls = {
    $cond: [
      { $and: [{ $eq: ["$messagetype", "down"] }, { $not: [clientError] }] },
      OUTAGE,
      { $cond: [{ $or: [ok, clientError] }, AVAILABLE, INCONCLUSIVE] }
    ]
  };
  // Order of two checks: timestamp, then _id (the same tie-break everywhere below)
  const decisive = { $cond: [{ $ne: [cls, INCONCLUSIVE] }, { t: "$timestamp", i: "$_id", s: cls }, null] };
  const available = { $cond: [{ $eq: [cls, AVAILABLE] }, { t: "$timestamp", i: "$_id" }, null] };
  const upTo = window => ({ window: { documents: window } });
  const newestFirst = { timestamp: -1, _id: -1 };

  return [
    { $match: { userId, website, timestamp: { $gte: start, $lte: now } } },
    {
      // Must directly follow $match: its sort (by timestamp) is then served by the index, not done in memory
      $setWindowFields: {
        sortBy: { timestamp: 1 },
        output: {
          _cur: { $max: decisive, ...upTo(["unbounded", "current"]) }, // last decisive check so far (inconclusive checks keep it)
          _prev: { $max: decisive, ...upTo(["unbounded", -1]) }, // the same, before this check
          _avail: { $max: available, ...upTo(["unbounded", -1]) }, // last "site answered" check before this one
          _next: { $shift: { output: "$timestamp", by: 1, default: null } }
        }
      }
    },
    {
      $set: {
        _cls: cls,
        _ok: ok,
        _rt: { $cond: [{ $and: [ok, isNum("$responseTime")] }, "$responseTime", null] },
        _st: { $ifNull: ["$_cur.s", INCONCLUSIVE] }, // 0 = no decisive state yet
        _pst: { $ifNull: ["$_prev.s", INCONCLUSIVE] },
        _span: { $max: [0, { $subtract: [{ $ifNull: ["$_next", now] }, "$timestamp"] }] }
      }
    },
    { $set: { _cov: { $min: ["$_span", gapThresholdMs] } } },
    { $set: { _unk: { $subtract: ["$_span", "$_cov"] } } },
    {
      $facet: {
        counters: [
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              successes: { $sum: { $cond: ["$_ok", 1, 0] } },
              inconclusive: { $sum: { $cond: [{ $eq: ["$_cls", INCONCLUSIVE] }, 1, 0] } },
              rtSum: { $sum: { $ifNull: ["$_rt", 0] } },
              rtCount: { $sum: { $cond: [{ $ne: ["$_rt", null] }, 1, 0] } },
              rtMin: { $min: "$_rt" },
              rtMax: { $max: "$_rt" },
              slowRequests: { $sum: { $cond: [{ $and: [{ $ne: ["$_rt", null] }, { $gt: ["$_rt", slowThreshold] }] }, 1, 0] } },
              serverErrors: { $sum: { $cond: [{ $and: [isNum("$statusCode"), { $gte: ["$statusCode", 500] }] }, 1, 0] } },
              clientErrors: {
                $sum: { $cond: [{ $and: [isNum("$statusCode"), { $gte: ["$statusCode", 400] }, { $lt: ["$statusCode", 500] }] }, 1, 0] }
              },
              firstAt: { $min: "$timestamp" },
              lastAt: { $max: "$timestamp" },
              lastRating: { $top: { sortBy: newestFirst, output: { $ifNull: ["$rating", null] } } },
              lastSsl: { $max: { $cond: [isNum("$sslExpiryDays"), { t: "$timestamp", i: "$_id", v: "$sslExpiryDays" }, null] } },
              lastOk: { $max: { $cond: [{ $ne: ["$_rt", null] }, { t: "$timestamp", i: "$_id", v: "$_rt" }, null] } },
              dnsSum: { $sum: { $cond: [isNum("$dnsResolutionTime"), "$dnsResolutionTime", 0] } },
              dnsCount: { $sum: { $cond: [isNum("$dnsResolutionTime"), 1, 0] } },
              firstDecisive: { $min: { $cond: [{ $ne: ["$_cls", INCONCLUSIVE] }, { t: "$timestamp", i: "$_id", cls: "$_cls" }, null] } },
              lastDecisive: { $max: "$_cur" },
              // time attribution, same rules as summarizeLogs()
              upMs: { $sum: { $cond: [{ $eq: ["$_st", AVAILABLE] }, "$_cov", 0] } },
              downMs: { $sum: { $cond: [{ $eq: ["$_st", OUTAGE] }, "$_cov", 0] } },
              nullCovMs: { $sum: { $cond: [{ $eq: ["$_st", INCONCLUSIVE] }, "$_cov", 0] } },
              nullUnkMs: { $sum: { $cond: [{ $eq: ["$_st", INCONCLUSIVE] }, "$_unk", 0] } },
              unknownMs: { $sum: "$_unk" }
            }
          }
        ],
        statusCodes: [
          { $match: { statusCode: { $type: "number", $gt: 0 } } },
          { $group: { _id: "$statusCode", n: { $sum: 1 } } }
        ],
        latency: [
          { $match: { _rt: { $ne: null } } },
          { $group: { _id: null, points: { $topN: { n: LATENCY_POINTS, sortBy: newestFirst, output: { time: "$timestamp", latency: "$_rt" } } } } }
        ],
        // Incidents: an incident is the run of checks from a failure (with no failure before it since the site last
        // answered) to the next "site answered" check, which is its recovery. All its checks share the same last
        // "site answered" check before them (_avail), so they are grouped by it: one group per incident.
        incidents: [
          { $match: { $expr: { $or: [{ $eq: ["$_st", OUTAGE] }, { $and: [{ $eq: ["$_cls", AVAILABLE] }, { $eq: ["$_pst", OUTAGE] }] }] } } },
          {
            $group: {
              _id: "$_avail",
              startedAt: { $min: { $cond: [{ $eq: ["$_cls", OUTAGE] }, "$timestamp", null] } },
              lastFailedAt: { $max: { $cond: [{ $eq: ["$_cls", OUTAGE] }, "$timestamp", null] } },
              recoveredAt: { $min: { $cond: [{ $eq: ["$_cls", AVAILABLE] }, "$timestamp", null] } },
              failedChecks: { $sum: { $cond: [{ $eq: ["$_cls", OUTAGE] }, 1, 0] } },
              lastFailure: {
                $max: {
                  $cond: [
                    { $eq: ["$_cls", OUTAGE] },
                    { t: "$timestamp", i: "$_id", e: { $ifNull: ["$error", null] }, c: { $cond: [isNum("$statusCode"), "$statusCode", null] } },
                    null
                  ]
                }
              },
              downMs: { $sum: { $cond: [{ $eq: ["$_st", OUTAGE] }, "$_cov", 0] } },
              gapMs: { $sum: { $cond: [{ $eq: ["$_st", OUTAGE] }, "$_unk", 0] } }
            }
          },
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              list: {
                $topN: {
                  n: maxIncidents,
                  sortBy: { startedAt: -1 },
                  output: {
                    startedAt: "$startedAt",
                    lastFailedAt: "$lastFailedAt",
                    recoveredAt: "$recoveredAt",
                    failedChecks: "$failedChecks",
                    lastError: "$lastFailure.e",
                    lastStatusCode: "$lastFailure.c",
                    downMs: "$downMs",
                    gapMs: "$gapMs"
                  }
                }
              }
            }
          }
        ]
      }
    }
  ];
}

// Turn the aggregation result into the summarizeLogs() shape (null when the site has no checks in the window)
export function summaryFromAggregation([facets]) {
  const c = facets?.counters?.[0];
  if (!c) return null;
  const statusCodes = {};
  for (const s of facets.statusCodes) statusCodes[s._id] = s.n;
  const inc = facets.incidents[0];
  return {
    total: c.total,
    successes: c.successes,
    inconclusive: c.inconclusive,
    rtSum: c.rtSum,
    rtCount: c.rtCount,
    rtMin: c.rtMin ?? null,
    rtMax: c.rtMax ?? null,
    slowRequests: c.slowRequests,
    serverErrors: c.serverErrors,
    clientErrors: c.clientErrors,
    firstAt: c.firstAt,
    lastAt: c.lastAt,
    lastRating: c.lastRating ?? null,
    sslExpiryDays: c.lastSsl?.v ?? null,
    lastResponseTime: c.lastOk?.v ?? null,
    dnsSum: c.dnsSum,
    dnsCount: c.dnsCount,
    statusCodes,
    latencyHistory: [...(facets.latency[0]?.points ?? [])].reverse(), // oldest first
    incidentCount: inc?.count ?? 0,
    incidents: (inc?.list ?? []).map(x => ({
      startedAt: x.startedAt,
      lastFailedAt: x.lastFailedAt ?? null,
      recoveredAt: x.recoveredAt ?? null,
      failedChecks: x.failedChecks,
      lastError: x.lastError ?? null,
      lastStatusCode: x.lastStatusCode ?? null,
      downMs: x.downMs,
      gapMs: x.gapMs
    })),
    firstDecisive: c.firstDecisive ? { at: c.firstDecisive.t, cls: c.firstDecisive.cls } : null,
    upMs: c.upMs,
    downMs: c.downMs,
    unknownMs: c.unknownMs,
    nullCovMs: c.nullCovMs,
    nullUnkMs: c.nullUnkMs,
    lastState: c.lastDecisive ? c.lastDecisive.s : null
  };
}

// Run fn over items with at most `limit` running at once
async function mapLimited(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// gapThresholdMs: how long one check vouches for the site's state (use gapThresholdFor(checkInterval))
export function createSiteStatsReader({ Log, slowThreshold = 2000, gapThresholdMs = DEFAULT_GAP_THRESHOLD_MS, useAggregation = typeof Log?.aggregate === "function" }) {
  // ---- MongoDB path ----
  async function priorStateMongo(userId, website, start) {
    const before = { userId, website, timestamp: { $lt: start } };
    const [anyBefore, lastDecisive] = await Promise.all([
      Log.findOne(before).sort({ timestamp: -1 }).select("timestamp").lean(),
      Log.findOne({ ...before, ...DECISIVE_FILTER }).sort({ timestamp: -1 }).select(SUMMARY_FIELDS).lean()
    ]);
    const state = lastDecisive ? classifyLog(lastDecisive) : null;
    return { exists: Boolean(anyBefore), lastAt: anyBefore ? new Date(anyBefore.timestamp) : null, state, inOutage: state === OUTAGE };
  }

  // One aggregation per website (see buildSiteSummaryPipeline), at most SITE_QUERY_CONCURRENCY at a time
  async function loadMongo({ userId, website, websites, start, now }) {
    const oid = toObjectId(userId);
    if (!oid) return { summaries: new Map(), priors: new Map() };
    // Which websites have checks in the window: read from the index only (no documents are loaded)
    const withLogs = website !== undefined ? [website] : await Log.distinct("website", { userId: oid, timestamp: { $gte: start, $lte: now } });
    const targets = websites ? withLogs.filter(w => websites.includes(w)) : withLogs;
    const summaries = new Map();
    await mapLimited(targets, SITE_QUERY_CONCURRENCY, async w => {
      const raw = summaryFromAggregation(
        await Log.aggregate(buildSiteSummaryPipeline({ userId: oid, website: w, start, now, slowThreshold, gapThresholdMs }))
      );
      if (raw) summaries.set(w, raw);
    });
    return { summaries, priorFor: w => priorStateMongo(oid, w, start) };
  }

  // ---- in-memory path (test doubles without aggregate) ----
  async function loadMemory({ userId, website, start, now }) {
    const filter = website !== undefined ? { userId, website } : { userId };
    const logs = (await Log.find(filter).lean()).filter(l => String(l.userId) === String(userId));
    const startMs = start.getTime();
    const nowMs = now.getTime();
    const bySite = new Map();
    for (const l of logs) {
      const w = l.website || "unknown";
      if (!bySite.has(w)) bySite.set(w, { inside: [], before: [] });
      const t = new Date(l.timestamp).getTime();
      if (t < startMs) bySite.get(w).before.push(l);
      else if (t <= nowMs) bySite.get(w).inside.push(l);
    }
    const summaries = new Map();
    for (const [w, { inside }] of bySite) if (inside.length) summaries.set(w, summarizeLogs(inside, { slowThreshold, now, gapThresholdMs }));
    return { summaries, priorFor: async w => priorStateFromLogs(bySite.get(w)?.before ?? []) };
  }

  const load = useAggregation ? loadMongo : loadMemory;

  return {
    // Final stats for every website the user has logs for in the window, plus `websites` (e.g. sites with no checks yet).
    // onlyWebsites: return just the listed websites.
    async statsForUser({ userId, websites = [], onlyWebsites = false, start, now = new Date(), rangeLabel }) {
      const { summaries, priorFor } = await load({ userId, start, now, websites: onlyWebsites ? websites : undefined });
      const keys = new Set(onlyWebsites ? websites : [...summaries.keys(), ...websites]);
      const result = {};
      await Promise.all(
        [...keys].map(async w => {
          const raw = summaries.get(w) ?? null;
          const prior = raw ? await priorFor(w) : NO_PRIOR;
          result[w] = finalizeSiteStats(raw, { windowStart: start, now, prior, rangeLabel, gapThresholdMs });
        })
      );
      return result;
    },

    async statsForSite({ userId, website, start, now = new Date(), rangeLabel }) {
      const { summaries, priorFor } = await load({ userId, website, start, now });
      const raw = summaries.get(website) ?? null;
      const prior = raw ? await priorFor(website) : NO_PRIOR;
      return finalizeSiteStats(raw, { windowStart: start, now, prior, rangeLabel, gapThresholdMs });
    }
  };
}
