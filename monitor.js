// monitor.js
import axios from "axios";
import nodemailer from "nodemailer";
import sslChecker from "ssl-checker";
import PDFDocument from "pdfkit";
import fs from "fs";
import path from "path";
import dns from "dns";

import { connectDB } from "./db.js";
import Log from "./models/Log.js";
import Site from "./models/Site.js";
import User from "./models/User.js";
import { normalizeUrl, classifyCheckResult, alertStateFromLog, getAlertTransition } from "./utils/monitorLogic.js";
import { escapeHtml } from "./utils/security.js";
import { createMonitoringService } from "./services/monitoringService.js";

import {
  WEBSITES,
  MONITORING_CONFIG,
  EMAIL_CONFIG,
  PERFORMANCE_THRESHOLDS,
  validateEnvironment,
} from "./config.js";

import { logError, retryOperation, CircuitBreaker, ERROR_LEVELS } from "./utils/errorHandler.js";

//
// NOTE: this file can be run standalone (node monitor.js) OR imported by server.js to call addNewWebsite()
//

// --- Setup & initialization ---
await connectDB(); // ensure DB is connected early
validateEnvironment();

// Circuit breakers
const emailCircuitBreaker = new CircuitBreaker(3, 300000);
const sslCircuitBreaker = new CircuitBreaker(5, 600000);

let isShuttingDown = false;
const shutdownHandlers = [];

// In-memory stats map
const dailyStats = {};

// Last known up/down state per `${userId}_${site}`, used to alert only on transitions
const lastAlertState = new Map();

const monitoringService = createMonitoringService({ Log, Site, slowThreshold: MONITORING_CONFIG.slowThreshold });

// Initialize stats from DB at startup
async function initializeStats() {
  try {
    const sites = await Site.find();
    sites.forEach((s) => {
      const url = s.website;
      if (!dailyStats[url]) {
        dailyStats[url] = createEmptyStat();
      }
    });
    console.log(`📌 Initialized stats for ${Object.keys(dailyStats).length} sites`);
  } catch (err) {
    logError(err, { operation: "initializeStats" }, ERROR_LEVELS.MEDIUM);
    console.error("❌ Failed initializeStats:", err.message);
  }
}

// helper to create empty stat object
function createEmptyStat() {
  return {
    totalChecks: 0,
    successes: 0,
    failures: 0,
    downtimeEvents: 0,
    totalDowntime: 0,
    responseTimes: [],
    slowRequests: 0,
    serverErrors: 0,
    sslExpiryDays: null,
    latencyHistory: [],
    statusCodes: {},
    downtimeTimestamps: [],
    lastRating: null,
  };
}

// Graceful shutdown
process.on("SIGINT", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);
process.on("uncaughtException", (err) => {
  logError(err, { type: "uncaughtException" }, ERROR_LEVELS.CRITICAL);
  gracefulShutdown();
});
process.on("unhandledRejection", (reason) => {
  logError(new Error(`Unhandled Rejection: ${reason}`), {}, ERROR_LEVELS.HIGH);
});

async function gracefulShutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log("🔄 Monitor graceful shutdown initiated...");
  try {
    for (const h of shutdownHandlers) await h();
    console.log("✅ Monitor graceful shutdown completed");
    process.exit(0);
  } catch (err) {
    logError(err, { operation: "gracefulShutdown" }, ERROR_LEVELS.HIGH);
    process.exit(1);
  }
}

// ---------------- PDF generation (unchanged logic) ----------------
function generatePDFReport(body, subject) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 30, size: "A4" });
      const fileName = `report_${Date.now()}.pdf`;
      const filePath = path.join("reports", fileName);
      if (!fs.existsSync("reports")) fs.mkdirSync("reports", { recursive: true });

      const stream = fs.createWriteStream(filePath);
      stream.on("finish", () => resolve(filePath));
      stream.on("error", (err) => reject(err));
      doc.pipe(stream);

      // header
      doc.font("Helvetica-Bold").fontSize(18).fillColor("#111827").text("Daily Website Performance Report", { align: "center" });
      doc.moveDown(0.3);
      doc.font("Helvetica").fontSize(10).fillColor("#4b5563").text(`Date: ${new Date().toLocaleString()}`, { align: "center" });
      doc.moveDown(1);

      body = String(body || "").replace(/[^\x20-\x7E\n.:]/g, "");
      const blocks = body.split("\n\n").filter(b => b.trim() !== "");
      blocks.forEach((block) => {
        const lines = block.split("\n").map(l => l.trim()).filter(l => l !== "");
        if (lines.length === 0) return;
        const stats = {};
        lines.forEach(line => {
          const cleanLine = line.replace(/^\+/, "");
          const [key, val] = cleanLine.split(":").map(s => s && s.trim());
          if (key && val) stats[key] = val;
        });
        const drawRow = (metric, value, status) => {
          const y = doc.y;
          doc.font("Helvetica").fontSize(10).fillColor("#111827").text(metric, 50, y);
          doc.text(value || "-", 250, y);
          doc.text(status || "-", 400, y);
          doc.moveDown(0.2);
        };
        Object.entries(stats).forEach(([metric, value]) => {
          let status = "-";
          if (metric.toLowerCase().includes("uptime")) status = parseFloat(String(value)) >= 99.9 ? "Check" : "Check";
          if (metric.toLowerCase().includes("response")) status = parseFloat(String(value)) < 800 ? "Fast" : "Slow";
          if (metric.toLowerCase().includes("ssl")) status = parseFloat(String(value)) > 30 ? "Valid" : "Expiring Soon";
          if (metric.toLowerCase().includes("last rating")) status = String(value).toLowerCase() === "excellent" ? "Excellent" : "Check";
          drawRow(metric, value, status);
        });
        doc.moveDown(0.3);
        doc.moveTo(50, doc.y).lineTo(550, doc.y).stroke("#d1d5db");
        doc.moveDown(0.3);
      });

      // footer
      doc.font("Helvetica-Oblique").fontSize(9).fillColor("#6b7280").text("Report generated by SiteLens", { align: "center" });
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

// ---------------- Email sending ----------------
const sendEmail = async (subject, body, attachments = [], to = EMAIL_CONFIG.reportEmail) => {
  try {
    if (isShuttingDown) return console.log("⚠️ Skipping email send - shutting down");

    await emailCircuitBreaker.execute(async () => {
      const pdfPath = await retryOperation(() => generatePDFReport(body, subject), 2, 1000);
      const finalAttachments = [...attachments, { filename: "SiteLens_Report.pdf", path: pdfPath }];

      const transporter = nodemailer.createTransport({
        service: EMAIL_CONFIG.service,
        auth: { user: EMAIL_CONFIG.user, pass: EMAIL_CONFIG.pass },
      });

      try {
        await transporter.verify();
        console.log("📧 SMTP transporter verified for", EMAIL_CONFIG.service);
      } catch (verifyErr) {
        throw new Error(`SMTP verify failed: ${verifyErr.message}`);
      }

      console.log("📧 Sending email...");
      const info = await transporter.sendMail({
        from: `SiteLens Monitor <${EMAIL_CONFIG.user}>`,
        to,
        subject,
        html: `<p>${escapeHtml(body).replace(/\n/g, "<br>")}</p>`,
        attachments: finalAttachments,
      });
      console.log("✅ Email sent:", info && (info.messageId || info.response || info.accepted) ? (info.messageId || info.response || info.accepted) : JSON.stringify(info));
    });
  } catch (error) {
    logError(error, { subject, bodyLength: String(body || "").length, circuitBreakerState: emailCircuitBreaker.state }, ERROR_LEVELS.MEDIUM);
    console.error("❌ Email failed:", error && error.message ? error.message : error);
  }
};

// ---------------- Downtime / recovery alert to the site owner ----------------
async function notifySiteOwner(userId, site, transition, { ts, error, respTime }) {
  const owner = await User.findById(userId).select("email").lean();
  if (!owner?.email) {
    console.warn(`⚠️ No owner email for ${site} (user ${userId}); alert not sent`);
    return;
  }
  if (transition === "down") {
    await sendEmail(
      `🚨 Website Down Alert: ${site}`,
      `ALERT: ${site} is DOWN.\nTime: ${ts}\nError: ${error || "Unknown error"}\nResponse time: ${respTime}ms`,
      [],
      owner.email
    );
  } else if (transition === "recovered") {
    await sendEmail(
      `✅ Website Recovered: ${site}`,
      `${site} is back UP.\nTime: ${ts}\nResponse time: ${respTime}ms`,
      [],
      owner.email
    );
  }
}

// ---------------- SSL check ----------------
async function checkSSL(site) {
  try {
    if (isShuttingDown) return null;
    return await sslCircuitBreaker.execute(async () => {
      return await retryOperation(async () => {
        const days = await sslChecker(new URL(site).hostname, { method: "GET" });
        return days.daysRemaining ?? null;
      }, 2, 2000);
    });
  } catch (error) {
    logError(error, { site, operation: "checkSSL" }, ERROR_LEVELS.LOW);
    return null;
  }
}

// ---------------- Response rating ----------------
function evaluateResponse({ responseTime = 0, statusCode = 0 }) {
  const { excellent, acceptable, concerning } = PERFORMANCE_THRESHOLDS;
  if (statusCode >= 500) return "critical";
  if (statusCode >= 400) return "concerning";
  if (responseTime > concerning.maxResponseTime) return "concerning"; // slow but up
  if (responseTime > acceptable.maxResponseTime) return "acceptable";
  if (responseTime > excellent.maxResponseTime) return "acceptable";
  return "excellent";
}

// ---------------- Latency chart generation (unchanged) ----------------
import { ChartJSNodeCanvas } from "chartjs-node-canvas";
import { hostname } from "os";
async function generateLatencyChart() {
  try {
    const chartJSNodeCanvas = new ChartJSNodeCanvas({ width: 800, height: 400 });
    const labels = Object.keys(dailyStats);
    const data = labels.map((site) =>
      dailyStats[site].responseTimes.length
        ? Math.round(dailyStats[site].responseTimes.reduce((a, b) => a + b, 0) / dailyStats[site].responseTimes.length)
        : 0
    );

    const buffer = await chartJSNodeCanvas.renderToBuffer({
      type: "bar",
      data: { labels, datasets: [{ label: "Avg Response Time (ms)", data }] },
      options: {
        scales: {
          y: { beginAtZero: true, title: { display: true, text: "Response Time (ms)" } },
          x: { title: { display: true, text: "Websites" } },
        },
      },
    });

    const filePath = "./daily_report_chart.png";
    fs.writeFileSync(filePath, buffer);
    return filePath;
  } catch (err) {
    console.error("❌ Failed to generate chart:", err.message);
    return null;
  }
}

// ------------------ Website monitoring ------------------
async function monitorWebsite(site, userId) {
  if (isShuttingDown) return;
  if (!site || typeof site !== "string") {
    console.error("❌ Invalid site passed to monitorWebsite:", site);
    return;
  }
  if (!userId) {
    console.error("❌ userId required for monitorWebsite");
    return;
  }

  // defensive: stats object exists (user-specific key)
  const statsKey = `${userId}_${site}`;
  if (!dailyStats[statsKey]) dailyStats[statsKey] = createEmptyStat();

  const stat = dailyStats[statsKey];
  const start = Date.now();
  let logData = {};

  // Shared headers for all requests
  const REQUEST_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.5',
    'Accept-Encoding': 'gzip, deflate',
    'Connection': 'keep-alive',
  };

  // Hard cap timeout at 10 seconds regardless of config
  const TIMEOUT = Math.min(MONITORING_CONFIG.requestTimeout || 10000, 10000);
  // Resolve for every HTTP status; only network errors and timeouts throw
  const requestOptions = { timeout: TIMEOUT, headers: REQUEST_HEADERS, validateStatus: () => true };

  let statusCode = null;
  let respTime;
  let requestError = null;

  try {
    let response = null;
    let requestStart = Date.now();

    // Step 1: Try HEAD request first (lightweight, no body)
    try {
      response = await axios.head(site, requestOptions);
      if (response.status >= 400) response = null; // many servers reject HEAD; confirm with GET
      else console.log(`✅ HEAD succeeded for ${site} → ${response.status}`);
    } catch (headErr) {
      response = null;
    }

    // Step 2: HEAD failed — fall back to GET, timed on its own so the failed HEAD is not counted
    if (!response) {
      console.log(`⚠️ HEAD failed for ${site}, trying GET...`);
      requestStart = Date.now();
      try {
        response = await axios.get(site, requestOptions);
      } catch (getErr) {
        getErr.elapsed = Date.now() - requestStart;
        throw getErr;
      }
      console.log(`✅ GET responded for ${site} → ${response.status}`);
    }

    statusCode = response.status;
    respTime = Date.now() - requestStart;
  } catch (err) {
    requestError = err;
    respTime = err.elapsed ?? (Date.now() - start);
  }

  const result = classifyCheckResult({ statusCode, error: requestError });
  const ts = new Date().toISOString();
  const rating = result.errorType === "blocked" ? "acceptable"
    : result.errorType === "timeout" ? "concerning"
    : statusCode !== null ? evaluateResponse({ responseTime: respTime, statusCode })
    : "critical";

  // Update in-memory stats
  stat.totalChecks++;
  if (result.available) stat.successes++;
  else stat.failures++;
  if (statusCode !== null) {
    stat.responseTimes.push(respTime);
    stat.latencyHistory.push({ time: ts, latency: respTime });
    if (respTime > MONITORING_CONFIG.slowThreshold) stat.slowRequests++;
    if (statusCode >= 500) stat.serverErrors++;
    const codeClass = Math.floor(statusCode / 100) + "xx";
    stat.statusCodes[codeClass] = (stat.statusCodes[codeClass] || 0) + 1;
    if (!stat.sslExpiryDays) stat.sslExpiryDays = await checkSSL(site);
  }
  if (result.messagetype === "down" || result.errorType === "timeout") {
    stat.downtimeEvents++;
    stat.downtimeTimestamps.push(ts);
  }
  stat.lastRating = rating;

  logData = {
    website: site,
    userId,
    messagetype: result.messagetype,
    success: result.success,
    statusCode,
    responseTime: respTime,
    rating,
    timestamp: ts,
  };
  if (result.errorType) logData.errorType = result.errorType;
  if (statusCode !== null) logData.sslExpiryDays = stat.sslExpiryDays;
  if (requestError) logData.error = requestError?.message || String(requestError);
  else if (statusCode >= 400) logData.error = `HTTP ${statusCode}`;

  if (result.errorType === null) {
    console.log(`🚦 ${site} → ${rating.toUpperCase()} (${respTime}ms, code ${statusCode})`);
  } else {
    const label = { blocked: "BLOCKED (site is up, rejecting monitor)", client_error: "CLIENT ERROR", timeout: "TIMEOUT", server_error: "SERVER ERROR", down: "DOWN" }[result.errorType];
    console.error(`[${label}] ${site}: ${logData.error || statusCode}`);
    if (result.errorType !== "blocked") {
      logError(requestError || new Error(logData.error), { site, responseTime: respTime, rating, label, errorType: result.errorType },
        result.messagetype === "down" ? ERROR_LEVELS.HIGH : ERROR_LEVELS.MEDIUM);
    }
  }

  // Alert the site owner only when the site changes between up and down (not on every failed check)
  try {
    if (!lastAlertState.has(statsKey)) {
      const previousLog = await Log.findOne({ website: site, userId }).sort({ timestamp: -1 }).lean();
      lastAlertState.set(statsKey, alertStateFromLog(previousLog));
    }
    const transition = getAlertTransition(lastAlertState.get(statsKey), result.alertState);
    if (result.alertState) lastAlertState.set(statsKey, result.alertState);
    if (transition) await notifySiteOwner(userId, site, transition, { ts, error: logData.error, respTime });
  } catch (alertErr) {
    logError(alertErr, { site, operation: "downtimeAlert" }, ERROR_LEVELS.MEDIUM);
  }

  // Measure DNS resolution time
  let dnsResolutionTime = null;
  try {
    const dnsStart = performance.now();
    const siteUrl = new URL(site);
    await dns.promises.resolve(siteUrl.hostname);
    dnsResolutionTime = performance.now() - dnsStart;
    console.log(`📍 DNS Time for ${site}: ${dnsResolutionTime.toFixed(2)}ms`);
    logData.dnsResolutionTime = dnsResolutionTime;
    console.log(`✅ Added DNS to logData:`, logData.dnsResolutionTime);
  } catch (dnsErr) {
    logError(dnsErr, { site, operation: "DNS resolution" }, ERROR_LEVELS.LOW);
  }

  // ------------------ Save log to MongoDB ------------------
  try {
    // ensure website exists for validation
    if (!logData.website) {
      logError(new Error("Missing website in logData"), { site, logData }, ERROR_LEVELS.MEDIUM);
    } else {
      console.log(`💾 Saving log with dnsResolutionTime:`, logData.dnsResolutionTime);
      const logEntry = new Log(logData);
      await logEntry.save();
      console.log(`✅ Log saved to MongoDB with DNS:`, logEntry.dnsResolutionTime);
    }
  } catch (e) {
    logError(e, { site, operation: "MongoDB log save" }, ERROR_LEVELS.MEDIUM);
    console.error("❌ Failed saving log to MongoDB:", e.message);
  }
}

// ------------------ Monitor all websites (dynamic DB-driven) ------------------
async function monitorAllWebsites() {
  if (isShuttingDown) return;

  const sites = await Site.find();
  for (const s of sites) {
    const site = s.website;
    const userId = s.userId;
    if (!site || typeof site !== "string") {
      console.warn("⚠️ Skipping invalid site record:", site);
      continue;
    }
    if (!userId) {
      console.warn("⚠️ Skipping site without userId:", site);
      continue;
    }
    // run but do not await for all concurrently (we await per-site to avoid huge simultaneous load)
    await monitorWebsite(site, userId);
  }
}

// URL normalizer lives in utils/monitorLogic.js

export async function addNewWebsite(rawUrl, userId) {
  try {
    if (!rawUrl || typeof rawUrl !== "string") {
      return { success: false, message: "Invalid URL" };
    }
    if (!userId) {
      return { success: false, message: "User ID required" };
    }

    // normalize URL before anything else
    const url = normalizeUrl(rawUrl);
    if (!url) return { success: false, message: "Invalid URL format" };

    console.log(`🔗 Normalized URL: "${rawUrl.trim()}" → "${url}"`);

    // insert if not exists for this user
    const exists = await Site.findOne({ website: url, userId });
    if (!exists) {
      await Site.create({ website: url, userId });
      console.log("✅ Added site to DB:", url, "for user:", userId);
    } else {
      console.log("ℹ️ Site already in DB for user:", url);
    }

    // init in-memory stats (user-specific key)
    const statsKey = `${userId}_${url}`;
    if (!dailyStats[statsKey]) dailyStats[statsKey] = createEmptyStat();

    // monitor immediately (fire and forget)
    monitorWebsite(url, userId).catch(err => {
      logError(err, { site: url, userId, operation: "immediateMonitor" }, ERROR_LEVELS.MEDIUM);
    });

    return { success: true, message: "Monitoring started", url };
  } catch (err) {
    logError(err, { operation: "addNewWebsite" }, ERROR_LEVELS.MEDIUM);
    return { success: false, message: err.message || "Failed to add site" };
  }
}

// ------------------ removeWebsite API for server.js ------------------
// Deletes only the requesting user's site record and logs (see services/monitoringService.js)
export async function removeWebsite(rawUrl, userId) {
  try {
    const result = await monitoringService.removeSite(rawUrl, userId);
    if (!result.success) return result;

    // drop in-memory stats and alert state variants (user-specific)
    const statsKeyPrefix = `${userId}_`;
    result.candidates.forEach((c) => {
      delete dailyStats[`${statsKeyPrefix}${c}`];
      lastAlertState.delete(`${statsKeyPrefix}${c}`);
      delete dailyStats[c]; // fallback for old format
    });

    return result;
  } catch (err) {
    logError(err, { operation: "removeWebsite" }, ERROR_LEVELS.MEDIUM);
    return { success: false, message: err.message || "Failed to remove site" };
  }
}

// ------------------ Daily report ------------------
async function sendDailyReport() {
  const nowStr = new Date().toLocaleString();
  let summary = `📅 Daily Website Performance Report\nTime: ${nowStr}\n\n`;

  for (const [site, stat] of Object.entries(dailyStats)) {
    const uptimePercent = stat.totalChecks > 0 ? ((stat.successes / stat.totalChecks) * 100).toFixed(2) : "N/A";
    const avgResponse = stat.responseTimes.length ? (stat.responseTimes.reduce((a, b) => a + b, 0) / stat.responseTimes.length).toFixed(2) : "N/A";
    summary += `🌐 ${site}\n + Uptime: ${uptimePercent}%\n + Avg Response: ${avgResponse} ms\n + Last Rating: ${stat.lastRating || "N/A"}\n + SSL Expiry: ${stat.sslExpiryDays || "N/A"} days\n\n`;
  }

  const chartPath = await generateLatencyChart();
  await sendEmail("📊 Daily Website Monitoring Report", summary, chartPath ? [{ filename: "daily_report_chart.png", path: chartPath }] : []);
}

// ------------------ Startup scheduler ------------------
(async function startup() {
  try {
    await initializeStats();
    // initial run
    await monitorAllWebsites();
    // schedule
    setInterval(monitorAllWebsites, MONITORING_CONFIG.interval);

    // daily report scheduler (checks every minute)
    setInterval(() => {
      try {
        const now = new Date();
        if (now.getHours() === MONITORING_CONFIG.reportHour && now.getMinutes() === MONITORING_CONFIG.reportMinute) {
          sendDailyReport();
        }
      } catch (error) {
        logError(error, { operation: "dailyReportScheduler" }, ERROR_LEVELS.MEDIUM);
      }
    }, 60000);

    shutdownHandlers.push(async () => {
      // on shutdown save a final backup of in-memory stats
      try {
        const backupPath = `./backup_stats_${Date.now()}.json`;
        fs.writeFileSync(backupPath, JSON.stringify(dailyStats, null, 2));
        console.log("💾 Stats backed up to", backupPath);
      } catch (e) {
        logError(e, { operation: "saveBackupOnShutdown" }, ERROR_LEVELS.MEDIUM);
      }
    });

    console.log("✅ SiteLens monitoring started with MongoDB logging");
  } catch (err) {
    logError(err, { operation: "monitorStartup" }, ERROR_LEVELS.CRITICAL);
    console.error("❌ Monitor startup failed:", err.message);
    process.exit(1);
  }
})();

export default { monitorAllWebsites, addNewWebsite, removeWebsite, dailyStats };
