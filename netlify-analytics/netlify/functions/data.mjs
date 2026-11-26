import { readDashboardData } from '../../src/api.js';
import { createStore } from '../../src/store.js';
import { isActive, readSyncStatus } from '../../src/sync-status.js';
import { json } from '../lib/shared.mjs';

export default async () => {
  const store = await createStore();
  // The sync runs in another function here, so whether one is under way comes
  // from the status it keeps in the store (src/sync-status.js).
  const [data, status] = await Promise.all([readDashboardData(store), readSyncStatus(store)]);
  return json({ ...data, syncing: isActive(status) });
};

export const config = { path: '/api/data' };
