import mongoose from "mongoose";

// Internal anomaly detection results (written by monitoring/anomalyDetector.js; not used by any page, API or email).
// One document per website, with the site's own _id. Position, counters and events are saved together in one atomic
// update, so a crash or a second process can neither repeat nor lose an event.
const anomalyEventSchema = new mongoose.Schema(
  {
    kind: { type: String, required: true }, // slowdown | server_errors | client_errors
    start: { type: Date, required: true }, // first unusual five minutes
    detectedAt: { type: Date, required: true }, // end of the five minutes that completed the evidence
    end: { type: Date, default: null }, // null while it continues
    endReason: String, // recovered | new_normal | no_data
    normal: Number, // slowdown: ms; errors: share of failed checks (0..1)
    limit: Number, // what had to be exceeded
    observed: Number, // at detection
    peak: Number, // worst value until the end
    failures: Number, // errors only: failed checks in the hour before detection...
    checks: Number, // ...out of this many
    timeouts: Number, // ...of the failures
    early: Boolean, // less than 14 days of verified history
    affected: Number, // hosts with the same problem at detection...
    compared: Number, // ...out of this many that could be judged
    shared: Boolean, // later seen on most monitored hosts at once: probably a SiteLens-side problem
    rules: Number // version of the rules (RULES_VERSION)
  },
  { _id: false }
);

const siteAnomalySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    website: { type: String, required: true },
    status: { type: String, enum: ["learning", "active"], required: true },
    historyDays: { type: Number, required: true }, // days with verified checks, of the last 14
    evaluatedTo: { type: Date, required: true }, // summaries before this moment are done
    state: { type: mongoose.Schema.Types.Mixed, required: true }, // per rule: streaks and totals (see applyVerdict)
    events: { type: [anomalyEventSchema], default: [] },
    eventsDropped: { type: Number, default: 0 }, // removed because of the size limit, not because of their age
    expiresAt: { type: Date, required: true }
  },
  { versionKey: false, minimize: false, autoIndex: false, autoCreate: false } // like SiteRollup: created when enabled
);

siteAnomalySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model("SiteAnomaly", siteAnomalySchema);
