// Loads site statistics for a time window. MongoDB does the heavy work (one aggregation returns a small summary per
// site instead of thousands of logs), then utils/metrics.js finalizeSiteStats() computes uptime, coverage and
// incidents. With an in-memory model (tests) the same summary is built by summarizeLogs(); a real-MongoDB test
// (test/siteStatsMongo.integration.test.js) checks that both paths give identical results.
//
// Requires MongoDB 5.2+ ($setWindowFields, $locf, $firstN). Atlas runs 7.0/8.0.
import mongoose from "mongoose";
import {
  OUTAGE, INCONCLUSIVE, AVAILABLE, MAX_INCIDENTS, LATENCY_POINTS, DEFAULT_GAP_THRESHOLD_MS, NO_PRIOR,
  classifyLog, summarizeLogs, priorStateFromLogs, finalizeSiteStats
} from "./metrics.js";

const SUMMARY_FIELDS = "website userId messagetype success statusCode errorType responseTime rating sslExpiryDays dnsResolutionTime error timestamp";

// Logs that decide outage state (everything except inconclusive checks such as timeouts)
const DECISIVE_FILTER = {
  $or: [
    { messagetype: { $in: ["up", "down"] } },
    { success: true },
    { errorType: "client_error" },
    { statusCode: { $gte: 400, $lt: 500 } }
  ]
};

function toObjectId(id) {
  if (id instanceof mongoose.Types.ObjectId) return id;
  return mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(String(id)) : null;
}

// Aggregation that reproduces summarizeLogs() for every website of one user inside [start, now]
export function buildSummaryPipeline({ userId, website, start, now, slowThreshold = 2000, maxIncidents = MAX_INCIDENTS, gapThresholdMs = DEFAULT_GAP_THRESHOLD_MS }) {
  const match = { userId, timestamp: { $gte: start, $lte: now } };
  if (website !== undefined) match.website = website;
  const isNum = f => ({ $isNumber: f });
  const clientError = {
    $or: [
      { $eq: ["$errorType", "client_error"] },
      { $and: [isNum("$statusCode"), { $gte: ["$statusCode", 400] }, { $lt: ["$statusCode", 500] }] }
    ]
  };
  const ok = { $or: [{ $eq: ["$messagetype", "up"] }, { $eq: ["$success", true] }] };

  return [
    { $match: match },
    { $set: { _client: clientError, _ok: ok } },
    {
      $set: {
        _cls: {
          $cond: [
            { $and: [{ $eq: ["$messagetype", "down"] }, { $not: ["$_client"] }] },
            OUTAGE,
            { $cond: [{ $or: ["$_ok", "$_client"] }, AVAILABLE, INCONCLUSIVE] }
          ]
        },
        _rt: { $cond: [{ $and: ["$_ok", isNum("$responseTime")] }, "$responseTime", null] }
      }
    },
    {
      $facet: {
        counters: [
          { $sort: { timestamp: 1, _id: 1 } },
          {
            $group: {
              _id: "$website",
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
              lastRating: { $last: { $ifNull: ["$rating", null] } },
              lastSsl: { $max: { $cond: [isNum("$sslExpiryDays"), { t: "$timestamp", v: "$sslExpiryDays" }, null] } },
              lastOk: { $max: { $cond: [{ $ne: ["$_rt", null] }, { t: "$timestamp", v: "$_rt" }, null] } },
              dnsSum: { $sum: { $cond: [isNum("$dnsResolutionTime"), "$dnsResolutionTime", 0] } },
              dnsCount: { $sum: { $cond: [isNum("$dnsResolutionTime"), 1, 0] } },
              firstDecisive: { $min: { $cond: [{ $ne: ["$_cls", INCONCLUSIVE] }, { t: "$timestamp", cls: "$_cls" }, null] } }
            }
          }
        ],
        statusCodes: [
          { $match: { statusCode: { $type: "number", $gt: 0 } } },
          { $group: { _id: { w: "$website", c: "$statusCode" }, n: { $sum: 1 } } }
        ],
        latency: [
          { $match: { _rt: { $ne: null } } },
          { $sort: { timestamp: -1, _id: -1 } },
          { $group: { _id: "$website", points: { $firstN: { input: { time: "$timestamp", latency: "$_rt" }, n: LATENCY_POINTS } } } }
        ],
        // Timeline: time attribution (up / down / unknown) and incidents, same rules as summarizeLogs()
        timeline: [
          {
            $setWindowFields: {
              partitionBy: "$website",
              sortBy: { timestamp: 1, _id: 1 },
              output: {
                _state: { $locf: { $cond: [{ $eq: ["$_cls", INCONCLUSIVE] }, null, "$_cls"] } },
                _next: { $shift: { output: "$timestamp", by: 1, default: null } }
              }
            }
          },
          { $set: { _st: { $ifNull: ["$_state", INCONCLUSIVE] } } }, // 0 = no decisive state yet
          {
            $setWindowFields: {
              partitionBy: "$website",
              sortBy: { timestamp: 1, _id: 1 },
              output: { _prevSt: { $shift: { output: "$_st", by: -1, default: INCONCLUSIVE } } }
            }
          },
          {
            $set: {
              _start: { $cond: [{ $and: [{ $eq: ["$_cls", OUTAGE] }, { $ne: ["$_prevSt", OUTAGE] }] }, 1, 0] },
              _span: { $max: [0, { $subtract: [{ $ifNull: ["$_next", now] }, "$timestamp"] }] }
            }
          },
          { $set: { _cov: { $min: ["$_span", gapThresholdMs] } } },
          { $set: { _unk: { $subtract: ["$_span", "$_cov"] } } },
          {
            $setWindowFields: {
              partitionBy: "$website",
              sortBy: { timestamp: 1, _id: 1 },
              output: { _no: { $sum: "$_start", window: { documents: ["unbounded", "current"] } } }
            }
          },
          {
            $group: {
              _id: { w: "$website", no: "$_no" },
              upMs: { $sum: { $cond: [{ $eq: ["$_st", AVAILABLE] }, "$_cov", 0] } },
              downMs: { $sum: { $cond: [{ $eq: ["$_st", OUTAGE] }, "$_cov", 0] } },
              nullCovMs: { $sum: { $cond: [{ $eq: ["$_st", INCONCLUSIVE] }, "$_cov", 0] } },
              nullUnkMs: { $sum: { $cond: [{ $eq: ["$_st", INCONCLUSIVE] }, "$_unk", 0] } },
              unknownMs: { $sum: "$_unk" },
              gapMs: { $sum: { $cond: [{ $eq: ["$_st", OUTAGE] }, "$_unk", 0] } },
              last: { $max: { t: "$timestamp", s: "$_st" } },
              startedAt: { $min: { $cond: [{ $eq: ["$_cls", OUTAGE] }, "$timestamp", null] } },
              lastFailedAt: { $max: { $cond: [{ $eq: ["$_cls", OUTAGE] }, "$timestamp", null] } },
              recoveredAt: { $min: { $cond: [{ $eq: ["$_st", AVAILABLE] }, "$timestamp", null] } },
              failedChecks: { $sum: { $cond: [{ $eq: ["$_cls", OUTAGE] }, 1, 0] } },
              lastFailure: {
                $max: {
                  $cond: [
                    { $eq: ["$_cls", OUTAGE] },
                    { t: "$timestamp", e: { $ifNull: ["$error", null] }, c: { $cond: [isNum("$statusCode"), "$statusCode", null] } },
                    null
                  ]
                }
              }
            }
          },
          { $sort: { startedAt: -1 } },
          {
            $group: {
              _id: "$_id.w",
              upMs: { $sum: "$upMs" },
              downMs: { $sum: "$downMs" },
              nullCovMs: { $sum: "$nullCovMs" },
              nullUnkMs: { $sum: "$nullUnkMs" },
              unknownMs: { $sum: "$unknownMs" },
              last: { $max: "$last" },
              count: { $sum: { $cond: [{ $gt: ["$_id.no", 0] }, 1, 0] } },
              // group 0 (before the first outage) has no startedAt, sorts last and is dropped in JS
              list: {
                $firstN: {
                  input: {
                    no: "$_id.no",
                    startedAt: "$startedAt",
                    lastFailedAt: "$lastFailedAt",
                    recoveredAt: "$recoveredAt",
                    failedChecks: "$failedChecks",
                    lastError: "$lastFailure.e",
                    lastStatusCode: "$lastFailure.c",
                    downMs: "$downMs",
                    gapMs: "$gapMs"
                  },
                  n: maxIncidents + 1
                }
              }
            }
          }
        ]
      }
    }
  ];
}

// Turn the aggregation's facets into the summarizeLogs() shape, keyed by website
export function summariesFromAggregation([facets]) {
  const out = new Map();
  if (!facets) return out;
  for (const c of facets.counters) {
    out.set(c._id, {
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
      statusCodes: {},
      latencyHistory: [],
      incidentCount: 0,
      incidents: [],
      upMs: 0,
      downMs: 0,
      unknownMs: 0,
      nullCovMs: 0,
      nullUnkMs: 0,
      lastState: null,
      firstDecisive: c.firstDecisive ? { at: c.firstDecisive.t, cls: c.firstDecisive.cls } : null
    });
  }
  for (const s of facets.statusCodes) {
    const raw = out.get(s._id.w);
    if (raw) raw.statusCodes[s._id.c] = s.n;
  }
  for (const l of facets.latency) {
    const raw = out.get(l._id);
    if (raw) raw.latencyHistory = [...l.points].reverse();
  }
  for (const t of facets.timeline) {
    const raw = out.get(t._id);
    if (!raw) continue;
    raw.upMs = t.upMs;
    raw.downMs = t.downMs;
    raw.unknownMs = t.unknownMs;
    raw.nullCovMs = t.nullCovMs;
    raw.nullUnkMs = t.nullUnkMs;
    raw.lastState = t.last && t.last.s !== INCONCLUSIVE ? t.last.s : null;
    raw.incidentCount = t.count;
    raw.incidents = t.list
      .filter(x => x.no > 0)
      .slice(0, MAX_INCIDENTS)
      .map(x => ({
        startedAt: x.startedAt,
        lastFailedAt: x.lastFailedAt ?? null,
        recoveredAt: x.recoveredAt ?? null,
        failedChecks: x.failedChecks,
        lastError: x.lastError ?? null,
        lastStatusCode: x.lastStatusCode ?? null,
        downMs: x.downMs,
        gapMs: x.gapMs
      }));
  }
  return out;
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

  async function loadMongo({ userId, website, start, now }) {
    const oid = toObjectId(userId);
    if (!oid) return { summaries: new Map(), priors: new Map() };
    const summaries = summariesFromAggregation(
      await Log.aggregate(buildSummaryPipeline({ userId: oid, website, start, now, slowThreshold, gapThresholdMs }))
    );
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
      const { summaries, priorFor } = await load({ userId, start, now });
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
