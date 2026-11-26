// The sign-in gate (netlify/edge-functions/auth.js), run under Node: it uses
// only Web APIs, so the module Netlify runs at the edge is the one tested.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as gate from '../netlify/edge-functions/auth.js';

const PASSWORD = 'correct horse battery staple';
const SECRET = 'cron-secret-for-tests';
const BASE = 'https://pisan-analytics.netlify.app';
const NOW = Date.UTC(2026, 10, 26, 12);
const env = (vars) => (name) => vars[name];
const ENV = env({ DASHBOARD_PASSWORD: PASSWORD, CRON_SECRET: SECRET });
const DAY_MS = 86_400_000;

async function run(path, { method = 'GET', headers = {}, body, vars = ENV, now = NOW } = {}) {
  const slept = [];
  const request = new Request(BASE + path, { method, headers, body });
  const res = await gate.handle(request, { env: vars, now: () => now, sleep: async (ms) => { slept.push(ms); } });
  return { res, slept };
}

const form = (fields) => new URLSearchParams({ username: 'owner', next: '/', ...fields });
const sameOrigin = { origin: BASE, 'sec-fetch-site': 'same-origin' };
const signIn = (password = PASSWORD, fields = {}, opts = {}) =>
  run('/login', { method: 'POST', body: form({ password, ...fields }), headers: sameOrigin, ...opts });
const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];
const withCookie = (cookie) => ({ headers: { cookie } });

test('no DASHBOARD_PASSWORD: the site stays open, as before', async () => {
  for (const path of ['/', '/api/data', '/login']) {
    const { res } = await run(path, { vars: env({}) });
    assert.equal(res, undefined, path);
  }
});

test('signed out, a page request is redirected to the sign-in page', async () => {
  const home = (await run('/')).res;
  assert.equal(home.status, 302);
  assert.equal(home.headers.get('location'), '/login');
  const asset = (await run('/app.js?v=2')).res;
  assert.equal(asset.status, 302);
  assert.equal(asset.headers.get('location'), '/login?next=%2Fapp.js%3Fv%3D2');
});

test('signed out, every API path answers 401 JSON and never asks for Basic auth', async () => {
  const cases = [
    ['/api/data', 'GET'], ['/api/events?days=30', 'GET'], ['/api/config', 'GET'], ['/api/health', 'GET'],
    ['/api/sync', 'GET'], ['/api/sync', 'POST'], ['/.netlify/functions/data', 'GET'], ['/anything', 'POST'],
  ];
  for (const [path, method] of cases) {
    const { res } = await run(path, { method });
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.equal(res.headers.get('www-authenticate'), null, 'a Basic challenge would bring the popup back');
    assert.equal((await res.json()).login, '/login');
  }
});

test('the old Basic credentials no longer get in', async () => {
  const basic = `Basic ${btoa(`admin:${PASSWORD}`)}`;
  const { res } = await run('/api/data', { headers: { authorization: basic } });
  assert.equal(res.status, 401);
});

test('the sign-in page is a form a password manager can save', async () => {
  const { res } = await run('/login');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.match(res.headers.get('content-security-policy'), /form-action 'self'/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const html = await res.text();
  assert.match(html, /<form id="login-form" method="post" action="\/login">/);
  assert.match(html, /name="username"[^>]*autocomplete="username"/);
  assert.match(html, /type="password" autocomplete="current-password"/);
  assert.doesNotMatch(html, /<script/);
});

test('a wrong password is refused after a delay and sets no cookie', async () => {
  const { res, slept } = await signIn('not it');
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.ok(slept.length === 1 && slept[0] >= gate.WRONG_PASSWORD_DELAY_MS, `slept ${slept}`);
  const html = await res.text();
  assert.match(html, /role="alert">That password is not right/);
  assert.match(html, /value="owner"/, 'the username is kept for the retry');
});

test('an empty, oversized or non-form sign-in is refused the same way', async () => {
  assert.equal((await signIn('')).res.status, 401);
  assert.equal((await signIn('x'.repeat(2000))).res.status, 401);
  const json = await run('/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }), headers: { ...sameOrigin, 'content-type': 'application/json' } });
  assert.equal(json.res.status, 401);
  const huge = await run('/login', { method: 'POST', body: form({ password: PASSWORD }), headers: { ...sameOrigin, 'content-length': '100000' } });
  assert.equal(huge.res.status, 413);
});

test('the right password sets a week-long HttpOnly, Secure, SameSite=Lax session cookie', async () => {
  const { res, slept } = await signIn();
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
  assert.deepEqual(slept, []);
  const setCookie = res.headers.get('set-cookie');
  const parts = setCookie.split(';').map((p) => p.trim());
  assert.match(parts[0], /^__Host-session=\d+\.[A-Za-z0-9_-]{43}$/);
  for (const attr of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', `Max-Age=${7 * 24 * 3600}`]) {
    assert.ok(parts.includes(attr), `${attr} in ${setCookie}`);
  }
  assert.ok(!/domain=/i.test(setCookie));
  const expiry = Number(parts[0].split('=')[1].split('.')[0]);
  assert.equal(expiry, Math.floor(NOW / 1000) + gate.MAX_AGE_S);
});

test('the session opens every gated path for a week, then stops', async () => {
  const cookie = cookieOf((await signIn()).res);
  for (const path of ['/', '/app.js', '/api/data', '/api/sync', '/.netlify/functions/health']) {
    assert.equal((await run(path, withCookie(cookie))).res, undefined, path);
  }
  assert.equal((await run('/api/sync', { method: 'POST', ...withCookie(cookie) })).res, undefined);
  const nearlyAWeek = NOW + 7 * DAY_MS - 60_000;
  assert.equal((await run('/', { ...withCookie(cookie), now: nearlyAWeek })).res, undefined);
  const afterAWeek = NOW + 7 * DAY_MS + 1000;
  assert.equal((await run('/', { ...withCookie(cookie), now: afterAWeek })).res.status, 302);
  assert.equal((await run('/api/data', { ...withCookie(cookie), now: afterAWeek })).res.status, 401);
});

test('a forged, altered or foreign cookie is refused', async () => {
  const cookie = cookieOf((await signIn()).res);
  const [name, value] = cookie.split('=');
  const [expiry, sig] = value.split('.');
  const flip = (s, i) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);
  const forged = [
    `${name}=${Number(expiry) + 3600}.${sig}`, // a later expiry with the old signature
    `${name}=${expiry}.${flip(sig, 5)}`,
    `${name}=${expiry}.${sig.slice(0, 42)}`,
    `${name}=${expiry}`,
    `${name}=`,
    `session=${value}`, // the right value under another name
    `${name}=${Math.floor(NOW / 1000) + 30 * 86400}.${sig}`,
  ];
  for (const c of forged) assert.equal((await run('/api/data', withCookie(c))).res.status, 401, c);
});

test('changing the password, or CRON_SECRET, signs everyone out', async () => {
  const cookie = cookieOf((await signIn()).res);
  const newPassword = env({ DASHBOARD_PASSWORD: 'a new password', CRON_SECRET: SECRET });
  assert.equal((await run('/api/data', { ...withCookie(cookie), vars: newPassword })).res.status, 401);
  const newSecret = env({ DASHBOARD_PASSWORD: PASSWORD, CRON_SECRET: 'rotated' });
  assert.equal((await run('/api/data', { ...withCookie(cookie), vars: newSecret })).res.status, 401);
  assert.equal((await run('/api/data', withCookie(cookie))).res, undefined, 'still fine with the original secrets');
});

test('after signing in the browser goes back where it was, and only to this site', async () => {
  const cases = [
    ['/api/data?days=7', '/api/data?days=7'],
    ['/?range=90', '/?range=90'],
    ['//evil.example/', '/'],
    ['/\\evil.example', '/'],
    ['https://evil.example/', '/'],
    ['/\t/evil.example', '/'],
    ['javascript:alert(1)', '/'],
    ['/login', '/'],
    ['/logout', '/'],
    ['', '/'],
  ];
  for (const [next, expected] of cases) {
    const { res } = await signIn(PASSWORD, { next });
    assert.equal(res.headers.get('location'), expected, JSON.stringify(next));
  }
});

test('the sign-in page carries `next` through, escaped', async () => {
  const { res } = await run('/login?next=%2Fapi%2Fdata%3Fdays%3D7');
  assert.match(await res.text(), /name="next" value="\/api\/data\?days=7"/);
  const html = gate.loginPage({ next: '/"><script>alert(1)</script>', username: '<b>' });
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /value="\/&quot;&gt;&lt;script&gt;/);
  assert.match(html, /value="&lt;b&gt;"/);
});

test('signed in, the sign-in page sends the browser straight on', async () => {
  const cookie = cookieOf((await signIn()).res);
  const { res } = await run('/login?next=%2F%3Frange%3D7', withCookie(cookie));
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/?range=7');
});

test('a sign-in posted from another site is refused', async () => {
  const body = form({ password: PASSWORD });
  const crossSite = await run('/login', { method: 'POST', body, headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } });
  assert.equal(crossSite.res.status, 403);
  assert.equal(crossSite.res.headers.get('set-cookie'), null);
  const otherOrigin = await run('/login', { method: 'POST', body: form({ password: PASSWORD }), headers: { origin: 'https://evil.example' } });
  assert.equal(otherOrigin.res.status, 403);
  // Some browsers send Origin: null for a same-origin form under a strict
  // referrer policy; that is still allowed.
  const nullOrigin = await run('/login', { method: 'POST', body: form({ password: PASSWORD }), headers: { origin: 'null' } });
  assert.equal(nullOrigin.res.status, 303);
});

test('signing out clears the cookie and says so', async () => {
  const cookie = cookieOf((await signIn()).res);
  const { res } = await run('/logout', withCookie(cookie));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/login?signed-out');
  const cleared = res.headers.get('set-cookie');
  assert.match(cleared, /^__Host-session=;/);
  assert.match(cleared, /Max-Age=0/);
  const page = await (await run('/login?signed-out')).res.text();
  assert.match(page, /You are signed out\./);
});

test('other methods on /login are refused', async () => {
  assert.equal((await run('/login', { method: 'PUT', body: 'x' })).res.status, 405);
});

test('the scheduled sync path stays outside the gate, and nothing else under /.netlify/ does', () => {
  assert.equal(gate.config.path, '/*');
  const excluded = [gate.config.excludedPath].flat();
  assert.deepEqual(excluded, ['/.netlify/functions/sync-background']);
});

test('password and byte comparisons', async () => {
  const key = await gate.sessionKey(PASSWORD, SECRET);
  assert.equal(await gate.passwordMatches(key, PASSWORD, PASSWORD), true);
  assert.equal(await gate.passwordMatches(key, `${PASSWORD} `, PASSWORD), false);
  assert.equal(await gate.passwordMatches(key, 'short', PASSWORD), false);
  assert.equal(gate.equalBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2])), true);
  assert.equal(gate.equalBytes(new Uint8Array([1, 2]), new Uint8Array([1, 3])), false);
  assert.equal(gate.equalBytes(new Uint8Array([1]), new Uint8Array([1, 2])), false);
  assert.equal(gate.readCookie('a=1; __Host-session=abc; b=2', '__Host-session'), 'abc');
  assert.equal(gate.readCookie('', 'x'), null);
});
