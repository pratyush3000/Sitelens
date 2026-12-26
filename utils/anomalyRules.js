// Anomaly rules on five-minute summaries (pure: no database, no clock).
//
// Only summaries made entirely of verified checks count (see SummaryWindow.put). Anything else is "no data", which is
// never good or bad. A verdict for one moment uses only summaries up to that moment, so repeating it gives the same.
//
//   slowdown        median response time above normal + max(4 x spread, 50 % of normal, 100 ms), and above 1.3 x what is
//                   usual at this time of day, three summaries in a row
//   server_errors   5xx, timeouts and connection failures in the last hour: at least 6, at least 3 % of the checks, in
//                   at least 3 summaries, and less than 1 in 10,000 likely at the site's normal rate
//   client_errors   the same for 4xx
//
// Normal = the last 7 days without the latest hour. Before MIN_HISTORY_DAYS of verified data a site is "learning".
//
// A problem seen on most monitored hosts at once is stored like any other, but marked as possible_shared_cause.
import { BUCKET_MS } from "./rollup.js";

export const RULES_VERSION = 2;
export const POSSIBLE_SHARED_CAUSE = "possible_shared_cause";
export const KINDS = ["slowdown", "server_errors", "client_errors"];
export const DAY = 288; // summaries per day
export const HOUR = 12;
export const LOOKBACK = 14 * DAY + HOUR; // how far back a verdict looks
export const WINDOW = LOOKBACK + 2 * DAY; // kept in memory per site
export const MIN_HISTORY_DAYS = 3;
export const FULL_HISTORY_DAYS = 14;
const MIN_BASELINE = DAY; // usable summaries in the last 7 days
const NO_DATA_END = HOUR; // an open event ends after this many summaries without a verdict
const START_AFTER = { slowdown: 3, server_errors: 1, client_errors: 1 }; // the error rules already cover an hour
const END_AFTER = { slowdown: 6, server_errors: 1, client_errors: 1 };
const RATE_FLOOR = 0.005; // a site without any failures still gets some tolerance

export const toIndex = ms => Math.floor(ms / BUCKET_MS);
export const toMs = index => index * BUCKET_MS;

const quantile = (values, p) => values.sort()[Math.min(values.length - 1, Math.floor(p * values.length))];
function median(values) {
  values.sort();
  const mid = values.length >> 1;
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

// P(X >= k) for X ~ Binomial(n, p); in logarithms, so large n and tiny results stay exact enough
export function binomialTail(k, n, p) {
  if (k <= 0) return 1;
  if (k > n) return 0;
  let logTerm = (n - k) * Math.log1p(-p) + k * Math.log(p);
  for (let i = 1; i <= k; i++) logTerm += Math.log((n - k + i) / i);
  let sum = 0;
  for (let i = k; i <= n; i++) {
    const term = Math.exp(logTerm);
    sum += term;
    if (i > n * p && term < sum * 1e-12) break;
    logTerm += Math.log(((n - i) / (i + 1)) * (p / (1 - p)));
  }
  return Math.min(1, sum);
}

// The recent summaries of one site in fixed-size arrays (about 65 kB); index = five-minute number since 1970
export class SummaryWindow {
  constructor(checkIntervalMs = 20000) {
    const expected = BUCKET_MS / checkIntervalMs;
    this.minChecks = Math.max(3, Math.ceil(expected / 2)); // 8 of 15
    this.minHourChecks = Math.ceil((expected * HOUR) / 2);
    this.p50 = new Float32Array(WINDOW);
    this.checks = new Uint16Array(WINDOW);
    this.ok = new Uint16Array(WINDOW);
    this.server = new Uint16Array(WINDOW);
    this.timeouts = new Uint16Array(WINDOW);
    this.client = new Uint16Array(WINDOW);
    this.normals = new Map(); // hour -> normal values
  }
  clear(from, to) {
    for (let i = Math.max(from, to - WINDOW); i < to; i++) this.checks[i % WINDOW] = this.ok[i % WINDOW] = 0;
    this.normals.clear();
  }
  put(row) {
    if (row.unverified !== 0) return; // one unverified check is enough: never mix them
    const i = toIndex(new Date(row.start).getTime()) % WINDOW;
    this.p50[i] = row.p50 ?? 0;
    this.checks[i] = row.checks;
    this.ok[i] = row.ok;
    this.timeouts[i] = row.timeouts;
    this.server[i] = row.serverErrors + row.timeouts + row.connectionErrors;
    this.client[i] = row.clientErrors;
  }
  hasChecks(t) {
    return this.checks[t % WINDOW] >= this.minChecks;
  }
  // The first summary after a gap is not judged: right after waking up, SiteLens itself is slow
  settled(t) {
    return this.hasChecks(t) && this.hasChecks(t - 1);
  }
  // Counted for an error rule? When every check failed, the site is DOWN and already reported as such.
  countsFor(kind, t) {
    const i = t % WINDOW;
    return this.settled(t) && !(kind === "server_errors" && this.server[i] === this.checks[i]);
  }

  // Normal values for the hour that contains t (the same for the whole hour)
  normal(t) {
    const hour = t - (t % HOUR);
    let result = this.normals.get(hour);
    if (!result) {
      if (this.normals.size > 48) this.normals.clear();
      this.normals.set(hour, (result = this.computeNormal(hour)));
    }
    return result;
  }
  computeNormal(hour) {
    let historyDays = 0;
    let oldest = hour;
    for (let d = 1; d <= FULL_HISTORY_DAYS; d++) {
      let n = 0;
      for (let t = hour - d * DAY; t < hour - (d - 1) * DAY; t++) {
        if (!this.hasChecks(t)) continue;
        n++;
        if (t < oldest) oldest = t;
      }
      if (n >= HOUR) historyDays++;
    }
    const times = new Float64Array(7 * DAY);
    let used = 0;
    let verified = 0;
    const sums = { server_errors: [0, 0], client_errors: [0, 0] };
    for (let t = hour - 7 * DAY; t < hour - HOUR; t++) {
      const i = t % WINDOW;
      if (!this.hasChecks(t)) continue;
      verified++;
      if (this.ok[i] >= this.minChecks) times[used++] = this.p50[i];
      for (const kind in sums) {
        if (!this.countsFor(kind, t)) continue;
        sums[kind][0] += this.failures(kind, i);
        sums[kind][1] += this.checks[i];
      }
    }
    const ready = historyDays >= MIN_HISTORY_DAYS && oldest <= hour - MIN_HISTORY_DAYS * DAY && verified >= MIN_BASELINE;
    const result = { historyDays, ready, slowdown: null, server_errors: null, client_errors: null };
    if (!ready) return result;
    if (used >= MIN_BASELINE) {
      const values = times.subarray(0, used);
      const mid = median(values);
      const spread = 1.4826 * median(values.map(v => Math.abs(v - mid)));
      result.slowdown = { normal: mid, limit: mid + Math.max(4 * spread, 0.5 * mid, 100) };
    }
    for (const kind in sums) if (sums[kind][1] > 0) result[kind] = { normal: sums[kind][0] / sums[kind][1] };
    return result;
  }
  failures(kind, i) {
    return kind === "server_errors" ? this.server[i] : this.client[i];
  }

  // null = cannot be judged. Otherwise { bad, fine, normal, limit, observed, ... }; neither bad nor fine = in between
  verdict(kind, t) {
    const base = this.normal(t)[kind];
    if (!base || !this.settled(t)) return null;
    return kind === "slowdown" ? this.speedVerdict(t, base) : this.errorVerdict(kind, t, base);
  }
  speedVerdict(t, { normal, limit }) {
    if (this.ok[t % WINDOW] < this.minChecks) return null;
    const observed = this.p50[t % WINDOW];
    // Same time of day (+-15 min) on the previous 14 days, so a nightly backup is not a surprise every night
    if (observed > (normal + limit) / 2) {
      const usual = [];
      let days = 0;
      for (let d = 1; d <= 14; d++) {
        const before = usual.length;
        for (let i = t - d * DAY - 3; i <= t - d * DAY + 3; i++) if (this.ok[i % WINDOW] >= this.minChecks) usual.push(this.p50[i % WINDOW]);
        if (usual.length > before) days++;
      }
      if (days < MIN_HISTORY_DAYS) return null;
      limit = Math.max(limit, 1.3 * quantile(Float64Array.from(usual), 0.8));
    }
    return { bad: observed > limit, fine: observed < (normal + limit) / 2, normal, limit, observed };
  }
  errorVerdict(kind, t, { normal }) {
    if (!this.countsFor(kind, t)) return null;
    let failures = 0, checks = 0, timeouts = 0, spread = 0, first = t;
    for (let i = t; i > t - HOUR; i--) {
      if (!this.countsFor(kind, i)) continue;
      const failed = this.failures(kind, i % WINDOW);
      checks += this.checks[i % WINDOW];
      failures += failed;
      if (kind === "server_errors") timeouts += this.timeouts[i % WINDOW];
      if (failed > 0) {
        spread++;
        first = i;
      }
    }
    if (checks < this.minHourChecks) return null;
    const rate = Math.max(normal, RATE_FLOOR);
    const observed = failures / checks;
    const bad = failures >= 6 && observed >= 0.03 && spread >= 3 && observed > rate && binomialTail(failures, checks, rate) < 1e-4;
    const limit = rate * 1.5 + 0.01;
    return { bad, fine: !bad && observed <= limit, normal, limit, observed, failures, checks, timeouts, first };
  }
}

export const newState = () => Object.fromEntries(KINDS.map(kind => [kind, { bad: 0, good: 0, missed: 0, last: 0, judged: 0, shared: 0 }]));

const round = (kind, v) => (kind === "slowdown" ? Math.round(v) : Math.round(v * 10000) / 10000);

// Moves one rule of one site forward by one summary. Changes `state` and `events`; returns "opened", "closed" or null.
// shared(): { shared, affected, compared }, asked only when the verdict is bad.
export function applyVerdict({ kind, t, verdict, state, events, shared, historyDays }) {
  const s = state[kind];
  const open = events.find(e => e.kind === kind && !e.end);
  const close = (end, reason) => {
    open.end = new Date(toMs(end));
    open.endReason = reason;
    s.bad = s.good = 0;
    return "closed";
  };
  if (!verdict) {
    s.bad = s.good = 0; // a gap breaks every "in a row"
    s.missed++;
    return open && s.missed >= NO_DATA_END ? close(s.last + 1, "no_data") : null;
  }
  s.missed = 0;
  s.last = t;
  s.judged++;
  const others = verdict.bad ? shared() : null;

  if (open) {
    open.peak = Math.max(open.peak, round(kind, verdict.observed));
    if (others?.shared) {
      open.cause = POSSIBLE_SHARED_CAUSE;
      open.sharedFor = (open.sharedFor ?? 0) + 1; // missing on events of rules version 1
    }
    s.good = verdict.fine ? s.good + 1 : 0;
    if (s.good < END_AFTER[kind]) return null;
    // Fine again compared with today's normal; was it also fine compared with the normal of the start?
    return close(t + 1 - (kind === "slowdown" ? s.good : 0), verdict.observed > open.limit ? "new_normal" : "recovered");
  }

  s.bad = verdict.bad ? s.bad + 1 : 0;
  if (s.bad <= 1 || !s.shared) s.shared = 0; // a new row of bad summaries (or a state saved by rules version 1)
  if (others?.shared) s.shared++; // most hosts at once: remembered as a mark on the event, never a reason to drop it
  if (s.bad < START_AFTER[kind]) return null;

  const previousEnd = events.reduce((max, e) => (e.kind === kind ? Math.max(max, e.end.getTime()) : max), 0);
  events.push({
    kind,
    start: new Date(Math.max(previousEnd, toMs(kind === "slowdown" ? t + 1 - s.bad : verdict.first))),
    detectedAt: new Date(toMs(t + 1)),
    end: null,
    normal: round(kind, verdict.normal),
    limit: round(kind, verdict.limit),
    observed: round(kind, verdict.observed),
    peak: round(kind, verdict.observed),
    ...(kind === "slowdown" ? {} : { failures: verdict.failures, checks: verdict.checks }),
    ...(kind === "server_errors" ? { timeouts: verdict.timeouts } : {}),
    early: historyDays < FULL_HISTORY_DAYS,
    cause: s.shared > 0 ? POSSIBLE_SHARED_CAUSE : null,
    sharedFor: s.shared,
    affected: others.affected,
    compared: others.compared,
    rules: RULES_VERSION
  });
  s.bad = s.good = 0;
  return "opened";
}
