// Helpers shared by the dashboard's Netlify functions.

import { CRON_SECRET } from '../../src/config.js';

export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

// The background sync is reachable at its own URL, which the edge auth gate
// deliberately does not cover (the scheduler is not a browser and has no
// password). A shared secret is what keeps it from being a free "run this
// expensive job" button for anyone who guesses the path.
//
// Note what this can and cannot do. Netlify answers 202 the moment a
// background function is invoked, before any of its code runs, so a caller
// without the secret still sees 202 and the function's own 403 reaches nobody.
// What the check stops is the work: no API calls, no writes. Invoking it
// remains possible; accomplishing anything with it does not.
export function cronSecretOk(req) {
  if (!CRON_SECRET) return true; // Nothing configured: nothing to check.
  const header = req.headers.get('x-cron-secret') || '';
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  return timingSafeEqual(header || bearer, CRON_SECRET);
}

// Compares without leaking the position of the first mismatch through timing.
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Asks the background sync to start, passing the run's id so the job records
// its progress under the status the page is already watching. It answers 202
// straight away and keeps running for up to 15 minutes, which a 30-second
// scheduled function cannot. The timeout keeps a hung invocation inside the
// calling function's own ~10 seconds, so it fails with a reason instead.
export async function triggerBackgroundSync(req, { id, trigger } = {}, { fetchFn = fetch, timeoutMs = 8000 } = {}) {
  const url = new URL('/.netlify/functions/sync-background', req.url);
  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(CRON_SECRET ? { 'x-cron-secret': CRON_SECRET } : {}),
    },
    body: JSON.stringify({ id, trigger }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  // 202 means "accepted for execution", not "it worked" -- the job's own
  // result lands in the status document and the function logs. Anything else
  // means the invocation itself failed, which is worth reporting.
  if (!res.ok && res.status !== 202) {
    throw new Error(`the background function answered HTTP ${res.status}`);
  }
  return url.toString();
}
