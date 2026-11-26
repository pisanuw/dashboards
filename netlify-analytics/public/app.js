/* global Chart */

// The numbers themselves live in stats.js, which src/export.js imports too, so
// a downloaded export and the screen it was taken from cannot disagree.
import {
  addDays, buildExport, buildModel, keyOf, parseKey, rangeLabel, sum, toDays,
} from './stats.js';

// Everything below comes from /api/config, which the server builds from
// environment variables. These are the values used if that call fails, so the
// dashboard still renders rather than showing nothing.
const FALLBACK_CONFIG = {
  title: 'Netlify Analytics',
  ranges: [7, 30, 90, 365, 0],
  defaultRange: 30,
  rankRows: 10,
  weeklyAfterDays: 92,
  timezone: '',
};

let CONFIG = FALLBACK_CONFIG;
let RANGES = [];
let RANK_ROWS = FALLBACK_CONFIG.rankRows;
let WEEKLY_AFTER_DAYS = FALLBACK_CONFIG.weeklyAfterDays;

function applyConfig(cfg) {
  CONFIG = { ...FALLBACK_CONFIG, ...cfg };
  RANGES = CONFIG.ranges.map((d) => ({ days: toDays(d), label: rangeLabel(toDays(d)) }));
  if (!RANGES.length) RANGES = FALLBACK_CONFIG.ranges.map((d) => ({ days: toDays(d), label: rangeLabel(toDays(d)) }));
  RANK_ROWS = CONFIG.rankRows;
  WEEKLY_AFTER_DAYS = CONFIG.weeklyAfterDays;

  document.title = CONFIG.title;
  $('title').textContent = CONFIG.title;

  // A stored range from a previous visit only counts if it is still offered.
  const saved = ((r) => (r === 'all' ? Infinity : r))(stored('range', null));
  const offered = RANGES.map((r) => r.days);
  state.range = offered.includes(saved) ? saved : (offered.includes(toDays(CONFIG.defaultRange)) ? toDays(CONFIG.defaultRange) : offered[0]);
}

const $ = (id) => document.getElementById(id);
const DEFAULT_SORT = { key: 'pageviews', dir: -1 };
const state = {
  data: null,
  range: 30,
  hidden: new Set(stored('hidden', [])),
  sort: stored('sort', DEFAULT_SORT),
  charts: {},
};

// ---------- small helpers ----------

function stored(key, fallback) {
  try {
    const v = localStorage.getItem(`netlify-analytics:${key}`);
    return v == null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}
function store(key, value) {
  try { localStorage.setItem(`netlify-analytics:${key}`, JSON.stringify(value)); } catch { /* ignore */ }
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'style') Object.assign(node.style, v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v != null) node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c != null) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const fmtInt = (n) => Math.round(n).toLocaleString();
function fmtShort(n) {
  const a = Math.abs(n);
  if (a >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `${+(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}
function fmtBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}
function fmtAgo(iso) {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

const fmtDay = (key) => parseKey(key).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

// ---------- rendering ----------

function renderFilters(model) {
  const range = $('range');
  range.replaceChildren(...RANGES.map((r) => el('button', {
    type: 'button',
    'aria-pressed': String(r.days === state.range),
    onclick: () => { state.range = r.days; store('range', Number.isFinite(r.days) ? r.days : 'all'); render(); loadEvents(); },
  }, r.label)));

  const chips = model.ordered.map((id) => el('button', {
    type: 'button',
    'aria-pressed': String(!state.hidden.has(id)),
    title: state.hidden.has(id) ? 'Show' : 'Hide',
    onclick: () => {
      if (state.hidden.has(id)) state.hidden.delete(id); else state.hidden.add(id);
      store('hidden', [...state.hidden]);
      render();
    },
  }, el('span', { class: 'swatch', style: { background: `var(${model.colorVar[id]})` } }), state.data.history.sites[id].name));

  if (model.ordered.length > 1) {
    const allShown = state.hidden.size === 0;
    chips.push(el('button', {
      type: 'button',
      class: 'link',
      onclick: () => {
        state.hidden = allShown ? new Set(model.ordered) : new Set();
        store('hidden', [...state.hidden]);
        render();
      },
    }, allShown ? 'Hide all' : 'Show all'));
  }
  $('sites').replaceChildren(...chips);
}

function renderKpis(model) {
  const periodLabel = Number.isFinite(state.range) && model.span === state.range ? `previous ${model.span} days` : 'previous period';
  const tile = (label, value, cur, prev, fmt) => {
    let delta = el('div', { class: 'delta' }, ' ');
    if (prev != null && prev > 0) {
      const pct = ((cur - prev) / prev) * 100;
      const up = pct >= 0;
      delta = el('div', { class: `delta${up ? ' up' : ''}` },
        `${up ? '▲' : '▼'} ${Math.abs(pct).toFixed(0)}% vs ${periodLabel} (${fmt(prev)})`);
    }
    return el('div', { class: 'kpi' }, el('div', { class: 'label' }, label), el('div', { class: 'value' }, value), delta);
  };
  const { totals, prev } = model;
  const withData = model.perSite.filter((s) => s.pageviews > 0).length;
  $('kpis').replaceChildren(
    tile('Pageviews', fmtInt(totals.pageviews), totals.pageviews, prev?.pageviews, fmtInt),
    tile('Visitors', fmtInt(totals.visitors), totals.visitors, prev?.visitors, fmtInt),
    tile('Bandwidth', fmtBytes(totals.bandwidth), totals.bandwidth, prev?.bandwidth, fmtBytes),
    el('div', { class: 'kpi' },
      el('div', { class: 'label' }, 'Projects with traffic'),
      el('div', { class: 'value' }, `${withData}`),
      el('div', { class: 'delta' }, `of ${model.visible.length} shown`)),
  );
}

const crosshair = {
  id: 'crosshair',
  afterDatasetsDraw(chart) {
    const active = chart.tooltip?.getActiveElements?.();
    if (!active?.length || chart.config.type !== 'line') return;
    const { ctx, chartArea } = chart;
    ctx.save();
    ctx.strokeStyle = cssVar('--baseline');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(active[0].element.x, chartArea.top);
    ctx.lineTo(active[0].element.x, chartArea.bottom);
    ctx.stroke();
    ctx.restore();
  },
};

function baseOptions(model, { stacked = false, fmt = fmtInt, axisFmt = fmtShort } = {}) {
  const muted = cssVar('--text-muted');
  const labels = model.buckets.map((b) => (model.weekly ? `Week of ${fmtDay(b)}` : fmtDay(b)));
  return {
    labels,
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      scales: {
        x: {
          stacked,
          grid: { display: false },
          border: { color: cssVar('--baseline') },
          ticks: {
            color: muted, maxRotation: 0, autoSkip: true, maxTicksLimit: 8,
            callback: (_, i) => (model.weekly ? fmtDay(model.buckets[i]) : labels[i]),
          },
        },
        y: {
          stacked,
          beginAtZero: true,
          grid: { color: cssVar('--grid') },
          border: { display: false },
          ticks: { color: muted, maxTicksLimit: 5, callback: axisFmt },
        },
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: cssVar('--surface-1'),
          borderColor: cssVar('--border'),
          borderWidth: 1,
          titleColor: cssVar('--text-secondary'),
          bodyColor: cssVar('--text-primary'),
          footerColor: cssVar('--text-primary'),
          padding: 10,
          boxWidth: 10,
          boxHeight: 2,
          filter: (item) => item.parsed.y > 0 || !stacked,
          itemSort: (a, b) => b.parsed.y - a.parsed.y,
          callbacks: {
            label: (c) => `${fmt(c.parsed.y)}   ${c.dataset.label}`,
            labelColor: (c) => ({ borderColor: c.dataset.borderColor, backgroundColor: c.dataset.backgroundColor }),
            footer: stacked ? (items) => `${fmt(sum(items.map((i) => i.parsed.y)))}   Total` : undefined,
          },
        },
      },
    },
  };
}

function chart(id, config) {
  state.charts[id]?.destroy();
  state.charts[id] = new Chart($(id), { ...config, plugins: [crosshair] });
}

function renderCharts(model) {
  const surface = cssVar('--surface-1');

  // Stacked pageviews: one dataset per project; past the last series color the tail folds into "Other".
  const groups = [];
  const other = new Array(model.buckets.length).fill(0);
  for (const s of model.perSite) {
    const values = model.series(s.id, 'pageviews');
    if (model.colorVar[s.id] === '--series-other') values.forEach((v, i) => { other[i] += v; });
    else groups.push({ label: s.name, values, color: cssVar(model.colorVar[s.id]) });
  }
  if (other.some((v) => v > 0)) groups.push({ label: 'Other projects', values: other, color: cssVar('--series-other') });

  const pv = baseOptions(model, { stacked: true });
  pv.options.plugins.legend = {
    display: groups.length > 1,
    position: 'top',
    align: 'start',
    labels: { color: cssVar('--text-secondary'), boxWidth: 10, boxHeight: 10, useBorderRadius: true, borderRadius: 2 },
  };
  chart('pvChart', {
    type: 'bar',
    data: {
      labels: pv.labels,
      datasets: groups.map((g) => ({
        label: g.label,
        data: g.values,
        backgroundColor: g.color,
        borderColor: surface,
        borderWidth: { top: 2 },
        borderRadius: 4,
        categoryPercentage: 0.85,
        barPercentage: 0.9,
      })),
    },
    options: pv.options,
  });

  const line = (id, key, label, fmt, axisFmt) => {
    const totals = new Array(model.buckets.length).fill(0);
    for (const s of model.perSite) model.series(s.id, key).forEach((v, i) => { totals[i] += v; });
    const color = cssVar('--series-1');
    const cfg = baseOptions(model, { fmt, axisFmt });
    chart(id, {
      type: 'line',
      data: {
        labels: cfg.labels,
        datasets: [{
          label, data: totals, borderColor: color, backgroundColor: color, borderWidth: 2,
          pointRadius: 0, pointHoverRadius: 4, pointHoverBorderColor: surface, pointHoverBorderWidth: 2, tension: 0,
        }],
      },
      options: cfg.options,
    });
  };
  line('visChart', 'visitors', 'Visitors', fmtInt, fmtShort);
  line('bwChart', 'bandwidth', 'Bandwidth', fmtBytes, fmtBytes);
}

// A cell for one of the ranking features. `blank` is what an empty resource
// means for that feature: no source is direct traffic, nothing else has a name.
function rankCell(row, blank) {
  if (!row) return el('td', { class: 'trunc' }, el('span', { class: 'muted' }, '—'));
  const what = row.resource || blank;
  return el('td', { class: 'trunc', title: `${what} · ${fmtInt(row.count)} in the last 30 days` }, what);
}

const numCell = (value, fmt) => el('td', { class: 'num' },
  value == null ? el('span', { class: 'muted' }, '—') : fmt(value));

// One column per analytics feature the sync tracks. `window30` marks the four
// that come from the latest sync's 30-day rankings, so they cannot follow the
// date range the way the daily metrics do. `sort` overrides the sort key when
// the cell shows something other than a plain comparable value.
const TABLE_COLUMNS = [
  {
    key: 'name', label: 'Project', type: 'text',
    sort: (s) => s.name.toLowerCase(),
    cell: (s) => el('td', { class: 'name' },
      el('span', { class: 'swatch', style: { background: `var(${s.colorVar})` } }),
      s.url ? el('a', { href: s.url, target: '_blank', rel: 'noopener' }, s.name) : s.name),
  },
  {
    key: 'pageviews', label: 'Pageviews', cls: 'num', type: 'num',
    cell: (s) => numCell(s.pageviews, fmtInt),
  },
  {
    key: 'share', label: 'Share', cls: 'share', type: 'num',
    sort: (s) => s.pageviews,
    cell: (s, { max, total }) => el('td', {
      class: 'share',
      title: `${((s.pageviews / total) * 100).toFixed(1)}% of the pageviews shown`,
    }, el('div', { class: 'share-bar' },
      el('span', { style: { width: `${(s.pageviews / max) * 100}%`, background: `var(${s.colorVar})` } }))),
  },
  {
    key: 'visitors', label: 'Visitors', cls: 'num', type: 'num',
    cell: (s) => numCell(s.visitors, fmtInt),
  },
  {
    key: 'perVisitor', label: 'Views/visitor', cls: 'num', type: 'num',
    cell: (s) => numCell(s.perVisitor, (v) => v.toFixed(1)),
  },
  {
    key: 'bandwidth', label: 'Bandwidth', cls: 'num', type: 'num',
    cell: (s) => numCell(s.bandwidth, fmtBytes),
  },
  {
    key: 'topPage', label: 'Top page', cls: 'trunc', type: 'text', window30: true,
    sort: (s) => s.topPage?.resource?.toLowerCase(),
    cell: (s) => rankCell(s.topPage, '(unnamed)'),
  },
  {
    key: 'topSource', label: 'Top source', cls: 'trunc', type: 'text', window30: true,
    sort: (s) => (s.topSource ? (s.topSource.resource || 'direct').toLowerCase() : null),
    cell: (s) => rankCell(s.topSource, '(direct)'),
  },
  {
    key: 'topCountry', label: 'Top country', cls: 'trunc', type: 'text', window30: true,
    sort: (s) => s.topCountry?.resource?.toLowerCase(),
    cell: (s) => rankCell(s.topCountry, '(unknown)'),
  },
  {
    key: 'notFound', label: '404s', cls: 'num', type: 'num', window30: true,
    cell: (s) => numCell(s.notFound, fmtInt),
  },
];

const sortValue = (col, s) => (col.sort ? col.sort(s) : s[col.key]);
const isBlank = (v) => v == null || v === '';

function sortRows(rows, col, dir) {
  return [...rows].sort((a, b) => {
    const va = sortValue(col, a);
    const vb = sortValue(col, b);
    // Projects with nothing in this column stay at the bottom either way round.
    if (isBlank(va) || isBlank(vb)) {
      if (isBlank(va) && isBlank(vb)) return b.pageviews - a.pageviews;
      return isBlank(va) ? 1 : -1;
    }
    const cmp = typeof va === 'number' && typeof vb === 'number'
      ? va - vb
      : String(va).localeCompare(String(vb));
    return cmp * dir || b.pageviews - a.pageviews || a.name.localeCompare(b.name);
  });
}

function renderTable(model) {
  const active = TABLE_COLUMNS.find((c) => c.key === state.sort?.key)
    || TABLE_COLUMNS.find((c) => c.key === DEFAULT_SORT.key);
  const dir = state.sort?.dir === 1 ? 1 : -1;
  const ctx = {
    max: Math.max(1, ...model.perSite.map((s) => s.pageviews)),
    total: Math.max(1, model.totals.pageviews),
  };

  const head = el('tr', {}, ...TABLE_COLUMNS.map((col) => {
    const on = col === active;
    return el('th', {
      scope: 'col',
      class: [col.cls, on ? 'sorted' : null].filter(Boolean).join(' ') || null,
      'aria-sort': on ? (dir === 1 ? 'ascending' : 'descending') : 'none',
    }, el('button', {
      type: 'button',
      class: 'sort',
      title: col.window30
        ? `${col.label}: last 30 days as of the latest sync, not the selected range`
        : `Sort by ${col.label.toLowerCase()}`,
      onclick: () => {
        // Same column flips direction; a new one starts high-to-low for numbers, A-Z for text.
        state.sort = on ? { key: col.key, dir: -dir } : { key: col.key, dir: col.type === 'num' ? -1 : 1 };
        store('sort', state.sort);
        renderTable(model);
      },
    }, col.label,
      col.window30 ? el('span', { class: 'col-note' }, '30d') : null,
      el('span', { class: 'arrow', 'aria-hidden': 'true' }, on ? (dir === 1 ? '▲' : '▼') : '')));
  }));

  const rows = sortRows(model.perSite, active, dir)
    .map((s) => el('tr', {}, ...TABLE_COLUMNS.map((col) => col.cell(s, ctx))));

  $('siteTable').replaceChildren(el('thead', {}, head), el('tbody', {}, rows));

  const label = RANGES.find((r) => r.days === state.range)?.label ?? `${model.span} days`;
  $('tableNote').textContent = `One row per project, sortable by any column. Pageviews, share, visitors, `
    + `views/visitor and bandwidth cover the ${label} range; the columns marked 30d come from the latest `
    + `sync and do not follow it.`;
}

function renderRanks(model) {
  const ok = model.perSite.filter((s) => s.latest?.status === 'ok');
  const days = state.data.latest?.days ?? 30;
  $('rankNote').textContent = `last ${days} days as of the latest sync, all date ranges`;

  const perSiteRows = (key) => ok.flatMap((s) => (s.latest[key] || []).map((r) => ({ what: r.resource, sub: s.name, count: r.count })));
  const merged = (key) => {
    const map = new Map();
    for (const s of ok) {
      for (const r of s.latest[key] || []) {
        const e = map.get(r.resource) || { what: r.resource, count: 0, sites: new Set() };
        e.count += r.count;
        e.sites.add(s.name);
        map.set(r.resource, e);
      }
    }
    return [...map.values()].map((e) => ({
      what: e.what, count: e.count, sub: e.sites.size > 1 ? `${e.sites.size} projects` : [...e.sites][0],
    }));
  };

  const fill = (id, rows, showSub = true) => {
    const top = rows.sort((a, b) => b.count - a.count).slice(0, RANK_ROWS);
    const max = Math.max(1, ...top.map((r) => r.count));
    $(id).replaceChildren(...(top.length ? top.map((r) => el('li', {},
      el('span', { class: 'what', title: r.what }, r.what || '(direct)', showSub && r.sub ? el('span', { class: 'sub' }, r.sub) : null),
      el('span', { class: 'count' }, fmtInt(r.count)),
      el('span', { class: 'bar', style: { width: `${(r.count / max) * 100}%` } }),
    )) : [el('li', {}, el('span', { class: 'none' }, 'No data'))]));
  };

  fill('rankPages', perSiteRows('pages'));
  fill('rankSources', merged('sources'));
  fill('rankCountries', merged('countries'), false);
  fill('rankNotFound', perSiteRows('notFound'));
}

function renderNotes(model) {
  const sites = Object.values(state.data.latest?.sites || {});
  // 'no-analytics' now comes from the site record rather than being guessed
  // from a failed request, so this can be stated rather than hedged.
  const analyticsOff = sites.filter((s) => s.status === 'no-analytics').map((s) => s.name);
  const errors = sites.filter((s) => s.status === 'error');
  const notes = [];
  if (model.earliest > addDays(keyOf(new Date()), -(state.range - 1)) && Number.isFinite(state.range)) {
    notes.push(`History starts ${fmtDay(model.earliest)}. Netlify keeps 30 days, so longer ranges fill in as daily syncs accumulate.`);
  }
  if (CONFIG.timezone) {
    const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
    // Worth saying only when the two disagree: that is when a "day" on this
    // screen and a "day" in the stored data are different spans of time.
    if (here !== CONFIG.timezone) {
      notes.push(`Days are counted in ${CONFIG.timezone}${CONFIG.timezonePinned ? '' : ' (the server\u2019s own setting, not pinned)'}; your browser is in ${here}.`);
    } else if (!CONFIG.timezonePinned) {
      notes.push(`Days are counted in ${CONFIG.timezone}, the server\u2019s own setting. Pin TZ to keep that stable across machines.`);
    }
  }
  if (analyticsOff.length) notes.push(`Analytics is off, so these are not counted: ${analyticsOff.join(', ')}`);
  // Said here rather than left in the stored document, because a throttled sync
  // is the explanation for the errors listed below it, and a reader who cannot
  // see that the service was refusing everyone will read them as 89 unrelated
  // faults.
  const t = state.data.latest?.throttle;
  if (t?.trips) {
    notes.push(`The analytics service was refusing requests during the last sync: ` +
      `${t.trips} pause(s), ${Math.round((t.pausedMs || 0) / 1000)}s spent waiting, ` +
      `${t.retriedRequests || 0} request(s) retried.`);
  }
  for (const e of errors) notes.push(`Error syncing ${e.name}: ${e.error}`);
  $('notes').replaceChildren(...notes.map((n) => el('p', {}, n)));
}

function render() {
  const { latest, demo } = state.data;
  const total = Object.keys(latest?.sites || {}).length;
  $('subtitle').textContent = latest
    ? `${total} projects · synced ${fmtAgo(latest.syncedAt)}${demo ? ' · demo data' : ''}`
    : 'Not synced yet';

  $('downloadMenu').hidden = !latest;
  if (!latest) {
    $('content').hidden = true;
    $('empty').hidden = false;
    $('empty').textContent = state.data.syncing ? 'First sync in progress…' : 'No data yet. Click "Sync now".';
    return;
  }
  $('empty').hidden = true;
  $('content').hidden = false;

  const model = buildModel(state.data, {
    range: state.range,
    hidden: state.hidden,
    weeklyAfterDays: WEEKLY_AFTER_DAYS,
  });
  renderFilters(model);
  renderKpis(model);
  renderCharts(model);
  renderTable(model);
  renderRanks(model);
  renderNotes(model);
  renderDownloads();
}

// ---------- downloads ----------

// The page already holds everything a download needs, so a file is a local
// transform rather than another request -- and buildExport is the same one
// `npm run export` uses, so the two produce the same document.
function saveJson(filename, value) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const a = el('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function downloadItems() {
  const label = (RANGES.find((r) => r.days === state.range)?.label ?? rangeLabel(state.range)).toLowerCase();
  const name = (what) => `${state.data.demo ? 'netlify-analytics-demo' : 'netlify-analytics'}-${what}-${keyOf(new Date())}.json`;
  const hiddenCount = state.hidden.size;
  return [
    {
      label: `Statistics (${label})`,
      // Taken from the view, filters and all: a download that quietly ignored
      // them would not be the thing on the screen.
      note: `Totals, the projects table, every day and the top lists${hiddenCount ? `, minus the ${hiddenCount} hidden project${hiddenCount > 1 ? 's' : ''}` : ''}`,
      file: () => name(label),
      value: () => buildExport(state.data, {
        range: state.range,
        hidden: state.hidden,
        timezone: CONFIG.timezone,
        timezonePinned: CONFIG.timezonePinned,
      }),
    },
    {
      label: 'History (raw)',
      note: 'Daily pageviews, visitors and bandwidth per project, every day ever synced',
      file: () => name('history'),
      value: () => state.data.history,
    },
    {
      label: 'Last sync (raw)',
      note: 'The rankings as Netlify returned them at the most recent sync',
      file: () => name('latest'),
      value: () => state.data.latest,
    },
  ];
}

function renderDownloads() {
  $('downloads').replaceChildren(...downloadItems().map((item) => el('button', {
    type: 'button',
    onclick: () => {
      $('downloadMenu').open = false;
      saveJson(item.file(), item.value());
    },
  }, el('span', { class: 'menu-label' }, item.label), el('span', { class: 'menu-note' }, item.note))));
}

// A <details> stays open until something closes it; a menu should not outlive
// the click that leaves it.
document.addEventListener('click', (e) => {
  const menu = $('downloadMenu');
  if (menu.open && !menu.contains(e.target)) menu.open = false;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('downloadMenu').open = false;
});

// ---------- app events (HintWise first-party analytics) ----------

const EVENT_LISTS = [
  ['event', 'Events'],
  ['path', 'Pages'],
  ['referrer', 'Referrers'],
  ['outbound', 'Outbound links'],
  ['prop', 'Event details'],
];

function eventsTable(data) {
  const head = el('tr', {}, ...['App', 'Visitors/day', 'Page views', 'Median seconds visible', 'Mobile share', 'Errors', 'Days with data']
    .map((h, i) => el('th', { scope: 'col', class: i ? 'num' : null }, h)));
  const rows = (data.apps || []).map((app) => {
    const days = (data.daily || []).filter((d) => d.app === app);
    const pv = days.reduce((a, d) => a + d.pageviews, 0);
    const mobile = days.reduce((a, d) => a + d.mobile_pageviews, 0);
    const visitors = days.reduce((a, d) => a + d.visitors, 0);
    const t = data.totals?.[app] || {};
    return el('tr', {},
      el('td', {}, app),
      el('td', { class: 'num' }, days.length ? (visitors / days.length).toFixed(1) : '0'),
      el('td', { class: 'num' }, fmtInt(pv)),
      el('td', { class: 'num' }, t.engaged_median == null ? '–' : String(t.engaged_median)),
      el('td', { class: 'num' }, pv ? `${Math.round((mobile / pv) * 100)}%` : '–'),
      el('td', { class: 'num' }, fmtInt(days.reduce((a, d) => a + d.errors, 0))),
      el('td', { class: 'num' }, String(days.length)));
  });
  $('eventsTable').replaceChildren(el('thead', {}, head), el('tbody', {}, rows.length ? rows : [el('tr', {}, el('td', { colspan: 7 }, 'No app sends events yet.'))]));
}

function eventsTop(data) {
  const cards = [];
  for (const app of data.apps || []) {
    for (const [kind, title] of EVENT_LISTS) {
      const items = data.top?.[app]?.[kind] || [];
      if (!items.length) continue;
      const max = Math.max(1, ...items.map(([, n]) => n));
      cards.push(el('section', { class: 'card' }, el('h2', {}, `${app}: ${title}`),
        el('ol', { class: 'rank' }, ...items.slice(0, RANK_ROWS).map(([what, n]) => el('li', {},
          el('span', { class: 'what', title: what }, what || '(none)'),
          el('span', { class: 'count' }, fmtInt(n)),
          el('span', { class: 'bar', style: { width: `${(n / max) * 100}%` } }))))));
    }
  }
  $('eventsTop').replaceChildren(...cards);
}

function platformTable(data) {
  const apps = [...new Set([...Object.keys(data.people || {}), ...Object.keys(data.model || {})])].sort();
  const head = el('tr', {}, ...['App', 'People (all time)', 'Active in range', 'New in range', 'Model calls', 'Failed calls', 'Cost (USD)', 'Cached input']
    .map((h, i) => el('th', { scope: 'col', class: i ? 'num' : null }, h)));
  const rows = apps.map((app) => {
    const p = data.people?.[app] || {};
    const m = data.model?.[app] || {};
    return el('tr', {},
      el('td', {}, app),
      el('td', { class: 'num' }, fmtInt(p.total || 0)),
      el('td', { class: 'num' }, fmtInt(p.active || 0)),
      el('td', { class: 'num' }, fmtInt(p.new || 0)),
      el('td', { class: 'num' }, fmtInt(m.calls || 0)),
      el('td', { class: 'num' }, fmtInt((m.calls || 0) - (m.ok_calls || 0))),
      el('td', { class: 'num' }, m.cost_usd == null ? '–' : Number(m.cost_usd).toFixed(2)),
      el('td', { class: 'num' }, m.cache_share == null ? '–' : `${Math.round(m.cache_share * 100)}%`));
  });
  $('platformTable').replaceChildren(el('thead', {}, head), el('tbody', {}, rows));
}

async function loadEvents() {
  const days = state.range > 0 ? Math.min(state.range, 400) : 400;
  let data;
  try {
    const res = await api(`/api/events?days=${days}`);
    data = res.ok ? await res.json() : { configured: true, error: `HTTP ${res.status}` };
  } catch (err) {
    data = { configured: true, error: err.message };
  }
  const section = $('appEvents');
  if (!data.configured) { section.hidden = true; return; }
  section.hidden = false;
  if (data.error) {
    $('eventsNote').textContent = `could not load: ${data.error}`;
    return;
  }
  $('eventsNote').textContent = `last ${data.days} days (UTC days, since ${data.since}), from the HintWise platform`;
  eventsTable(data);
  eventsTop(data);
  platformTable(data);
}

// ---------- data loading ----------

// Every API call goes through here. Deployed, a 401 means the session cookie
// has run out (it lasts a week) or was never set, so the page goes to the
// sign-in page, which brings the browser back here afterwards. Locally nothing
// answers 401.
async function api(path, init) {
  const res = await fetch(path, { credentials: 'same-origin', ...init });
  if (res.status === 401) {
    location.assign(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
    throw new Error('Signed out');
  }
  return res;
}

async function load() {
  const res = await api('/api/data');
  if (!res.ok) throw new Error(`/api/data returned HTTP ${res.status}`);
  state.data = await res.json();
  render();
  if (state.data.syncing) watchSync();
}

// ---------- sync ----------

// A sync is followed through /api/sync, which reports the run's own status
// (src/sync-status.js): queued, running with projects done of total, then
// done or error. Deployed, the work runs in a background function the page
// cannot see, so before this the page could only wait up to 15 minutes for
// latest.syncedAt to move, and a run that had failed looked exactly like one
// still going. The server now reads a run that has gone quiet as failed, so
// the page needs no deadline of its own.
const SYNC_POLL_MS = 2000;
const MAX_POLL_FAILURES = 5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const activeSync = (s) => s?.state === 'queued' || s?.state === 'running';
const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '');

function describeSync(s) {
  if (!s) return { text: '', tone: '' };
  if (s.state === 'queued') return { text: 'Sync: starting…', tone: '' };
  if (s.state === 'running') {
    if (s.total == null || s.phase === 'listing' || s.phase === 'starting') return { text: 'Sync: listing projects…', tone: '' };
    if (s.phase === 'saving') return { text: `Sync: saving ${s.total} projects…`, tone: '' };
    let text = `Sync: ${s.done || 0} of ${s.total} projects`;
    if (s.failed) text += `, ${s.failed} failed so far`;
    if (s.throttle?.trips) {
      text += ` · the analytics service is refusing requests, so the sync is waiting it out ` +
        `(${Math.round((s.throttle.pausedMs || 0) / 1000)}s so far)`;
    }
    return { text: `${text}…`, tone: '' };
  }
  if (s.state === 'done') {
    const withAnalytics = (s.total || 0) - (s.analyticsOff || 0);
    const failed = s.failed ? `; ${s.failed} failed (listed at the bottom of the page)` : '';
    return { text: `Synced ${s.ok || 0} of ${withAnalytics} projects at ${clock(s.finishedAt)}${failed}.`, tone: s.failed ? 'warn' : 'ok' };
  }
  const started = clock(s.requestedAt || s.startedAt);
  return { text: `Sync failed${started ? ` (started ${started})` : ''}: ${s.error || 'no reason given'}`, tone: 'error' };
}

function showSync(status, override) {
  const { text, tone } = override || describeSync(status);
  const node = $('syncStatus');
  node.textContent = text;
  node.className = `sync-status${tone ? ` ${tone}` : ''}`;
  node.hidden = !text;
}

function setSyncing(on) {
  const button = $('sync');
  button.disabled = on;
  button.textContent = on ? 'Syncing…' : 'Sync now';
}

// Follows the current run until it ends. One follower at a time: the button,
// a reload mid-run and /api/data's `syncing` all share it.
let following = null;
function watchSync() {
  following ??= followSync().finally(() => { following = null; });
  return following;
}

async function followSync() {
  setSyncing(true);
  let failures = 0;
  try {
    for (;;) {
      let status;
      try {
        const res = await api('/api/sync');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        ({ status } = await res.json());
        failures = 0;
      } catch (err) {
        if (err.message === 'Signed out') return;
        if (++failures >= MAX_POLL_FAILURES) {
          showSync(null, { text: `Lost touch with the sync (${err.message}). Reload the page to see how it ended.`, tone: 'error' });
          return;
        }
        await sleep(SYNC_POLL_MS);
        continue;
      }
      showSync(status);
      if (!activeSync(status)) {
        if (status?.state === 'done') await load();
        return;
      }
      await sleep(SYNC_POLL_MS);
    }
  } finally {
    setSyncing(false);
  }
}

$('sync').addEventListener('click', async () => {
  setSyncing(true);
  showSync({ state: 'queued' });
  try {
    const res = await api('/api/sync', { method: 'POST' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok && res.status !== 202) {
      if (body.status) showSync(body.status);
      else showSync(null, { text: `Sync failed: ${body.error || `HTTP ${res.status}`}`, tone: 'error' });
      setSyncing(false);
      return;
    }
    if (body.status) showSync(body.status);
  } catch (err) {
    if (err.message !== 'Signed out') showSync(null, { text: `Sync failed: ${err.message}`, tone: 'error' });
    setSyncing(false);
    return;
  }
  await watchSync();
});

// On load: follow a run already under way (the nightly one, or one started
// in another tab), and say so when the last run failed after the data shown.
async function checkSync() {
  try {
    const res = await api('/api/sync');
    if (!res.ok) return;
    const { status } = await res.json();
    if (activeSync(status)) return watchSync();
    const shownAt = Date.parse(state.data?.latest?.syncedAt || '') || 0;
    if (status?.state === 'error' && (Date.parse(status.requestedAt || status.startedAt || '') || 0) > shownAt) showSync(status);
  } catch {
    // The dashboard itself loaded; a status it cannot read is not worth an error.
  }
}

window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => state.data && render());

async function start() {
  try {
    const res = await api('/api/config');
    applyConfig(res.ok ? await res.json() : {});
  } catch (err) {
    if (err.message === 'Signed out') return;
    applyConfig({});
  }
  $('signOut').hidden = !CONFIG.signOut;
  try {
    await load();
    loadEvents();
    checkSync();
  } catch (err) {
    if (err.message === 'Signed out') return;
    $('content').hidden = true;
    $('empty').hidden = false;
    $('empty').textContent = `Could not load data: ${err.message}`;
    $('subtitle').textContent = '';
  }
}

start();
