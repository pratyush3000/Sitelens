// Wires lease + scheduler + checker + notifier + heartbeat together.
// Used by worker.js (MONITOR_MODE=worker) and by server.js (MONITOR_MODE=embedded). Whichever process holds the lease
// runs the checks; the others stay idle, so running both modes at once (e.g. during a rollout) never duplicates work.
import { Lease, createOwnerId, realClock } from "./lease.js";
import { createScheduler, abortReason } from "./scheduler.js";
import { createChecker } from "./checker.js";
import { createNotifier } from "./notifier.js";
import { createHeartbeat } from "./heartbeat.js";

export function createMonitoringRuntime({
  mode,
  config, // MONITORING_CONFIG
  emailConfig,
  models, // { Log, Site, User, DailyReport, WorkerStatus }
  leaseStore,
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
  const { Log, Site, User, DailyReport, WorkerStatus } = models;
  let scheduler = null;
  let checker = null;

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

  checker = createChecker({
    Log,
    Site,
    isOwner,
    notifySiteOwner: notifier.notifySiteOwner,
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
    loadSites: () => Site.find({}, { website: 1, userId: 1 }).lean(),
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

  const heartbeat = createHeartbeat({
    WorkerStatus,
    ownerId,
    mode,
    isOwner,
    isDbReady,
    getStats: () => scheduler.stats(),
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
    heartbeat,

    start() {
      if (running) return;
      running = true;
      log.log?.(`🚀 Monitoring runtime starting (mode=${mode}, every ${config.interval}ms, concurrency ${config.concurrency})`);
      lease.start();
      scheduler.start();
      heartbeat.start();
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
      const result = await scheduler.stop({ timeoutMs });
      if (reportRun) await reportRun;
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
