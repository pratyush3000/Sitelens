// Pure monitoring helpers (no DB / network) so they can be unit tested

// ------------------ URL normalizer ------------------
// Only the scheme and hostname are case-insensitive, so only they are lowercased. The port, the path (case
// preserved) and the query string are kept exactly, because they select a different page/server.
// Dropped: the #fragment (never sent to the server), default ports (:443 for https, :80 for http, same URL) and any
// user:password@ part (credentials must not be stored in the site list).
export function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let url = rawUrl.trim();
  if (!url) return null;

  // add https:// if missing
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;

  try {
    const parsed = new URL(url); // lowercases scheme + hostname, drops default ports, percent-encodes spaces in paths
    if (!parsed.hostname) return null;
    // A bare host keeps its root "/" (WHATWG URL always serializes an empty path as "/")
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}`;
  } catch {
    return null; // invalid URL
  }
}

// The stored forms of exactly ONE URL, used to delete a site. Never a hostname/prefix/pattern match:
//   - the string as sent (the dashboard sends the stored value back unchanged, so older rows still match),
//   - its normalized form (what addSite stores today),
//   - for a root URL only, the same URL without the "/" ("https://example.com" is the same address as
//     "https://example.com/"; older versions stored root URLs that way).
// Different ports, paths (case-sensitive), or query strings are different URLs and are never included.
export function exactUrlForms(input) {
  if (typeof input !== "string") return [];
  const trimmed = input.trim();
  const canonical = normalizeUrl(trimmed);
  if (!canonical) return [];
  const forms = new Set([trimmed, canonical]);
  const u = new URL(canonical);
  if (u.pathname === "/" && !u.search) forms.add(`${u.protocol}//${u.host}`);
  return [...forms];
}

// ------------------ HTTP result classification ------------------
// alertState: "down" = genuine downtime (5xx, connection failure, timeout), "up" = site reachable,
// null = inconclusive (keeps previous state)
// available: whether the check counts towards uptime
export function classifyCheckResult({ statusCode = null, error = null } = {}) {
  if (typeof statusCode === "number") {
    if (statusCode === 401 || statusCode === 403) {
      // site is up but rejecting our monitor
      return { messagetype: "up", errorType: "blocked", success: true, available: true, alertState: "up" };
    }
    if (statusCode < 400) {
      return { messagetype: "up", errorType: null, success: true, available: true, alertState: "up" };
    }
    if (statusCode < 500) {
      // 4xx: the server answered, so this is a broken page, not downtime
      return { messagetype: "warn", errorType: "client_error", success: false, available: true, alertState: "up" };
    }
    return { messagetype: "down", errorType: "server_error", success: false, available: false, alertState: "down" };
  }

  // No answer within the check deadline (connection, TLS handshake or response headers stalled, or a site that
  // accepts connections and never responds): a failed check, like a refused connection. It counts towards the
  // DOWN confirmation (2 consecutive failed checks) and as downtime. Logs stored by older versions recorded timeouts
  // as "warn" (inconclusive); those keep their old meaning.
  const msg = (error?.message || "").toLowerCase();
  if (error?.code === "ECONNABORTED" || error?.code === "ETIMEDOUT" || msg.includes("timeout") || msg.includes("timed out")) {
    return { messagetype: "down", errorType: "timeout", success: false, available: false, alertState: "down" };
  }
  return { messagetype: "down", errorType: "down", success: false, available: false, alertState: "down" };
}

// Error text that is safe to store and show: no user:password@ in URLs, no query strings (they can carry tokens),
// one line, at most 300 characters
export function safeErrorMessage(error) {
  const raw = typeof error === "string" ? error : error?.message || String(error ?? "");
  const clean = raw
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1")
    .replace(/(\/\/[^\s?#]*)\?[^\s#]*/g, "$1?…")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > 300 ? `${clean.slice(0, 299)}…` : clean;
}

// Recover the alert state from the most recent stored log (used after a restart). Old "warn" timeout logs: null.
export function alertStateFromLog(log) {
  if (!log) return null;
  const isClientError = log.errorType === "client_error" || (log.statusCode >= 400 && log.statusCode < 500);
  if (log.messagetype === "up" || isClientError) return "up";
  if (log.messagetype === "down") return "down";
  return null;
}

// Decide whether a state change should notify the owner: "down", "recovered" or null
export function getAlertTransition(previousState, nextState) {
  if (nextState === "down" && previousState !== "down") return "down";
  if (nextState === "up" && previousState === "down") return "recovered";
  return null;
}

// ------------------ Alert confirmation (Phase 1A) ------------------
// state: { confirmed: "up" | "down" | null, consecutiveDown: number, downSince: Date | null }
// A DOWN alert is sent only after `confirmations` consecutive down checks; one up check recovers.
// Inconclusive checks (alertState null) change nothing.
// downSince = time of the first down check of the current run of down checks. It identifies one outage: the DOWN
// and RECOVERED notifications of the same outage share it (see monitoring/notificationQueue.js).
// The result carries `episodeStart` (the outage's downSince) whenever there is a transition.
export function advanceAlertState(state, alertState, { confirmations = 2, at = null } = {}) {
  const current = {
    confirmed: state?.confirmed ?? null,
    consecutiveDown: state?.consecutiveDown ?? 0,
    downSince: state?.downSince ?? null
  };
  const needed = Math.max(1, confirmations);

  if (alertState === "down") {
    const consecutiveDown = current.consecutiveDown + 1;
    const downSince = current.consecutiveDown === 0 || !current.downSince ? (at ? new Date(at) : null) : current.downSince;
    if (consecutiveDown >= needed && current.confirmed !== "down") {
      return { state: { confirmed: "down", consecutiveDown, downSince }, transition: "down", episodeStart: downSince };
    }
    return { state: { confirmed: current.confirmed, consecutiveDown, downSince }, transition: null, episodeStart: null };
  }

  if (alertState === "up") {
    const recovered = current.confirmed === "down";
    return {
      state: { confirmed: "up", consecutiveDown: 0, downSince: null },
      transition: recovered ? "recovered" : null,
      episodeStart: recovered ? current.downSince : null
    };
  }

  return { state: current, transition: null, episodeStart: null };
}

// Rebuild the alert state after a restart from the most recent logs (newest first).
// Replays them oldest → newest so a single stored down log is "pending", not yet confirmed.
// If every replayed log is part of the current run of down checks, downSince may be later than the real start of the
// outage (the run began before the oldest log given); the checker then looks the real start up (see checker.js).
export function restoreAlertState(recentLogsNewestFirst = [], { confirmations = 2 } = {}) {
  let state = { confirmed: null, consecutiveDown: 0, downSince: null };
  const replay = [...recentLogsNewestFirst].reverse();
  for (const log of replay) {
    state = advanceAlertState(state, alertStateFromLog(log), { confirmations, at: log.timestamp ?? null }).state;
  }
  return state;
}
