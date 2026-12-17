import { requireApiKey } from "../utils/security.js";

// Maintenance and cron endpoints. They are disabled unless their key is configured.
//   ADMIN_API_KEY → header x-admin-key  (cleanup endpoints, alert outbox counts)
//   CRON_API_KEY  → header x-cron-key   (external cron trigger, header unchanged from before)
export function registerAdminRoutes(app, { dataCleanup, cleanupOrphanedData, runAIVisibilityChecks, getNotificationStats, logError, ERROR_LEVELS }) {
  const requireAdmin = requireApiKey("ADMIN_API_KEY", "x-admin-key");
  const requireCron = requireApiKey("CRON_API_KEY", "x-cron-key");
  const log = (err, context) => logError?.(err, context, ERROR_LEVELS?.MEDIUM);

  app.get("/cleanup-stats", requireAdmin, (req, res) => {
    try {
      res.json(dataCleanup.getCleanupStats());
    } catch (error) {
      log(error, { operation: "cleanupStats" });
      res.status(500).json({ error: "Failed to get cleanup stats" });
    }
  });

  // Alert outbox counts (internal diagnostics). Counts only: no addresses, websites or error texts.
  app.get("/admin/notifications", requireAdmin, async (req, res) => {
    try {
      if (!getNotificationStats) return res.status(503).json({ error: "Notification stats unavailable" });
      const { pending = 0, sending = 0, sent = 0, failed = 0, expired = 0, oldestPendingAt = null } = await getNotificationStats();
      res.json({
        pending,
        sending,
        sent,
        failed,
        expired,
        oldestPendingAgeMs: oldestPendingAt ? Math.max(0, Date.now() - new Date(oldestPendingAt).getTime()) : null
      });
    } catch (error) {
      log(error, { operation: "notificationStats" });
      res.status(500).json({ error: "Failed to get notification stats" });
    }
  });

  app.post("/cleanup", requireAdmin, async (req, res) => {
    try {
      await dataCleanup.cleanupData();
      res.json({ message: "Cleanup completed successfully" });
    } catch (error) {
      log(error, { operation: "manualCleanup" });
      res.status(500).json({ error: "Cleanup failed" });
    }
  });

  // Cleanup orphaned records (for users deleted directly in MongoDB)
  app.post("/cleanup-orphans", requireAdmin, async (req, res) => {
    try {
      await cleanupOrphanedData();
      res.json({ message: "Orphan cleanup completed successfully" });
    } catch (error) {
      log(error, { operation: "orphanCleanup" });
      res.status(500).json({ error: "Orphan cleanup failed" });
    }
  });

  // Trigger AI visibility checks manually (used by external cron services)
  app.post("/trigger-ai-checks", requireCron, async (req, res) => {
    try {
      await runAIVisibilityChecks();
      res.json({ success: true, message: "AI visibility checks triggered successfully" });
    } catch (error) {
      log(error, { operation: "triggerAIChecks" });
      res.status(500).json({ success: false, error: "Failed to trigger AI checks" });
    }
  });
}
