import PDFDocument from "pdfkit";
import { formatDuration } from "../utils/metrics.js";

// Website monitoring routes. Every route requires a valid JWT and reads/writes only req.userId's data.
export function registerMonitoringRoutes(app, { service, authenticateToken, addSite, removeSite, logError, ERROR_LEVELS }) {
  const log = (err, context) => logError?.(err, context, ERROR_LEVELS?.MEDIUM);

  // Backwards-compatible collect endpoint. The log is always stored for the authenticated user.
  app.post("/collect", authenticateToken, async (req, res) => {
    try {
      const payload = { ...req.body };
      if (!payload.website || typeof payload.website !== "string") {
        return res.status(400).json({ error: "website is required" });
      }
      await service.collectLog(payload, req.userId);
      res.json({ message: "Log collected" });
    } catch (err) {
      log(err, { operation: "collectLog" });
      res.status(500).json({ error: "Failed to save log" });
    }
  });

  // Stats endpoint: aggregate logs per site and return computed metrics
  app.get("/stats", authenticateToken, async (req, res) => {
    try {
      res.json(await service.getStats(req.userId, req.query.limit));
    } catch (err) {
      log(err, { operation: "getStats" });
      res.status(500).json({ error: "Failed to read stats" });
    }
  });

  // Add site endpoint - used by dashboard to start monitoring immediately
  app.post("/api/add-site", authenticateToken, async (req, res) => {
    try {
      const { url } = req.body;
      if (!url) return res.status(400).json({ success: false, message: "URL is required" });

      const result = await addSite(url, req.userId);
      if (!result.success) return res.status(400).json(result);

      res.json(result);
    } catch (err) {
      log(err, { operation: "addSite" });
      res.status(500).json({ success: false, message: "Failed to add site" });
    }
  });

  // Remove site endpoint - stops future monitoring for that URL (this user's copy only)
  app.post("/api/remove-site", authenticateToken, async (req, res) => {
    try {
      const { url } = req.body;
      if (!url) return res.status(400).json({ success: false, message: "URL is required" });

      const { candidates, notFound, ...result } = await removeSite(url, req.userId);
      const status = result.success ? 200 : notFound ? 404 : 400;
      res.status(status).json(result);
    } catch (err) {
      log(err, { operation: "removeSite" });
      res.status(500).json({ success: false, message: "Failed to remove site" });
    }
  });

  // ==================== INCIDENT TIMELINE ====================
  app.get("/api/incidents/:site", authenticateToken, async (req, res) => {
    try {
      const site = decodeURIComponent(req.params.site);
      const result = await service.getIncidents(req.userId, site, req.query.range);
      res.json({ success: true, site, ...result });
    } catch (err) {
      console.error("Incidents error:", err.message);
      res.status(500).json({ success: false, message: "Failed to fetch incidents" });
    }
  });

  // ==================== SITE REPORT (AGGREGATED STATS) ====================
  app.get("/api/report/:site", authenticateToken, async (req, res) => {
    try {
      const site = decodeURIComponent(req.params.site);
      res.json(await service.getReport(req.userId, site, req.query.range));
    } catch (err) {
      console.error("Report error:", err.message);
      res.status(500).json({ success: false, message: "Failed to generate report" });
    }
  });

  // ==================== SITE REPORT PDF DOWNLOAD ====================
  app.get("/api/report/:site/download", authenticateToken, async (req, res) => {
    try {
      const site = decodeURIComponent(req.params.site);
      const now = new Date();
      const report = await service.getReport(req.userId, site, req.query.range, now);
      const { range: rangeLabel, timeframeLabel, uptime, avgResponseTime, minResponseTime, maxResponseTime,
        totalIncidents, slowRequests, serverErrors, summary, coverageLabel, hasData, upMs, totalDowntimeMs, unknownMs,
        monitoringGapLabel } = report;
      const ms = v => (typeof v === "number" ? `${v}ms` : "—"); // no successful checks -> no response time
      const dur = v => (hasData ? formatDuration(v) ?? "—" : "—");

      // Set response headers for PDF download (filename restricted to safe characters)
      const safeName = site.replace(/^https?:\/\//i, "").replace(/[^a-z0-9.-]+/gi, "_").slice(0, 100) || "site";
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}-report-${rangeLabel}.pdf"`);

      // Create PDF document
      const doc = new PDFDocument({ margin: 50 });
      doc.pipe(res);

      // Header
      doc.fontSize(24).font('Helvetica-Bold').text('Site Report', { align: 'center' });
      doc.fontSize(14).font('Helvetica').text(site, { align: 'center' });
      doc.moveDown(0.5);

      // Metadata
      doc.fontSize(10).fillColor('#666');
      doc.text(`Timeframe: ${timeframeLabel.toUpperCase()} | Generated: ${now.toLocaleString()}`);
      if (coverageLabel) doc.text(coverageLabel);
      if (monitoringGapLabel) doc.text(monitoringGapLabel);
      doc.moveDown(1);

      // Summary
      doc.fontSize(12).fillColor('#000').font('Helvetica-Bold').text('Summary');
      doc.fontSize(11).font('Helvetica').text(summary);
      doc.moveDown(1);

      // Stats table
      doc.fontSize(12).font('Helvetica-Bold').text('Performance Metrics');
      doc.moveDown(0.3);

      const stats = [
        ['Metric', 'Value'],
        ['Uptime (observed time)', typeof uptime === "number" ? `${uptime.toFixed(2)}%` : hasData ? "Unknown" : "No data"],
        ['Up', dur(upMs)],
        ['Down (observed)', dur(totalDowntimeMs)],
        ['Unknown (no checks)', dur(unknownMs)],
        ['Avg Response Time', ms(avgResponseTime)],
        ['Min Response Time', ms(minResponseTime)],
        ['Max Response Time', ms(maxResponseTime)],
        ['Total Incidents', `${totalIncidents}`],
        ['Slow Requests (>2s)', `${slowRequests}`],
        ['Server Errors (5xx)', `${serverErrors}`]
      ];

      // Simple table rendering
      const colWidth = 250;
      const rowHeight = 20;
      let y = doc.y;

      stats.forEach((row, idx) => {
        const isHeader = idx === 0;
        const bgColor = isHeader ? '#e0e0e0' : (idx % 2 === 0 ? '#f9f9f9' : '#fff');

        // Draw background
        doc.rect(50, y, colWidth, rowHeight).fill(bgColor);
        doc.fillColor('#000');

        // Draw text
        const font = isHeader ? 'Helvetica-Bold' : 'Helvetica';
        doc.font(font).fontSize(10);
        doc.text(row[0], 60, y + 5, { width: 150 });
        doc.text(row[1], 210, y + 5, { width: 80, align: 'right' });

        y += rowHeight;
      });

      doc.moveDown(2);

      // Footer
      doc.fontSize(9).fillColor('#999').text('SiteLens Monitoring Report', { align: 'center' });

      doc.end();

    } catch (err) {
      console.error("Report PDF error:", err.message);
      if (!res.headersSent) res.status(500).json({ success: false, message: "Failed to generate PDF report" });
    }
  });
}
