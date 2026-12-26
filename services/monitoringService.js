import { exactUrlForms, normalizeUrl } from "../utils/monitorLogic.js";
import { buildSiteReport, resolveReportRange, gapThresholdFor } from "../utils/metrics.js";
import { createSiteStatsReader } from "../utils/siteStatsQuery.js";

// All queries are scoped to the requesting user's id. Models are injected so tests can use fakes.
// Dashboard cards, the details panel, the incident timeline and the report all use the same reader, so they share
// one window (default: last 24 hours) and one set of rules (see utils/metrics.js).
// checkIntervalMs: the monitoring check interval; sets how long one check vouches for a site (see gapThresholdFor)
// SiteRollup, SiteAnomaly (optional): five-minute summaries and internal anomaly results, removed together with their site
export function createMonitoringService({ Log, Site, SiteRollup = null, SiteAnomaly = null, slowThreshold = 2000, checkIntervalMs = 20000 }) {
  const reader = createSiteStatsReader({ Log, slowThreshold, gapThresholdMs: gapThresholdFor(checkIntervalMs) });

  // Final stats for one of the user's sites over one window (24h, 7d or 30d)
  async function siteStats(userId, site, rangeParam, now) {
    const { range, startTime, timeframeLabel } = resolveReportRange(rangeParam, now);
    const stats = await reader.statsForSite({ userId, website: site, start: startTime, now, rangeLabel: timeframeLabel });
    return { range, timeframeLabel, stats };
  }

  return {
    // Dashboard stats for every site of the user over the last 24 hours (the previous `limit` parameter is ignored:
    // there is no longer a shared cap on the number of checks). Sites with no checks yet are included as "no data".
    async getStats(userId, _ignoredLimit, now = new Date()) {
      const { startTime, timeframeLabel } = resolveReportRange("24h", now);
      const sites = await Site.find({ userId }).lean();
      const websites = sites.filter(s => String(s.userId) === String(userId)).map(s => s.website);
      const all = await reader.statsForUser({ userId, websites, start: startTime, now, rangeLabel: timeframeLabel });
      for (const s of Object.values(all)) delete s.incidents; // the timeline has its own endpoint
      return all;
    },

    // Timeframe report for one of the user's sites
    async getReport(userId, site, rangeParam, now = new Date()) {
      const { range, timeframeLabel, stats } = await siteStats(userId, site, rangeParam, now);
      return buildSiteReport(stats, { site, range, timeframeLabel, now });
    },

    // Incidents (grouped outages, newest first) for one of the user's sites, same window and rules as the report
    async getIncidents(userId, site, rangeParam = "24h", now = new Date()) {
      const { range, timeframeLabel, stats } = await siteStats(userId, site, rangeParam, now);
      return {
        range,
        timeframeLabel,
        incidents: stats.incidents,
        totalIncidents: stats.totalIncidents,
        serverErrors: stats.serverErrors,
        coverageLabel: stats.coverageLabel,
        unknownMs: stats.unknownMs,
        monitoringGapLabel: stats.monitoringGapLabel
      };
    },

    // Store an externally collected log; the owner is always the authenticated user
    async collectLog(payload, userId) {
      const entry = new Log({
        ...payload,
        userId,
        source: "collect", // after ...payload, so a request cannot pass itself off as one of our own checks
        timestamp: payload.timestamp ? new Date(payload.timestamp) : new Date()
      });
      await entry.save();
    },

    // Register a site for this user. Monitoring picks it up on the next site-list refresh (no immediate check here).
    async addSite(rawUrl, userId) {
      if (!rawUrl || typeof rawUrl !== "string") return { success: false, message: "Invalid URL" };
      if (!userId) return { success: false, message: "User ID required" };
      const url = normalizeUrl(rawUrl);
      if (!url) return { success: false, message: "Invalid URL format" };

      const startedAt = new Date(); // before the lookup, see below
      const exists = await Site.findOne({ website: url, userId }).lean();
      if (!exists) {
        // A removal that failed half-way deletes the site but leaves its checks. They would become the history of the new
        // site, so they go first; if that fails, this throws and no site is created. Only our own checks of exactly this
        // URL: records sent through /collect stay, and so do old ones without a source (they may be from /collect too).
        // Only older than this request: a simultaneous one may just have created the site and stored its first check.
        await Log.deleteMany({ userId, website: url, source: "monitor", timestamp: { $lt: startedAt } });
        try {
          await Site.create({ website: url, userId });
        } catch (err) {
          if (err?.code !== 11000) throw err; // a concurrent request already added it
        }
      }
      return { success: true, message: "Monitoring started", url };
    },

    // Remove ONE site and its logs, for this user only. Only the exact stored forms of the given URL are matched
    // (see exactUrlForms): other sites on the same host — another port, path or query — are never touched.
    // `notFound: true` when the user has no site and no logs at that exact URL (nothing is deleted).
    async removeSite(rawUrl, userId) {
      if (!rawUrl || typeof rawUrl !== "string") {
        return { success: false, message: "Invalid URL" };
      }
      if (!userId) {
        return { success: false, message: "User ID required" };
      }

      const candidates = exactUrlForms(rawUrl);
      if (candidates.length === 0) {
        return { success: false, message: "Invalid URL" };
      }

      const deletedSiteResult = await Site.deleteMany({ website: { $in: candidates }, userId });
      const logResult = await Log.deleteMany({ website: { $in: candidates }, userId });
      // Last, so the summary job cannot write new data afterwards. The site is already gone at this point, so a
      // failure here must not report the removal as failed; leftovers expire on their own.
      for (const Model of [SiteRollup, SiteAnomaly]) {
        try {
          await Model?.deleteMany({ website: { $in: candidates }, userId });
        } catch (err) {
          console.warn(`⚠️ Could not delete the summaries of a removed site: ${err.message}`);
        }
      }
      const removedSite = deletedSiteResult?.deletedCount > 0;
      const removedLogs = logResult?.deletedCount || 0;

      if (!removedSite && removedLogs === 0) {
        return {
          success: false,
          notFound: true,
          message: "No monitored site with this exact URL was found in your account",
          removedSite: false,
          removedLogs: 0,
          candidates
        };
      }
      return { success: true, message: "Monitoring stopped", removedSite, removedLogs, candidates };
    }
  };
}
