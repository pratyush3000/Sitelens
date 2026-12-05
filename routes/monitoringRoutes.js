import PDFDocument from "pdfkit";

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

      const { candidates, ...result } = await removeSite(url, req.userId);
      res.json(result);
    } catch (err) {
      log(err, { operation: "removeSite" });
      res.status(500).json({ success: false, message: "Failed to remove site" });
    }
  });

  // ==================== INCIDENT TIMELINE ====================
  app.get("/api/incidents/:site", authenticateToken, async (req, res) => {
    try {
      const site = decodeURIComponent(req.params.site);
      const incidents = await service.getIncidents(req.userId, site);
      res.json({ success: true, incidents, site });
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
        totalIncidents, totalDowntime, slowRequests, serverErrors, summary } = report;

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
        ['Uptime', `${uptime.toFixed(2)}%`],
        ['Avg Response Time', `${avgResponseTime}ms`],
        ['Min Response Time', `${minResponseTime}ms`],
        ['Max Response Time', `${maxResponseTime}ms`],
        ['Total Incidents', `${totalIncidents}`],
        ['Total Downtime', `${totalDowntime} min`],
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
