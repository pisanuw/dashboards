// App events: totals from the HintWise platform (pisanuw/claude-built-apps,
// platform/src/analytics/report.ts). Only aggregates arrive: per app and day
// page views, daily visitors and median seconds visible; top events, paths,
// referrers, outbound hosts and event props; signed-in people and model calls
// per app. Nothing is stored here; each request asks the platform.
import { APP_EVENTS_REPORT_SECRET, APP_EVENTS_REPORT_URL } from './config.js';

/** Days from a query value: an integer from 1 to 400, else 30. */
export function eventDays(raw) {
  const n = /^\d{1,3}$/.test(String(raw ?? '')) ? Number(raw) : 30;
  return Math.min(Math.max(n, 1), 400);
}

/**
 * The platform's summary for the last `days`, or { configured: false } when
 * the URL or secret is missing, or { error } when the platform cannot answer.
 */
export async function readAppEvents(days, fetchFn = fetch, env = { url: APP_EVENTS_REPORT_URL, secret: APP_EVENTS_REPORT_SECRET }) {
  if (!env.url || !env.secret) return { configured: false };
  try {
    const res = await fetchFn(`${env.url}?days=${eventDays(days)}`, { headers: { 'x-report-secret': env.secret } });
    if (!res.ok) return { configured: true, error: `The platform answered ${res.status}.` };
    return { configured: true, ...(await res.json()) };
  } catch (err) {
    return { configured: true, error: `The platform could not be reached: ${err.message}` };
  }
}
