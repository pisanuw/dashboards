// The actual sync. A background function gets 15 minutes, where a regular
// function gets 10 seconds and a scheduled one 30 -- and a full pass over the
// account takes well over half a minute.
//
// Netlify answers the caller 202 before any of this runs, so nothing here
// reaches the caller directly. What the page sees is the `status` document
// runSync keeps up to date: running with progress, then done or error
// (src/sync-status.js).

import { runSync } from '../../src/api.js';
import { createStore } from '../../src/store.js';
import { cleanRunRequest } from '../../src/sync-status.js';
import { cronSecretOk, json } from '../lib/shared.mjs';

export default async (req) => {
  // The caller has already been told 202 by the platform; this 403 only ends
  // the run and shows up in the logs. Stopping the work is the point. Nothing
  // is written to the status either, so an unauthorised caller cannot touch
  // what the page shows; the run it never started times out as "never
  // started" instead.
  if (!cronSecretOk(req)) {
    console.warn('Background sync refused: missing or wrong CRON_SECRET.');
    return json({ error: 'forbidden' }, 403);
  }
  const { id, trigger } = cleanRunRequest(await req.json().catch(() => null));
  const store = await createStore();
  try {
    const latest = await runSync({ store, id, trigger });
    const ok = Object.values(latest.sites).filter((s) => s.status === 'ok').length;
    console.log(`Sync finished: ${ok}/${Object.keys(latest.sites).length} projects with analytics.`);
    return json({ ok: true, syncedAt: latest.syncedAt });
  } catch (err) {
    // Already recorded in the status document, which is where the page reads it.
    console.error(`Sync failed: ${err.message}`);
    return json({ error: err.message }, 500);
  }
};

// No custom path: /.netlify/ is Netlify's own namespace, and the default URL
// /.netlify/functions/sync-background is exactly what we want to call.
export const config = { background: true };
