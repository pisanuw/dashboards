// The dashboard's API, independent of how it is served. src/server.js wraps
// these for the local Node server; netlify/functions/* wrap the same calls so
// the deployed site and a local run cannot drift apart.

import { DASHBOARD, DEMO } from './config.js';
import { EMPTY_HISTORY, sync } from './sync.js';
import { runTrackedSync } from './sync-status.js';

// `signOut` is true only where the sign-in gate is in front of the page (the
// deployed site with DASHBOARD_PASSWORD set); locally there is nothing to sign
// out of, so the page shows no link.
export function dashboardConfig({ signOut = false } = {}) {
  return { ...DASHBOARD, demo: DEMO, signOut };
}

export async function readDashboardData(store) {
  const [history, latest] = await Promise.all([
    store.read('history', EMPTY_HISTORY),
    store.read('latest', null),
  ]);
  return { history, latest, demo: DEMO };
}

// One sync at a time per process: a second caller joins the one in flight
// rather than starting a competing pass over the same sites. Every run records
// its progress and outcome in the store's `status` document
// (src/sync-status.js), which is what the page reads while it waits.
let inFlight = null;

export function syncing() {
  return Boolean(inFlight);
}

export function runSync({ store, id, trigger = 'manual', ...options } = {}) {
  inFlight ??= runTrackedSync({
    store,
    id,
    trigger,
    run: ({ onProgress }) => sync({ ...options, store, onProgress }),
  }).finally(() => { inFlight = null; });
  return inFlight;
}
