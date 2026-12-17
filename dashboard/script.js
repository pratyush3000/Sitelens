// script.js - dashboard frontend (expects /stats endpoint)
const REFRESH_INTERVAL = 5000; // ms
const REQUEST_TIMEOUT = 15000; // ms; a refresh or startup request without an answer is given up after this time
let autoRefresh = true;
let timer = null;

const $ = id => document.getElementById(id);

// ================= ESCAPING =================
// Escape any server/user value before it goes into innerHTML
function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Encode a value as a JS string literal for an inline onclick="fn(...)" attribute
function jsArg(value) {
  return esc(JSON.stringify(String(value ?? "")));
}

// ================= TOAST NOTIFICATIONS =================
function showToast(message, type = 'info', duration = 4000) {
  const toast = document.createElement('div');
  toast.className = `toast ${esc(type)}`;
  toast.innerHTML = `
    <span>${esc(message)}</span>
    <span class="toast-close" onclick="this.parentElement.remove()">×</span>
  `;
  document.body.appendChild(toast);

  if (duration > 0) {
    setTimeout(() => {
      toast.style.animation = 'slideInRight 0.3s ease-out reverse';
      setTimeout(() => toast.remove(), 300);
    }, duration);
  }

  return toast;
}

// ================= AUTH HELPERS =================
function getToken() {
  return localStorage.getItem("authToken");
}

function authHeaders() {
  const token = getToken();
  if (!token) {
    alert("Not logged in. Please login again.");
    throw new Error("No auth token");
  }
  return {
    Authorization: `Bearer ${token}`
  };
}

// Did the server reject our login? 401 = no token; 403 with this exact message = invalid or expired token
// (authenticateToken in utils/auth.js). Any other 403 is about something else and must not log the user out.
async function isLoginRejected(res) {
  if (res.status === 401) return true;
  if (res.status !== 403) return false;
  const body = await res.clone().json().catch(() => null);
  return body?.message === "Invalid or expired token";
}

// fetch() for requests that carry the saved login. Returns null when there is nothing left to do: the login was
// rejected (the user has been logged out), or the user logged out / in again while the request was running.
async function authFetch(url, options) {
  const token = getToken();
  const res = await fetch(url, options);
  const rejected = await isLoginRejected(res);
  if (getToken() !== token) return null;
  if (rejected) {
    sessionExpired();
    return null;
  }
  return res;
}

// Abort signal that fires after REQUEST_TIMEOUT; call clear() once the whole answer has been read
function requestTimeout() {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  return { signal: controller.signal, clear: () => clearTimeout(id) };
}

// ================= AUTH UI HANDLERS =================
function showLogin() {
  $("loginForm").classList.remove("hidden");
  $("signupForm").classList.add("hidden");
  $("authTabs").querySelector(".auth-tab.active")?.classList.remove("active");
  document.querySelector('#authTabs button:first-child')?.classList.add("active");
  $("loginError").textContent = "";
  $("signupError").textContent = "";
}

function showSignup() {
  $("signupForm").classList.remove("hidden");
  $("loginForm").classList.add("hidden");
  $("authTabs").querySelector(".auth-tab.active")?.classList.remove("active");
  document.querySelector('#authTabs button:last-child')?.classList.add("active");
  $("loginError").textContent = "";
  $("signupError").textContent = "";
}

async function handleLogin() {
  const email = $("loginEmail").value.trim();
  const password = $("loginPassword").value;
  $("loginError").textContent = "";
  if (!email || !password) {
    $("loginError").textContent = "Email and password required.";
    return;
  }
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      $("loginError").textContent = data.message || "Login failed.";
      return;
    }
    localStorage.setItem("authToken", data.token);
    if (data.user) {
      $("userInfo").textContent = data.user.username || data.user.email;
    }
    // Hide modal and show dashboard
    const modal = $("authModal");
    const dash = $("dashboard");
    if (modal) {
      modal.style.display = "none";
      modal.classList.add("hidden");
    }
    if (dash) {
      dash.style.display = "block";
      dash.classList.remove("hidden");
    }
    loadStats();
    startTimer();
  } catch (err) {
    $("loginError").textContent = "Network error. Try again.";
    console.error("Login error:", err);
  }
}

async function handleSignup() {
  const username = $("signupUsername").value.trim();
  const email = $("signupEmail").value.trim();
  const password = $("signupPassword").value;
  $("signupError").textContent = "";
  if (!username || !email || !password) {
    $("signupError").textContent = "Username, email and password required.";
    return;
  }
  if (password.length < 6) {
    $("signupError").textContent = "Password must be at least 6 characters.";
    return;
  }
  try {
    const res = await fetch("/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, email, password })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      const errorMsg = data.message || "Sign up failed.";
      $("signupError").textContent = errorMsg;
      if (errorMsg.includes("currently closed")) {
        $("signupError").style.fontWeight = "600";
        $("signupError").style.color = "#dc2626";
      }
      return;
    }
    localStorage.setItem("authToken", data.token);
    if (data.user) {
      $("userInfo").textContent = data.user.username || data.user.email;
    }
    // Hide modal and show dashboard
    const modal = $("authModal");
    const dash = $("dashboard");
    if (modal) {
      modal.style.display = "none";
      modal.classList.add("hidden");
    }
    if (dash) {
      dash.style.display = "block";
      dash.classList.remove("hidden");
    }
    loadStats();
    startTimer();
  } catch (err) {
    $("signupError").textContent = "Network error. Try again.";
    console.error("Signup error:", err);
  }
}

function handleLogout() {
  localStorage.removeItem("authToken");
  $("authModal").style.display = ""; // logging in through the form hides it with an inline style
  $("authModal").classList.remove("hidden");
  $("dashboard").classList.add("hidden");
  stopTimer();
  $("loginEmail").value = "";
  $("loginPassword").value = "";
  $("loginError").textContent = "";
  $("signupUsername").value = "";
  $("signupEmail").value = "";
  $("signupPassword").value = "";
  $("signupError").textContent = "";
  showLogin();
}

// The server rejected our login token: log out and say why. Other errors are temporary and never log out.
function sessionExpired() {
  handleLogout();
  $("loginError").textContent = "Your session has expired. Please log in again.";
}

// Expose for onclick in HTML
window.showLogin = showLogin;
window.showSignup = showSignup;
window.handleLogin = handleLogin;
window.handleSignup = handleSignup;
window.handleLogout = handleLogout;

// =================================================


// helpers
function formatNumber(n){ if(n===null||n===undefined) return "—"; return Number(n).toString(); }
function statusClass(r){
  if(!r) return "badge warn";
  const s = r.toString().toLowerCase();
  if(s.includes("excellent") || s.includes("good") || s.includes("up")) return "badge good";
  if(s.includes("concerning") || s.includes("acceptable") || s.includes("warn")) return "badge warn";
  return "badge bad";
}

// render functions
function renderOverview(statsObj){
  const sites = Object.keys(statsObj);
  $("totalSites").innerText = sites.length;
  // Averages only over sites that have data (a site with no successful checks has no response time)
  let uptimeSum = 0, uptimeCount = 0, latencySum = 0, latencyCount = 0, slowCount = 0;
  sites.forEach(site=>{
    const s = statsObj[site];
    if (s.uptimePercent !== null && s.uptimePercent !== undefined) { uptimeSum += parseFloat(s.uptimePercent); uptimeCount++; }
    if (typeof s.averageResponseTime === "number") { latencySum += s.averageResponseTime; latencyCount++; }
    slowCount += (s.slowRequests || 0);
  });
  $("overallUptime").innerText = uptimeCount ? (uptimeSum/uptimeCount).toFixed(2) + "%" : "—";
  $("avgLatency").innerText = latencyCount ? Math.round(latencySum/latencyCount) + " ms" : "—";
  $("slowCount").innerText = slowCount;
}

// "123 ms", or "—" when there were no successful checks
function fmtMs(v){ return typeof v === "number" ? `${v} ms` : "—"; }
// Uptime is measured over observed time only; checks that never gave a known state → "Unknown"
function fmtUptime(s){
  if (s.uptimePercent !== null && s.uptimePercent !== undefined) return `${s.uptimePercent}%`;
  return s.hasData ? "Unknown" : "No data";
}
// "45 s", "3 min", "2 h 5 min", "3 days 4 h" (same format as the server)
function fmtDur(ms){
  if (typeof ms !== "number" || ms < 0) return "—";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} days ${h % 24} h` : `${d} days`;
}
// Up / down / unknown (no checks) time of the monitored period
function fmtBreakdown(s){
  if (!s.hasData) return "—";
  return `${fmtDur(s.upMs)} / ${fmtDur(s.downMs)} / ${fmtDur(s.unknownMs)}`;
}

function makeCard(site, s){
  const card = document.createElement("div");

  // Determine status based on uptime (0% is down, not "unknown"; no data is neutral)
  let status = "status-up";
  const uptime = s.uptimePercent !== null && s.uptimePercent !== undefined ? parseFloat(s.uptimePercent) : null;
  if (uptime !== null && uptime < 95) status = "status-warn";
  if (uptime !== null && uptime < 90) status = "status-down";

  card.className = `card ${status}`;
  card.dataset.site = site;

  const header = document.createElement("div");
  header.className = "row";
  header.innerHTML = `<h3>${esc(site)}</h3><div class="${esc(statusClass(s.lastRating))}">${esc(s.lastRating || "N/A")}</div>`;
  card.appendChild(header);

  const row1 = document.createElement("div");
  row1.className = "row";
  row1.innerHTML = `<div class="metric">Uptime (24h)</div><div class="value">${esc(fmtUptime(s))}</div>`;
  card.appendChild(row1);

  const rowGap = document.createElement("div");
  rowGap.className = "row";
  rowGap.innerHTML = `<div class="metric">Up / Down / Unknown</div><div class="value">${esc(fmtBreakdown(s))}</div>`;
  if (s.monitoringGapLabel) rowGap.title = s.monitoringGapLabel;
  card.appendChild(rowGap);

  const row2 = document.createElement("div");
  row2.className = "row";
  row2.innerHTML = `<div class="metric">Last / Avg / Min</div><div class="value">${s.lastResponseTime ?? "—"} / ${s.averageResponseTime ?? "—"} / ${s.minResponseTime ?? "—"} ms</div>`;
  card.appendChild(row2);

  const row3 = document.createElement("div");
  row3.className = "row";
  row3.innerHTML = `<div class="metric">Slow Req / 5xx</div><div class="value">${s.slowRequests || 0} / ${s.serverErrors || 0}</div>`;
  card.appendChild(row3);

  const row4 = document.createElement("div");
  row4.className = "row";
  row4.innerHTML = `<div class="metric">DNS Time</div><div class="value">${s.avgDnsTime !== null && s.avgDnsTime !== undefined ? s.avgDnsTime + ' ms' : "Calculating..."}</div>`;
  card.appendChild(row4);

  const actions = document.createElement("div");
  actions.className = "card-actions";
  const detailsBtn = document.createElement("button");
  detailsBtn.className = "btn-details";
  detailsBtn.innerHTML = '<span>📊</span> <span>View Details</span>';
  detailsBtn.onclick = (e) => { e.stopPropagation(); openDetails({ currentTarget: card }); };
  const removeBtn = document.createElement("button");
  removeBtn.className = "btn-remove";
  removeBtn.innerHTML = '<span>🗑️</span> <span>Remove</span>';
  removeBtn.onclick = (e) => { e.stopPropagation(); removeSite(site); };
  actions.appendChild(detailsBtn);
  actions.appendChild(removeBtn);
  card.appendChild(actions);

  return card;
}

window.openDetails = function(ev){
  const site = ev.currentTarget.dataset.site;
  showDrawer(site);
};

document.addEventListener("DOMContentLoaded", () => {
  const closeBtn = document.getElementById("closeDrawer");
  const overlay = document.getElementById("drawerOverlay");

  const closeDrawer = () => {
    document.getElementById("drawer").classList.add("hidden");
    if (overlay) overlay.classList.add("hidden");
  };

  if (closeBtn) closeBtn.onclick = closeDrawer;
  if (overlay) overlay.onclick = closeDrawer;

  const visibilityBtn = document.getElementById("checkVisibilityBtn");
  if (visibilityBtn) visibilityBtn.onclick = checkVisibility;

  loadAIHistory();
});




let activeChart = null; // track chart instance to destroy before re-rendering

async function showDrawer(site){
  const content = $("drawerContent");
  content.innerHTML = `<h2>${esc(site)}</h2><div class="padded small">Loading...</div>`;
  $("drawer").classList.remove("hidden");
  document.getElementById("drawerOverlay").classList.remove("hidden");

  try {
    const res = await authFetch('/stats', { headers: authHeaders() });
    if (!res) return;
    const data = await res.json();
    const s = data[site];
    if(!s){ content.innerHTML = `<div class="padded">No data</div>`; return; }

    // SSL warning badge
    const sslWarning = s.sslExpiryDays !== null && s.sslExpiryDays <= 30
      ? `<span class="badge bad">⚠️ SSL expires in ${s.sslExpiryDays} days</span>`
      : `<span class="badge good">🔒 SSL valid (${s.sslExpiryDays ?? '—'} days)</span>`;

    content.innerHTML = `
      <div class="drawer-stats-grid">
        <div class="drawer-stat"><div class="drawer-stat-label">Uptime (24h)</div><div class="drawer-stat-value">${esc(fmtUptime(s))}</div></div>
        <div class="drawer-stat"><div class="drawer-stat-label">Avg Response</div><div class="drawer-stat-value">${fmtMs(s.averageResponseTime)}</div></div>
        <div class="drawer-stat"><div class="drawer-stat-label">DNS Time</div><div class="drawer-stat-value">${s.avgDnsTime ?? '—'} ms</div></div>
        <div class="drawer-stat"><div class="drawer-stat-label">SSL</div><div class="drawer-stat-value">${sslWarning}</div></div>
        <div class="drawer-stat"><div class="drawer-stat-label">Min / Max</div><div class="drawer-stat-value">${s.minResponseTime ?? '—'} / ${s.maxResponseTime ?? '—'} ms</div></div>
        <div class="drawer-stat"><div class="drawer-stat-label">Server Errors (24h)</div><div class="drawer-stat-value">${s.serverErrors || 0}</div></div>
        <div class="drawer-stat"><div class="drawer-stat-label">Up / Down / Unknown (24h)</div><div class="drawer-stat-value">${esc(fmtBreakdown(s))}</div></div>
      </div>
      ${s.coverageLabel ? `<div class="padded small">ℹ️ ${esc(s.coverageLabel)}</div>` : ""}
      ${s.monitoringGapLabel ? `<div class="padded small">⚠️ ${esc(s.monitoringGapLabel)}. Uptime is measured over the time with checks only.</div>` : ""}

      <!-- Report Section -->
      <div class="report-section" style="margin-top: 24px; padding-top: 20px; border-top: 1px solid #e0e0e0;">
        <h3>📊 Timeframe Report</h3>
        <div class="report-timeframe-selector" style="display: flex; gap: 8px; margin: 12px 0;">
          <button class="btn-report-time active" data-range="24h" onclick="loadSiteReport(currentDrawerSite, '24h')">24h</button>
          <button class="btn-report-time" data-range="7d" onclick="loadSiteReport(currentDrawerSite, '7d')">7d</button>
          <button class="btn-report-time" data-range="30d" onclick="loadSiteReport(currentDrawerSite, '30d')">30d</button>
          <button class="btn-primary" style="margin-left: auto;" onclick="downloadSiteReport(currentDrawerSite, getCurrentReportRange())">⬇️ Download PDF</button>
        </div>
        <div id="reportSummary"></div>
      </div>

<div class="chart-section">
        <h3>Response Time Trend</h3>
        <div class="chart-wrapper">
          <canvas id="latencyChart"></canvas>
        </div>
      </div>

      <div class="incident-section">
        <h3>🔴 Incident Timeline</h3>
        <div id="incidentTimeline"><div class="padded small">Loading incidents...</div></div>
      </div>
    `;

    // destroy previous chart if exists
    if(activeChart) { activeChart.destroy(); activeChart = null; }

    // build chart data from latencyHistory
    const history = s.latencyHistory || [];
    const labels = history.map((p, i) => {
      const d = new Date(p.time);
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    });
    const values = history.map(p => p.latency);

    const ctx = document.getElementById("latencyChart").getContext("2d");
    activeChart = new Chart(ctx, {
      type: "line",
      data: {
        labels,
        datasets: [{
          label: "Response Time (ms)",
          data: values,
          borderColor: "#6366f1",
          backgroundColor: "rgba(99,102,241,0.1)",
          borderWidth: 2,
          pointRadius: 3,
          pointHoverRadius: 5,
          fill: true,
          tension: 0.4
        }]
      },
      options: {
        responsive: true,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: ctx => `${ctx.parsed.y} ms`
            }
          }
        },
        scales: {
          x: {
            ticks: { maxTicksLimit: 8, color: "#9ca3af" },
            grid: { color: "rgba(255,255,255,0.05)" }
          },
          y: {
            beginAtZero: true,
            ticks: { color: "#9ca3af", callback: v => v + " ms" },
            grid: { color: "rgba(255,255,255,0.05)" }
          }
        }
      }
    });

// load incidents after chart
    loadIncidents(site);

    // Load initial report (24h)
    loadSiteReport(site, "24h");

  } catch(e) {
    content.innerHTML = `<div class="padded">Error loading details</div>`;
    console.error(e);
  }
}

// Track current site for report functions
let currentDrawerSite = null;
let currentReportRange = "24h";

window.loadSiteReport = async function(site, range) {
  currentDrawerSite = site;
  currentReportRange = range;

  // Update button states
  document.querySelectorAll('.btn-report-time').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.range === range);
  });

  const summaryDiv = document.getElementById('reportSummary');
  if (!summaryDiv) return;

  summaryDiv.innerHTML = `<div class="padded small">Loading report...</div>`;

  try {
    const encoded = encodeURIComponent(site);
    const res = await authFetch(`/api/report/${encoded}?range=${range}`, {
      headers: authHeaders()
    });
    if (!res) return;
    const data = await res.json();

    if (!data.success) {
      summaryDiv.innerHTML = `<div class="padded small">Failed to load report</div>`;
      return;
    }

    // Render report summary
    summaryDiv.innerHTML = `
      <div style="background: #f9f9f9; padding: 12px; border-radius: 6px; margin-bottom: 12px;">
        <p style="margin: 0; font-size: 0.95em; line-height: 1.5; color: #1a1a1a;">${esc(data.summary)}</p>
        ${data.coverageLabel ? `<p style="margin: 6px 0 0; font-size: 0.85em; color: #555;">ℹ️ ${esc(data.coverageLabel)}</p>` : ""}
        ${data.monitoringGapLabel ? `<p style="margin: 6px 0 0; font-size: 0.85em; color: #555;">⚠️ ${esc(data.monitoringGapLabel)}</p>` : ""}
      </div>
      <div class="drawer-stats-grid">
        <div class="drawer-stat">
          <div class="drawer-stat-label">Uptime</div>
          <div class="drawer-stat-value">${typeof data.uptime === "number" ? data.uptime.toFixed(2) + "%" : data.hasData ? "Unknown" : "No data"}</div>
        </div>
        <div class="drawer-stat">
          <div class="drawer-stat-label">Avg Response</div>
          <div class="drawer-stat-value">${fmtMs(data.avgResponseTime)}</div>
        </div>
        <div class="drawer-stat">
          <div class="drawer-stat-label">Min / Max</div>
          <div class="drawer-stat-value">${data.minResponseTime ?? "—"} / ${data.maxResponseTime ?? "—"} ms</div>
        </div>
        <div class="drawer-stat">
          <div class="drawer-stat-label">Incidents</div>
          <div class="drawer-stat-value">${data.totalIncidents}</div>
        </div>
        <div class="drawer-stat">
          <div class="drawer-stat-label">Downtime (observed)</div>
          <div class="drawer-stat-value">${esc(data.hasData ? fmtDur(data.totalDowntimeMs) : "—")}</div>
        </div>
        <div class="drawer-stat">
          <div class="drawer-stat-label">Unknown (no checks)</div>
          <div class="drawer-stat-value">${esc(data.hasData ? fmtDur(data.unknownMs) : "—")}</div>
        </div>
        <div class="drawer-stat">
          <div class="drawer-stat-label">Slow Requests</div>
          <div class="drawer-stat-value">${data.slowRequests}</div>
        </div>
      </div>
    `;
  } catch (err) {
    console.error('Report load error:', err);
    summaryDiv.innerHTML = `<div class="padded small">Error loading report</div>`;
  }
};

window.downloadSiteReport = async function(site, range) {
  try {
    const encoded = encodeURIComponent(site);
    const url = `/api/report/${encoded}/download?range=${range}`;

    // Fetch with auth headers
    const res = await authFetch(url, {
      headers: authHeaders()
    });
    if (!res) return;

    if (!res.ok) {
      const data = await res.json();
      alert(`Error: ${data.message || 'Failed to download report'}`);
      return;
    }

    // Get the PDF as a blob
    const blob = await res.blob();

    // Create a download link and click it
    const downloadUrl = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = downloadUrl;
    link.download = `${site}-report-${range}.pdf`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.URL.revokeObjectURL(downloadUrl);

    console.log(`✅ Downloaded report for ${site} (${range})`);
  } catch (err) {
    console.error('Download error:', err);
    alert('Failed to download report. Check console for details.');
  }
};

window.getCurrentReportRange = function() {
  return currentReportRange || "24h";
};

// ================= INCIDENT TIMELINE =================
async function loadIncidents(site) {
  const container = document.getElementById("incidentTimeline");
  if (!container) return;

  try {
    const encoded = encodeURIComponent(site);
    const res = await authFetch(`/api/incidents/${encoded}`, {
      headers: authHeaders()
    });
    if (!res) return;
    const data = await res.json();

    if (!data.success) {
      container.innerHTML = `<div class="incident-empty">Failed to load incidents.</div>`;
      return;
    }

    const period = data.timeframeLabel || "last 24 hours";
    const note = (data.coverageLabel ? `<div class="padded small">ℹ️ ${esc(data.coverageLabel)}</div>` : "")
      + (data.monitoringGapLabel ? `<div class="padded small">⚠️ ${esc(data.monitoringGapLabel)}</div>` : "");

    if (data.incidents.length === 0) {
      container.innerHTML = `
        <div class="incident-empty">
          ✅ No outages in the ${esc(period)}.
        </div>${note}`;
      return;
    }

    // One entry per outage: consecutive failed checks are grouped (same rules as uptime and the report)
    const header = `<div class="padded small">${data.totalIncidents} outage${data.totalIncidents === 1 ? "" : "s"} in the ${esc(period)}${data.incidents.length < data.totalIncidents ? ` (newest ${data.incidents.length} shown)` : ""}</div>`;
    container.innerHTML = note + header + data.incidents.map(inc => {
      const started = inc.startedBeforeWindow
        ? `before the ${esc(period)}`
        : new Date(inc.startedAt).toLocaleString();
      const status = inc.ongoing
        ? `<span class="incident-detail">🔴 Ongoing for ${esc(inc.duration || "—")}</span>`
        : `<span class="incident-detail">✅ Recovered ${esc(new Date(inc.recoveredAt).toLocaleString())} after ${esc(inc.duration || "—")}</span>`;
      const checks = inc.failedChecks
        ? `<span class="incident-detail">🔁 ${inc.failedChecks} failed check${inc.failedChecks === 1 ? "" : "s"} in this period</span>`
        : "";
      const typeLabel = typeof inc.lastStatusCode === "number" ? `Server Error (HTTP ${inc.lastStatusCode})` : "Down";

      return `
        <div class="incident-item ${inc.ongoing ? "incident-critical" : "incident-warn"}">
          <div class="incident-header">
            <span class="incident-icon">${inc.ongoing ? "🔴" : "🟡"}</span>
            <span class="incident-type">${esc(typeLabel)}</span>
            <span class="incident-time">Started ${started}</span>
          </div>
          <div class="incident-details">
            ${status}
            ${checks}
            ${inc.gapLabel ? `<span class="incident-detail">⚠️ ${esc(inc.gapLabel)}</span>` : ""}
            ${inc.error ? `<span class="incident-detail error-msg">❌ ${esc(String(inc.error).substring(0, 80))}</span>` : ""}
          </div>
        </div>
      `;
    }).join("");

  } catch (err) {
    container.innerHTML = `<div class="incident-empty">Error loading incidents.</div>`;
    console.error("Incident load error:", err);
  }
}

// ================= MAIN =================
// Auto-refresh: a temporary error (network, server restarting, 5xx) keeps the last numbers on screen, shows a
// "retrying" note and tries again on the next tick. A request that gets no answer is given up after REQUEST_TIMEOUT,
// so it cannot block later refreshes. Only a rejected login (see isLoginRejected) stops the refresh.
let statsLoading = false;
let lastStatsOkAt = null;
function showRefreshProblem(problem) {
  const ok = lastStatsOkAt ? lastStatsOkAt.toLocaleString() : "—";
  const text = problem ? `${ok} · connection problem, retrying…` : ok;
  if ($('lastUpdated')) $('lastUpdated').innerText = text;
  if ($('lastUpdatedFooter')) $('lastUpdatedFooter').innerText = text;
}

async function loadStats(){
  if (statsLoading) return; // previous refresh still running (slow server): skip this tick
  statsLoading = true;
  const timeout = requestTimeout();
  try {
    const res = await authFetch('/stats', {
      headers: authHeaders(),
      signal: timeout.signal
    });
    if (!res) return;
    if(!res.ok) throw new Error(`Failed /stats (HTTP ${res.status})`);

    const data = await res.json();
    renderOverview(data);

    const container = $('cards');
    container.innerHTML = '';
    Object.keys(data).sort().forEach(site=>{
      container.appendChild(makeCard(site, data[site]));
    });

    lastStatsOkAt = new Date();
    showRefreshProblem(false);
  } catch (err){
    console.error('Failed to load stats (will retry)', err);
    showRefreshProblem(true);
  } finally {
    timeout.clear();
    statsLoading = false;
  }
}

// ================= ADD SITE =================
async function addSite() {
  const url = $("siteInput").value.trim();
  if (!url) {
    showToast("Enter a valid URL", "error");
    return;
  }

  const btn = document.querySelector('.add-site-inner .btn-primary');
  const originalText = btn.innerHTML;
  btn.classList.add('loading');
  btn.disabled = true;

  try {
    const res = await authFetch("/api/add-site", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders()
      },
      body: JSON.stringify({ url })
    });
    if (!res) return;
    const data = await res.json();

    if (data.success) {
      showToast(`✓ Now monitoring ${url}`, 'success');
      $("siteInput").value = "";
      loadStats();
    } else {
      showToast(data.message || "Failed to add site", 'error');
    }
  } catch (err) {
    showToast("Connection error. Try again.", 'error');
    console.error(err);
  } finally {
    btn.classList.remove('loading');
    btn.disabled = false;
  }
}

// ================= REMOVE SITE =================
async function removeSite(url) {
  if (!url) return;
  if (!confirm(`Stop monitoring "${url}"? This will remove the site and its logs.`)) return;

  try {
    const res = await authFetch("/api/remove-site", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders()
      },
      body: JSON.stringify({ url })
    });
    if (!res) return;
    const data = await res.json();

    if (data.success) {
      showToast(`✓ Stopped monitoring ${url}`, 'success');
      loadStats();
    } else {
      showToast(data.message || "Failed to remove site", 'error');
    }
  } catch (err) {
    showToast("Connection error. Try again.", 'error');
    console.error(err);
  }
}

// ================= TIMER =================
function startTimer(){ stopTimer(); timer = setInterval(loadStats, REFRESH_INTERVAL); }
function stopTimer(){ if(timer) clearInterval(timer); timer = null; }

// ================= STARTUP (auth check) =================
async function initApp() {
  const token = getToken();
  if (!token) {
    $("authModal").classList.remove("hidden");
    $("dashboard").classList.add("hidden");
    return;
  }
  const timeout = requestTimeout();
  try {
    const res = await authFetch("/api/auth/me", { headers: authHeaders(), signal: timeout.signal });
    if (!res) return; // the saved login is no longer valid (login form and message are shown)
    if (res.status === 404) {
      const body = await res.json().catch(() => null);
      if (body?.message === "User not found") { sessionExpired(); return; } // the account was deleted
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`); // server starting / temporary problem: keep the login
    const data = await res.json();
    if (data.success && data.user) {
      $("userInfo").textContent = data.user.username || data.user.email;
      $("authModal").classList.add("hidden");
      $("dashboard").classList.remove("hidden");
      $("loginError").textContent = "";
      loadStats();
      startTimer();
    } else {
      localStorage.removeItem("authToken");
      $("authModal").classList.remove("hidden");
      $("dashboard").classList.add("hidden");
    }
  } catch (err) {
    if (getToken() !== token) return; // the user logged in through the form meanwhile
    // Network error, no answer or server waking up: keep the saved login and try again shortly
    console.error("Startup check failed (will retry)", err);
    $("authModal").classList.remove("hidden");
    $("dashboard").classList.add("hidden");
    $("loginError").textContent = "Can't reach SiteLens right now. Retrying…";
    setTimeout(initApp, 5000);
  } finally {
    timeout.clear();
  }
}

initApp();

// ================= AI SEARCH VISIBILITY =================
window.checkVisibility = async function() {
  const brandName = $("brandInput").value.trim();
  const keyword = $("keywordInput").value.trim();
  const resultsDiv = $("aiResults");
  const btn = document.getElementById("checkVisibilityBtn");

  if (!brandName || !keyword) {
    showToast("Enter brand name and keyword", 'error');
    return;
  }

  // Add loading state to button
  btn.classList.add('loading');
  btn.disabled = true;

  // Show loading state
  resultsDiv.innerHTML = `
    <div class="ai-result-card loading">
      <div class="ai-checking">⏳ Checking Gemini &amp; Llama about "${esc(keyword)}"...</div>
    </div>
  `;

  try {
    const res = await authFetch("/api/ai-visibility", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders()
      },
      body: JSON.stringify({ brandName, keyword })
    });
    if (!res) { resultsDiv.innerHTML = ""; return; }

    const data = await res.json();

    if (!data.success) {
      resultsDiv.innerHTML = `<div class="ai-result-card error">❌ ${esc(data.message)}</div>`;
      showToast(data.message || "Check failed", 'error');
      return;
    }

const isVisible = data.rank !== null;
const checkedAt = new Date(data.checkedAt).toLocaleString();

// rank badge
const rankBadge = isVisible
  ? `<span class="ai-rank-badge">🏆 Rank #${esc(data.rank)}</span>`
  : "";

// Internal details section with model source tracking
let internalDetailsHTML = "";
if (data.internalDetails) {
  const details = Object.entries(data.internalDetails).map(([model, result]) => {
    const modelIsVisible = result.status === "VISIBLE";
    const sourceLabel = result.modelSource === "auto-router" ? "🔄 Auto-Router" : "📌 Pinned";
    return `
      <div class="internal-model-result" style="padding: 8px; margin: 4px 0; background: #f5f5f5; border-radius: 4px;">
        <strong>${esc(model.toUpperCase())}</strong> <span style="color: #999; font-size: 0.9em;">${sourceLabel}</span><br>
        ${modelIsVisible ? "✅ VISIBLE" : "❌ HIDDEN"} ${modelIsVisible ? `(Rank #${esc(result.rank)})` : ""}
      </div>
    `;
  }).join("");
  internalDetailsHTML = `
    <details class="ai-internal-details" style="margin-top: 12px; padding-top: 12px; border-top: 1px solid #e0e0e0;">
      <summary style="cursor: pointer; font-weight: 500; color: #666;">🔍 Internal Details (Shows if pinned or auto-router fallback was used)</summary>
      <div style="margin-top: 8px;">
        ${details}
      </div>
    </details>
  `;
}

const card = document.createElement("div");
card.className = `ai-result-card ${isVisible ? "visible" : "hidden-result"}`;
card.innerHTML = `
  <div class="ai-result-header">
    <span class="ai-brand">${esc(data.brandName)}</span>
    <div class="ai-badges">
      <span class="ai-badge ${isVisible ? "badge good" : "badge bad"}">
        ${isVisible ? "✅ VISIBLE" : "❌ NOT VISIBLE"}
      </span>
      ${rankBadge}
    </div>
  </div>
  <div class="ai-keyword">🔍 Keyword: "${esc(data.keyword)}"</div>
  <div class="ai-status">📊 ${esc(data.status)}</div>
  <div class="ai-time">🕐 Checked at ${checkedAt}</div>
  ${internalDetailsHTML}
`;

    // Clear loading and add result
    if (resultsDiv.querySelector(".loading")) {
      resultsDiv.innerHTML = "";
    }
    resultsDiv.insertBefore(card, resultsDiv.firstChild);
    loadAIHistory(); // refresh history after each new check
    showToast(`✓ Check complete for "${brandName}"`, 'success');

  } catch (err) {
    resultsDiv.innerHTML = `<div class="ai-result-card error">❌ Network error. Try again.</div>`;
    showToast("Network error. Try again.", 'error');
    console.error(err);
  } finally {
    // Remove loading state from button
    btn.classList.remove('loading');
    btn.disabled = false;
  }
};

// ================= AI VISIBILITY HISTORY =================
async function loadAIHistory() {
  const historyDiv = document.getElementById("aiHistory");
  if (!historyDiv) return;

  try {
    const res = await authFetch("/api/ai-visibility/history", {
      headers: authHeaders()
    });
    if (!res) return;
    const data = await res.json();

    if (!data.success || data.history.length === 0) {
      historyDiv.innerHTML = `<div class="ai-history-empty">No history yet — run your first check above!</div>`;
      return;
    }

    historyDiv.innerHTML = `
      <table class="ai-history-table">
        <thead>
          <tr>
            <th>Brand</th>
            <th>Keyword</th>
            <th>Status</th>
            <th>Rank</th>
            <th>Checked At</th>
          </tr>
        </thead>
        <tbody>
          ${data.history.map(log => {
            const isVisible = log.rank !== null;
            return `
            <tr>
              <td>${esc(log.brandName)}</td>
              <td>${esc(log.keyword)}</td>
              <td>
                <span class="${isVisible ? "badge good" : "badge bad"}">
                  ${esc(log.status)}
                </span>
              </td>
              <td>${log.rank ? `#${esc(log.rank)}` : "—"}</td>
              <td>${new Date(log.checkedAt).toLocaleString()}</td>
            </tr>
          `;
          }).join("")}
        </tbody>
      </table>
    `;
  } catch (err) {
    console.error("Failed to load AI history:", err);
  }
}

// ================= AI VISIBILITY MONITORS =================

function frequencyLabel(f) {
  return { "6h": "Every 6h", "12h": "Every 12h", "daily": "Daily", "weekly": "Weekly", "monthly": "Monthly" }[f] ?? "Daily";
}

// ================= AI ANALYTICS =================
function updateAIAnalytics(monitors) {
  if (!monitors || monitors.length === 0) return;

  // Calculate metrics
  const totalMonitors = monitors.length;
  const visibleMonitors = monitors.filter(m => {
    // Check if last run showed visible status (we need to fetch the latest log for this)
    // For now, we'll estimate based on typical patterns - in production, you'd fetch this
    return m.lastRunStatus === "success"; // Placeholder logic
  }).length;

  const visiblePercent = Math.round((visibleMonitors / totalMonitors) * 100);

  // Calculate average rank from monitors
  let totalRank = 0;
  let rankCount = 0;
  monitors.forEach(m => {
    // This would need actual rank data from logs
    // For now, placeholder
    rankCount++;
  });
  const avgRank = rankCount > 0 ? (totalRank / rankCount).toFixed(1) : "—";

  // Count recent checks (last 24h)
  const now = new Date();
  const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const recentChecks = monitors.filter(m => {
    if (!m.lastCheckedAt) return false;
    const checkTime = new Date(m.lastCheckedAt);
    return checkTime > oneDayAgo;
  }).length;

  // Update UI
  document.getElementById("totalMonitors").textContent = totalMonitors;
  document.getElementById("visibleCount").textContent = visibleMonitors;
  document.getElementById("visiblePercent").textContent = visiblePercent + "%";
  document.getElementById("avgRank").textContent = avgRank;
  document.getElementById("recentChecks").textContent = recentChecks;

  // Calculate model stats
  updateModelComparison(monitors);

  // Create rank distribution chart
  createRankDistributionChart(monitors);
}

function updateModelComparison(monitors) {
  const statsDiv = document.getElementById("modelStats");
  if (!statsDiv) return;

  // Count models used
  const modelStats = {
    "Gemini (pinned)": { success: 0, failed: 0, total: 0 },
    "OpenRouter (fallback)": { success: 0, failed: 0, total: 0 }
  };

  monitors.forEach(m => {
    if (!m.lastModelUsed) return;

    const model = m.lastModelUsed;
    const isSuccess = m.lastRunStatus === "success";

    if (model.includes("gemini")) {
      modelStats["Gemini (pinned)"].total++;
      if (isSuccess) modelStats["Gemini (pinned)"].success++;
      else modelStats["Gemini (pinned)"].failed++;
    } else if (model.includes("openrouter") || model.includes("auto-router")) {
      modelStats["OpenRouter (fallback)"].total++;
      if (isSuccess) modelStats["OpenRouter (fallback)"].success++;
      else modelStats["OpenRouter (fallback)"].failed++;
    }
  });

  // Render model cards
  let html = "";
  Object.entries(modelStats).forEach(([modelName, stats]) => {
    if (stats.total === 0) return;

    const successRate = Math.round((stats.success / stats.total) * 100);
    const statusClass = successRate >= 80 ? "success" : successRate >= 60 ? "warning" : "danger";

    html += `
      <div class="model-stat-card">
        <div class="model-name">${modelName}</div>
        <div class="stat-row">
          <span class="stat-label">Success Rate</span>
          <span class="stat-value ${statusClass}">${successRate}%</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">Checks</span>
          <span class="stat-value">${stats.total}</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">✅ Passed</span>
          <span class="stat-value success">${stats.success}</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">❌ Failed</span>
          <span class="stat-value danger">${stats.failed}</span>
        </div>
      </div>
    `;
  });

  statsDiv.innerHTML = html || '<div style="color: var(--text-muted); text-align: center; padding: 20px;">No model data available</div>';
}

function createRankDistributionChart(monitors) {
  const canvas = document.getElementById("rankDistributionChart");
  if (!canvas) return;

  // Simulate rank distribution (in production, fetch from logs)
  const rankBuckets = {
    "#1-3": 0,
    "#4-6": 0,
    "#7-10": 0,
    "Hidden": 0
  };

  monitors.forEach(m => {
    // This is placeholder - in production you'd fetch actual ranks from logs
    if (m.lastRunStatus === "success") {
      rankBuckets["#1-3"]++;
    } else {
      rankBuckets["Hidden"]++;
    }
  });

  const ctx = canvas.getContext("2d");

  // Destroy previous chart if exists
  if (window.rankChart instanceof Chart) {
    window.rankChart.destroy();
  }

  window.rankChart = new Chart(ctx, {
    type: "bar",
    data: {
      labels: Object.keys(rankBuckets),
      datasets: [
        {
          label: "Brand Count",
          data: Object.values(rankBuckets),
          backgroundColor: [
            "rgba(16, 185, 129, 0.8)",
            "rgba(59, 130, 246, 0.8)",
            "rgba(245, 158, 11, 0.8)",
            "rgba(239, 68, 68, 0.8)"
          ],
          borderColor: [
            "rgb(16, 185, 129)",
            "rgb(59, 130, 246)",
            "rgb(245, 158, 11)",
            "rgb(239, 68, 68)"
          ],
          borderWidth: 1,
          borderRadius: 8,
          hoverBackgroundColor: [
            "rgba(16, 185, 129, 1)",
            "rgba(59, 130, 246, 1)",
            "rgba(245, 158, 11, 1)",
            "rgba(239, 68, 68, 1)"
          ]
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: true,
      indexAxis: "x",
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: "rgba(0, 0, 0, 0.8)",
          titleColor: "white",
          bodyColor: "white",
          padding: 10,
          borderRadius: 6
        }
      },
      scales: {
        y: {
          beginAtZero: true,
          ticks: { stepSize: 1, color: "var(--text-secondary)" },
          grid: { color: "rgba(0, 0, 0, 0.05)" }
        },
        x: {
          ticks: { color: "var(--text-secondary)" },
          grid: { display: false }
        }
      }
    }
  });
}

async function loadMonitors() {
  const listDiv = document.getElementById("monitorsList");
  if (!listDiv) return;

  try {
    const res = await authFetch("/api/ai-visibility/monitors", {
      headers: authHeaders()
    });
    if (!res) return;
    const data = await res.json();

    if (!data.success || data.monitors.length === 0) {
      listDiv.innerHTML = `<div class="ai-history-empty">No monitors saved yet.</div>`;
      document.getElementById("aiAnalytics").style.display = "none";
      return;
    }

    // Show analytics dashboard
    document.getElementById("aiAnalytics").style.display = "block";
    updateAIAnalytics(data.monitors);

    listDiv.innerHTML = `
      <table class="ai-history-table">
        <thead>
          <tr>
            <th>Brand</th>
            <th>Keyword</th>
            <th>Status</th>
            <th>Run Status</th>
            <th>Model Used</th>
            <th>Schedule</th>
            <th>Time</th>
            <th>Last Checked</th>
            <th>Next Check</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          ${data.monitors.map(m => {
            const scheduleLabel = frequencyLabel(m.checkFrequency);
            const timeLabel = m.preferredTime ? m.preferredTime : "09:00";
            const dayLabel = m.checkFrequency === "weekly" && m.preferredDay ? ` (${m.preferredDay})` : "";
            const tzLabel = m.timezone ? ` [${m.timezone}]` : " [UTC]";
            const statusLabel = m.skipNextCheck
              ? '<span class="badge bad">⏸️ SKIPPED</span>'
              : '<span class="badge good">✓ ACTIVE</span>';
            const runStatus = m.lastRunStatus === "success"
              ? '<span class="badge good">✅ Success</span>'
              : m.lastRunStatus === "failed"
              ? '<span class="badge bad">❌ Failed</span>'
              : '<span class="badge warn">⏳ Pending</span>';
            const modelLabel = m.lastModelUsed ? m.lastModelUsed : '—';
            const lastChecked = m.lastCheckedAt ? new Date(m.lastCheckedAt).toLocaleString() : "—";
            const nextCheck = m.nextCheckAt ? new Date(m.nextCheckAt).toLocaleString() : "—";

            return `
            <tr>
              <td>
                <strong>${esc(m.brandName)}</strong>
                ${m.aliases && m.aliases.length > 0
                  ? `<div class="ai-aliases">Aliases: ${esc(m.aliases.join(", "))}</div>`
                  : ""}
              </td>
              <td>${esc(m.keyword)}</td>
              <td>${statusLabel}</td>
              <td>${runStatus}</td>
              <td><span class="badge-subtle">${esc(modelLabel)}</span></td>
              <td>${esc(scheduleLabel)}</td>
              <td>${esc(timeLabel + dayLabel + tzLabel)}</td>
              <td><span style="font-weight:500">${esc(lastChecked)}</span></td>
              <td><span style="font-weight:500">${esc(nextCheck)}</span></td>
              <td class="monitor-actions">
                <button class="btn-outline" onclick="showTrend(${jsArg(m.brandName)}, ${jsArg(m.keyword)})" title="View trend chart">📈</button>
                <button class="btn-primary" onclick="runCheckNow(${jsArg(m._id)}, ${jsArg(m.brandName)})" title="Run check now">▶</button>
                ${m.skipNextCheck
                  ? `<button class="btn-primary" onclick="resumeCheck(${jsArg(m._id)})" title="Resume monitoring">▶</button>`
                  : `<button class="btn-outline" onclick="cancelNextCheck(${jsArg(m._id)})" title="Skip next check">⏸</button>`
                }
                <button class="btn-remove" onclick="deleteMonitor(${jsArg(m._id)})" title="Remove monitor">×</button>
              </td>
            </tr>
          `;
          }).join("")}
        </tbody>
      </table>
    `;
  } catch (err) {
    console.error("Failed to load monitors:", err);
  }
}

window.deleteMonitor = async function(id) {
  if (!confirm("Remove this monitor?")) return;
  try {
    const res = await authFetch(`/api/ai-visibility/monitor/${id}`, {
      method: "DELETE",
      headers: authHeaders()
    });
    if (!res) return;
    const data = await res.json();
    if (data.success) loadMonitors();
    else alert(data.message || "Failed to remove monitor");
  } catch (err) {
    console.error("Delete monitor error:", err);
  }
};

window.cancelNextCheck = async function(id) {
  if (!confirm("Skip the next scheduled check for this monitor?")) return;
  try {
    const res = await authFetch(`/api/ai-visibility/monitor/${id}/cancel-next-check`, {
      method: "POST",
      headers: authHeaders()
    });
    if (!res) return;
    const data = await res.json();
    if (data.success) {
      alert("Next check cancelled ✓");
      loadMonitors();
    } else {
      alert(data.message || "Failed to cancel check");
    }
  } catch (err) {
    console.error("Cancel check error:", err);
  }
};

window.resumeCheck = async function(id) {
  try {
    const res = await authFetch(`/api/ai-visibility/monitor/${id}/resume-check`, {
      method: "POST",
      headers: authHeaders()
    });
    if (!res) return;
    const data = await res.json();
    if (data.success) {
      alert("Monitor resumed ✓");
      loadMonitors();
    } else {
      alert(data.message || "Failed to resume monitor");
    }
  } catch (err) {
    console.error("Resume check error:", err);
  }
};

window.runCheckNow = async function(id, brandName) {
  const statusDiv = document.getElementById("monitorStatusMessage");

  try {
    statusDiv.style.display = "block";
    statusDiv.style.background = "#fef2f2";
    statusDiv.style.color = "#dc2626";
    statusDiv.textContent = `⏳ Running check for ${brandName}...`;

    const res = await authFetch(`/api/ai-visibility/monitor/${id}/run-now`, {
      method: "POST",
      headers: authHeaders()
    });
    if (!res) { statusDiv.style.display = "none"; return; }

    const data = await res.json();

    if (data.success) {
      statusDiv.style.background = "#f0fdf4";
      statusDiv.style.color = "#16a34a";
      statusDiv.innerHTML = `
        ✅ <b>Check completed for ${esc(data.brandName)}</b><br>
        Models checked: ${esc(data.checksRun)}/2<br>
        Status: ${esc(data.status)}<br>
        Rank: ${data.rank ? '#' + esc(data.rank) : 'Not visible'}<br>
        Checked at: ${new Date(data.checkedAt).toLocaleString()}
      `;
      loadMonitors();
      setTimeout(() => {
        statusDiv.style.display = "none";
      }, 5000);
    } else {
      statusDiv.style.background = "#fef2f2";
      statusDiv.style.color = "#dc2626";
      statusDiv.textContent = `❌ Check failed: ${data.error || "Unknown error"}`;
    }
  } catch (err) {
    console.error("Run check error:", err);
    statusDiv.style.background = "#fef2f2";
    statusDiv.style.color = "#dc2626";
    statusDiv.textContent = `❌ Error running check: ${err.message}`;
  }
};

async function saveMonitor() {
  const brandName = document.getElementById("monitorBrandInput").value.trim();
  const keyword = document.getElementById("monitorKeywordInput").value.trim();
  const aliasRaw = document.getElementById("monitorAliasInput").value.trim();
  const checkFrequency = document.getElementById("monitorFrequency").value;
  const preferredTime = document.getElementById("monitorTime").value; // HH:mm
  const preferredDay = document.getElementById("monitorDay").value;
  const timezone = document.getElementById("monitorTimezone").value;
  const aliases = aliasRaw ? aliasRaw.split(",").map(a => a.trim()).filter(a => a !== "") : [];

  if (!brandName || !keyword) {
    alert("Please enter both brand name and keyword.");
    return;
  }

  try {
    const res = await authFetch("/api/ai-visibility/monitor", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders()
      },
      body: JSON.stringify({ brandName, keyword, aliases, checkFrequency, preferredTime, preferredDay, timezone })
    });
    if (!res) return;
    const data = await res.json();
    if (data.success) {
      document.getElementById("monitorBrandInput").value = "";
      document.getElementById("monitorKeywordInput").value = "";
      document.getElementById("monitorAliasInput").value = "";
      document.getElementById("monitorFrequency").value = "daily";
      document.getElementById("monitorTime").value = "09:00";
      document.getElementById("monitorDay").value = "Monday";
      document.getElementById("monitorTimezone").value = "UTC";
      loadMonitors();
    } else {
      alert(data.message || "Failed to save monitor");
    }
  } catch (err) {
    console.error("Save monitor error:", err);
  }
}

// bind save button and frequency change
document.addEventListener("DOMContentLoaded", () => {
  const saveBtn = document.getElementById("saveMonitorBtn");
  if (saveBtn) saveBtn.onclick = saveMonitor;

  const frequencySelect = document.getElementById("monitorFrequency");
  const daySelect = document.getElementById("monitorDay");
  if (frequencySelect && daySelect) {
    frequencySelect.addEventListener("change", (e) => {
      // Show day selector only for weekly
      daySelect.style.display = e.target.value === "weekly" ? "block" : "none";
    });
  }
});

// load monitors on startup
document.addEventListener("DOMContentLoaded", () => {
  loadMonitors();
});

// ================= AI TREND CHART =================
let activeTrendChart = null;

window.showTrend = async function(brandName, keyword) {
  const section = document.getElementById("aiTrendSection");
  const title = document.getElementById("aiTrendTitle");
  const canvas = document.getElementById("aiTrendChart");

  section.classList.remove("hidden");
  title.textContent = `"${brandName}" — "${keyword}"`;

  // destroy previous chart
  if (activeTrendChart) { activeTrendChart.destroy(); activeTrendChart = null; }

  try {
    const params = new URLSearchParams({ brandName, keyword });
    const res = await authFetch(`/api/ai-visibility/trend?${params}`, {
      headers: authHeaders()
    });
    if (!res) return;
    const data = await res.json();

    if (!data.success || data.trend.length === 0) {
      section.innerHTML += `<div class="ai-history-empty">Not enough data yet — check back after a few daily checks.</div>`;
      return;
    }

    const labels = data.trend.map(d => d.date);
    const ranks = data.trend.map(d => d.rank ?? 6); // 6 = hidden (off chart)
    const colors = data.trend.map(d => d.status === "VISIBLE" ? "#10b981" : "#ef4444");

    const ctx = canvas.getContext("2d");

    // Create gradient for line
    const gradient = ctx.createLinearGradient(0, 0, 0, 400);
    gradient.addColorStop(0, "rgba(99, 102, 241, 0.3)");
    gradient.addColorStop(1, "rgba(99, 102, 241, 0.01)");

    activeTrendChart = new Chart(ctx, {
      type: "line",
      data: {
        labels,
        datasets: [{
          label: "Rank Position",
          data: ranks,
          borderColor: "#6366f1",
          backgroundColor: gradient,
          borderWidth: 3,
          pointRadius: 8,
          pointBackgroundColor: colors,
          pointBorderColor: "white",
          pointBorderWidth: 2,
          pointHoverRadius: 12,
          pointHoverBorderWidth: 3,
          fill: true,
          tension: 0.4,
          segment: {
            borderDash: ctx => ctx.p0DataIndex !== undefined && (ranks[ctx.p0DataIndex] ?? 6) >= 6 ? [5, 5] : []
          }
        }]
      },
      options: {
        responsive: true,
        interaction: {
          mode: 'index',
          intersect: false
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: true,
            backgroundColor: "rgba(0, 0, 0, 0.9)",
            titleColor: "#fff",
            bodyColor: "#fff",
            borderColor: "#6366f1",
            borderWidth: 2,
            padding: 12,
            cornerRadius: 6,
            boxPadding: 6,
            callbacks: {
              title: (ctx) => {
                return `${ctx[0].label}`;
              },
              label: ctx => {
                const val = ctx.parsed.y;
                return val >= 6 ? "❌ HIDDEN" : `✅ Rank #${val}`;
              }
            }
          }
        },
        scales: {
          y: {
            reverse: true, // rank 1 at top, rank 5 at bottom
            min: 1,
            max: 6,
            ticks: {
              stepSize: 1,
              color: "#9ca3af",
              font: { size: 11, weight: 500 },
              callback: v => v >= 6 ? "🔴 Hidden" : `🏆 #${v}`
            },
            grid: {
              color: "rgba(255, 255, 255, 0.08)",
              lineWidth: 1,
              drawBorder: false
            },
            border: { display: false }
          },
          x: {
            ticks: {
              color: "#9ca3af",
              maxTicksLimit: 10,
              font: { size: 11 }
            },
            grid: {
              color: "rgba(255, 255, 255, 0.05)",
              drawBorder: false
            },
            border: { display: false }
          }
        },
        animation: {
          duration: 750,
          easing: 'easeInOutQuart'
        }
      }
    });

  } catch (err) {
    console.error("Trend chart error:", err);
  }
};

// Close trend chart
document.addEventListener("DOMContentLoaded", () => {
  const closeBtn = document.getElementById("closeTrendBtn");
  if (closeBtn) closeBtn.onclick = () => {
    document.getElementById("aiTrendSection").classList.add("hidden");
    if (activeTrendChart) { activeTrendChart.destroy(); activeTrendChart = null; }
  };
});