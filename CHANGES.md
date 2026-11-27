# CHANGES

2026-11-02 [scope] netlify-analytics gains a deployed mode: same code runs locally on JSON files or on Netlify against Blobs.
2026-11-02 [decision] Deploy target is Netlify, not Render: Render's free tier has no durable disk and no reliable cron, Netlify Blobs plus scheduled/background functions covers both.
2026-11-02 [decision] A full sync takes ~40s, over Netlify's 30s scheduled-function cap, so the schedule only triggers a background function (15 min budget).
2026-11-02 [code] src/store.js abstracts storage (file | blobs); src/api.js holds the API so the local server and the functions cannot drift.
2026-11-02 [decision] All settings move to environment variables (see .env.example): site filtering, dashboard ranges/title/rank rows, concurrency, ranking limit.
2026-11-02 [note] Day buckets follow local time and had been following the laptop's zone (Europe/Berlin while travelling). TZ now pinned to America/Los_Angeles; days recorded earlier keep the boundaries they were collected with.
2026-11-02 [decision] Deployed site is gated by HTTP Basic auth in an edge function (DASHBOARD_PASSWORD), since the repo is public and the dashboard covers every project in the account.
2026-11-02 [code] Deployed to Netlify as pisan-analytics (https://pisan-analytics.netlify.app), gated by Basic auth; 41 days of existing history seeded into Blobs.
2026-11-02 [note] Storage auto-detection first keyed on process.env.NETLIFY, which Netlify sets during builds but not in the functions runtime: the deployed site silently used the file store and showed an empty dashboard while the data sat in Blobs. Now keyed on NETLIFY_BLOBS_CONTEXT, and STORE=blobs is set explicitly on the site.
2026-11-02 [note] A background function's 202 is the platform acknowledging the invocation, before any code runs, so CRON_SECRET stops the work but not the invocation; verified over 90s that an unauthorized call writes nothing.
2026-11-02 [decision] Sync schedule is 15 8 * * * (UTC), just past LA midnight so each run sees a complete day, declared only in netlify/functions/scheduled-sync.mjs because a function's own config overrides netlify.toml.
2026-11-02 [code] Added /api/health reporting the store backend, keys and zone the deployed function actually sees.

2026-11-02 [code] Statistics export as JSON: `npm run export` writes to data/exports/, and a Download button in the dashboard saves the same document plus the two raw store files.
2026-11-02 [decision] The export's numbers come from public/stats.js, extracted out of app.js's buildModel so the page and the export compute them once; a second implementation would drift from the screen it claims to describe.
2026-11-02 [note] Exports default into DATA_DIR, which is gitignored: they carry traffic data for every project in the account and the repo is public.

2026-11-11 [note] Netlify Analytics is on for 88/89 projects; only pisan-analytics (the dashboard itself) is off. Pro plan, so Analytics costs nothing per project.
2026-11-11 [note] Projects now serve as <name>.hintwise.org (was .pisan.me); 69 of 89. No code change needed: URLs come from the site record on each sync.
2026-11-11 [note] The analytics API intermittently answers 401 instead of 429, transiently; sync read that as "Analytics off" and reported 28 of 89 projects off when 88 were on.
2026-11-11 [code] Sync reads Analytics on/off from the project record (analytics_instance_id), not from an HTTP status, and retries a refused request with jittered backoff.

2026-11-11 [code] seed.mjs detects loss per (project, day) instead of counting distinct dates, reports both sides, and gains --merge; the old guard compared 50 days to 50 and allowed a push that dropped rows.

2026-11-11 [note] Merged local history into the deployed Blobs store: 2,225 -> 2,363 project-days, recovering 138 rows the throttled syncs never wrote. Nothing dropped.
2026-11-11 [code] A 401 now pauses every analytics request, not just the refused one, doubling per trip; retries give up on a time budget, and the run has a deadline so a throttled sync still writes.
2026-11-11 [code] Throttle stats were set on `latest` after it was written, so the store never got them; set before the write, and shown on the dashboard instead of only in /api/data.
2026-11-11 [note] Deployed runs 11:33 and 11:44 UTC: 88/88 read, throttle stats all zero -- no 401s at all, so the shared gate is deployed but has never yet been exercised in production.

2026-11-17 [code] App events section: /api/events reads the HintWise platform's app-events-report totals (first-party analytics per app, sign-ins and model calls per app) with APP_EVENTS_REPORT_URL/SECRET; hidden when unset

2026-11-17 [note] Deployed 1105bb9 to pisan-analytics through the new Deploy dashboards workflow in claude-built-apps (owner: "deploy dashboards"); README says how. 401 without the password on /, /api/events, /api/data

2026-11-26 [note] Sync now "seems to be stuck" (owner): /api/sync answers 202 when Netlify accepts the background invocation, the job wrote nothing until its final write, and the page only watched latest.syncedAt for up to 15 min, so a failed (token, Blobs), refused (CRON_SECRET), killed or throttled run all showed "Syncing..." with no end. Which one it was on 26 Nov is in the sync-background function log, not visible from outside.
2026-11-26 [code] Syncs record themselves in a `status` store document (queued, running with projects done/total and a 15 s heartbeat, done, error with the reason); GET /api/sync reads it and reports a run that never started (1 min) or went quiet (2 min) as failed; the page polls it and shows the outcome under the title. The button and the nightly run join a run in progress. Local mode uses the same contract.
2026-11-26 [code] HTTP Basic auth replaced by a sign-in page (owner: the popup's password is not saved by the browser): same-origin form with autocomplete username/current-password, ~1 s delay on a wrong password, a 7-day __Host-session cookie (HttpOnly, Secure, SameSite=Lax) signed with HMAC-SHA256 keyed from DASHBOARD_PASSWORD and CRON_SECRET, so no new variable; pages redirect to /login, API paths answer 401 JSON, Sign out link. npm test added (node:test, 43 tests).
2026-11-27 [note] The 26 Nov stuck sync, now reported by the status document: HTTP 401 Access Denied from Netlify's API, so the site's NETLIFY_TOKEN was no longer accepted (revoked or expired). The owner set a new token on the site; sync works (owner, 27 Nov).
2026-11-27 [decision] One Netlify token (owner, "One token"): claude-built-apps' Deploy dashboards workflow sets the site's NETLIFY_TOKEN from its NETLIFY_AUTH_TOKEN before each deploy (claude-built-apps 0cad97c); README variable table updated.
