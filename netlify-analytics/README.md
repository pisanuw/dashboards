# Netlify Analytics (all projects)

A dashboard that combines Netlify Web Analytics across all of your Netlify projects:
total pageviews, visitors and bandwidth, a per-project breakdown, and merged top pages,
sources, countries and 404s.

Netlify only keeps 30 days of analytics. Each sync saves daily numbers to the store,
so if you sync regularly the dashboard builds up history beyond 30 days (90d / 1y / All).

It runs two ways from the same code: on your laptop against JSON files, or deployed to
Netlify against Netlify Blobs. See [Deploying](#deploying).

## Setup

Requires Node 20.12+.

```sh
npm install
cp .env.example .env    # then paste your token into .env
npm run check           # verifies the token works with the sites and analytics APIs
npm start               # http://localhost:3000
npm test                # node:test suite: sign-in gate, sync status, functions, local server
```

Create the token in Netlify under **User settings > Applications > Personal access tokens**.
It has full access to your account, so keep `.env` private (it is gitignored).

`npm start` syncs automatically when the last sync is more than an hour old; the
**Sync now** button forces one, and the line under the title follows it (projects
done of total, then done or the reason it failed). `npm run demo` runs the
dashboard with fake data (stored separately in `data-demo/`).

## Deploying

```sh
netlify sites:create --name <site-name>   # or `netlify link` to an existing one
netlify env:set NETLIFY_TOKEN      "<personal access token>"
netlify env:set TZ                 "America/Los_Angeles"
netlify env:set DASHBOARD_PASSWORD "<something long>"
netlify env:set CRON_SECRET        "$(openssl rand -hex 32)"
netlify deploy --build --prod
npm run seed -- --site-id=<site id>        # copy existing history up (once)
```

The live site, `pisan-analytics`, is also deployed without a local CLI: in
`pisanuw/claude-built-apps`, Actions -> "Deploy dashboards" (`ref`: a branch,
tag or commit of this repo, default `main`). It runs the same
`netlify deploy --build --prod` with that repo's Netlify token, refuses to
deploy while `DASHBOARD_PASSWORD` is unset, and checks that, signed out, the
page redirects to the sign-in page and the API paths answer 401.

What the deploy consists of:

| Piece | Why |
| --- | --- |
| `public/` as a static site | the dashboard has no build step beyond copying Chart.js in |
| `netlify/functions/data`, `config` | `/api/data` and `/api/config` |
| `netlify/functions/sync` | the **Sync now** button: `POST` starts a run (`202`), `GET` reports its status |
| `netlify/functions/sync-background` | the real sync (a background function gets 15 min) |
| `netlify/functions/scheduled-sync` | the daily cron, which only triggers the above |
| `netlify/edge-functions/auth` | the sign-in page and session cookie in front of everything |
| Netlify Blobs | the store (`history`, `latest`, `status`), because no disk survives a deploy |

A full pass over ~75 projects takes around 40 seconds, which is why the work is split:
a scheduled function is capped at 30 seconds, and a background function at 15 minutes.
The schedule only fires the trigger.

### Following a sync

A background function's `202` arrives before any of its code runs, so the page
cannot learn anything from the request that started it. The run reports itself
instead, in a third store document, `status` (`src/sync-status.js`):

| State | Meaning |
| --- | --- |
| `queued` | asked for; the background function has not reported in yet |
| `running` | started, with progress (projects done of total, throttling) and a heartbeat every 15 s |
| `done` | written, with how many projects were read, failed or have Analytics off |
| `error` | failed, with the reason |

`GET /api/sync` reads it, and reads silence as failure too: a run still queued
after a minute never started (the function refused the request, which means
`CRON_SECRET`, or failed while loading), and a run with no heartbeat for two
minutes, or running past 15 minutes, was stopped. The page polls it every two
seconds while a run is active and shows the result under the title, so a failed
run says why instead of sitting on "Syncing..." Until 26 November 2026 the page
only watched `latest.syncedAt` for up to 15 minutes, and a run that had failed
looked exactly like one still going. A second click, or the nightly schedule,
joins a run already in progress instead of starting another.

### Access

A Netlify site is public by default and this one reports traffic for every project in
the account, so set `DASHBOARD_PASSWORD`. The edge function then gates every path,
including the API and the default `/.netlify/functions/*` URLs, behind a sign-in page.
Leaving it unset leaves the site open.

- `/login` is an ordinary form (a username field, which is only there so password
  managers save the pair, and a `current-password` field), so the browser offers to
  remember the password. A wrong password is answered after about a second.
- The right one sets `__Host-session`: `HttpOnly; Secure; SameSite=Lax; Path=/`,
  `Max-Age` 7 days. Its value is an expiry and an HMAC-SHA256 of it, keyed from
  `DASHBOARD_PASSWORD` and `CRON_SECRET`, so there is nothing else to configure and
  no session store, and changing either secret signs every browser out.
- Signed out, a page request is redirected to `/login` (and back afterwards); an
  API request gets `401` JSON, with no `WWW-Authenticate` header, so no popup.
- **Sign out** in the header (`/logout`) clears the cookie.

It was HTTP Basic auth until 26 November 2026; browsers do not offer to save a
password typed into that popup. `DASHBOARD_USER` is no longer read.

On paid Netlify plans, the built-in site password protection is an alternative; the
edge function works on any plan and needs no dashboard configuration.

`CRON_SECRET` protects the one path the password gate has to let through: the
background sync, which the scheduler calls with no browser and no password.

One wrinkle worth knowing: Netlify answers `202` the moment a background
function is invoked, before any of its code runs. A caller without the secret
still sees `202`, and the function's `403` never reaches them. The secret stops
the *work* -- no API calls, no writes, and a refusal in the function logs --
not the invocation. Triggering an empty run stays possible; achieving anything
with it does not.

### Moving history in and out

```sh
npm run seed -- --site-id=<id>              # data/ -> Blobs
npm run seed -- --site-id=<id> --pull       # Blobs -> data/   (backup, or undo a deploy)
npm run seed -- --site-id=<id> --dry-run    # report, change nothing
```

It refuses to overwrite a history that has more days than the one replacing it unless
you add `--force`, since that is almost always a mistake.

## Exporting

Every number the dashboard shows can be taken out as JSON, from the page or from
the command line.

In the browser, **Download** (next to *Sync now*) offers three files:

| Item | What is in it |
| --- | --- |
| Statistics | the whole dashboard for the range and projects currently shown |
| History (raw) | `history.json` as stored: daily figures per project, every day synced |
| Last sync (raw) | `latest.json` as stored: the rankings Netlify returned at the last sync |

The statistics file follows the view it was taken from, so switching to `7d` or
hiding a project changes what you get, and the totals in the file are the ones
on the tiles. It is built in the page from data already loaded, so it works on
the deployed site too.

From the command line:

```sh
npm run export                       # all history -> data/exports/
npm run export -- --range=30         # a date range, in days ("all" is the default)
npm run export -- --out=/tmp/x       # somewhere else
npm run export -- --stdout | jq .    # to stdout, for piping
npm run export -- --compact          # no indentation
```

The default output directory is inside `DATA_DIR`, which is gitignored: an
export is traffic data for every project in the account and this repo is public.

Both routes go through `public/stats.js`, the same module the page renders
from, so an export and the screen it describes cannot drift apart. The document
looks like this:

```jsonc
{
  "format": "netlify-analytics-export/1",
  "generatedAt": "...",
  "source":     { "syncedAt": "...", "timezone": "...", "rankingWindowDays": 30 },
  "range":      { "label": "30d", "start": "...", "end": "...", "days": 30 },
  "filters":    { "projectsIncluded": 65, "projectsHidden": [] },
  "totals":     { "pageviews": 0, "visitors": 0, "bandwidth": 0, "projectsWithTraffic": 0 },
  "previousPeriod": { "pageviews": 0, "changePercent": { "pageviews": 0 } },
  "daily":      [ { "date": "2026-11-02", "pageviews": 0, "visitors": 0, "bandwidth": 0 } ],
  "projects":   [ { "name": "...", "pageviews": 0, "sharePercent": 0,
                    "daily": [ ... ], "rankings": { "pages": [], "sources": [] } } ],
  "rankings":   { "pages": [], "sources": [], "countries": [], "notFound": [] },
  "excluded":   { "noAnalytics": [ "..." ], "errors": [] }
}
```

`daily` is dense -- every day in the range for every project, zeros included --
so rows line up without a join. `rankings` is always the last 30 days as of the
latest sync, flagged by `source.rankingWindowDays`, and never follows the range.
Projects whose Analytics has since been turned off still appear with their
stored history, marked `"status": "no-analytics"` and with no rankings.

## Configuration

Everything is environment variables, listed in `.env.example`. Locally they come from
`.env`; on Netlify set them with `netlify env:set` (values in `netlify.toml` are
build-scope only and never reach the functions).

| Variable | Default | What it does |
| --- | --- | --- |
| `NETLIFY_TOKEN` | — | personal access token (`NETLIFY_AUTH_TOKEN` also accepted). On pisan-analytics, the Deploy dashboards workflow in pisanuw/claude-built-apps sets it from that repo's `NETLIFY_AUTH_TOKEN` before each deploy, so there is one token to renew; after renewing it, run that workflow once |
| `TZ` | host setting | the zone day boundaries follow — see below |
| `DASHBOARD_PASSWORD` | unset (open) | password for the deployed site's sign-in page |
| `CRON_SECRET` | unset | shared secret guarding the background sync |
| `STORE` | `file`, `blobs` on Netlify | where the two documents live |
| `BLOBS_STORE` | `netlify-analytics` | blob store name |
| `DATA_DIR` | `data` | directory for the `file` store |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | local server |
| `SYNC_DAYS` | `30` | days requested per sync (Netlify serves at most 30) |
| `STALE_MINUTES` | `60` | re-sync on start when the last one is older than this |
| `CONCURRENCY` | `4` | projects fetched at once; each costs 8 requests |
| `RANKING_LIMIT` | `100` | rows kept per ranking |
| `SITE_INCLUDE` / `SITE_EXCLUDE` | unset / unset | which projects to sync |
| `DASHBOARD_TITLE` | `Netlify Analytics` | page heading |
| `DASHBOARD_RANGES` | `7,30,90,365,0` | date-range buttons, in days; `0` is "all" |
| `DASHBOARD_DEFAULT_RANGE` | `30` | which one is selected first |
| `DASHBOARD_RANK_ROWS` | `10` | rows per top-list card |
| `DASHBOARD_WEEKLY_AFTER_DAYS` | `92` | span past which daily points group into weeks |

`SITE_INCLUDE` and `SITE_EXCLUDE` are comma-separated name patterns, case-insensitive,
with `*` as a wildcard. An empty `SITE_INCLUDE` means every project; `SITE_EXCLUDE`
wins over `SITE_INCLUDE`. Filtering happens before any analytics request, so excluded
projects cost nothing.

```sh
SITE_EXCLUDE='test-*,*-scratch' npm run sync
```

### Time zones

A "day" is a local-time day, and the zone decides which day a pageview lands in. Left
alone, that is whatever zone the machine is in — which changes when a laptop travels,
and is UTC on Netlify. Pin `TZ` so a day keeps meaning the same thing:

```sh
netlify env:set TZ America/Los_Angeles
```

The dashboard footer names the zone in use, and says so when your browser is in a
different one. Days recorded before `TZ` was pinned keep whatever boundaries they were
collected with.

## Keeping history

Deployed, `netlify/functions/scheduled-sync` runs daily at 08:15 UTC, which is
just past midnight in `America/Los_Angeles` so each run sees a complete previous
day. Cron is always UTC, so this is the one setting that has to be changed by
hand when `TZ` changes, in `netlify/functions/scheduled-sync.mjs`. (A function's
own `export const config` overrides `netlify.toml`, so the schedule is declared
only there.)

Locally, run a sync once a day so no day falls outside Netlify's 30-day window. With
cron (`crontab -e`), adjusting the paths:

```
15 8 * * * cd /path/to/dashboards/netlify-analytics && /usr/local/bin/node src/sync.js >> data/sync.log 2>&1
```

On macOS, cron needs Full Disk Access if the repo is under `~/Documents` or `~/Desktop`;
a launchd agent is the alternative. Running both the local cron and the deployed
schedule is harmless but pointless — they write to different stores.

## The Projects table

One row per project, one column per analytics feature, sortable by any column (click a
header, click again to reverse). Numbers sort high-to-low first, text A-Z first, and
projects with nothing in a column stay at the bottom either way.

| Column | Follows the date range? |
| --- | --- |
| Project | n/a |
| Pageviews, Share, Visitors, Views/visitor, Bandwidth | yes |
| Top page, Top source, Top country, 404s | no, always the last 30 days (badged `30d`) |

The chosen sort is remembered across reloads, alongside the date range and which projects
are hidden.

## Turning Analytics on and off

`npm run analytics -- status` lists every project and whether Analytics is on,
read straight from the Netlify API (more reliable than inferring it from a failed sync):

```sh
npm run analytics -- status                     # all projects
npm run analytics -- status pull-the-pin-lab    # one project
npm run analytics -- disable <project>...       # one or more projects
npm run analytics -- disable --all --yes        # every project
```

Add `--dry-run` to any of these to see what would change without changing it.
`<project>` is a project name or a site id.

**Enabling has to be done in the Netlify UI.** Netlify refuses to provision the
Analytics add-on over its API (`HTTP 422 Provisioning this addon via API is not
supported`), and the CLI and MCP server go through the same endpoint, so there is no
scripted route. `npm run analytics -- enable <project>` therefore does not enable
anything: it prints the page to open for each project
(`https://app.netlify.com/projects/<project>/analytics`) and exits non-zero.

Disabling works the other way round: the API will delete the add-on, but re-enabling
is a UI trip, so the command says so before it acts.

## Notes and caveats

- Only the project list uses Netlify's official API. The analytics numbers come from the
  **undocumented** API behind the Analytics tab in the Netlify UI
  (`analytics.services.netlify.com/v2/<site_id>/...`). Netlify does not support it and it
  may change; `npm run check` is the quickest way to see whether it still works.
- Projects without Analytics enabled are listed at the bottom of the dashboard and skipped.
  Whether Analytics is on is read from the project record (`analytics_instance_id`), never
  inferred from how the analytics API answers -- see the next point for why.
- The analytics API intermittently refuses a request with **401** rather than 429, with no
  `Retry-After`, and the same request then succeeds seconds later. Each request is retried
  with jittered backoff (`ANALYTICS_RETRIES`). This matters because a 401 used to be read as
  "Analytics is off": on 2026-11-11 the nightly sync reported 28 of 89 projects as having
  Analytics off when 88 of them had it on. What triggers the refusal is not established --
  it is not request volume, and the scheduled run on Netlify hits it far more often than a
  laptop run does.
- "Visitors" is the sum of each project's daily unique visitors, so one person visiting two
  projects (or on two days) counts twice.
- Rankings (pages, sources, countries, 404s) always reflect the last 30 days as of the
  latest sync, because that is all Netlify serves. The date range filter applies to the
  charts, the totals and the daily metrics in the Projects table; the four ranking columns
  in that table are badged `30d` and do not follow it.

## Files

| Path | Purpose |
| --- | --- |
| `src/config.js` | Every setting, read from the environment |
| `src/store.js` | Where the data lives: JSON files or Netlify Blobs |
| `src/api.js` | The API itself, independent of how it is served |
| `src/export.js` | Builds the JSON export (`npm run export`) |
| `src/netlify.js` | API client (sites + analytics) |
| `src/sync.js` | Fetches every project and merges into the store (`npm run sync`) |
| `src/sync-status.js` | The `status` document a run keeps, and what silence means |
| `src/server.js` | Local server: dashboard + `/api/*` |
| `src/check.js` | Token / API sanity check |
| `src/analytics.js` | Reports / changes which projects have Analytics on |
| `src/mock.js` | Fake data for `npm run demo` |
| `scripts/build.mjs` | Copies Chart.js into `public/vendor/` for the static deploy |
| `scripts/seed.mjs` | Moves history between `data/` and Blobs |
| `netlify/functions/` | The deployed API and the scheduled sync |
| `netlify/edge-functions/auth.js` | The sign-in page and session cookie in front of the site |
| `public/stats.js` | The statistics, shared by the page and the export |
| `public/` | Dashboard (Chart.js, no build step) |
| `test/` | `npm test` (node:test): the gate, the sync status, the functions, local mode |

## App events (HintWise first-party analytics)

When `APP_EVENTS_REPORT_URL` and `APP_EVENTS_REPORT_SECRET` are set on the site, the dashboard adds an
**App events** section from the HintWise platform (`pisanuw/claude-built-apps`, `app-events-report`):

- per app with the first-party script (`hw-events.js`): visitors per day, page views, median seconds
  visible, mobile share, errors;
- per app: top events, pages, referrers, outbound links and event details;
- for every HintWise app: people who used it signed in, and Claude calls on the owner's key (count,
  failures, cost, cached share of the input).

Only totals cross over; nothing is stored here. `/api/events?days=N` (1-400) is behind the same
sign-in as the rest. The claude-built-apps "Supabase admin" workflow (`report-secret on`) creates the
secret and sets both variables; the site then needs a deploy for its functions to see them.

