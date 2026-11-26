// The sync's status document (src/sync-status.js) and the progress sync()
// reports into it: what the page reads instead of waiting on syncedAt.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SYNC_TIMING, cleanRunRequest, deriveStatus, isActive, readSyncStatus, requestSync, runTrackedSync,
} from '../src/sync-status.js';
import { sync } from '../src/sync.js';
import { runSync } from '../src/api.js';
import { createMockClient } from '../src/mock.js';

function memoryStore(docs = {}) {
  const writes = [];
  return {
    docs,
    writes,
    describe: () => 'memory',
    async read(name, fallback) {
      return name in docs ? structuredClone(docs[name]) : fallback;
    },
    async write(name, value) {
      writes.push([name, structuredClone(value)]);
      docs[name] = structuredClone(value);
    },
  };
}

const T0 = Date.UTC(2026, 10, 26, 16, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const quiet = { warn() {}, log() {} };
const statusWrites = (store) => store.writes.filter(([n]) => n === 'status').map(([, v]) => v);

test('a request records a queued run and hands it to the starter', async () => {
  const store = memoryStore();
  const started = [];
  const result = await requestSync({ store, trigger: 'button', start: (s) => { started.push(s); }, now: () => T0, id: 'run-1' });
  assert.equal(result.started, true);
  assert.deepEqual(result.status, { id: 'run-1', trigger: 'button', state: 'queued', requestedAt: iso(T0) });
  assert.deepEqual(started, [result.status]);
  assert.deepEqual(store.docs.status, result.status);
});

test('a second request joins the run in progress instead of starting another', async () => {
  const running = { id: 'run-1', state: 'running', requestedAt: iso(T0), startedAt: iso(T0), updatedAt: iso(T0 + 10_000), done: 3, total: 9 };
  const store = memoryStore({ status: running });
  let calls = 0;
  const result = await requestSync({ store, start: () => { calls++; }, now: () => T0 + 20_000 });
  assert.equal(result.started, false);
  assert.equal(calls, 0);
  assert.equal(result.status.id, 'run-1');
  const queued = memoryStore({ status: { id: 'q', state: 'queued', requestedAt: iso(T0) } });
  assert.equal((await requestSync({ store: queued, start: () => { calls++; }, now: () => T0 + 5_000 })).started, false);
  assert.equal(calls, 0);
});

test('a run that never started, or went quiet, does not block the next one', async () => {
  const lost = memoryStore({ status: { id: 'old', state: 'queued', requestedAt: iso(T0) } });
  const result = await requestSync({ store: lost, start: () => {}, now: () => T0 + SYNC_TIMING.queueTimeoutMs + 1, id: 'new' });
  assert.equal(result.started, true);
  assert.equal(lost.docs.status.id, 'new');
});

test('a starter that fails is recorded as a failed run, with the reason', async () => {
  const store = memoryStore();
  const result = await requestSync({
    store, now: () => T0, id: 'run-2',
    start: () => { throw new Error('the background function answered HTTP 401'); },
  });
  assert.equal(result.started, false);
  assert.equal(result.status.state, 'error');
  assert.equal(result.status.reason, 'not-started');
  assert.equal(result.status.error, 'Could not start the sync: the background function answered HTTP 401');
  assert.deepEqual(store.docs.status, result.status);
});

test('silence reads as failure: not started, stalled, past the 15-minute limit', () => {
  assert.equal(deriveStatus(null), null);
  assert.equal(deriveStatus(undefined), null);
  const done = { id: 'd', state: 'done', finishedAt: iso(T0) };
  assert.equal(deriveStatus(done, T0 + 86_400_000), done);

  const queued = { id: 'q', state: 'queued', requestedAt: iso(T0) };
  assert.equal(deriveStatus(queued, T0 + 30_000), queued);
  const notStarted = deriveStatus(queued, T0 + 61_000);
  assert.equal(notStarted.state, 'error');
  assert.equal(notStarted.reason, 'not-started');
  assert.match(notStarted.error, /never started.*CRON_SECRET/);

  const running = { id: 'r', state: 'running', startedAt: iso(T0), updatedAt: iso(T0 + 60_000), done: 12, total: 90 };
  assert.equal(deriveStatus(running, T0 + 90_000), running);
  const stalled = deriveStatus(running, T0 + 60_000 + SYNC_TIMING.stallMs + 1);
  assert.equal(stalled.reason, 'stalled');
  assert.match(stalled.error, /after 12 of 90 projects/);

  const long = { ...running, updatedAt: iso(T0 + 16 * 60_000) };
  const timedOut = deriveStatus(long, T0 + 16 * 60_000 + 1000);
  assert.equal(timedOut.reason, 'timed-out');
  assert.match(timedOut.error, /15-minute limit/);

  assert.equal(isActive(running), true);
  assert.equal(isActive(stalled), false);
  assert.equal(isActive(null), false);
});

test('readSyncStatus derives from what is stored', async () => {
  const store = memoryStore({ status: { id: 'q', state: 'queued', requestedAt: iso(T0) } });
  assert.equal((await readSyncStatus(store, T0 + 1000)).state, 'queued');
  assert.equal((await readSyncStatus(store, T0 + 120_000)).state, 'error');
  assert.equal(await readSyncStatus(memoryStore()), null);
});

test('a tracked run reports running, then progress, then done with the counts', async () => {
  const store = memoryStore({ status: { id: 'run-3', state: 'queued', trigger: 'button', requestedAt: iso(T0 - 5000) } });
  let clock = T0;
  const latest = {
    syncedAt: iso(T0),
    sites: { a: { status: 'ok' }, b: { status: 'ok' }, c: { status: 'error' }, d: { status: 'no-analytics' } },
  };
  const result = await runTrackedSync({
    store, id: 'run-3', trigger: 'button', now: () => clock, log: quiet,
    run: async ({ onProgress }) => {
      assert.equal(store.docs.status.state, 'running', 'running is written before the work starts');
      onProgress({ phase: 'projects', total: 4, done: 0 });
      clock += 500; // too soon: kept in memory, not written
      onProgress({ phase: 'projects', total: 4, done: 1 });
      clock += SYNC_TIMING.progressWriteMs;
      onProgress({ phase: 'projects', total: 4, done: 2, throttle: { trips: 1, pausedMs: 2000 } });
      return latest;
    },
  });
  assert.equal(result, latest);
  const writes = statusWrites(store);
  assert.equal(writes[0].state, 'running');
  assert.equal(writes[0].requestedAt, iso(T0 - 5000), 'keeps the time it was asked for');
  assert.ok(writes.some((w) => w.state === 'running' && w.done === 2 && w.throttle?.trips === 1));
  assert.ok(!writes.some((w) => w.done === 1), 'progress is throttled');
  const final = store.docs.status;
  assert.equal(final.state, 'done');
  assert.equal(final.syncedAt, iso(T0));
  assert.deepEqual([final.total, final.done, final.ok, final.failed, final.analyticsOff], [4, 4, 2, 1, 1]);
  assert.ok(final.finishedAt && final.startedAt && final.updatedAt);
});

test('a tracked run that throws is recorded as failed and the error rethrown', async () => {
  const store = memoryStore();
  await assert.rejects(
    runTrackedSync({ store, id: 'run-4', log: quiet, run: async () => { throw new Error('HTTP 401 for https://api.netlify.com/api/v1/sites'); } }),
    /HTTP 401/,
  );
  assert.equal(store.docs.status.state, 'error');
  assert.equal(store.docs.status.reason, 'failed');
  assert.equal(store.docs.status.error, 'HTTP 401 for https://api.netlify.com/api/v1/sites');
  assert.equal(deriveStatus(store.docs.status), store.docs.status, 'a recorded failure stays a failure');
});

test('the heartbeat keeps a long, quiet run from looking stalled', async () => {
  const store = memoryStore();
  await runTrackedSync({
    store, id: 'run-5', log: quiet,
    timing: { ...SYNC_TIMING, heartbeatMs: 10 },
    run: () => new Promise((resolve) => setTimeout(() => resolve({ syncedAt: iso(T0), sites: {} }), 60)),
  });
  const beats = statusWrites(store).filter((w) => w.state === 'running');
  assert.ok(beats.length >= 3, `expected heartbeats, got ${beats.length}`);
  assert.equal(store.docs.status.state, 'done');
});

test('a status write that fails does not fail the sync', async () => {
  const store = memoryStore();
  const warnings = [];
  let first = true;
  store.write = async (name, value) => {
    if (name === 'status' && first) { first = false; throw new Error('blobs unavailable'); }
    store.docs[name] = value;
  };
  const latest = await runTrackedSync({
    store, id: 'run-6', log: { warn: (m) => warnings.push(m) },
    run: async () => ({ syncedAt: iso(T0), sites: { a: { status: 'ok' } } }),
  });
  assert.equal(latest.syncedAt, iso(T0));
  assert.match(warnings[0], /blobs unavailable/);
  assert.equal(store.docs.status.state, 'done');
});

test('only a well-formed id and a known trigger come through from a request body', () => {
  assert.deepEqual(cleanRunRequest({ id: 'mfx-1a2b3c4d', trigger: 'button' }), { id: 'mfx-1a2b3c4d', trigger: 'button' });
  assert.deepEqual(cleanRunRequest({ id: '<script>', trigger: 'evil' }), { id: undefined, trigger: 'manual' });
  assert.deepEqual(cleanRunRequest(null), { id: undefined, trigger: 'manual' });
  assert.deepEqual(cleanRunRequest({ id: 'x'.repeat(65) }), { id: undefined, trigger: 'manual' });
});

test('sync() reports each phase and every project as it goes', async () => {
  const store = memoryStore();
  const seen = [];
  const latest = await sync({ client: createMockClient(), store, log: () => {}, onProgress: (p) => seen.push(structuredClone(p)) });
  assert.equal(seen[0].phase, 'listing');
  assert.deepEqual(seen[1], { phase: 'projects', total: 6, done: 0, ok: 0, failed: 0, analyticsOff: 0 });
  const perProject = seen.filter((p) => p.phase === 'projects' && p.done > 0);
  assert.equal(perProject.length, 6);
  assert.deepEqual(perProject.map((p) => p.done), [1, 2, 3, 4, 5, 6]);
  const last = perProject.at(-1);
  assert.deepEqual([last.ok, last.failed, last.analyticsOff], [5, 0, 1]);
  assert.ok(perProject.every((p) => typeof p.current === 'string' && p.throttle));
  assert.equal(seen.at(-1).phase, 'saving');
  assert.equal(Object.keys(latest.sites).length, 6);
});

test('runSync records the whole run in the status document, and a second caller joins it', async () => {
  const store = memoryStore();
  const a = runSync({ store, id: 'run-7', trigger: 'button', client: createMockClient(), log: () => {} });
  const b = runSync({ store, id: 'other', client: createMockClient(), log: () => {} });
  assert.equal(a, b);
  await a;
  const final = store.docs.status;
  assert.equal(final.id, 'run-7');
  assert.equal(final.state, 'done');
  assert.deepEqual([final.total, final.ok, final.analyticsOff, final.failed], [6, 5, 1, 0]);
  assert.equal(final.syncedAt, store.docs.latest.syncedAt);
});
