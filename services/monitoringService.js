import { buildUrlCandidates, normalizeUrl } from "../utils/monitorLogic.js";
import { escapeRegex } from "../utils/security.js";
import { calculateStatsBySite, computeSiteReport, resolveReportRange } from "../utils/metrics.js";

const MAX_STATS_LOGS = 5000;

// All queries are scoped to the requesting user's id. Models are injected so tests can use fakes.
export function createMonitoringService({ Log, Site, slowThreshold = 2000 }) {
  return {
    // Dashboard stats for the user's sites (most recent N logs)
    async getStats(userId, requestedLimit) {
      const limit = Math.min(Math.max(parseInt(requestedLimit) || 1000, 1), MAX_STATS_LOGS);
      const logs = await Log.find({ userId })
        .sort({ timestamp: -1 })
        .limit(limit)
        .lean();
      return calculateStatsBySite(logs, { slowThreshold });
    },

    // Timeframe report for one of the user's sites
    async getReport(userId, site, rangeParam, now = new Date()) {
      const { range, startTime, timeframeLabel } = resolveReportRange(rangeParam, now);
      const logs = await Log.find({
        userId,
        website: site,
        timestamp: { $gte: startTime, $lte: now }
      }).sort({ timestamp: 1 }).lean();
      return computeSiteReport(logs, { site, range, startTime, now, timeframeLabel, slowThreshold });
    },

    // Last 10 incidents for one of the user's sites, with recovery duration
    async getIncidents(userId, site) {
      const incidents = await Log.find({
        userId,
        website: site,
        messagetype: { $in: ["down", "warn"] }
      })
        .sort({ timestamp: -1 })
        .limit(10)
        .lean();

      if (incidents.length === 0) return [];

      const oldest = incidents[incidents.length - 1].timestamp;
      const recoveries = await Log.find({
        userId,
        website: site,
        messagetype: "up",
        timestamp: { $gt: oldest }
      })
        .sort({ timestamp: 1 })
        .lean();

      return incidents.map(incident => {
        const incidentTime = new Date(incident.timestamp);
        // find next "up" log after this incident
        const recovery = recoveries.find(log => new Date(log.timestamp) > incidentTime);

        let duration = null;
        if (recovery) {
          const ms = new Date(recovery.timestamp) - incidentTime;
          const minutes = Math.floor(ms / 60000);
          const seconds = Math.floor((ms % 60000) / 1000);
          duration = minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
        }

        return {
          timestamp: incident.timestamp,
          errorType: incident.errorType || incident.messagetype,
          error: incident.error || "Unknown error",
          responseTime: incident.responseTime,
          rating: incident.rating,
          duration
        };
      });
    },

    // Store an externally collected log; the owner is always the authenticated user
    async collectLog(payload, userId) {
      const entry = new Log({
        ...payload,
        userId,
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

      const exists = await Site.findOne({ website: url, userId }).lean();
      if (!exists) {
        try {
          await Site.create({ website: url, userId });
        } catch (err) {
          if (err?.code !== 11000) throw err; // a concurrent request already added it
        }
      }
      return { success: true, message: "Monitoring started", url };
    },

    // Remove a site and its logs for this user only. Returns the URL variants that were tried.
    async removeSite(rawUrl, userId) {
      if (!rawUrl || typeof rawUrl !== "string") {
        return { success: false, message: "Invalid URL" };
      }
      if (!userId) {
        return { success: false, message: "User ID required" };
      }

      const candidates = buildUrlCandidates(rawUrl);
      if (candidates.length === 0) {
        return { success: false, message: "Invalid URL" };
      }

      const deletedSiteResult = await Site.deleteMany({ website: { $in: candidates }, userId });
      const logResult = await Log.deleteMany({ website: { $in: candidates }, userId });

      let removedSite = deletedSiteResult?.deletedCount > 0;
      let removedLogs = logResult?.deletedCount || 0;

      // Fallback: hostname match (covers stored URLs with paths or protocol differences), still scoped to this user
      if (!removedSite && removedLogs === 0) {
        try {
          const host = escapeRegex(new URL(candidates.find(c => /^https?:\/\//i.test(c)) || candidates[0]).hostname);
          const hostRegex = new RegExp(`^https?://${host}(/.*)?$`, "i");
          const hostDeletedSites = await Site.deleteMany({ website: { $regex: hostRegex }, userId });
          const hostDeletedLogs = await Log.deleteMany({ website: { $regex: hostRegex }, userId });
          removedSite = hostDeletedSites?.deletedCount > 0;
          removedLogs += hostDeletedLogs?.deletedCount || 0;
        } catch {
          // ignore regex fallback errors
        }
      }

      return {
        success: true,
        message: "Monitoring stopped",
        removedSite,
        removedLogs,
        note: removedSite || removedLogs > 0 ? undefined : "No matching site/logs; treated as removed",
        candidates
      };
    }
  };
}
