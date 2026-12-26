// SiteLens monitoring worker (Render Background Worker: `npm run worker`).
// No Express. One MongoDB connection. Checks run only while this process holds the monitoring lease.
process.env.ERROR_LOG_TO_FILE ??= "false"; // console logging only (no synchronous JSON file rewrites)

import mongoose from "mongoose";
import { connectDB, disconnectDB, isDbConnected } from "./db.js";
import { MONITORING_CONFIG, EMAIL_CONFIG, validateEnvironment } from "./config.js";
import Log from "./models/Log.js";
import Site from "./models/Site.js";
import User from "./models/User.js";
import DailyReport from "./models/DailyReport.js";
import WorkerStatus from "./models/WorkerStatus.js";
import Notification from "./models/Notification.js";
import SiteRollup from "./models/SiteRollup.js";
import SiteAnomaly from "./models/SiteAnomaly.js";
import { createMonitoringRuntime } from "./monitoring/runtime.js";
import { createMongoLeaseStore, LEASE_COLLECTION } from "./monitoring/lease.js";
import { runWorker } from "./monitoring/workerLifecycle.js";

try {
  validateEnvironment();
} catch (err) {
  console.error("❌", err.message);
  process.exit(1);
}

await runWorker({
  connect: async () => {
    await connectDB({ exitOnFailure: false });
    await DailyReport.init(); // unique { userId, date } index must exist before reports are claimed
    await Notification.init(); // unique alert key index must exist before alerts are queued
  },
  disconnect: () => disconnectDB(),
  createRuntime: () =>
    createMonitoringRuntime({
      mode: "worker",
      config: MONITORING_CONFIG,
      emailConfig: EMAIL_CONFIG,
      models: { Log, Site, User, DailyReport, WorkerStatus, Notification, SiteRollup, SiteAnomaly },
      leaseStore: createMongoLeaseStore({ getCollection: () => mongoose.connection.db.collection(LEASE_COLLECTION) }),
      isDbReady: () => isDbConnected()
    }),
  stopTimeoutMs: MONITORING_CONFIG.shutdownTimeoutMs,
  shutdownTimeoutMs: MONITORING_CONFIG.shutdownTimeoutMs + 5000
});
