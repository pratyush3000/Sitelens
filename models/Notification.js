import mongoose from "mongoose";

// Outbox of DOWN / RECOVERED alert emails (see monitoring/notificationQueue.js).
// A website check only inserts a row here; a separate loop sends it. `key` identifies one alert of one outage
// (type + user + website + outage start) and is unique, so the same alert can never be queued twice.
// No email address is stored: the owner's address is looked up when the email is sent.
const notificationSchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    type: { type: String, enum: ["down", "recovered"], required: true },
    userId: { type: mongoose.Schema.Types.Mixed, required: true },
    website: { type: String, required: true },
    episodeStart: { type: Date, required: true }, // first failed check of the outage
    detectedAt: { type: Date, required: true }, // check that confirmed the DOWN / the recovery
    error: { type: String },
    statusCode: { type: Number },
    responseTime: { type: Number },
    status: { type: String, enum: ["pending", "sending", "sent", "failed", "expired"], required: true },
    attempts: { type: Number, default: 0 }, // completed send attempts
    claims: { type: Number, default: 0 }, // times a sender picked it up (also counts interrupted attempts)
    nextAttemptAt: { type: Date, required: true },
    lockedBy: { type: String },
    lockedUntil: { type: Date },
    lastError: { type: String },
    downOutcome: { type: String }, // RECOVERED only: what happened to the DOWN alert of the same outage
    createdAt: { type: Date, required: true },
    finishedAt: { type: Date },
    expiresAt: { type: Date, required: true } // rows delete themselves after 30 days
  },
  { versionKey: false }
);

notificationSchema.index({ key: 1 }, { unique: true });
notificationSchema.index({ status: 1, nextAttemptAt: 1 });
notificationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model("Notification", notificationSchema);
