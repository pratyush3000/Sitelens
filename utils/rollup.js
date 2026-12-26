// Five-minute summaries of website checks (pure functions, no database).
import { isClientError, isSuccessful } from "./metrics.js";

export const BUCKET_MS = 5 * 60 * 1000;
export const bucketStart = ms => Math.floor(ms / BUCKET_MS) * BUCKET_MS;

// Start (ms) of the first full five minutes after a website was added. Nothing older may be used for it: a website that
// was deleted and added again must learn from zero, even if a failed deletion left old checks or summaries behind.
export const registeredFrom = site => (site.addedAt ? Math.ceil(new Date(site.addedAt).getTime() / BUCKET_MS) * BUCKET_MS : 0);

const isNum = v => typeof v === "number" && Number.isFinite(v);

// Linear interpolation between the two nearest values (same as the usual spreadsheet PERCENTILE)
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return Math.round((sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)) * 10) / 10;
}

// One category per check, most specific first. Success and 4xx follow utils/metrics.js.
export function checkCategory(log) {
  if (isSuccessful(log)) return "ok";
  if (isClientError(log)) return "clientErrors";
  if (isNum(log.statusCode) && log.statusCode >= 500) return "serverErrors";
  if (log.errorType === "timeout") return "timeouts"; // stored as "down" now, as "warn" by older versions
  if (log.messagetype === "down") return "connectionErrors";
  return "other";
}

export function createBucket(startMs) {
  const counts = { checks: 0, ok: 0, clientErrors: 0, serverErrors: 0, timeouts: 0, connectionErrors: 0, other: 0, unverified: 0 };
  const times = [];
  return {
    startMs,
    add(log) {
      const category = checkCategory(log);
      counts.checks++;
      counts[category]++;
      if (log.source !== "monitor") counts.unverified++;
      if (category === "ok" && isNum(log.responseTime)) times.push(log.responseTime);
    },
    finish() {
      times.sort((a, b) => a - b);
      return { start: new Date(startMs), ...counts, p50: percentile(times, 0.5), p90: percentile(times, 0.9) };
    }
  };
}

// Summaries of checks that arrive in time order (array or async iterable). Only one bucket is in memory at a time.
export async function summarizeInBuckets(logs) {
  const out = [];
  let bucket = null;
  for await (const log of logs) {
    const start = bucketStart(new Date(log.timestamp).getTime());
    if (bucket?.startMs !== start) {
      if (bucket) out.push(bucket.finish());
      bucket = createBucket(start);
    }
    bucket.add(log);
  }
  if (bucket) out.push(bucket.finish());
  return out;
}
