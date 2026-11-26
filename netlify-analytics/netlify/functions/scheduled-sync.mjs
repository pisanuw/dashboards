// Netlify only serves 30 days of analytics, so a day missed is a day lost.
// This runs daily and hands the work to the background function, which gets
// 15 minutes where a scheduled function gets 30 seconds. It goes through the
// same request as the button, so a nightly run shows on the page (and a
// failed one says why), and a run already in progress is joined, not doubled.

import { createStore } from '../../src/store.js';
import { requestSync } from '../../src/sync-status.js';
import { triggerBackgroundSync } from '../lib/shared.mjs';

export default async (req) => {
  const store = await createStore();
  const { started, status } = await requestSync({
    store,
    trigger: 'schedule',
    start: (run) => triggerBackgroundSync(req, run),
  });
  if (started) console.log(`Scheduled sync triggered: run ${status.id}`);
  else if (status.state === 'error') console.error(`Scheduled sync could not start: ${status.error}`);
  else console.log(`Scheduled sync skipped: run ${status.id} is already ${status.state}`);
};

// Cron is UTC, always. 08:15 UTC is just past midnight in
// America/Los_Angeles, the zone TZ pins day boundaries to, so each run sees a
// complete previous day; "@daily" would fire mid-afternoon there and every run
// would be counting a day still in progress. Change this when TZ changes.
export const config = { schedule: '15 8 * * *' };
