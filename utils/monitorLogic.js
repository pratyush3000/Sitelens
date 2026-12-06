// Pure monitoring helpers (no DB / network) so they can be unit tested

// ------------------ URL normalizer ------------------
export function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let url = rawUrl.trim().toLowerCase();

  // add https:// if missing
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;

  try {
    const parsed = new URL(url);

    // remove trailing slash from pathname (only if it's just "/")
    if (parsed.pathname === "/") parsed.pathname = "";

    // rebuild clean URL: protocol + hostname + pathname only (drop query/hash)
    return `${parsed.protocol}//${parsed.hostname}${parsed.pathname}`;
  } catch {
    return null; // invalid URL
  }
}

// Build multiple URL variants to avoid trailing-slash / protocol mismatch when removing a site
export function buildUrlCandidates(input) {
  const variants = new Set();
  const trimmed = (typeof input === "string" ? input : "").trim();
  if (trimmed) variants.add(trimmed);

  let normalized = trimmed;
  if (normalized && !/^https?:\/\//i.test(normalized)) normalized = "https://" + normalized;

  try {
    const u = new URL(normalized);
    const origin = u.origin;
    const pathname = u.pathname || "/";
    const noTrailingSlash = (origin + pathname).replace(/\/+$/, "");
    const withTrailingSlash = noTrailingSlash + "/";

    variants.add(normalized);
    variants.add(u.href.replace(/\/+$/, ""));
    variants.add(origin);
    variants.add(noTrailingSlash);
    variants.add(withTrailingSlash);
  } catch {
    // if URL parsing fails, we still try with the raw trimmed string
  }

  return Array.from(variants).filter(Boolean);
}

// ------------------ HTTP result classification ------------------
// alertState: "down" = genuine downtime, "up" = site reachable, null = inconclusive (keeps previous state)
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

  const msg = (error?.message || "").toLowerCase();
  if (error?.code === "ECONNABORTED" || error?.code === "ETIMEDOUT" || msg.includes("timeout")) {
    return { messagetype: "warn", errorType: "timeout", success: false, available: false, alertState: null };
  }
  return { messagetype: "down", errorType: "down", success: false, available: false, alertState: "down" };
}

// Recover the alert state from the most recent stored log (used after a restart)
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
// state: { confirmed: "up" | "down" | null, consecutiveDown: number }
// A DOWN alert is sent only after `confirmations` consecutive down checks; one up check recovers.
// Inconclusive checks (alertState null, e.g. timeouts) change nothing.
export function advanceAlertState(state, alertState, { confirmations = 2 } = {}) {
  const current = { confirmed: state?.confirmed ?? null, consecutiveDown: state?.consecutiveDown ?? 0 };
  const needed = Math.max(1, confirmations);

  if (alertState === "down") {
    const consecutiveDown = current.consecutiveDown + 1;
    if (consecutiveDown >= needed && current.confirmed !== "down") {
      return { state: { confirmed: "down", consecutiveDown }, transition: "down" };
    }
    return { state: { confirmed: current.confirmed, consecutiveDown }, transition: null };
  }

  if (alertState === "up") {
    const transition = current.confirmed === "down" ? "recovered" : null;
    return { state: { confirmed: "up", consecutiveDown: 0 }, transition };
  }

  return { state: current, transition: null };
}

// Rebuild the alert state after a restart from the most recent logs (newest first).
// Replays them oldest → newest so a single stored down log is "pending", not yet confirmed.
export function restoreAlertState(recentLogsNewestFirst = [], { confirmations = 2 } = {}) {
  let state = { confirmed: null, consecutiveDown: 0 };
  const replay = [...recentLogsNewestFirst].reverse();
  for (const log of replay) {
    state = advanceAlertState(state, alertStateFromLog(log), { confirmations }).state;
  }
  return state;
}
