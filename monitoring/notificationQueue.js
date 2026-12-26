// Durable outbox for DOWN / RECOVERED alert emails.
//
// - A website check only calls enqueue(): one small database insert. It never waits for email delivery.
// - A separate loop (started by the runtime, only in the lease holder) claims one row at a time, sends it with a hard
//   time limit, and records the result. Failed sends are retried with growing delays, then marked "failed".
// - Duplicates: every alert has a key = type + user + website + outage start, unique in the database. Re-detecting the
//   same outage (restart, lease handover, retry) can never queue a second row, so at most one DOWN and one RECOVERED
//   email exist per outage.
// - Order: a RECOVERED email is never sent while the DOWN email of the same outage is still waiting or being sent.
//   If that DOWN email failed, expired or was never queued, the RECOVERED email is sent as an outage summary that says
//   so (see notifier.js), so nobody gets a "recovered" message for an outage they never heard about.
// - Restarts: rows survive in MongoDB. A row left "sending" by a process that died is picked up again after its lock
//   expires. Delivery is at-least-once: a crash after the mail server accepted the email but before the row was marked
//   "sent" sends it again (rare; preferred over losing an alert).
import { realClock } from "./lease.js";

const MIN = 60 * 1000;
// Waits between send attempts: the first attempt plus one retry per entry, then "failed"
export const RETRY_DELAYS_MS = [1 * MIN, 2 * MIN, 5 * MIN, 15 * MIN];
export const NOTIFICATION_STATUSES = ["pending", "sending", "sent", "failed", "expired"];

export function notificationKey(type, userId, website, episodeStart) {
  return `${type}|${String(userId)}|${website}|${new Date(episodeStart).toISOString()}`;
}

const EPOCH = new Date(0).toISOString();

// Error text stored in the outbox / logs: no email addresses, bounded length
export function safeErrorText(err) {
  return String(err?.message || err || "unknown error")
    .replace(/[^\s<>@"',;]+@[^\s<>@"',;]+/g, "<address>")
    .slice(0, 300);
}

function withTimeout(promise, ms, clock) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = clock.setTimeout(() => reject(new Error(`email send timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clock.clearTimeout(timer));
}

const emptyCounts = () => Object.fromEntries(NOTIFICATION_STATUSES.map(s => [s, 0]));

// ---------------- MongoDB store (production) ----------------
export function createMongoNotificationStore(Notification) {
  return {
    async insert(doc) {
      try {
        await Notification.create(doc);
        return { inserted: true };
      } catch (err) {
        if (err?.code === 11000) return { inserted: false };
        throw err;
      }
    },
    // Atomically take the oldest row that is due (or whose sender died) and lock it for this process
    claim({ now, ownerId, lockMs }) {
      return Notification.findOneAndUpdate(
        {
          $or: [
            { status: "pending", nextAttemptAt: { $lte: now } },
            { status: "sending", lockedUntil: { $lte: now } }
          ]
        },
        { $set: { status: "sending", lockedBy: ownerId, lockedUntil: new Date(now.getTime() + lockMs) }, $inc: { claims: 1 } },
        { sort: { detectedAt: 1, _id: 1 }, new: true }
      ).lean();
    },
    // Record the outcome only if this process still holds the row's lock
    async finish(key, ownerId, set) {
      const res = await Notification.updateOne(
        { key, status: "sending", lockedBy: ownerId },
        { $set: set, $unset: { lockedBy: "", lockedUntil: "" } }
      );
      return (res?.matchedCount ?? res?.modifiedCount ?? 0) > 0;
    },
    get(key) {
      return Notification.findOne({ key }).lean();
    },
    // Newest alert of one type for one website. Keys end with the outage start, so the unique key index gives the order.
    latest(type, userId, website) {
      const prefix = notificationKey(type, userId, website, 0).slice(0, -EPOCH.length);
      return Notification.findOne({ key: { $gte: prefix, $lt: `${prefix}~` }, website }).sort({ key: -1 }).lean();
    },
    async counts() {
      const rows = await Notification.aggregate([
        { $group: { _id: "$status", n: { $sum: 1 }, oldest: { $min: "$detectedAt" } } }
      ]);
      const counts = emptyCounts();
      let oldestPendingAt = null;
      for (const r of rows) {
        if (r._id in counts) counts[r._id] = r.n;
        if (r._id === "pending") oldestPendingAt = r.oldest ?? null;
      }
      return { ...counts, oldestPendingAt };
    }
  };
}

// ---------------- in-memory store (tests; same rules as the MongoDB store) ----------------
export function createMemoryNotificationStore() {
  const rows = [];
  const t = d => new Date(d).getTime();
  return {
    rows,
    async insert(doc) {
      if (rows.some(r => r.key === doc.key)) return { inserted: false };
      rows.push({ ...doc });
      return { inserted: true };
    },
    async claim({ now, ownerId, lockMs }) {
      const due = rows
        .filter(r => (r.status === "pending" && t(r.nextAttemptAt) <= t(now)) || (r.status === "sending" && t(r.lockedUntil) <= t(now)))
        .sort((a, b) => t(a.detectedAt) - t(b.detectedAt));
      const row = due[0];
      if (!row) return null;
      Object.assign(row, { status: "sending", lockedBy: ownerId, lockedUntil: new Date(t(now) + lockMs), claims: (row.claims || 0) + 1 });
      return { ...row };
    },
    async finish(key, ownerId, set) {
      const row = rows.find(r => r.key === key && r.status === "sending" && r.lockedBy === ownerId);
      if (!row) return false;
      Object.assign(row, set);
      delete row.lockedBy;
      delete row.lockedUntil;
      return true;
    },
    async get(key) {
      const row = rows.find(r => r.key === key);
      return row ? { ...row } : null;
    },
    async latest(type, userId, website) {
      const found = rows.filter(r => r.type === type && String(r.userId) === String(userId) && r.website === website);
      return found.sort((a, b) => t(b.episodeStart) - t(a.episodeStart))[0] ?? null;
    },
    async counts() {
      const counts = emptyCounts();
      let oldestPendingAt = null;
      for (const r of rows) {
        counts[r.status] = (counts[r.status] || 0) + 1;
        if (r.status === "pending" && (!oldestPendingAt || t(r.detectedAt) < t(oldestPendingAt))) oldestPendingAt = r.detectedAt;
      }
      return { ...counts, oldestPendingAt };
    }
  };
}

// ---------------- queue + sender loop ----------------
export function createNotificationQueue({
  store,
  deliver, // async (row, { downOutcome }) => void; throws on failure (err.permanent = true: do not retry)
  ownerId,
  isOwner = () => true,
  isDbReady = () => true,
  clock = realClock,
  wallNow = () => new Date(),
  pollMs = 5000,
  lockMs = 60 * 1000,
  sendTimeoutMs = 20 * 1000,
  retryDelaysMs = RETRY_DELAYS_MS,
  maxAgeMs = 24 * 60 * MIN,
  retentionMs = 30 * 24 * 60 * MIN,
  countsEveryMs = 30 * 1000,
  batch = 20,
  log = console
}) {
  const maxAttempts = retryDelaysMs.length + 1;
  let running = false;
  let stopping = false;
  let timer = null;
  let current = null;
  let kickAgain = false;
  let lastCounts = { ...emptyCounts(), oldestPendingAt: null, updatedAt: null };
  let countsAt = -Infinity;

  // Called by the checker. Resolves once the row is stored (or was already there). Throws if the database write fails.
  async function enqueue({ type, userId, website, episodeStart, detectedAt, error, statusCode, responseTime }) {
    const now = wallNow();
    const detected = new Date(detectedAt ?? now);
    const start = new Date(episodeStart ?? detected);
    const key = notificationKey(type, userId, website, start);
    const doc = {
      key,
      type,
      userId,
      website,
      episodeStart: start,
      detectedAt: detected,
      status: "pending",
      attempts: 0,
      claims: 0,
      nextAttemptAt: now,
      createdAt: now,
      expiresAt: new Date(now.getTime() + retentionMs)
    };
    if (error) doc.error = String(error).slice(0, 500);
    if (typeof statusCode === "number") doc.statusCode = statusCode;
    if (typeof responseTime === "number") doc.responseTime = responseTime;
    const { inserted } = await store.insert(doc);
    if (inserted) kick();
    return { key, queued: inserted, duplicate: !inserted };
  }

  async function handle(row) {
    const now = wallNow();
    const done = set => store.finish(row.key, ownerId, { finishedAt: wallNow(), ...set });

    if ((row.claims || 0) > maxAttempts + 3) return done({ status: "failed", lastError: "sending was interrupted too many times" });
    if (now.getTime() - new Date(row.detectedAt).getTime() > maxAgeMs) return done({ status: "expired" });

    let downOutcome;
    if (row.type === "recovered") {
      const down = await store.get(notificationKey("down", row.userId, row.website, row.episodeStart));
      if (down && (down.status === "pending" || down.status === "sending")) {
        // The DOWN email of this outage is still on its way: wait for it. Waiting is not an attempt, and the claim is
        // given back so it does not count as an interrupted one: all attempts are left once the DOWN is settled.
        const after = down.status === "pending" ? new Date(down.nextAttemptAt).getTime() : now.getTime() + pollMs;
        return store.finish(row.key, ownerId, {
          status: "pending",
          claims: Math.max(0, (row.claims || 0) - 1),
          nextAttemptAt: new Date(Math.max(after + 1000, now.getTime() + 1000))
        });
      }
      downOutcome = down ? down.status : "missing"; // sent | failed | expired | missing
    }

    const attempts = (row.attempts || 0) + 1;
    try {
      await withTimeout(Promise.resolve().then(() => deliver(row, { downOutcome })), sendTimeoutMs, clock);
      return done({ status: "sent", attempts, ...(downOutcome && { downOutcome }) });
    } catch (err) {
      const lastError = safeErrorText(err);
      if (err?.permanent || attempts >= maxAttempts) {
        log.error?.(`❌ ${row.type.toUpperCase()} alert for ${row.website} not delivered (${lastError}); giving up after ${attempts} attempt(s)`);
        return done({ status: "failed", attempts, lastError, ...(downOutcome && { downOutcome }) });
      }
      const delay = retryDelaysMs[attempts - 1];
      const failedAt = wallNow(); // the retry delay counts from the failure, not from the start of the attempt
      log.warn?.(`⚠️ ${row.type.toUpperCase()} alert for ${row.website} failed (${lastError}); retry ${attempts + 1}/${maxAttempts} in ${Math.round(delay / 1000)} s`);
      return store.finish(row.key, ownerId, { status: "pending", attempts, lastError, nextAttemptAt: new Date(failedAt.getTime() + delay) });
    }
  }

  async function refreshCounts(force = false) {
    if (!force && clock.now() - countsAt < countsEveryMs) return lastCounts;
    countsAt = clock.now();
    try {
      lastCounts = { ...(await store.counts()), updatedAt: wallNow() };
    } catch (err) {
      log.warn?.(`⚠️ Could not count notifications: ${err.message}`);
    }
    return lastCounts;
  }

  // Send everything that is due (up to `batch` rows). Returns how many rows were handled.
  async function drain() {
    let handled = 0;
    while (handled < batch && !stopping && isOwner() && isDbReady()) {
      const row = await store.claim({ now: wallNow(), ownerId, lockMs });
      if (!row) break;
      try {
        await handle(row);
      } catch (err) {
        log.error?.(`❌ Notification processing error: ${safeErrorText(err)}`); // the lock expires and it is retried
      }
      handled++;
    }
    if (isOwner() && isDbReady()) await refreshCounts();
    return handled;
  }

  function loop() {
    if (!running) return;
    kickAgain = false;
    current = drain()
      .catch(err => log.error?.(`❌ Notification loop error: ${safeErrorText(err)}`))
      .finally(() => {
        current = null;
        if (running) timer = clock.setTimeout(loop, kickAgain ? 0 : pollMs);
      });
  }

  // Start of the outage that was reported as DOWN and not yet as RECOVERED, or null. since: ignore older outages.
  async function openOutage({ userId, website, since = null }) {
    const down = await store.latest("down", userId, website);
    if (!down || (since && new Date(down.episodeStart) < new Date(since))) return null;
    const recovered = await store.get(notificationKey("recovered", userId, website, down.episodeStart));
    return recovered ? null : down.episodeStart;
  }

  // Run the sender soon (new alert queued)
  function kick() {
    if (!running) return;
    if (current) {
      kickAgain = true;
      return;
    }
    if (timer) clock.clearTimeout(timer);
    timer = clock.setTimeout(loop, 0);
  }

  return {
    enqueue,
    openOutage,
    drain,
    kick,
    refreshCounts,
    counts: () => lastCounts,
    start() {
      if (running) return;
      running = true;
      stopping = false;
      timer = clock.setTimeout(loop, 0);
    },
    // Stop the loop; waits for the email being sent right now (bounded by sendTimeoutMs)
    async stop() {
      running = false;
      stopping = true;
      if (timer) clock.clearTimeout(timer);
      timer = null;
      if (current) await current;
    }
  };
}
