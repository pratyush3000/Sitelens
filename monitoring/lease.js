// Distributed lease: only the process holding it runs monitoring checks, saves logs and sends alerts.
//
// Safety rules
// - Acquire/renew is one atomic findOneAndUpdate (no transactions needed).
// - Ownership is trusted locally only until min(receivedAt + validityMs, sentAt + ttlMs - safetyMs), where sentAt/receivedAt
//   are taken around the last SUCCESSFUL renewal on a monotonic clock. The second bound keeps the local window strictly
//   inside the server-side expiry even when a renewal reply is slow, so another process can only take over after we
//   have already stopped trusting ownership.
// - A failed renewal does not extend the window: ownership simply runs out and onLost fires.
// - Every successful takeover increments `epoch` (a fencing counter, useful for logs and debugging).
import os from "os";
import crypto from "crypto";

export const LEASE_COLLECTION = "workerleases";

export function createOwnerId() {
  return `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString("hex")}`;
}

// Monotonic clock (not affected by wall-clock jumps)
export const realClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: id => clearTimeout(id)
};

// ---------------- MongoDB store ----------------
// getCollection() returns a native driver collection (mongoose.connection.db.collection(LEASE_COLLECTION)).
export function createMongoLeaseStore({ getCollection, name = "monitor" }) {
  return {
    async tryAcquire(ownerId, ttlMs) {
      const collection = getCollection();
      // MongoDB rejects $expr in the filter of an upsert, so the filter is only { _id } and the decision
      // ("free if we already own it or it has expired on the server clock") is made inside the update pipeline.
      // It is still one atomic single-document write. When the lease is held by someone else the pipeline
      // writes the same values back (a no-op) and the returned owner is not us.
      const mine = { $eq: ["$owner", ownerId] };
      const take = "$__take";
      try {
        const res = await collection.findOneAndUpdate(
          { _id: name },
          [
            { $set: { __take: { $or: [mine, { $lte: [{ $ifNull: ["$expiresAt", new Date(0)] }, "$$NOW"] }] } } },
            {
              $set: {
                epoch: { $cond: [take, { $cond: [mine, "$epoch", { $add: [{ $ifNull: ["$epoch", 0] }, 1] }] }, "$epoch"] },
                owner: { $cond: [take, ownerId, "$owner"] },
                expiresAt: { $cond: [take, { $add: ["$$NOW", ttlMs] }, "$expiresAt"] },
                renewedAt: { $cond: [take, "$$NOW", "$renewedAt"] }
              }
            },
            { $unset: "__take" }
          ],
          { upsert: true, returnDocument: "after" }
        );
        // driver >= 6 returns the document; older drivers return { value, ok }
        const doc = res && Object.prototype.hasOwnProperty.call(res, "ok") && "value" in res ? res.value : res;
        if (doc && doc.owner === ownerId) return { acquired: true, epoch: doc.epoch, expiresAt: doc.expiresAt };
        return { acquired: false };
      } catch (err) {
        // Lease doc exists and is held by someone else: the filter did not match, so the upsert tried to insert a duplicate _id
        if (err?.code === 11000) return { acquired: false };
        throw err;
      }
    },

    async release(ownerId) {
      // Expire immediately (only if we still own it) so a replacement can take over without waiting for the TTL
      await getCollection().updateOne({ _id: name, owner: ownerId }, [{ $set: { expiresAt: "$$NOW" } }]);
    }
  };
}

// ---------------- Lease holder ----------------
export class Lease {
  constructor({
    store,
    ownerId = createOwnerId(),
    ttlMs = 30000,
    renewMs = 5000,
    validityMs = 20000,
    safetyMs = 1000,
    clock = realClock,
    log = console,
    onAcquired = () => {},
    onLost = () => {}
  }) {
    if (validityMs + safetyMs > ttlMs) throw new Error("lease validity + safety must be shorter than the lease TTL");
    if (renewMs >= validityMs) throw new Error("lease renew interval must be shorter than the validity window");
    Object.assign(this, { store, ownerId, ttlMs, renewMs, validityMs, safetyMs, clock, log, onAcquired, onLost });
    this.holding = false;
    this.validUntil = 0;
    this.epoch = null;
    this.stopped = false;
    this.started = false;
    this.renewTimer = null;
    this.expiryTimer = null;
    this.pending = null; // in-flight acquire/renew
  }

  // True only while the last successful renewal is recent enough. Checked before every log save and alert.
  isOwner() {
    return this.holding && !this.stopped && this.clock.now() < this.validUntil;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.#loop();
  }

  #loop() {
    if (this.stopped) return;
    this.pending = this.attempt().finally(() => {
      this.pending = null;
      if (!this.stopped) this.renewTimer = this.clock.setTimeout(() => this.#loop(), this.renewMs);
    });
  }

  // One acquire/renew round trip. Never overlaps with another (the loop waits for it).
  async attempt() {
    if (this.stopped) return;
    const sentAt = this.clock.now();
    let result;
    try {
      result = await this.store.tryAcquire(this.ownerId, this.ttlMs);
    } catch (err) {
      // Cannot confirm ownership: keep the current window (it is NOT extended) and let it run out
      this.log.warn?.(`⚠️ Lease renewal failed: ${err.message}`);
      this.#checkExpiry();
      return;
    }
    if (this.stopped) return; // stop() releases the lease after this attempt settles
    const receivedAt = this.clock.now();

    if (!result?.acquired) {
      this.#lose("taken");
      return;
    }

    const validUntil = Math.min(receivedAt + this.validityMs, sentAt + this.ttlMs - this.safetyMs);
    if (validUntil <= receivedAt) {
      // The reply took so long that the lease may already be expiring on the server
      this.#lose("slow_renewal");
      return;
    }

    const wasOwner = this.isOwner();
    this.validUntil = validUntil;
    this.epoch = result.epoch ?? this.epoch;
    this.holding = true;
    this.#armExpiry();
    if (!wasOwner) {
      this.log.log?.(`🔑 Monitoring lease acquired (epoch ${this.epoch})`);
      this.#safeCallback(this.onAcquired, this.epoch);
    }
  }

  #armExpiry() {
    if (this.expiryTimer) this.clock.clearTimeout(this.expiryTimer);
    const delay = Math.max(0, this.validUntil - this.clock.now());
    this.expiryTimer = this.clock.setTimeout(() => {
      this.expiryTimer = null;
      this.#checkExpiry();
    }, delay);
  }

  #checkExpiry() {
    if (this.holding && this.clock.now() >= this.validUntil) this.#lose("expired");
  }

  #lose(reason) {
    const wasHolding = this.holding;
    this.holding = false;
    this.validUntil = 0;
    if (this.expiryTimer) {
      this.clock.clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    if (wasHolding) {
      this.log.warn?.(`⚠️ Monitoring lease lost (${reason})`);
      this.#safeCallback(this.onLost, reason);
    }
  }

  #safeCallback(fn, arg) {
    try {
      fn(arg);
    } catch (err) {
      this.log.error?.("❌ Lease callback failed:", err.message);
    }
  }

  // Stop renewing and release the lease so a replacement can take over immediately. Never re-acquires afterwards.
  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.renewTimer) this.clock.clearTimeout(this.renewTimer);
    if (this.expiryTimer) this.clock.clearTimeout(this.expiryTimer);
    this.renewTimer = this.expiryTimer = null;
    if (this.pending) await this.pending.catch(() => {});
    this.holding = false;
    this.validUntil = 0;
    if (!this.started) return;
    try {
      await this.store.release(this.ownerId);
      this.log.log?.("🔓 Monitoring lease released");
    } catch (err) {
      this.log.warn?.(`⚠️ Lease release failed (it will expire on its own): ${err.message}`);
    }
  }
}
