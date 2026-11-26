// Local mode (`npm start`, JSON files) end to end: the real server, the demo
// client, a temporary DATA_DIR. No sign-in locally, and the page follows a
// sync through the same /api/sync contract as the deployed site.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server;
let base;
let dataDir;

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  }).on('error', reject);
});

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dashboard-local-'));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, STORE: 'file', DEMO: '1' };
  delete env.DASHBOARD_PASSWORD;
  server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    let out = '';
    server.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.includes('Dashboard:')) resolve();
    });
    server.on('exit', (code) => reject(new Error(`server exited ${code}: ${out}`)));
    setTimeout(() => reject(new Error(`server did not start: ${out}`)), 10_000).unref();
  });
});

after(async () => {
  server?.kill();
  await fs.rm(dataDir, { recursive: true, force: true });
});

async function waitForSync() {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const { status } = await (await fetch(`${base}/api/sync`)).json();
    if (status && status.state !== 'queued' && status.state !== 'running') return status;
    if (Date.now() > deadline) throw new Error(`sync still ${status?.state}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('the page and the API answer with no sign-in, and offer no sign-out', async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="syncStatus"/);
  const config = await (await fetch(`${base}/api/config`)).json();
  assert.equal(config.signOut, false);
  assert.equal(config.demo, true);
  assert.equal((await fetch(`${base}/login`)).status, 404, 'there is no gate locally');
});

test('Sync now answers at once and the run is followed to done through /api/sync', async () => {
  await waitForSync(); // the start-up sync, since the store began empty
  const res = await fetch(`${base}/api/sync`, { method: 'POST' });
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.async, true);
  assert.ok(['queued', 'running'].includes(body.status.state));
  const status = await waitForSync();
  assert.equal(status.state, 'done');
  assert.equal(status.trigger, 'button');
  assert.deepEqual([status.total, status.ok, status.analyticsOff, status.failed], [6, 5, 1, 0]);
  const data = await (await fetch(`${base}/api/data`)).json();
  assert.equal(data.syncing, false);
  assert.equal(data.latest.syncedAt, status.syncedAt);
  const files = await fs.readdir(dataDir);
  for (const f of ['history.json', 'latest.json', 'status.json']) assert.ok(files.includes(f), f);
});
