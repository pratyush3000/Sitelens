import dotenv from "dotenv";
dotenv.config();

import { intInRange } from "./utils/env.js";

// Website monitoring configuration
export const WEBSITES = [];


// Monitoring settings
export const MONITORING_CONFIG = {
  // Check interval in milliseconds (30 seconds)
  interval: parseInt(process.env.MONITOR_INTERVAL) || 20000,
  
  // Slow request threshold in milliseconds
  slowThreshold: parseInt(process.env.SLOW_THRESHOLD) || 2000,
  
  // Request timeout in milliseconds
  requestTimeout: parseInt(process.env.REQUEST_TIMEOUT) || 10000,
  
  // Daily report time in UTC (24-hour format). IST = UTC + 5:30, e.g. 9:00 PM IST is REPORT_HOUR=15, REPORT_MINUTE=30.
  // 0 is a valid hour/minute (the old `parseInt(...) || default` turned 0 into the default).
  reportHour: intInRange(process.env.REPORT_HOUR, 0, 23, 21),
  reportMinute: intInRange(process.env.REPORT_MINUTE, 0, 59, 13),
  
  // Server settings
  serverPort: parseInt(process.env.PORT) || 3000,
  collectEndpoint: process.env.COLLECT_ENDPOINT || "http://127.0.0.1:3000/collect",
  
  // Data retention settings
  dataRetentionDays: parseInt(process.env.DATA_RETENTION_DAYS) || 7, // Keep data for 7 days
  maxEntriesPerSite: parseInt(process.env.MAX_ENTRIES_PER_SITE) || 1000, // Max entries per website
  cleanupInterval: parseInt(process.env.CLEANUP_INTERVAL) || 3600000, // Cleanup every hour

  // Where monitoring runs: "embedded" (inside the web service) or "worker" (separate worker.js; web runs no checks)
  mode: process.env.MONITOR_MODE === "worker" ? "worker" : "embedded",
  concurrency: parseInt(process.env.MONITOR_CONCURRENCY) || 20, // max checks in flight
  checkTimeoutMs: parseInt(process.env.CHECK_TIMEOUT_MS) || 15000, // overall budget per check (HTTP + DNS)
  siteRefreshMs: parseInt(process.env.SITE_REFRESH_MS) || 15000, // how often the site list is reloaded
  sslRefreshMs: parseInt(process.env.SSL_REFRESH_MS) || 6 * 60 * 60 * 1000, // SSL expiry re-check per site
  downConfirmations: parseInt(process.env.DOWN_CONFIRMATIONS) || 2, // consecutive down checks before a DOWN alert
  shutdownTimeoutMs: parseInt(process.env.SHUTDOWN_TIMEOUT_MS) || 20000, // wait for in-flight checks on shutdown

  // Distributed lease (only the holder runs checks)
  leaseTtlMs: parseInt(process.env.LEASE_TTL_MS) || 30000,
  leaseRenewMs: parseInt(process.env.LEASE_RENEW_MS) || 5000,
  leaseValidityMs: parseInt(process.env.LEASE_VALIDITY_MS) || 20000, // local ownership window after a successful renewal

  // Heartbeat / health
  heartbeatMs: parseInt(process.env.HEARTBEAT_MS) || 10000,
  workerStaleAfterMs: parseInt(process.env.WORKER_STALE_AFTER_MS) || 90000,

  // Anomaly detection: "off" (default) or "shadow" = store summaries and detection results, nothing is shown or sent
  anomalyMode: process.env.ANOMALY_MODE === "shadow" ? "shadow" : "off",

  // Raw log retention via MongoDB TTL (applies to logs written from now on)
  logRetentionDays: parseInt(process.env.LOG_RETENTION_DAYS) || 30
};

// Email configuration
export const EMAIL_CONFIG = {
  user: process.env.EMAIL_USER,
  pass: process.env.EMAIL_PASS,
  reportEmail: process.env.REPORT_EMAIL,
  service: process.env.EMAIL_SERVICE || "gmail"
};

// Performance thresholds for rating system
export const PERFORMANCE_THRESHOLDS = {
  excellent: { maxResponseTime: 800, maxStatusCode: 299 },
  acceptable: { maxResponseTime: 2000, maxStatusCode: 399 },
  concerning: { maxResponseTime: 5000, maxStatusCode: 499 },
  critical: { maxResponseTime: Infinity, maxStatusCode: Infinity }
};

// Validate required environment variables
export function validateEnvironment() {
  const required = ['EMAIL_USER', 'EMAIL_PASS', 'REPORT_EMAIL'];
  const missing = required.filter(key => !process.env[key]);
  
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
  
  console.log("✅ Environment validation passed");
}

// Get website configuration with optional overrides
export function getWebsiteConfig(website) {
  return {
    url: website,
    enabled: true,
    // Add per-website custom settings here if needed
    customTimeout: null,
    customThresholds: null
  };
}
