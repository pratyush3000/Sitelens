// Wires lease + scheduler + checker + notification outbox + notifier + heartbeat together.
// Used by worker.js (MONITOR_MODE=worker) and by server.js (MONITOR_MODE=embedded). Whichever process holds the lease
// runs the checks; the others stay idle, so running both modes at once (e.g. during a rollout) never duplicates work.
import { Lease, createOwnerId, realClock } from "./lease.js";
import { createScheduler, abortReason } from "./scheduler.js";
import { createChecker } from "./checker.js";
import { createNotifier } from "./notifier.js";
import { createHeartbeat } from "./heartbeat.js";
import { createRollupJob, createMongoRollupStore } from "./rollupJob.js";
import { createAnomalyDetector, createMongoAnomalyStore } from "./anomalyDetector.js";
import { createNotificationQueue, createMongoNotificationStore, createMemoryNotificationStore } from "./notificationQueue.js";

export function createMonitoringRuntime({
  mode,
  config, // MONITORING_CONFIG
  emailConfig,
  models, // { Log, Site, User, DailyReport, WorkerStatus, Notification, SiteRollup, SiteAnomaly }
  leaseStore,
  notificationStore, // optional (tests); default: MongoDB outbox from models.Notification
  rollupStore, // optional (tests); default: MongoDB, from models.SiteRollup
  anomalyStore, // optional (tests); default: MongoDB, from models.SiteAnomaly
  isDbReady,
  http, // optional overrides (tests)
  resolveDns,
  sslLookup,
  createTransport,
  makePdf,
  makeChart,
  clock = realClock,
  wallNow = () => new Date(),
  random = Math.random,
  ownerId = createOwnerId(),
  reportCheckMs = 60000,
  log = console
}) {
  const { Log, Site, User, DailyReport, WorkerStatus, Notification, SiteRollup, SiteAnomaly } = models;
  let scheduler = null;
  let checker = null;
  let rollups = null;

  const lease = new Lease({
    store: leaseStore,
    ownerId,
    ttlMs: config.leaseTtlMs,
    renewMs: config.leaseRenewMs,
    validityMs: config.leaseValidityMs,
    clock,
    log,
    // Another process may have sent alerts while we did not hold the lease: rebuild alert state from the logs
    onAcquired: () => {
      checker?.alertStates.clear();
      scheduler?.refreshSoon();
      rollups?.reset();
    },
    // Stop in-flight HTTP/DNS immediately; the checker also refuses to save or alert without ownership
    onLost: reason => scheduler?.abortAll(`lease_${reason}`)
  });
  const isOwner = () => lease.isOwner();

  const notifier = createNotifier({
    emailConfig,
    User,
    Site,
    Log,
    DailyReport,
    isOwner,
    reportHour: config.reportHour,
    reportMinute: config.reportMinute,
    slowThreshold: config.slowThreshold,
    checkIntervalMs: config.interval,
    log,
    ...(createTransport && { createTransport }),
    ...(makePdf && { makePdf }),
    ...(makeChart && { makeChart })
  });

  if (!notificationStore && !Notification) log.warn?.("⚠️ No Notification model: alerts are queued in memory only (lost on restart)");
  const notifications = createNotificationQueue({
    store: notificationStore ?? (Notification ? createMongoNotificationStore(Notification) : createMemoryNotificationStore()),
    deliver: (row, opts) => notifier.sendAlert(row, opts),
    ownerId,
    isOwner,
    isDbReady,
    clock,
    wallNow,
    log
  });

  checker = createChecker({
    Log,
    Site,
    isOwner,
    enqueueAlert: event => notifications.enqueue(event),
    openOutage: site => notifications.openOutage(site),
    clock,
    checkTimeoutMs: config.checkTimeoutMs,
    sslRefreshMs: config.sslRefreshMs,
    downConfirmations: config.downConfirmations,
    log,
    ...(http && { http }),
    ...(resolveDns && { resolveDns }),
    ...(sslLookup && { sslLookup })
  });

  scheduler = createScheduler({
    loadSites: () => Site.find({}, { website: 1, userId: 1, addedAt: 1 }).lean(),
    runCheck: (site, signal) => checker.check(site, signal),
    onSiteRemoved: key => checker.forget(key),
    isOwner,
    isDbReady,
    intervalMs: config.interval,
    concurrency: config.concurrency,
    refreshMs: config.siteRefreshMs,
    clock,
    random,
    log
  });

  // Five-minute summaries and, after them, anomaly detection (off unless ANOMALY_MODE=shadow). Results are only stored.
  // Reads stored data only; checks and alerts never wait for it.
  if (config.anomalyMode === "shadow" && (rollupStore || SiteRollup)) {
    const detector = anomalyStore || SiteAnomaly
      ? createAnomalyDetector({
          store: anomalyStore ?? createMongoAnomalyStore({ Site, SiteRollup, SiteAnomaly }),
          checkIntervalMs: config.interval,
          retentionDays: config.logRetentionDays,
          wallNow,
          log
        })
      : null;
    rollups = createRollupJob({
      detector,
      store: rollupStore ?? createMongoRollupStore({ Log, Site, SiteRollup }),
      isOwner,
      isDbReady,
      retentionDays: config.logRetentionDays,
      clock,
      wallNow,
      log
    });
  }

  const heartbeat = createHeartbeat({
    WorkerStatus,
    ownerId,
    mode,
    isOwner,
    isDbReady,
    getStats: () => ({ ...scheduler.stats(), notifications: notifications.counts() }),
    intervalMs: config.heartbeatMs,
    clock,
    wallNow,
    log
  });

  let reportTimer = null;
  let reportRun = null;
  let running = false;

  function reportLoop() {
    if (!running) return;
    const work = isOwner() && isDbReady()
      ? notifier.runDailyReports(wallNow()).catch(err => log.error?.(`❌ Daily report run failed: ${err.message}`))
      : Promise.resolve();
    reportRun = work.finally(() => {
      reportRun = null;
      if (running) reportTimer = clock.setTimeout(reportLoop, reportCheckMs);
    });
  }

  return {
    ownerId,
    lease,
    scheduler,
    checker,
    notifier,
    notifications,
    rollups,
    heartbeat,

    start() {
      if (running) return;
      running = true;
      log.log?.(`🚀 Monitoring runtime starting (mode=${mode}, every ${config.interval}ms, concurrency ${config.concurrency})`);
      lease.start();
      scheduler.start();
      heartbeat.start();
      notifications.start();
      rollups?.start();
      reportTimer = clock.setTimeout(reportLoop, Math.min(reportCheckMs, 15000));
    },

    // Graceful stop: no new checks, wait for running ones (up to timeoutMs), then release the lease
    async stop({ timeoutMs = config.shutdownTimeoutMs } = {}) {
      if (!running) {
        await lease.stop();
        return { waitedFor: 0, aborted: 0 };
      }
      running = false;
      if (reportTimer) clock.clearTimeout(reportTimer);
      heartbeat.stop();
      const rollupsStopped = rollups?.stop(); // short, bounded wait; runs while the checks finish
      const result = await scheduler.stop({ timeoutMs });
      await notifications.stop(); // waits for at most one email (bounded by its send time limit)
      if (reportRun) await reportRun;
      await rollupsStopped;
      await lease.stop();
      log.log?.(`🛑 Monitoring runtime stopped (waited for ${result.waitedFor} checks, aborted ${result.aborted})`);
      return result;
    },

    refreshSoon() {
      scheduler.refreshSoon();
    },

    stats() {
      return { ...scheduler.stats(), isOwner: isOwner() };
    },

    abortReason
  };
}
