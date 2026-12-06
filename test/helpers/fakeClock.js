// Deterministic clock for timer-driven code. advance(ms) runs due timers in order and lets promises settle in between.
export const flush = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
};

export function createFakeClock(start = 0) {
  let now = start;
  let seq = 0;
  const timers = new Map();

  const clock = {
    now: () => now,
    setTimeout(fn, ms = 0) {
      const id = ++seq;
      timers.set(id, { id, at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    sleep(ms) {
      return new Promise(resolve => clock.setTimeout(resolve, ms));
    },
    async advance(ms) {
      const target = now + ms;
      await flush();
      for (;;) {
        let next = null;
        for (const t of timers.values()) {
          if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
        await flush();
      }
      now = target;
      await flush();
    },
    pendingTimers: () => timers.size
  };
  return clock;
}
