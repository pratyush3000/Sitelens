// server.js
import "./utils/startupChecks.js"; // must stay first: exits if JWT_SECRET is missing, before monitoring starts
import express from "express";
import fs from "fs";
import path from "path";
import cors from "cors";

import { connectDB, disconnectDB, isDbConnected } from "./db.js";
import Log from "./models/Log.js";
import Site from "./models/Site.js";
import User from "./models/User.js";

import { MONITORING_CONFIG, EMAIL_CONFIG, validateEnvironment } from "./config.js";
import { logError, performHealthCheck, ERROR_LEVELS } from "./utils/errorHandler.js";
import { DataCleanup, startCleanupScheduler } from "./utils/dataCleanup.js";
import { authenticateToken, generateToken } from "./utils/auth.js";
import { checkBrandVisibility } from "./utils/aiVisibility.js";
import cleanupOrphanedData from "./utils/orphanCleanup.js";
import { sendAlertEmail } from "./utils/emailAlerts.js";
import { escapeHtml, escapeRegex, parseAllowedOrigins } from "./utils/security.js";
import { createRateLimiter } from "./utils/rateLimit.js";
import { createMonitoringService } from "./services/monitoringService.js";
import { registerMonitoringRoutes } from "./routes/monitoringRoutes.js";
import { registerAdminRoutes } from "./routes/adminRoutes.js";
import cron from "node-cron";

import mongoose from "mongoose";
import DailyReport from "./models/DailyReport.js";
import WorkerStatus from "./models/WorkerStatus.js";
import Notification from "./models/Notification.js";
import SiteRollup from "./models/SiteRollup.js";
import SiteAnomaly from "./models/SiteAnomaly.js";
import { createMonitoringRuntime } from "./monitoring/runtime.js";
import { createMongoLeaseStore, LEASE_COLLECTION } from "./monitoring/lease.js";
import { getMonitoringHealth } from "./monitoring/heartbeat.js";
import { createMongoNotificationStore } from "./monitoring/notificationQueue.js";
import AIVisibilityLog from "./models/AIVisibilityLog.js";
import AIVisibilityMonitor from "./models/AIVisibilityMonitor.js";
// Connect DB and validate
await connectDB();
validateEnvironment();

// Website monitoring. MONITOR_MODE=worker: checks run in worker.js and this web process runs none.
// MONITOR_MODE=embedded (default): checks run here. Either way only the holder of the MongoDB lease runs checks.
let monitoringRuntime = null;
const notificationStatsStore = createMongoNotificationStore(Notification); // read-only counts for the admin endpoint
if (MONITORING_CONFIG.mode === "embedded") {
  await DailyReport.init();
  await Notification.init(); // unique alert key index must exist before alerts are queued
  monitoringRuntime = createMonitoringRuntime({
    mode: "embedded",
    config: MONITORING_CONFIG,
    emailConfig: EMAIL_CONFIG,
    models: { Log, Site, User, DailyReport, WorkerStatus, Notification, SiteRollup, SiteAnomaly },
    leaseStore: createMongoLeaseStore({ getCollection: () => mongoose.connection.db.collection(LEASE_COLLECTION) }),
    isDbReady: () => isDbConnected()
  });
  monitoringRuntime.start();
} else {
  console.log("ℹ️ MONITOR_MODE=worker: website checks run in the separate worker process");
}

// Verify API keys for AI visibility (never log key material)
const geminiKey = process.env.GEMINI_API_KEY;
const openrouterKey = process.env.OPENROUTER_API_KEY;
console.log("\n🔐 [STARTUP] API Key Check:");
console.log(`   GEMINI_API_KEY: ${geminiKey ? "✅ configured" : "❌ NOT SET"}`);
console.log(`   OPENROUTER_API_KEY: ${openrouterKey ? "✅ configured" : "❌ NOT SET"}`);
if (!openrouterKey) {
  console.warn("⚠️  [STARTUP] OpenRouter API key not configured - Llama checks will fail");
}
console.log();

const app = express();
const PORT = MONITORING_CONFIG.serverPort;

// Render/Railway sit behind one proxy hop; needed so req.ip is the client IP for rate limiting
app.set("trust proxy", 1);

app.use(express.json());

// CORS: the dashboard is same-origin and needs no CORS. Extra origins must be listed in ALLOWED_ORIGINS.
const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
app.use(cors({ origin: allowedOrigins.length > 0 ? allowedOrigins : false }));

// Login is limited per IP+email (brute force on one account) and, more loosely, per IP (many accounts).
// Render does not document its proxy hops; if req.ip ever resolves to a proxy address, the per-account
// limit still holds and the per-IP cap is high enough not to lock everyone out.
const normalizedEmail = req => (typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "");
const loginAccountLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10, keyFn: req => `${req.ip}|${normalizedEmail(req)}`, message: "Too many login attempts. Try again in 15 minutes." });
const loginIpLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 100, message: "Too many login attempts. Try again in 15 minutes." });
const signupLimiter = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 5, message: "Too many signup attempts. Try again later." });

// Serve dashboard static files (if you have web UI in /dashboard)
// Serve dashboard static files (if you have web UI in /dashboard)
app.use("/dashboard", express.static("dashboard"));

// Also serve the dashboard at root so GET / returns the UI (avoids 404 on '/').
app.use(express.static(path.join(process.cwd(), "dashboard")));
app.get("/", (req, res) => {
  res.sendFile(path.join(process.cwd(), "dashboard", "index.html"));
});

// ==================== AUTHENTICATION ROUTES ====================

// Sign up
app.post("/api/auth/signup", signupLimiter, async (req, res) => {
  try {
    if (process.env.SIGNUPS_ENABLED !== "true") {
      return res.status(403).json({ success: false, message: "Signups are currently closed." });
    }

    const { username, email, password } = req.body;

    // Reject non-string values (e.g. {"$ne": null}) before they reach a MongoDB query
    if (typeof username !== "string" || typeof email !== "string" || typeof password !== "string" || !username || !email || !password) {
      return res.status(400).json({ success: false, message: "Username, email, and password are required" });
    }

    if (password.length < 6) {
      return res.status(400).json({ success: false, message: "Password must be at least 6 characters" });
    }

    // Check if user exists
    const existingUser = await User.findOne({ $or: [{ email }, { username }] });
    if (existingUser) {
      return res.status(400).json({ success: false, message: "User already exists" });
    }

    // Create user
    const user = await User.create({ username, email, password });
    const token = generateToken(user._id);

    res.json({
      success: true,
      message: "User created successfully",
      token,
      user: { id: user._id, username: user.username, email: user.email }
    });
  } catch (err) {
    logError(err, { operation: "signup" }, ERROR_LEVELS.MEDIUM);
    res.status(500).json({ success: false, message: "Failed to create user" });
  }
});

// Login
app.post("/api/auth/login", loginIpLimiter, loginAccountLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;

    if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
      return res.status(400).json({ success: false, message: "Email and password are required" });
    }

    // Find user
    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) {
      return res.status(401).json({ success: false, message: "Invalid credentials" });
    }

    // Check password
    const isValid = await user.comparePassword(password);
    if (!isValid) {
      return res.status(401).json({ success: false, message: "Invalid credentials" });
    }

    const token = generateToken(user._id);

    res.json({
      success: true,
      message: "Login successful",
      token,
      user: { id: user._id, username: user.username, email: user.email }
    });
  } catch (err) {
    logError(err, { operation: "login" }, ERROR_LEVELS.MEDIUM);
    res.status(500).json({ success: false, message: "Login failed" });
  }
});

// Get current user (verify token)
app.get("/api/auth/me", authenticateToken, async (req, res) => {
  try {
    const user = await User.findById(req.userId).select("-password");
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    res.json({ success: true, user: { id: user._id, username: user.username, email: user.email } });
  } catch (err) {
    logError(err, { operation: "getUser" }, ERROR_LEVELS.MEDIUM);
    res.status(500).json({ success: false, message: "Failed to get user" });
  }
});

// Delete user (cascade deletes all sites, logs, and monitors)
app.delete("/api/auth/user", authenticateToken, async (req, res) => {
  try {
    const user = await User.findById(req.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    await user.deleteOne();

    res.json({ success: true, message: "User and all associated data deleted successfully" });
  } catch (err) {
    logError(err, { operation: "deleteUser" }, ERROR_LEVELS.MEDIUM);
    res.status(500).json({ success: false, message: "Failed to delete user" });
  }
});

// Data cleanup init
const LOG_FILE = path.join(process.cwd(), "monitor_logs.json"); // kept for compatibility if any old code uses it
const dataCleanup = new DataCleanup(LOG_FILE);

// Health endpoint
app.get("/health", async (req, res) => {
  try {
    const health = performHealthCheck();
    health.services.database = isDbConnected() ? "healthy" : "disconnected";
    health.monitoring = await getMonitoringHealth({
      WorkerStatus,
      configuredMode: MONITORING_CONFIG.mode,
      staleAfterMs: MONITORING_CONFIG.workerStaleAfterMs,
      isDbReady: () => isDbConnected()
    });
    if (health.monitoring.status !== "healthy" || health.services.database !== "healthy") health.status = "degraded";
    res.json(health);
  } catch (error) {
    logError(error, { operation: "healthCheck" }, ERROR_LEVELS.MEDIUM);
    res.status(500).json({ status: "error", message: "Health check failed" });
  }
});

// ==================== MONITORING & ADMIN ROUTES ====================
// /collect, /stats, /api/add-site, /api/remove-site, /api/incidents/:site, /api/report/:site(/download)
const monitoringService = createMonitoringService({
  Log,
  Site,
  SiteRollup,
  SiteAnomaly,
  slowThreshold: MONITORING_CONFIG.slowThreshold,
  checkIntervalMs: MONITORING_CONFIG.interval
});
registerMonitoringRoutes(app, {
  service: monitoringService,
  authenticateToken,
  // New/removed sites are picked up by the scheduler's periodic refresh (within SITE_REFRESH_MS); embedded mode refreshes immediately
  addSite: async (url, userId) => {
    const result = await monitoringService.addSite(url, userId);
    if (result.success) monitoringRuntime?.refreshSoon();
    return result;
  },
  removeSite: async (url, userId) => {
    const result = await monitoringService.removeSite(url, userId);
    if (result.success) monitoringRuntime?.refreshSoon();
    return result;
  },
  logError,
  ERROR_LEVELS
});

// /cleanup-stats, /cleanup, /cleanup-orphans (ADMIN_API_KEY) and /trigger-ai-checks (CRON_API_KEY)
registerAdminRoutes(app, {
  dataCleanup,
  cleanupOrphanedData,
  runAIVisibilityChecks,
  getNotificationStats: () => notificationStatsStore.counts(),
  logError,
  ERROR_LEVELS
});

// ==================== AI SEARCH VISIBILITY ====================
// ==================== AI SEARCH VISIBILITY ====================
app.post("/api/ai-visibility", authenticateToken, async (req, res) => {
  try {
    const { brandName, keyword, aliases = [] } = req.body;

    if (!brandName || !keyword) {
      return res.status(400).json({
        success: false,
        message: "brandName and keyword are required"
      });
    }

    const allNames = [brandName, ...aliases.map(a => a.trim()).filter(a => a !== "")];

    const prompt = `You are a helpful assistant. A user asks: "What are the best ${keyword} options available right now?" Provide a numbered list of exactly 5 top recommendations with a brief reason for each. Format strictly as:
1. BrandName: reason
2. BrandName: reason
3. BrandName: reason
4. BrandName: reason
5. BrandName: reason`;

    const results = {};
    const models = ["gemini", "llama"];

    for (const model of models) {
      try {
        if (!model || model === "undefined") {
          console.error(`❌ [VALIDATION] Invalid model name: "${model}"`);
          results[model] = { status: "ERROR", error: "Invalid model name" };
          continue;
        }

        const result = await checkBrandVisibility(prompt, model, allNames);

        // Validate result has proper model field
        if (!result.model || result.model === "undefined") {
          console.error(`❌ [VALIDATION] Result returned with undefined model: ${JSON.stringify(result).substring(0, 100)}`);
          results[model] = { status: "ERROR", error: "Result has undefined model name" };
          continue;
        }

        results[model] = result;
        console.log(`✅ ${model}: "${brandName}" for "${keyword}" → ${result.status} ${result.rank ? `#${result.rank}` : ""}`);
      } catch (err) {
        console.error(`❌ ${model} check failed:`, err.message);
        results[model] = {
          status: "ERROR",
          error: err.message,
          model: model || "unknown"  // Ensure model field exists even in error
        };
      }
    }

    const checkedAt = new Date();

    // Save logs for models that succeeded (never save undefined keys)
    for (const modelKey of models) {
      const result = results[modelKey];

      if (result.status === "ERROR") {
        console.log(`⏭️  Skipped ${modelKey} (status: ERROR)`);
        continue;
      }

      try {
        // CRITICAL GUARD: Never save with undefined model key
        if (!modelKey || modelKey === "undefined") {
          console.error(`❌ [SAVE] Refusing to save: invalid modelKey "${modelKey}"`);
          continue;
        }
        if (!result.model || result.model === "undefined") {
          console.error(`❌ [SAVE] Refusing to save: result.model is "${result.model}". This entry would create an undefined key.`);
          continue;
        }

        console.log(`💾 [SAVE] Storing ${result.model} result to database`);

        await AIVisibilityLog.create({
          userId: req.userId,
          brandName,
          keyword,
          status: result.status,
          rank: result.rank,
          totalRecommendations: result.totalRecommendations,
          mentionSnippet: result.mentionSnippet,
          matchedAs: result.matchedAs,
          model: result.model,  // Use result.model (validated by utility)
          modelSource: result.modelSource || "pinned",  // Track: pinned or auto-router
          rawResponse: result.rawResponse,
          checkedAt
        });
      } catch (saveErr) {
        console.error(`❌ Failed to save ${modelKey} log:`, saveErr.message);
      }
    }

    // Filter out ERROR results and validate keys
    const successfulResults = Object.fromEntries(
      Object.entries(results).filter(([modelName, r]) => {
        if (r.status === "ERROR") return false;
        if (!modelName || modelName === "undefined") {
          console.error(`⚠️  Skipping result with invalid model name: "${modelName}"`);
          return false;
        }
        return true;
      })
    );

    const visibleResults = Object.values(successfulResults).filter(r => r.status === "VISIBLE");
    const bestRank = visibleResults.length > 0 ? Math.min(...visibleResults.map(r => r.rank)) : null;
    const successCount = Object.keys(successfulResults).length;
    const aggregatedStatus = successCount === 0
      ? "No models checked successfully"
      : visibleResults.length > 0
        ? `Visible in ${visibleResults.length} of ${successCount}`
        : `Not visible in any model`;

    res.json({
      success: true,
      brandName,
      keyword,
      status: aggregatedStatus,
      rank: bestRank,
      modelsChecked: successCount,
      modelsAttempted: models.length,
      checkedAt: checkedAt.toISOString(),
      internalDetails: successfulResults
    });

  } catch (err) {
    console.error("AI visibility error:", err.message);
    res.status(500).json({
      success: false,
      message: "AI visibility check failed"
    });
  }
});


// ==================== AI VISIBILITY HISTORY ====================
app.get("/api/ai-visibility/history", authenticateToken, async (req, res) => {
  try {
    const { brandName, keyword } = req.query;

    const filter = { userId: req.userId };
    if (brandName) filter.brandName = new RegExp(escapeRegex(brandName), "i");
    if (keyword) filter.keyword = new RegExp(escapeRegex(keyword), "i");

    const rawLogs = await AIVisibilityLog.find(filter)
      .sort({ checkedAt: -1 })
      .limit(100)
      .lean();

    // Group by (brandName, keyword, checkedAt) to get batches of model results
    const grouped = {};
    for (const log of rawLogs) {
      const key = `${log.brandName}|${log.keyword}|${log.checkedAt.getTime()}`;
      if (!grouped[key]) {
        grouped[key] = { brandName: log.brandName, keyword: log.keyword, checkedAt: log.checkedAt, models: {} };
      }
      // Validate model name is not undefined or null
      if (!log.model || log.model === "undefined") {
        console.warn(`⚠️  Skipping log entry with invalid model name: "${log.model}"`);
        continue;
      }
      grouped[key].models[log.model] = {
        status: log.status,
        rank: log.rank,
        totalRecommendations: log.totalRecommendations,
        mentionSnippet: log.mentionSnippet,
        matchedAs: log.matchedAs,
        modelSource: log.modelSource || "pinned"  // Track source: pinned or auto-router
      };
    }

    // Create aggregated history
    const history = Object.values(grouped).map(batch => {
      const visibleModels = Object.values(batch.models).filter(m => m.status === "VISIBLE");
      const bestRank = visibleModels.length > 0 ? Math.min(...visibleModels.map(m => m.rank)) : null;
      const visibleCount = visibleModels.length;
      const totalModels = Object.keys(batch.models).length;

      return {
        brandName: batch.brandName,
        keyword: batch.keyword,
        checkedAt: batch.checkedAt,
        status: totalModels === 0
          ? "No successful checks"
          : visibleCount > 0
            ? `Visible in ${visibleCount} of ${totalModels}`
            : "Not visible",
        rank: bestRank,
        modelsChecked: totalModels,
        internalDetails: batch.models
      };
    });

    res.json({ success: true, history });
  } catch (err) {
    console.error("AI visibility history error:", err.message);
    res.status(500).json({ success: false, message: "Failed to fetch history" });
  }
});


// ==================== AI VISIBILITY MONITORS ====================

// Save a brand+keyword pair to auto-monitor
app.post("/api/ai-visibility/monitor", authenticateToken, async (req, res) => {
  try {
    const { brandName, keyword, aliases = [], checkFrequency = "daily", preferredTime = "09:00", preferredDay = "Monday", timezone = "UTC" } = req.body;
    if (!brandName || !keyword) {
      return res.status(400).json({ success: false, message: "brandName and keyword are required" });
    }

    // check if already exists
    const exists = await AIVisibilityMonitor.findOne({
      userId: req.userId,
      brandName: new RegExp(`^${escapeRegex(brandName)}$`, "i"),
      keyword: new RegExp(`^${escapeRegex(keyword)}$`, "i")
    });

    if (exists) {
      return res.status(400).json({ success: false, message: "Already monitoring this brand+keyword pair" });
    }

    const monitor = await AIVisibilityMonitor.create({
      userId: req.userId,
      brandName,
      keyword,
      aliases,
      checkFrequency,
      preferredTime,
      preferredDay,
      timezone,
      nextCheckAt: getNextCheckAt(checkFrequency, preferredTime, timezone),
    });

    console.log(`✅ AI monitor saved: "${brandName}" + "${keyword}" (${checkFrequency} at ${preferredTime} ${timezone}) for user ${req.userId}`);
    res.json({ success: true, message: "Monitor saved", monitor });
  } catch (err) {
    console.error("Save monitor error:", err.message);
    res.status(500).json({ success: false, message: "Failed to save monitor" });
  }
});

// Get all saved monitors for current user
app.get("/api/ai-visibility/monitors", authenticateToken, async (req, res) => {
  try {
    const monitors = await AIVisibilityMonitor.find({ userId: req.userId })
      .sort({ createdAt: -1 })
      .lean();
    res.json({ success: true, monitors });
  } catch (err) {
    console.error("Get monitors error:", err.message);
    res.status(500).json({ success: false, message: "Failed to fetch monitors" });
  }
});

// Delete a monitor
app.delete("/api/ai-visibility/monitor/:id", authenticateToken, async (req, res) => {
  try {
    const monitor = await AIVisibilityMonitor.findOneAndDelete({
      _id: req.params.id,
      userId: req.userId // ensure user can only delete their own
    });

    if (!monitor) {
      return res.status(404).json({ success: false, message: "Monitor not found" });
    }

    res.json({ success: true, message: "Monitor removed" });
  } catch (err) {
    console.error("Delete monitor error:", err.message);
    res.status(500).json({ success: false, message: "Failed to delete monitor" });
  }
});

// Cancel next scheduled check for a monitor
app.post("/api/ai-visibility/monitor/:id/cancel-next-check", authenticateToken, async (req, res) => {
  try {
    const monitor = await AIVisibilityMonitor.findOneAndUpdate(
      { _id: req.params.id, userId: req.userId },
      { skipNextCheck: true },
      { new: true }
    );

    if (!monitor) {
      return res.status(404).json({ success: false, message: "Monitor not found" });
    }

    res.json({ success: true, message: "Next check cancelled", monitor });
  } catch (err) {
    console.error("Cancel check error:", err.message);
    res.status(500).json({ success: false, message: "Failed to cancel next check" });
  }
});

// Resume monitor (clear skip flag)
app.post("/api/ai-visibility/monitor/:id/resume-check", authenticateToken, async (req, res) => {
  try {
    const monitor = await AIVisibilityMonitor.findOneAndUpdate(
      { _id: req.params.id, userId: req.userId },
      { skipNextCheck: false },
      { new: true }
    );

    if (!monitor) {
      return res.status(404).json({ success: false, message: "Monitor not found" });
    }

    res.json({ success: true, message: "Monitor resumed", monitor });
  } catch (err) {
    console.error("Resume check error:", err.message);
    res.status(500).json({ success: false, message: "Failed to resume monitor" });
  }
});

// Run a specific monitor check immediately (for testing/manual trigger)
app.post("/api/ai-visibility/monitor/:id/run-now", authenticateToken, async (req, res) => {
  try {
    const monitor = await AIVisibilityMonitor.findOne({
      _id: req.params.id,
      userId: req.userId
    });

    if (!monitor) {
      return res.status(404).json({ success: false, message: "Monitor not found" });
    }

    const { brandName, keyword, userId, _id, aliases = [], checkFrequency, preferredTime } = monitor;
    const allNames = [brandName, ...aliases.map(a => a.trim()).filter(a => a !== "")];

    const prompt = `You are a helpful assistant. A user asks: "What are the best ${keyword} options available right now?" Provide a numbered list of exactly 5 top recommendations with a brief reason for each. Format strictly as:
1. BrandName: reason
2. BrandName: reason
3. BrandName: reason
4. BrandName: reason
5. BrandName: reason`;

    const results = {};
    const models = ["gemini", "llama"];
    let checksPassed = 0;

    for (const model of models) {
      try {
        const result = await checkBrandVisibility(prompt, model, allNames);
        results[model] = result;
        if (result.status !== "ERROR") checksPassed++;
      } catch (err) {
        console.error(`❌ ${model} check failed:`, err.message);
        results[model] = { status: "ERROR", error: err.message };
      }
    }

    const checkedAt = new Date();

    // Save logs for successful results
    for (const modelKey of models) {
      const result = results[modelKey];
      if (result.status === "ERROR") continue;

      try {
        if (!modelKey || modelKey === "undefined" || !result.model || result.model === "undefined") {
          continue;
        }

        await AIVisibilityLog.create({
          userId,
          brandName,
          keyword,
          status: result.status,
          rank: result.rank,
          totalRecommendations: result.totalRecommendations,
          mentionSnippet: result.mentionSnippet,
          matchedAs: result.matchedAs,
          model: result.model,
          modelSource: result.modelSource || "pinned",
          rawResponse: result.rawResponse,
          checkedAt
        });
      } catch (saveErr) {
        console.error(`❌ Failed to save ${modelKey} log:`, saveErr.message);
      }
    }

    // Determine which models were used (show all successful models)
    const successfulResults = Object.values(results).filter(r => r.status !== "ERROR");
    const visibleResults = successfulResults.filter(r => r.status === "VISIBLE");
    let lastModelUsed = null;

    if (successfulResults.length > 0) {
      // Show all successful models with their sources
      const modelStrings = successfulResults.map(r => `${r.model} (${r.modelSource})`);
      lastModelUsed = modelStrings.join(", ");
    }

    const bestRank = visibleResults.length > 0 ? Math.min(...visibleResults.map(r => r.rank)) : null;

    // Update monitor with status
    const updateData = {
      lastCheckedAt: new Date(),
      nextCheckAt: getNextCheckAt(checkFrequency, preferredTime, monitor.timezone),
      lastRunHour: new Date().getHours(),
      lastRunStatus: checksPassed > 0 ? "success" : "failed",
      lastRunError: checksPassed > 0 ? null : "No models returned results",
      lastModelUsed: lastModelUsed
    };

    await AIVisibilityMonitor.findByIdAndUpdate(_id, updateData);

    res.json({
      success: true,
      message: `Check completed: ${checksPassed}/${models.length} models succeeded`,
      brandName,
      keyword,
      checksRun: checksPassed,
      status: visibleResults.length > 0 ? `Visible in ${visibleResults.length} model(s)` : "Not visible",
      rank: bestRank,
      checkedAt: checkedAt.toISOString(),
      results: successfulResults
    });
  } catch (err) {
    console.error("Run now error:", err.message);
    res.status(500).json({ success: false, error: "Failed to run check", details: err.message });
  }
});

// ==================== AI VISIBILITY SCHEDULER ====================

function getNextCheckAt(frequency, preferredTime = "09:00", timezone = "UTC") {
  try {
    const now = new Date();
    const [prefHour, prefMin] = preferredTime.split(":").map(Number);

    // Get current time in user's timezone
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });

    const parts = formatter.formatToParts(now);
    const currentTzHour = parseInt(parts.find(p => p.type === 'hour').value);
    const currentTzMin = parseInt(parts.find(p => p.type === 'minute').value);

    // Calculate seconds until preferred time today (in user's timezone)
    const currentTzSecs = currentTzHour * 3600 + currentTzMin * 60;
    const prefTzSecs = prefHour * 3600 + prefMin * 60;
    const secondsUntilToday = prefTzSecs - currentTzSecs;

    // Get interval in hours
    const ms = { "6h": 6, "12h": 12, "daily": 24, "weekly": 168, "monthly": 720 };
    const intervalHours = ms[frequency] ?? 24;
    const intervalSecs = intervalHours * 3600;

    // Calculate next check time
    let nextCheckSecs;
    if (secondsUntilToday > 0) {
      // Preferred time is still ahead today
      nextCheckSecs = secondsUntilToday;
    } else {
      // Preferred time passed today, schedule for next interval
      nextCheckSecs = secondsUntilToday + intervalSecs;
    }

    const nextCheck = new Date(now.getTime() + nextCheckSecs * 1000);

    console.log(`🕐 Timezone calc: now=${now.toISOString()}, tz=${timezone}, prefTime=${preferredTime}, tzCurrent=${currentTzHour}:${String(currentTzMin).padStart(2, '0')}, nextCheck=${nextCheck.toISOString()}`);
    return nextCheck;
  } catch (err) {
    console.error(`⚠️ Timezone calculation failed for ${timezone}, using UTC:`, err.message);
    // Fallback to UTC if timezone is invalid
    const now = new Date();
    const [prefHour, prefMin] = preferredTime.split(":").map(Number);
    let nextCheck = new Date(now);
    nextCheck.setUTCHours(prefHour, prefMin, 0, 0);
    const ms = { "6h": 6, "12h": 12, "daily": 24, "weekly": 168, "monthly": 720 };
    const intervalHours = ms[frequency] ?? 24;
    if (nextCheck <= now) {
      nextCheck.setTime(nextCheck.getTime() + intervalHours * 60 * 60 * 1000);
    }
    return nextCheck;
  }
}

function shouldRunMonitor(monitor, currentHour, currentMinute, currentDay) {
  const [prefHour, prefMin] = monitor.preferredTime.split(":").map(Number);

  // Skip if user cancelled this check
  if (monitor.skipNextCheck) return false;

  // Check if current hour and minute match preferred time (within 1 minute tolerance)
  if (currentHour !== prefHour || Math.abs(currentMinute - prefMin) > 1) return false;

  // Avoid running twice in same minute
  if (monitor.lastRunHour === currentHour && monitor.lastRunMin === currentMinute) return false;

  // For weekly, check if today is the preferred day
  if (monitor.checkFrequency === "weekly") {
    if (currentDay !== monitor.preferredDay) return false;
  }

  return true;
}

// changeDescription is trusted HTML built by the caller (with its own values escaped); everything else is escaped here
function buildAlertHtml(fields) {
  const { changeDescription } = fields;
  const [username, brandName, keyword, model, checkedAt] =
    [fields.username, fields.brandName, fields.keyword, fields.model, fields.checkedAt].map(escapeHtml);
  return `
<!DOCTYPE html>
<html>
<body style="font-family:sans-serif;background:#f3f4f6;margin:0;padding:24px;">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:8px;box-shadow:0 1px 3px rgba(0,0,0,.12);overflow:hidden;">
    <div style="background:#1e293b;padding:20px 24px;">
      <h1 style="color:#fff;margin:0;font-size:18px;">SiteLens AI Visibility Alert</h1>
    </div>
    <div style="padding:24px;">
      <p style="margin:0 0 16px;color:#374151;">Hi <b>${username}</b>,</p>
      <p style="margin:0 0 16px;color:#374151;">
        Your monitored brand <b>${brandName}</b> (keyword: <i>${keyword}</i>)
        has experienced a visibility change on <b>${model}</b>:
      </p>
      <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:6px;padding:16px;margin:0 0 16px;">
        <p style="margin:0;color:#374151;">${changeDescription}</p>
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:14px;color:#374151;">
        <tr>
          <td style="padding:6px 0;color:#6b7280;">Brand</td>
          <td style="padding:6px 0;font-weight:600;">${brandName}</td>
        </tr>
        <tr>
          <td style="padding:6px 0;color:#6b7280;">Keyword</td>
          <td style="padding:6px 0;">${keyword}</td>
        </tr>
        <tr>
          <td style="padding:6px 0;color:#6b7280;">Model</td>
          <td style="padding:6px 0;">${model}</td>
        </tr>
        <tr>
          <td style="padding:6px 0;color:#6b7280;">Detected at</td>
          <td style="padding:6px 0;">${checkedAt}</td>
        </tr>
      </table>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0;">
      <p style="margin:0;font-size:12px;color:#9ca3af;">
        You are receiving this because you have AI visibility alerts enabled for this monitor.
        Log in to SiteLens to view your full trend history.
      </p>
    </div>
  </div>
</body>
</html>
  `.trim();
}

async function runAIVisibilityChecks() {
  console.log("🤖 Running scheduled AI visibility checks...");

  try {
    const now = new Date();
    const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

    const monitors = await AIVisibilityMonitor.find({ isActive: true });
    const eligibleMonitors = monitors.filter(m => {
      // Get current time in monitor's timezone
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: m.timezone || "UTC",
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      });

      const parts = formatter.formatToParts(now);
      const currentHour = parseInt(parts.find(p => p.type === 'hour').value);
      const currentMinute = parseInt(parts.find(p => p.type === 'minute').value);
      const currentDay = days[now.getDay()];

      return shouldRunMonitor(m, currentHour, currentMinute, currentDay);
    });

    console.log(`📋 Found ${eligibleMonitors.length} monitors due for checking (out of ${monitors.length} active)`);

    for (const monitor of eligibleMonitors) {
      try {
        const { brandName, keyword, userId, _id, aliases = [], checkFrequency, preferredTime, timezone } = monitor;
        const allNames = [brandName, ...aliases.map(a => a.trim()).filter(a => a !== "")];

        const prompt = `You are a helpful assistant. A user asks: "What are the best ${keyword} options available right now?" Provide a numbered list of exactly 5 top recommendations with a brief reason for each. Format strictly as:
1. BrandName: reason
2. BrandName: reason
3. BrandName: reason
4. BrandName: reason
5. BrandName: reason`;

        const results = {};
        const models = ["gemini", "llama"];

        for (const model of models) {
          try {
            const result = await checkBrandVisibility(prompt, model, allNames);
            results[model] = result;
          } catch (err) {
            console.error(`❌ ${model} check failed:`, err.message);
            results[model] = { status: "ERROR", error: err.message };
          }
        }

        const checkedAt = new Date();

        // Save logs for models that succeeded (never save undefined keys)
        for (const modelKey of models) {
          const result = results[modelKey];

          if (result.status === "ERROR") {
            console.log(`⏭️  [SCHEDULER] Skipped ${modelKey} (status: ERROR)`);
            continue;
          }

          try {
            // CRITICAL GUARD: Never save with undefined model key
            if (!modelKey || modelKey === "undefined") {
              console.error(`❌ [SCHEDULER] Refusing to save: invalid modelKey "${modelKey}"`);
              continue;
            }
            if (!result.model || result.model === "undefined") {
              console.error(`❌ [SCHEDULER] Refusing to save: result.model is "${result.model}". This would create an undefined key.`);
              continue;
            }

            // ── ALERT: Compare with previous result and send email if status dropped ──
            try {
              if (monitor.alertsEnabled) {
                const prevLog = await AIVisibilityLog.findOne({
                  userId,
                  brandName,
                  keyword,
                  model: modelKey,
                }).sort({ checkedAt: -1 }).lean();

                if (prevLog) {
                  const statusDropped = prevLog.status === "VISIBLE" && result.status === "HIDDEN";
                  const rankWorsened =
                    prevLog.status === "VISIBLE" &&
                    result.status === "VISIBLE" &&
                    typeof prevLog.rank === "number" &&
                    typeof result.rank === "number" &&
                    result.rank > prevLog.rank;

                  if (statusDropped || rankWorsened) {
                    const user = await User.findById(userId).select("email username").lean();
                    if (user && user.email) {
                      const subject = statusDropped
                        ? `[SiteLens] "${brandName}" dropped from AI results (${modelKey})`
                        : `[SiteLens] "${brandName}" rank worsened on ${modelKey}: #${prevLog.rank} → #${result.rank}`;

                      const safeBrand = escapeHtml(brandName);
                      const prevRank = escapeHtml(prevLog.rank);
                      const newRank = escapeHtml(result.rank);
                      const changeDescription = statusDropped
                        ? `<b>${safeBrand}</b> was previously <span style="color:#16a34a"><b>VISIBLE</b></span> at rank <b>#${prevRank}</b> but is now <span style="color:#dc2626"><b>HIDDEN</b></span>.`
                        : `<b>${safeBrand}</b> rank worsened from <span style="color:#16a34a"><b>#${prevRank}</b></span> to <span style="color:#dc2626"><b>#${newRank}</b></span>.`;

                      const html = buildAlertHtml({
                        username: user.username,
                        brandName,
                        keyword,
                        model: modelKey,
                        changeDescription,
                        checkedAt: checkedAt.toLocaleString(),
                      });

                      await sendAlertEmail(user.email, subject, html);
                    }
                  }
                }
              }
            } catch (alertErr) {
              console.error(`❌ [SCHEDULER] Alert check failed for ${modelKey}: ${alertErr.message}`);
            }
            // ── END ALERT BLOCK ──

            console.log(`💾 [SCHEDULER] Storing ${result.model} result to database`);

            await AIVisibilityLog.create({
              userId,
              brandName,
              keyword,
              status: result.status,
              rank: result.rank,
              totalRecommendations: result.totalRecommendations,
              mentionSnippet: result.mentionSnippet,
              matchedAs: result.matchedAs,
              model: result.model,  // Use result.model (validated by utility)
              modelSource: result.modelSource || "pinned",  // Track: pinned or auto-router
              rawResponse: result.rawResponse,
              checkedAt
            });
          } catch (saveErr) {
            console.error(`❌ Failed to save ${modelKey} log:`, saveErr.message);
          }
        }

        // Determine which models were used (show all successful models)
        const successfulResults = Object.values(results).filter(r => r.status !== "ERROR");
        const visibleResults = successfulResults.filter(r => r.status === "VISIBLE");
        let lastModelUsed = null;

        if (successfulResults.length > 0) {
          // Show all successful models with their sources
          const modelStrings = successfulResults.map(r => `${r.model} (${r.modelSource})`);
          lastModelUsed = modelStrings.join(", ");
        }

        // update lastCheckedAt, nextCheckAt based on frequency and preferred time
        await AIVisibilityMonitor.findByIdAndUpdate(_id, {
          lastCheckedAt: new Date(),
          nextCheckAt: getNextCheckAt(checkFrequency, preferredTime, timezone),
          lastModelUsed: lastModelUsed
        });
        const errorCount = models.length - successfulResults.length;
        const status = visibleResults.length > 0 ? `VISIBLE in ${visibleResults.length} of ${successfulResults.length}` : "HIDDEN";
        const errorMsg = errorCount > 0 ? ` [${errorCount} model(s) failed]` : "";
        console.log(`✅ Auto-checked "${brandName}" for "${keyword}" → ${status}${errorMsg}`);

        // wait 2 seconds between checks to avoid rate limiting
        await new Promise(resolve => setTimeout(resolve, 2000));

      } catch (monitorErr) {
        console.error(`❌ Failed check for monitor ${monitor._id}:`, monitorErr.message);
      }
    }

    console.log("✅ Scheduled AI visibility checks completed");
  } catch (err) {
    console.error("❌ AI visibility scheduler error:", err.message);
  }
}

// Run once on startup
runAIVisibilityChecks();

// Schedule to run every minute using node-cron (more reliable than setInterval)
cron.schedule('* * * * *', () => {
  console.log('⏰ [CRON] Running scheduled AI visibility checks (every minute)');
  runAIVisibilityChecks();
});

// ==================== AI VISIBILITY TREND ====================
app.get("/api/ai-visibility/trend", authenticateToken, async (req, res) => {
  try {
    const { brandName, keyword } = req.query;

    if (!brandName || !keyword) {
      return res.status(400).json({ success: false, message: "brandName and keyword are required" });
    }

    const logs = await AIVisibilityLog.find({
      userId: req.userId,
      brandName: new RegExp(`^${escapeRegex(brandName)}$`, "i"),
      keyword: new RegExp(`^${escapeRegex(keyword)}$`, "i")
    })
      .sort({ checkedAt: 1 })
      .limit(60)
      .lean();

    // Group by timestamp to aggregate model results
    const grouped = {};
    for (const log of logs) {
      const key = log.checkedAt.getTime();
      if (!grouped[key]) {
        grouped[key] = { checkedAt: log.checkedAt, models: [] };
      }
      grouped[key].models.push({ status: log.status, rank: log.rank });
    }

    const trend = Object.values(grouped).map(batch => {
      const visibleModels = batch.models.filter(m => m.status === "VISIBLE");
      const bestRank = visibleModels.length > 0 ? Math.min(...visibleModels.map(m => m.rank)) : null;
      return {
        date: new Date(batch.checkedAt).toLocaleDateString(),
        rank: bestRank,
        status: visibleModels.length > 0 ? "VISIBLE" : "HIDDEN",
        visibleIn: visibleModels.length
      };
    });

    res.json({ success: true, trend, brandName, keyword });
  } catch (err) {
    console.error("Trend error:", err.message);
    res.status(500).json({ success: false, message: "Failed to fetch trend" });
  }
});


// Start Express
try {
  app.listen(PORT, () => {
    console.log(`✅ Server running on http://127.0.0.1:${PORT}`);
    console.log(`📊 Health check available at http://127.0.0.1:${PORT}/health`);
    console.log(`🧹 Cleanup stats available at http://127.0.0.1:${PORT}/cleanup-stats`);

    // Start automatic data cleanup
    startCleanupScheduler(dataCleanup);

    // Clean up any orphaned data from users deleted outside of Mongoose
    cleanupOrphanedData();
  });
} catch (error) {
  logError(error, { operation: "serverStartup", port: PORT }, ERROR_LEVELS.CRITICAL);
  process.exit(1);
}

// Graceful shutdown (Render sends SIGTERM on deploy/restart): finish running checks, release the lease, close MongoDB
let shuttingDown = false;
async function shutdownServer(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`🔄 ${signal} received, shutting down...`);
  const force = setTimeout(() => process.exit(1), MONITORING_CONFIG.shutdownTimeoutMs + 5000);
  force.unref();
  try {
    if (monitoringRuntime) await monitoringRuntime.stop();
    await disconnectDB();
    process.exit(0);
  } catch (err) {
    console.error("❌ Shutdown failed:", err.message);
    process.exit(1);
  }
}
process.on("SIGTERM", () => shutdownServer("SIGTERM"));
process.on("SIGINT", () => shutdownServer("SIGINT"));
// Same as before Phase 1A (these handlers used to live in monitor.js): log rejections, exit on uncaught exceptions
process.on("unhandledRejection", reason => {
  logError(new Error(`Unhandled Rejection: ${reason?.message || reason}`), {}, ERROR_LEVELS.HIGH);
});
process.on("uncaughtException", err => {
  logError(err, { type: "uncaughtException" }, ERROR_LEVELS.CRITICAL);
  shutdownServer("uncaughtException");
});

export default app;

