import mongoose from "mongoose";

// Five-minute summary of one website's checks (written by monitoring/rollupJob.js, never shown to users yet).
// Every check is counted exactly once: ok + clientErrors + serverErrors + timeouts + connectionErrors + other = checks.
// A period without checks has no row: a missing row means "not monitored", never "fine" or "down".
const siteRollupSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    website: { type: String, required: true },
    start: { type: Date, required: true }, // start of the five minutes (UTC, multiple of 5 min)
    checks: { type: Number, required: true },
    ok: { type: Number, required: true }, // successful checks (2xx/3xx, 401/403)
    clientErrors: { type: Number, required: true }, // other 4xx
    serverErrors: { type: Number, required: true }, // 5xx
    timeouts: { type: Number, required: true },
    connectionErrors: { type: Number, required: true }, // DNS, refused, TLS...
    other: { type: Number, required: true },
    p50: { type: Number, default: null }, // response time of successful checks (ms); null when there were none
    p90: { type: Number, default: null },
    // Checks stored before logs recorded their source: probably ours, but not proven (see Log.source)
    unverified: { type: Number, required: true },
    expiresAt: { type: Date, required: true } // same retention as the raw logs it was made from
  },
  // Indexes are created by the rollup job when it is enabled, so a disabled feature leaves the database untouched
  { versionKey: false, autoIndex: false, autoCreate: false }
);

siteRollupSchema.index({ userId: 1, website: 1, start: 1 }, { unique: true });
siteRollupSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model("SiteRollup", siteRollupSchema);
