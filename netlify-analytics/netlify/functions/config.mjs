import { dashboardConfig } from '../../src/api.js';
import { json } from '../lib/shared.mjs';

// Deployed, the sign-in gate (edge-functions/auth.js) is on exactly when
// DASHBOARD_PASSWORD is set, so that is when the page offers to sign out.
export default async () => json(dashboardConfig({ signOut: Boolean(process.env.DASHBOARD_PASSWORD) }));

export const config = { path: '/api/config' };
