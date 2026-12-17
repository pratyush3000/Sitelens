# Monitoring worker (Phase 1A)

Website checks can now run in a separate process (`worker.js`) instead of inside the web service. The web
service stays on Render Free. The worker runs on the smallest paid Render Background Worker (512 MB, 0.5 CPU).

## How it works

```
                 ┌───────────────────────────────── MongoDB Atlas ─────────────────────────────────┐
                 │ sites   logs (TTL)   workerleases   workerstatus   dailyreports   notifications │
                 └──────▲──────────────▲──────────────────▲──────────────▲──────────────▲──────────┘
                        │              │                  │ lease        │ heartbeat    │ claim
  Web (Render Free)     │              │                  │              │              │
  server.js ── API ─────┘  /health reads workerstatus     │              │              │
                                                          │              │              │
  Worker (Render Background Worker)                       │              │              │
  worker.js → lease ──────────────────────────────────────┘              │              │
            → scheduler (every 20s per site, ≤20 at once) → checker → logs + outbox       │
            → alert sender (outbox → email, separate loop)                                │
            → heartbeat every 10s ──────────────────────────────────────┘              │
            → daily reports (one per user, own sites only) ────────────────────────────┘
```

- **Lease**: only the process holding the MongoDB lease (`workerleases`, `_id: "monitor"`) runs checks, saves logs
  and sends alerts. It is renewed every 5 s and expires on the server after 30 s. A process trusts its ownership
  for at most 20 s after its last *successful* renewal (and never past the server-side expiry). When ownership
  ends, in-flight HTTP and DNS requests are cancelled, and nothing more is saved or sent.
- **MONITOR_MODE** decides which process *tries* to get the lease:
  - `embedded` (default): the web service runs the monitor, as before.
  - `worker`: the web service runs no checks; `npm run worker` does.

  Because only the lease holder works, running both at once (for example during a rollout) never doubles checks
  or alerts.
- **Alerts**: DOWN is detected after **2 consecutive** down checks (about 20–40 s after an outage starts). A single
  successful check detects RECOVERED. Timeouts count as neither. The state is rebuilt from recent logs after a
  restart (including the real start of a long outage), so restarts do not re-detect alerts.
- **Alert outbox** (`notifications` collection, see `monitoring/notificationQueue.js`):
  - A check never sends email. It adds one row to the outbox (a single insert) and finishes, so a slow or
    unreachable mail server can never delay or skip checks.
  - A separate loop in the lease holder sends queued alerts, oldest first, a few seconds after they are queued.
    Each email gets 15 s per mail-server step (connect, greeting, idle socket) and 20 s in total.
  - Failed sends are retried after 1, 2, 5 and 15 minutes; after 5 attempts the row is marked `failed`.
    "Owner has no email address" is not retried. Error texts are stored without email addresses.
  - **No duplicates**: each alert has a unique key = type + user + website + outage start (first failed check).
    Re-detecting the same outage (restart, lease handover, a failed write retried on the next check) cannot queue
    it twice. The row is written before the check's log, and the in-memory alert state only moves on once both are
    stored, so a crash in between re-detects the same alert with the same key.
  - **Order**: a RECOVERED email waits while the DOWN email of the same outage is still pending or being sent. If
    that DOWN email failed, expired, or was never queued (outage started before this version), the RECOVERED
    email is sent as an "Outage summary (now recovered)" that gives the start, end and duration and says the DOWN
    alert was not received.
    Waiting uses up no attempts: the RECOVERED email has its own 5 attempts once the DOWN email is settled.
  - **Restarts**: unsent rows stay in MongoDB and the next lease holder sends them. A row left `sending` by a
    process that died is taken over when its 60 s lock expires. Delivery is at-least-once: a crash after the mail
    server accepted an email but before the row was marked `sent` sends it again (rare).
  - Alerts older than 24 hours are marked `expired` instead of being sent. Rows delete themselves after 30 days.
  - **Diagnostics** (internal only): counts by status (`pending`, `sending`, `sent`, `failed`, `expired`) are stored
    in the `workerstatus` record and returned by `GET /admin/notifications` (header `x-admin-key`; disabled
    without `ADMIN_API_KEY`). The public `/health` endpoint does not include them.
- **Daily report**: one email per user, to the user's own address, covering only that user's sites over the
  last 24 hours. It is sent after `REPORT_HOUR:REPORT_MINUTE` **UTC**. A `dailyreports` record is claimed before
  sending, so a restart never sends the same report twice. The trade-off: a crash during sending, or a failed
  send, skips that day's report for that user rather than risking a duplicate.

  **Times in IST (UTC + 5:30):**

  | You want the report at (IST) | Set `REPORT_HOUR` | Set `REPORT_MINUTE` |
  |---|---|---|
  | 02:43 AM (the default, 21:13 UTC) | 21 (or unset) | 13 (or unset) |
  | 09:00 AM | 3 | 30 |
  | 09:00 PM | 15 | 30 |
  | 11:30 PM | 18 | 0 |

  - "One report per day" means per **UTC** day, which runs from 05:30 AM IST to 05:29 AM IST the next morning.
  - If the worker is down at the report time, the report is sent as soon as it is back, but only until 05:29 AM
    IST. After that, that day's report is skipped. With the default time that leaves about 2 h 45 min to catch up.
  - The report always covers the 24 hours before it is sent.
- **Retention**: new logs get `expiresAt = now + LOG_RETENTION_DAYS` (30). MongoDB's TTL monitor deletes them
  after that. Logs written before this change have no `expiresAt`, so they are **never deleted**.

## Deploy (recommended order)

0. **Before deploying, test the lease against a real MongoDB test database** (never production). It uses only a
   `workerleases_it` collection:
   ```
   TEST_MONGO_URI=mongodb://127.0.0.1:27017/sitelens_test npm test
   ```
   Optionally, also against a **separate** Atlas test database (a database name containing `test`) to confirm the
   Atlas server version behaves the same.
1. **Deploy the web service with this code and no new variables.** Merging/pushing to `main` triggers Render's
   automatic deploy. `MONITOR_MODE` defaults to `embedded`, so
   behaviour stays as it is today. The new indexes (`expiresAt` TTL on logs, unique `{userId, date}` on
   dailyreports) are created automatically.
   Check `GET /health`: `monitoring.status` should become `healthy` within about 15 s while the web service is awake.
2. **Create the worker** in Render: *New → Background Worker*, same repository and branch.
   - Build command: `npm install`
   - Start command: `npm run worker`
   - Instance type: Starter (512 MB / 0.5 CPU)
   - Environment: `MONGO_URI`, `EMAIL_USER`, `EMAIL_PASS`, `REPORT_EMAIL`, `EMAIL_SERVICE` (if not gmail),
     `MONITOR_MODE=worker`, and `REPORT_HOUR`/`REPORT_MINUTE` with the **same values as the web service** (if set
     there). Any of the optional tuning variables in `env.example` can also be set.
     JWT and AI keys are **not** needed.
   - Atlas *Network Access* must allow the worker. The current `0.0.0.0/0` rule already does.
   - The worker and the web service now compete for the lease. Only one runs checks.
3. **Switch the web service** to `MONITOR_MODE=worker` (Render redeploys it). On shutdown it releases the lease
   and the worker takes over within about 5 s. From then on, monitoring keeps running while the free web
   service sleeps.
4. Verify:
   - Worker logs show `🔑 Monitoring lease acquired` and no errors.
   - `GET /health` → `monitoring.status: "healthy"`, `configuredMode: "worker"`, `checksLastMinute` ≈ 3 × number of sites.
   - The dashboard keeps showing new checks every 20 s.

## Environment variables

Never paste secret values into docs, chat or tickets. Set them only in Render → service → *Environment*.

| Variable | Web service | Worker | Notes |
|---|---|---|---|
| `MONGO_URI` | required | required | same value for both (secret) |
| `JWT_SECRET` | required | not used | ≥ 32 random characters (secret) |
| `EMAIL_USER` | required | required | Gmail address that sends alerts |
| `EMAIL_PASS` | required | required | Gmail *app password* (secret) |
| `REPORT_EMAIL` | required | required | still checked at startup; customers' reports go to their own email |
| `EMAIL_SERVICE` | optional | optional | default `gmail` |
| `MONITOR_MODE` | `embedded` → `worker` (step 3) | `worker` | |
| `REPORT_HOUR` / `REPORT_MINUTE` | optional | optional, **same as web** | UTC; see the IST table above |
| `SIGNUPS_ENABLED` | leave unset (closed) | not used | create accounts with `scripts/create-user.js` |
| `ADMIN_API_KEY` / `CRON_API_KEY` | optional | not used | endpoints are disabled when unset (secret) |
| `GEMINI_API_KEY` / `OPENROUTER_API_KEY` | optional (AI visibility) | not used | secret |
| `ALLOWED_ORIGINS` | optional | not used | the dashboard needs none |
| `PORT` | set by Render | not used | |
| `LOG_RETENTION_DAYS`, `MONITOR_INTERVAL`, other tuning | optional | optional | defaults are fine for a pilot |

## Customer accounts

Public signups stay closed. Create the account from your own computer (it uses `MONGO_URI` from your `.env`):

```
node scripts/create-user.js --email customer@company.com --username customer1            # dry run
node scripts/create-user.js --email customer@company.com --username customer1 --confirm  # create
node scripts/create-user.js --email customer@company.com --reset-password --confirm      # forgotten password
```

It prints the database name (check it!) and a random password **once**. Send the password privately. Customers
cannot change their own password in the app yet; use `--reset-password` if they need a new one.

## Rollback

- **Back to embedded monitoring (no code change):** set the web service's `MONITOR_MODE=embedded` (or remove it)
  and wait for that deploy to finish, then *Suspend* the worker (worker → Settings → Suspend). The web service
  picks up the lease within about 5 s of the worker releasing it, or at most 30 s after the worker stops.
  Note: the free web service sleeps when idle, and no checks run while it sleeps (same as before Phase 1A).
- **Rolling back the code:** *Suspend* the worker **first**. The old code does not use the lease, so the old web
  service and the new worker would both run checks. Then, on the web service, open *Events*, pick the deploy
  of the previous commit and click *Rollback*. (Render turns off auto-deploy after a manual rollback; turn it
  back on when you are done.)
  The extra collections (`workerleases`, `workerstatus`, `dailyreports`) are harmless and can be dropped.
  The TTL index stays: logs that already have an `expiresAt` are still deleted when it passes. Drop the index
  `expiresAt_1` on `logs` if you want to keep them.

## Operations

- **Health**: the worker has no HTTP port. Watch it through the web service's `GET /health`:
  - `monitoring.status`: `healthy` (heartbeat newer than 90 s), `stale` (worker stopped or lost the database),
    `missing` (never ran), `unknown` (web service cannot reach the database).
  - Top-level `status` is `degraded` when monitoring or the database is not healthy. The HTTP status stays 200.
- **Shutdown**: on SIGTERM the worker stops scheduling, waits up to 20 s for running checks, releases the lease,
  closes MongoDB and exits 0. Render allows 30 s.
- **Crashes**: an uncaught error or failed startup exits with code 1, and Render restarts the worker. Another
  process can take over after the lease expires (≤ 30 s).
- **Database outages**: checks pause while MongoDB is disconnected and resume on reconnect. Overdue sites are
  spread over one interval rather than all firing at once.
- **New / removed sites** are picked up within `SITE_REFRESH_MS` (15 s), or immediately in embedded mode.

## Behaviour changes to be aware of

- DOWN alerts need two consecutive failures (previously one).
- One 15 s budget covers the whole check (HTTP + DNS). Previously a 10 s request timeout applied per request.
- When a site rejects HEAD, the GET fallback now closes the connection as soon as the headers arrive. The recorded
  response time is time-to-headers, so it can be lower than before for those sites.
- Adding a site no longer triggers an immediate check. The first check happens within about 2–15 s.
- `REPORT_EMAIL` no longer receives a report that covers every user's sites. It is still a required variable.
- The monitor no longer writes `reports/*.pdf`, `daily_report_chart.png` or `backup_stats_*.json` to disk.
  PDFs and charts are generated in memory.
- **Monitoring gaps are Unknown time.** A check vouches for the site's state for 3 check intervals (at least 60 s,
  so 60 s at the default 20 s interval). Longer stretches without checks (worker stopped, service asleep,
  database unreachable) count as Unknown, not up or down. Uptime % = up ÷ (up + down), the observed time only.
  `/stats` and the report also return `upMs`, `downMs`, `unknownMs`, `upPercent`, `downPercent`,
  `unknownPercent` and `monitoringGapLabel`. Incidents gain `downMs`, `gapMs` and `gapLabel`.
  `totalDowntimeMs` is now *observed* downtime, so it can be lower than an incident's start-to-recovery
  duration. `uptime` is `null` when a site has checks but none with a known state (only timeouts).
- **Site removal is exact.** `POST /api/remove-site` deletes only the caller's site whose stored URL equals the
  given URL. The match accepts the URL as sent, its normalized form, and, for a root URL only, the old
  slash-less form. Another port, path, path case or query is a different site and is never deleted. There is no
  more hostname fallback. When nothing matches, the response is `404 { success: false, removedSite: false }`
  (previously `200 { success: true }`). An invalid URL returns `400`.
- **Alert emails go through the outbox.** They arrive a few seconds after detection instead of during the check.
  The DOWN email now shows the time of the first failed check. A new `notifications` collection (with its
  indexes) is created automatically on the first start; existing data is not changed.
- **Dashboard refresh** keeps running after temporary errors (it shows "connection problem, retrying…"). A refresh
  without an answer is given up after 15 s and tried again. Only a rejected login logs the user out: `401`, or
  `403` with the message "Invalid or expired token" (what the API sends for an expired login). Any other `403`
  does not. A network error while the page starts no longer deletes the saved login.

## Capacity and cost

- **Worker**: Render Starter Background Worker, $7/month. Checks use little memory. The chart library (canvas) is
  only loaded for the daily report. At 20 checks at a time and 20 s per site, one worker handles a few hundred
  sites with typical response times.
- **Atlas M0 storage is the real limit.** Each site writes about 4,300 logs a day (about 2 MB including indexes),
  so 30-day retention needs about 55–60 MB per site. M0's 512 MB fills at roughly 8 sites. Before adding many sites, do Phase 1B
  (summaries + 7-day raw retention) or upgrade Atlas.

## Phase 1B: summaries before reducing retention (not implemented yet)

1. Add hourly and daily rollups per `{userId, website}` (checks, availability, downtime, latency percentiles,
   status-code counts, SSL days), written by the worker when each hour/day closes and backfilled from raw logs.
2. Switch the 7d/30d dashboard and report ranges to the rollups. Keep raw logs for the 24 h views and incidents.
3. Only then set `LOG_RETENTION_DAYS=7`. Older logs keep their original 30-day `expiresAt`. Logs written before
   Phase 1A have no expiry and need a separate, explicitly approved backfill to give them one.
