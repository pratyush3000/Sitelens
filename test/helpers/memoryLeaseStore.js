// Lease store with the same semantics as the MongoDB one: the acquire/renew decision is atomic and uses the
// "server" clock at the moment the request is applied. Latency and failures can be injected per call.
export function createMemoryLeaseStore({ now }) {
  const store = {
    doc: null,
    calls: 0,
    // hooks: async (ownerId) => void, run before the request is applied / before the reply is delivered
    beforeApply: null,
    beforeReply: null,
    fail: null, // (ownerId) => boolean

    async tryAcquire(ownerId, ttlMs) {
      store.calls++;
      if (store.beforeApply) await store.beforeApply(ownerId);
      if (store.fail?.(ownerId)) throw new Error("simulated database error");
      const t = now();
      const d = store.doc;
      let result;
      if (!d || d.owner === ownerId || d.expiresAt <= t) {
        const epoch = !d ? 1 : d.owner === ownerId ? d.epoch : d.epoch + 1;
        store.doc = { owner: ownerId, epoch, expiresAt: t + ttlMs };
        result = { acquired: true, epoch };
      } else {
        result = { acquired: false };
      }
      if (store.beforeReply) await store.beforeReply(ownerId);
      return result;
    },

    async release(ownerId) {
      if (store.doc?.owner === ownerId) store.doc.expiresAt = now();
    }
  };
  return store;
}
