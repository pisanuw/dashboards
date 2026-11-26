// What the latest sync is doing, so the page can say so.
//
// Deployed, a sync runs in a background function: /api/sync answers as soon
// as Netlify accepts the invocation, before any work is done, and nothing the
// job does reaches the page except through the store. Until 26 Nov 2026 the
// page could only watch latest.syncedAt and wait. A run that failed (a token
// the API rejects, a Blobs error), was refused (CRON_SECRET), was stopped at
// the platform's 15-minute limit, or was merely slow while the analytics
// service throttled it all looked the same: "Syncing..." for 15 minutes, then
// an alert that it "may still finish". That is the sync the owner saw stuck.
//
// So the job now records itself in a third document, `status`:
//
//   queued   requested; the background function has not reported in yet
//   running  started; carries progress (projects done of total) and a heartbeat
//   done     finished and written
//   error    failed, with the reason
//
// and deriveStatus() reads silence as failure too: a queued run that never
// started, or a running one whose heartbeat stopped, is reported as an error
// instead of being left spinning.

export const SYNC_TIMING = {
  // A background function starts within seconds; a minute without it reporting
  // in means it is not coming (refused, or failed while loading).
  queueTimeoutMs: 60_000,
  // The heartbeat runs on its own timer, so it keeps beating through the long
  // pauses a throttled run spends waiting on the analytics service.
  heartbeatMs: 15_000,
  // Eight missed heartbeats: the function was stopped or crashed.
  stallMs: 120_000,
  // Netlify stops a background function at 15 minutes.
  maxRunMs: 15.5 * 60_000,
  // Progress is written at most this often, not once per project.
  progressWriteMs: 2_000,
};

const ACTIVE = new Set(['queued', 'running']);
const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TRIGGERS = new Set(['button', 'schedule', 'startup', 'manual']);

export const isActive = (status) => Boolean(status && ACTIVE.has(status.state));

export function newRunId(now = Date.now()) {
  return `${now.toString(36)}-${globalThis.crypto.randomUUID().slice(0, 8)}`;
}

// Only what a caller of the background function may choose; anything else is
// replaced, so a request body cannot put arbitrary text into the status.
export function cleanRunRequest(body) {
  return {
    id: typeof body?.id === 'string' && RUN_ID.test(body.id) ? body.id : undefined,
    trigger: TRIGGERS.has(body?.trigger) ? body.trigger : 'manual',
  };
}

const ms = (iso) => Date.parse(iso) || 0;

// The stored status, with a run that has gone quiet reported as failed.
export function deriveStatus(status, now = Date.now(), timing = SYNC_TIMING) {
  if (!isActive(status)) return status ?? null;
  const failed = (reason, error) => ({ ...status, state: 'error', reason, error });
  if (status.state === 'queued' && now - ms(status.requestedAt) > timing.queueTimeoutMs) {
    return failed('not-started',
      'The background sync never started. Netlify accepted the request, but the job did not report in ' +
      'within a minute: it refused the request (CRON_SECRET) or failed while loading. ' +
      'The sync-background function log says which.');
  }
  if (status.state === 'running') {
    if (now - ms(status.startedAt) > timing.maxRunMs) {
      return failed('timed-out',
        `The sync ran past Netlify's 15-minute limit for a background function and was stopped ` +
        `after ${status.done ?? 0} of ${status.total ?? '?'} projects; nothing from that run was saved.`);
    }
    if (now - ms(status.updatedAt || status.startedAt) > timing.stallMs) {
      return failed('stalled',
        `The sync stopped reporting progress after ${status.done ?? 0} of ${status.total ?? '?'} projects: ` +
        'the background function crashed or was stopped, and nothing from that run was saved. ' +
        'The sync-background function log has the details.');
    }
  }
  return status;
}

export async function readSyncStatus(store, now = Date.now()) {
  return deriveStatus(await store.read('status', null), now);
}

// Asks for a sync. A run already queued or running is joined, not doubled:
// two passes over the same projects would only trip the throttle sooner.
// `start` hands the run to whatever executes it (the background function
// deployed, the same process locally); if it throws, the run is recorded as
// failed right away.
export async function requestSync({ store, trigger = 'button', start, now = () => Date.now(), id = newRunId(now()) }) {
  const current = await readSyncStatus(store, now());
  if (isActive(current)) return { started: false, status: current };

  let status = { id, trigger, state: 'queued', requestedAt: new Date(now()).toISOString() };
  await store.write('status', status);
  try {
    await start(status);
  } catch (err) {
    status = {
      ...status,
      state: 'error',
      reason: 'not-started',
      finishedAt: new Date(now()).toISOString(),
      error: `Could not start the sync: ${err.message}`,
    };
    await store.write('status', status);
    return { started: false, status };
  }
  return { started: true, status };
}

const count = (sites, state) => sites.filter((s) => s.status === state).length;

// Runs one sync and keeps the status document up to date while it does:
// running with progress, a heartbeat, then done or error. `run` receives an
// onProgress callback and resolves to the `latest` document it wrote.
// Rethrows a failure after recording it, so the caller can log it too.
export async function runTrackedSync({
  store,
  run,
  id = newRunId(),
  trigger = 'manual',
  now = () => Date.now(),
  timing = SYNC_TIMING,
  log = console,
}) {
  const iso = () => new Date(now()).toISOString();
  const previous = await store.read('status', null).catch(() => null);
  const status = {
    id,
    trigger,
    state: 'running',
    requestedAt: previous?.id === id && previous.requestedAt ? previous.requestedAt : iso(),
    startedAt: iso(),
    phase: 'starting',
    done: 0,
    total: null,
    ok: 0,
    failed: 0,
    analyticsOff: 0,
  };

  // Writes go out one at a time and in order, each with the state as it was
  // when asked for, so a slow write cannot land after a later one.
  let writing = Promise.resolve();
  let lastWrite = 0;
  const save = () => {
    status.updatedAt = iso();
    lastWrite = now();
    const snapshot = { ...status };
    writing = writing
      .then(() => store.write('status', snapshot))
      .catch((err) => log.warn(`Could not record the sync status: ${err.message}`));
    return writing;
  };

  await save();
  const heartbeat = setInterval(save, timing.heartbeatMs);
  heartbeat.unref?.();
  const onProgress = (progress) => {
    Object.assign(status, progress);
    if (now() - lastWrite >= timing.progressWriteMs) save();
  };

  try {
    const latest = await run({ onProgress });
    const sites = Object.values(latest?.sites || {});
    Object.assign(status, {
      state: 'done',
      phase: 'done',
      finishedAt: iso(),
      syncedAt: latest?.syncedAt ?? null,
      total: sites.length,
      done: sites.length,
      ok: count(sites, 'ok'),
      failed: count(sites, 'error'),
      analyticsOff: count(sites, 'no-analytics'),
      current: undefined,
    });
    return latest;
  } catch (err) {
    Object.assign(status, { state: 'error', reason: 'failed', finishedAt: iso(), error: err.message || String(err) });
    throw err;
  } finally {
    clearInterval(heartbeat);
    await save();
  }
}
