// Minimal in-memory fixed-window rate limiter (single process; no external dependency)
export function createRateLimiter({ windowMs, max, message = "Too many attempts. Please try again later.", keyFn = req => req.ip }) {
  const hits = new Map(); // key -> { count, resetAt }

  const middleware = (req, res, next) => {
    const now = Date.now();
    const key = keyFn(req) || "unknown";
    let entry = hits.get(key);

    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }

    entry.count++;
    if (entry.count > max) {
      res.setHeader("Retry-After", Math.ceil((entry.resetAt - now) / 1000));
      return res.status(429).json({ success: false, message });
    }

    // Opportunistic cleanup so the map does not grow forever
    if (hits.size > 10000) {
      for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }

    next();
  };

  middleware.reset = () => hits.clear();
  return middleware;
}
