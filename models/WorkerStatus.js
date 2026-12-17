import mongoose from "mongoose";

// Heartbeat written by the process that currently holds the monitoring lease (single document, _id "monitor").
// Read by GET /health to report whether monitoring is running.
const workerStatusSchema = new mongoose.Schema({
  _id: { type: String },
  owner: { type: String },
  mode: { type: String },
  startedAt: { type: Date },
  lastHeartbeatAt: { type: Date },
  sites: { type: Number },
  inFlight: { type: Number },
  checksLastMinute: { type: Number },
  maxLagMs: { type: Number },
  dbConnected: { type: Boolean },
  notifications: { type: mongoose.Schema.Types.Mixed }, // outbox counts by status (internal diagnostics)
  commit: { type: String }
}, { versionKey: false });

export default mongoose.model("WorkerStatus", workerStatusSchema, "workerstatus");
