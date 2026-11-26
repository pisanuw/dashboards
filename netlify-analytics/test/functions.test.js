// The deployed sync path, function by function, against the file store and
// the demo client: the button's POST, the status the page polls, the
// background job, the nightly trigger, and /api/data and /api/config.
// Settings are read at import, so they are set before anything is imported.

import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dashboard-functions-'));
Object.assign(process.env, { STORE: 'file', DATA_DIR: dataDir, CRON_SECRET: 'test-cron-secret', DEMO: '1' });
delete process.env.DASHBOARD_PASSWORD;

const { default: syncFn } = await import('../netlify/functions/sync.mjs');
const { default: backgroundFn } = await import('../netlify/functions/sync-background.mjs');
const { default: scheduledFn } = await import('../netlify/functions/scheduled-sync.mjs');
const { default: dataFn } = await import('../netlify/functions/data.mjs');
const { default: configFn } = await import('../netlify/functions/config.mjs');
const { triggerBackgroundSync } = await import('../netlify/lib/shared.mjs');

const SITE = 'https://pisan-analytics.netlify.app';
const realFetch = globalThis.fetch;
let calls = [];
let answer = () => new Response(null, { status: 202 });

beforeEach(async () => {
  await fs.rm(path.join(dataDir, 'status.json'), { force: true });
  calls = [];
  answer = () => new Response(null, { status: 202 });
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return answer(url, init);
  };
});
after(async () => {
  globalThis.fetch = realFetch;
  await fs.rm(dataDir, { recursive: true, force: true });
});

const post = (p, init = {}) => new Request(SITE + p, { method: 'POST', ...init });
const get = (p) => new Request(SITE + p);
const readStatus = async () => JSON.parse(await fs.readFile(path.join(dataDir, 'status.json'), 'utf8'));

test('POST /api/sync starts the background job with the secret and the run id, and answers 202', async () => {
  const res = await syncFn(post('/api/sync'));
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.async, true);
  assert.equal(body.started, true);
  assert.equal(body.status.state, 'queued');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${SITE}/.netlify/functions/sync-background`);
  assert.equal(calls[0].init.headers['x-cron-secret'], 'test-cron-secret');
  assert.deepEqual(JSON.parse(calls[0].init.body), { id: body.status.id, trigger: 'button' });
  assert.ok(calls[0].init.signal, 'the invocation has a timeout');

  const again = await (await syncFn(post('/api/sync'))).json();
  assert.equal(again.started, false, 'a second click joins the queued run');
  assert.equal(again.status.id, body.status.id);
  assert.equal(calls.length, 1);

  const polled = await (await syncFn(get('/api/sync'))).json();
  assert.equal(polled.status.id, body.status.id);
  assert.equal(polled.status.state, 'queued');
});

test('a background job that cannot be invoked is a failed sync with the reason, not a spinner', async () => {
  answer = () => new Response('nope', { status: 401 });
  const res = await syncFn(post('/api/sync'));
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.status.state, 'error');
  assert.match(body.error, /Could not start the sync: the background function answered HTTP 401/);
  assert.equal((await readStatus()).state, 'error');
});

test('a hung invocation fails inside the function\'s own time limit', async () => {
  globalThis.fetch = realFetch;
  // AbortSignal.timeout's timer does not hold the event loop open; this does.
  const hang = async (url, init) => new Promise((resolve, reject) => {
    const hold = setTimeout(resolve, 5000);
    init.signal.addEventListener('abort', () => { clearTimeout(hold); reject(init.signal.reason); });
  });
  await assert.rejects(triggerBackgroundSync(get('/api/sync'), { id: 'x', trigger: 'button' }, { fetchFn: hang, timeoutMs: 20 }), /timeout|aborted/i);
});

test('other methods on /api/sync are refused', async () => {
  assert.equal((await syncFn(new Request(`${SITE}/api/sync`, { method: 'DELETE' }))).status, 405);
});

test('the background job without CRON_SECRET does nothing, and leaves the status alone', async () => {
  const res = await backgroundFn(post('/.netlify/functions/sync-background', { body: JSON.stringify({ id: 'forged', trigger: 'button' }) }));
  assert.equal(res.status, 403);
  await assert.rejects(readStatus(), { code: 'ENOENT' });
  const wrong = await backgroundFn(post('/.netlify/functions/sync-background', { headers: { 'x-cron-secret': 'guess' } }));
  assert.equal(wrong.status, 403);
});

test('the background job runs the sync and records it as done under the button\'s run id', async () => {
  const queued = await (await syncFn(post('/api/sync'))).json();
  const { id } = queued.status;
  const res = await backgroundFn(post('/.netlify/functions/sync-background', {
    headers: { 'x-cron-secret': 'test-cron-secret', 'content-type': 'application/json' },
    body: calls[0].init.body,
  }));
  assert.equal(res.status, 200);
  const status = await readStatus();
  assert.equal(status.id, id);
  assert.equal(status.trigger, 'button');
  assert.equal(status.state, 'done');
  assert.equal(status.requestedAt, queued.status.requestedAt);
  assert.deepEqual([status.total, status.ok, status.failed, status.analyticsOff], [6, 5, 0, 1]);

  const data = await (await dataFn(get('/api/data'))).json();
  assert.equal(data.syncing, false);
  assert.equal(data.latest.syncedAt, status.syncedAt);
  const polled = await (await syncFn(get('/api/sync'))).json();
  assert.equal(polled.status.state, 'done');
});

test('/api/data says a sync is under way while one is queued or running', async () => {
  await syncFn(post('/api/sync'));
  assert.equal((await (await dataFn(get('/api/data'))).json()).syncing, true);
});

test('the nightly trigger goes through the same request, and joins a run in progress', async () => {
  const req = new Request(`${SITE}/.netlify/functions/scheduled-sync`, { method: 'POST', body: '{"next_run":"x"}' });
  const logged = [];
  const log = console.log;
  console.log = (m) => logged.push(m);
  try {
    await scheduledFn(req);
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0].init.body).trigger, 'schedule');
    assert.equal((await readStatus()).trigger, 'schedule');
    await scheduledFn(req);
    assert.equal(calls.length, 1, 'not invoked twice');
  } finally {
    console.log = log;
  }
  assert.match(logged[0], /Scheduled sync triggered/);
  assert.match(logged[1], /skipped/);
});

test('/api/config offers sign-out only where the password gate is on', async () => {
  assert.equal((await (await configFn()).json()).signOut, false);
  process.env.DASHBOARD_PASSWORD = 'set';
  try {
    assert.equal((await (await configFn()).json()).signOut, true);
  } finally {
    delete process.env.DASHBOARD_PASSWORD;
  }
});
