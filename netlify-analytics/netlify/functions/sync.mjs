// The dashboard's "Sync now" button. POST asks for a sync and answers at once
// (a full pass takes longer than a request may: this function has about 10
// seconds, the background one 15 minutes); GET reports how the latest sync is
// going, which the page polls until it is done or has failed.

import { createStore } from '../../src/store.js';
import { readSyncStatus, requestSync } from '../../src/sync-status.js';
import { json, triggerBackgroundSync } from '../lib/shared.mjs';

export default async (req) => {
  const store = await createStore();
  if (req.method === 'GET') return json({ status: await readSyncStatus(store) });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  try {
    const result = await requestSync({
      store,
      trigger: 'button',
      start: (status) => triggerBackgroundSync(req, status),
    });
    if (result.status.state === 'error') return json({ ok: false, async: true, ...result, error: result.status.error }, 502);
    return json({ ok: true, async: true, ...result }, 202);
  } catch (err) {
    return json({ error: err.message }, 502);
  }
};

export const config = { path: '/api/sync' };
