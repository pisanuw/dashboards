import { eventDays, readAppEvents } from '../../src/events.js';
import { json } from '../lib/shared.mjs';

// Behind the same Basic auth gate as every other path (edge-functions/auth.js).
export default async (req) => json(await readAppEvents(eventDays(new URL(req.url).searchParams.get('days'))));

export const config = { path: '/api/events' };
