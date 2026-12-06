import mongoose from "mongoose";

// One row per user per UTC day. It is claimed (inserted) BEFORE the email is sent, so a restart can never send the
// same day's report twice. Trade-off: a crash between claiming and sending skips that day's report (at most once).
const dailyReportSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  date: { type: String, required: true }, // UTC YYYY-MM-DD
  status: { type: String, enum: ["sending", "sent", "failed", "skipped"], required: true },
  claimedAt: { type: Date, default: Date.now },
  finishedAt: { type: Date },
  sites: { type: Number },
  error: { type: String },
  expiresAt: { type: Date, default: () => new Date(Date.now() + 90 * 24 * 60 * 60 * 1000) }
});

dailyReportSchema.index({ userId: 1, date: 1 }, { unique: true });
dailyReportSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model("DailyReport", dailyReportSchema);
