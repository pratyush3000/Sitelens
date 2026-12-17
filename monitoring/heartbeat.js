// Worker heartbeat (written by the lease holder) and the monitoring section of GET /health.
import { realClock } from "./lease.js";

export const HEARTBEAT_ID = "monitor";

export function createHeartbeat({
  WorkerStatus,
  ownerId,
  mode,
  isOwner,
  isDbReady = () => true,
  getStats = () => ({}),
  intervalMs = 10000,
  clock = realClock,
  wallNow = () => new Date(),
  commit = process.env.RENDER_GIT_COMMIT || null,
  log = console
}) {
  const startedAt = wallNow();
  let timer = null;
  let running = false;

  async function beat() {
    if (!isOwner() || !isDbReady()) return false;
    const s = getStats();
    try {
      await WorkerStatus.updateOne(
        { _id: HEARTBEAT_ID },
        {
          $set: {
            owner: ownerId,
            mode,
            startedAt,
            lastHeartbeatAt: wallNow(),
            sites: s.sites ?? 0,
            inFlight: s.inFlight ?? 0,
            checksLastMinute: s.checksLastMinute ?? 0,
            maxLagMs: s.maxLagMs ?? 0,
            // internal diagnostics only: stored in the database, never returned by the public /health endpoint
            ...(s.notifications && { notifications: s.notifications }),
            dbConnected: true,
            commit: commit ? String(commit).slice(0, 12) : null
          }
        },
        { upsert: true }
      );
      return true;
    } catch (err) {
      log.warn?.(`⚠️ Heartbeat write failed: ${err.message}`);
      return false;
    }
  }

  function loop() {
    if (!running) return;
    beat().finally(() => {
      if (running) timer = clock.setTimeout(loop, intervalMs);
    });
  }

  return {
    beat,
    start() {
      if (running) return;
      running = true;
      loop();
    },
    stop() {
      running = false;
      if (timer) clock.clearTimeout(timer);
      timer = null;
    }
  };
}

// healthy: heartbeat newer than staleAfterMs; stale: older; missing: never written
export function evaluateHeartbeat(doc, now = new Date(), staleAfterMs = 90000) {
  if (!doc?.lastHeartbeatAt) return { status: "missing" };
  const ageMs = now.getTime() - new Date(doc.lastHeartbeatAt).getTime();
  return {
    status: ageMs <= staleAfterMs ? "healthy" : "stale",
    lastHeartbeatAt: new Date(doc.lastHeartbeatAt).toISOString(),
    ageMs: Math.max(0, ageMs),
    mode: doc.mode ?? null,
    sites: doc.sites ?? null,
    inFlight: doc.inFlight ?? null,
    checksLastMinute: doc.checksLastMinute ?? null,
    maxLagMs: doc.maxLagMs ?? null,
    commit: doc.commit ?? null
  };
}

// Never exposes the owner id / hostname
export async function getMonitoringHealth({ WorkerStatus, configuredMode, now = new Date(), staleAfterMs = 90000, isDbReady = () => true }) {
  if (!isDbReady()) return { configuredMode, status: "unknown", reason: "database not connected" };
  try {
    const doc = await WorkerStatus.findById(HEARTBEAT_ID).lean();
    return { configuredMode, ...evaluateHeartbeat(doc, now, staleAfterMs) };
  } catch (err) {
    return { configuredMode, status: "unknown", reason: "heartbeat lookup failed" };
  }
}
