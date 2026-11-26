// The dashboard reports traffic for every project in the account, and a
// Netlify site is public by default. Netlify's own password protection is a
// paid feature, so this is the equivalent: a gate at the edge, in front of the
// page, the static assets and the API alike.
//
// It was HTTP Basic auth until 26 Nov 2026. Browsers do not offer to save a
// password typed into the Basic auth popup, so it had to be looked up on every
// visit. It is now a sign-in page: an ordinary same-origin form that password
// managers recognise, and a signed session cookie that lasts a week.
//
//   GET  /login    the form (or straight on, when already signed in)
//   POST /login    checks DASHBOARD_PASSWORD, sets the cookie, goes on to `next`
//   GET  /logout   clears the cookie
//
// Signed out, a page request is redirected to /login and an API request gets
// 401 JSON (no WWW-Authenticate header, so no browser popup). The cookie value
// is `<expiry>.<HMAC-SHA256 of the expiry>`, keyed from DASHBOARD_PASSWORD and
// CRON_SECRET: nothing new to configure, nothing stored server-side, and
// changing the password signs every browser out.
//
// Set DASHBOARD_PASSWORD to turn it on. With no password set the site stays
// open, which is fine for a deploy preview and not for a public URL.
//
// Everything below the default export is plain Web APIs (crypto.subtle,
// Request, Response), so test/auth.test.js runs it under Node unchanged.

export const COOKIE = '__Host-session';
export const MAX_AGE_S = 7 * 24 * 60 * 60;
// Each wrong password costs the guesser this long (plus jitter) per attempt.
export const WRONG_PASSWORD_DELAY_MS = 1000;
const MAX_FORM_BYTES = 8 * 1024;
const enc = new TextEncoder();

// --- keys and signatures --------------------------------------------------------

// The HMAC key, derived from both secrets. NUL cannot occur in an environment
// variable, so it separates them unambiguously. Kept for the isolate's life.
let cached = null;
export async function sessionKey(password, cronSecret = '') {
  const material = `pisan-analytics/session/v1\0${password}\0${cronSecret || ''}`;
  if (cached?.material === material) return cached.key;
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(material));
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  cached = { material, key };
  return key;
}

function b64url(buffer) {
  let s = '';
  for (const b of new Uint8Array(buffer)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

export function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function signSession(key, expiresAt) {
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`session:${expiresAt}`));
  return `${expiresAt}.${b64url(sig)}`;
}

// True for a cookie this site signed that has not expired. An expiry further
// out than a fresh sign-in could set is refused too.
export async function verifySession(key, value, nowS) {
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(value || '');
  if (!m) return false;
  const expiresAt = Number(m[1]);
  if (expiresAt <= nowS || expiresAt > nowS + MAX_AGE_S + 300) return false;
  let sig;
  try {
    sig = fromB64url(m[2]);
  } catch {
    return false;
  }
  return crypto.subtle.verify('HMAC', key, sig, enc.encode(`session:${expiresAt}`));
}

// Compares MACs of the two passwords rather than the passwords, so the time
// taken says nothing about where they differ or how long the real one is.
export async function passwordMatches(key, offered, expected) {
  const [a, b] = await Promise.all(
    [offered, expected].map((p) => crypto.subtle.sign('HMAC', key, enc.encode(`password:${p}`))),
  );
  return equalBytes(new Uint8Array(a), new Uint8Array(b));
}

export function readCookie(header, name) {
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

// Where to go after signing in: a path on this site and nothing else, so the
// form cannot be used to bounce someone to another host.
export function safeNext(raw) {
  const s = typeof raw === 'string' ? raw : '';
  if (!s.startsWith('/') || s.startsWith('//') || s.startsWith('/\\') || /[\u0000-\u001f\u007f]/.test(s)) return '/';
  const base = 'https://gate.invalid';
  let url;
  try {
    url = new URL(s, base);
  } catch {
    return '/';
  }
  if (url.origin !== base || url.pathname === '/login' || url.pathname === '/logout') return '/';
  return `${url.pathname}${url.search}`.slice(0, 2000);
}

// --- responses ------------------------------------------------------------------

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  // same-origin rather than no-referrer: with no-referrer a browser sends
  // `Origin: null` on the form's POST, and the origin check below needs it.
  'referrer-policy': 'same-origin',
};

const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const SET_COOKIE = (value) => `${COOKIE}=${value}; Max-Age=${MAX_AGE_S}; Path=/; HttpOnly; Secure; SameSite=Lax`;
const CLEAR_COOKIE = `${COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;

function redirect(location, status = 302, extra = {}) {
  return new Response(null, { status, headers: { ...BASE_HEADERS, location, ...extra } });
}

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8' },
  });
}

function signedOut() {
  return jsonResponse({ error: 'Signed out: sign in at /login.', login: '/login' }, 401);
}

function page(html, status = 200) {
  return new Response(html, {
    status,
    headers: { ...BASE_HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP },
  });
}

// One small self-contained page: its own styles, no script, nothing else
// fetched, so nothing besides it has to be reachable signed out.
export function loginPage({ title = 'Netlify Analytics', next = '/', username = 'owner', error = '', notice = '' } = {}) {
  const message = error
    ? `<p class="msg error" role="alert">${escapeHtml(error)}</p>`
    : notice ? `<p class="msg" role="status">${escapeHtml(notice)}</p>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Sign in · ${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --page: #f9f9f7; --surface: #fcfcfb; --text: #0b0b0b; --muted: #52514e;
    --border: rgba(11, 11, 11, 0.14); --accent: #2a78d6; --error: #b42318; }
  @media (prefers-color-scheme: dark) {
    :root { --page: #0d0d0d; --surface: #1a1a19; --text: #f0efec; --muted: #c3c2b7;
      --border: rgba(255, 255, 255, 0.16); --accent: #3987e5; --error: #f97066; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px;
    background: var(--page); color: var(--text); font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { width: 100%; max-width: 360px; background: var(--surface); border: 1px solid var(--border);
    border-radius: 12px; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .sub { color: var(--muted); margin: 0 0 20px; font-size: 14px; }
  label { display: block; font-weight: 600; font-size: 14px; margin: 14px 0 6px; }
  input { width: 100%; font: inherit; color: inherit; background: var(--page); border: 1px solid var(--border);
    border-radius: 8px; padding: 9px 10px; }
  input:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  button { width: 100%; margin-top: 20px; font: inherit; font-weight: 600; color: #fff; background: var(--accent);
    border: 0; border-radius: 8px; padding: 10px 12px; cursor: pointer; }
  .msg { margin: 0 0 8px; font-size: 14px; color: var(--muted); }
  .msg.error { color: var(--error); font-weight: 600; }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(title)}</h1>
  <p class="sub">Sign in to see the dashboard. You stay signed in on this browser for a week.</p>
  ${message}
  <form id="login-form" method="post" action="/login">
    <input type="hidden" name="next" value="${escapeHtml(next)}">
    <label for="username">Username</label>
    <input id="username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" value="${escapeHtml(username)}" required>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
    <button type="submit">Sign in</button>
  </form>
</main>
</body>
</html>
`;
}

// --- the gate ---------------------------------------------------------------------

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function login(request, url, { key, password, title, nowS, sleep }) {
  // A sign-in form posted from another site is refused before anything else.
  const origin = request.headers.get('origin');
  if (request.headers.get('sec-fetch-site') === 'cross-site' || (origin && origin !== 'null' && origin !== url.origin)) {
    return new Response('Cross-site sign-in refused.\n', { status: 403, headers: { ...BASE_HEADERS, 'content-type': 'text/plain; charset=utf-8' } });
  }
  if (Number(request.headers.get('content-length') || 0) > MAX_FORM_BYTES) {
    return new Response('Too large.\n', { status: 413, headers: { ...BASE_HEADERS, 'content-type': 'text/plain; charset=utf-8' } });
  }
  let form = null;
  try {
    form = await request.formData();
  } catch {
    // Not a form: treated as a wrong password below.
  }
  const field = (name) => (typeof form?.get(name) === 'string' ? form.get(name) : '');
  const offered = field('password');
  const next = safeNext(field('next'));
  // The username is only there so a password manager saves the pair; the
  // password alone is the secret, as it effectively was with Basic auth.
  const username = field('username').slice(0, 100) || 'owner';

  if (offered && offered.length <= 1024 && (await passwordMatches(key, offered, password))) {
    const cookie = await signSession(key, nowS + MAX_AGE_S);
    // 303: the browser follows with a GET, and a password manager reads the
    // move away from the form as a successful sign-in and offers to save it.
    return redirect(next, 303, { 'set-cookie': SET_COOKIE(cookie) });
  }
  // Brute-force friction: each wrong guess waits a second or so. Nothing is
  // remembered between requests (an edge function has nowhere to keep it),
  // so this slows guessing rather than locking anyone out.
  await sleep(WRONG_PASSWORD_DELAY_MS + Math.floor(Math.random() * 500));
  return page(loginPage({ title, next, username, error: 'That password is not right. Try again.' }), 401);
}

export async function handle(request, { env, now = () => Date.now(), sleep = delay }) {
  const password = env('DASHBOARD_PASSWORD');
  if (!password) return undefined; // Not configured: let everything through.

  const url = new URL(request.url);
  const path = url.pathname;
  const title = env('DASHBOARD_TITLE') || 'Netlify Analytics';
  const key = await sessionKey(password, env('CRON_SECRET'));
  const nowS = Math.floor(now() / 1000);
  const signedIn = await verifySession(key, readCookie(request.headers.get('cookie'), COOKIE), nowS);

  if (path === '/login') {
    if (request.method === 'POST') return login(request, url, { key, password, title, nowS, sleep });
    if (request.method !== 'GET' && request.method !== 'HEAD') return jsonResponse({ error: 'method not allowed' }, 405);
    const next = safeNext(url.searchParams.get('next'));
    if (signedIn) return redirect(next);
    return page(loginPage({ title, next, notice: url.searchParams.has('signed-out') ? 'You are signed out.' : '' }));
  }
  if (path === '/logout') return redirect('/login?signed-out', 303, { 'set-cookie': CLEAR_COOKIE });

  if (signedIn) return undefined; // Continue to the origin.

  if (path === '/api' || path.startsWith('/api/') || path.startsWith('/.netlify/')) return signedOut();
  if (request.method === 'GET' || request.method === 'HEAD') {
    const back = `${path}${url.search}`;
    return redirect(back === '/' ? '/login' : `/login?next=${encodeURIComponent(back)}`);
  }
  return signedOut();
}

export default (request) => handle(request, { env: (name) => Netlify.env.get(name) });

export const config = {
  path: '/*',
  // The scheduler is not a browser and has no session. Only the background
  // sync is exempt, and it checks CRON_SECRET itself. Everything else under
  // /.netlify/ stays behind the gate, including the default
  // /.netlify/functions/data URL that would otherwise sidestep it.
  excludedPath: '/.netlify/functions/sync-background',
};
