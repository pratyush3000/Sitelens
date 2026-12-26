import mongoose from "mongoose";
import { MONITORING_CONFIG } from "../config.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// Expiry for a raw log written at `from`. Logs without expiresAt (all logs written before this field existed) never expire.
export function computeLogExpiry(from = new Date(), retentionDays = MONITORING_CONFIG.logRetentionDays) {
  return new Date(from.getTime() + retentionDays * DAY_MS);
}

const logSchema = new mongoose.Schema({
  website: { type: String, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  messagetype: { type: String, required: true }, // up, down, warn
  success: { type: Boolean, required: true },
  statusCode: { type: Number },
  responseTime: { type: Number },
  rating: { type: String },
  sslExpiryDays: { type: Number },
  error: { type: String },
  errorType: { type: String }, // blocked, client_error, timeout, server_error, down
  timestamp: { type: Date, default: Date.now },
  dnsResolutionTime: { type: Number },
  // Who stored this record: "monitor" = our checker, "collect" = sent by a user through /collect (set by the server,
  // never taken from the request). Missing on logs written before this field existed.
  source: { type: String },
  expiresAt: { type: Date, default: () => computeLogExpiry() } // raw-log retention (LOG_RETENTION_DAYS)

});

// Index for efficient queries
logSchema.index({ userId: 1, website: 1, timestamp: -1 });

// TTL: MongoDB deletes a log once its expiresAt has passed. Documents without expiresAt are never deleted.
logSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const Log = mongoose.model("Log", logSchema);

export default Log;
