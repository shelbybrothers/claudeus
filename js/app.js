/*
 * js/app.js (owner: app): the /app page. Live scan of every stock token pool, routes, exact engine quotes, best
 * size, the profit curve, the full breakdown, the minimum-receive guard, wallet connect and Run Cycle.
 *
 * Reads go through js/chain.js (one Multicall3 eth_call per refresh, every PROTOCOL.refreshMs, paused while the
 * tab is hidden). Quotes go through js/engine.js: the deployed engine, or before deploy the compiled runtime under
 * an eth_call state override; when even that is missing the page shows the mid-edge estimate, labelled as one.
 * Cycles go through js/wallet.js. Nothing here renders a contract address (SPEC rule 3): the only 0x strings on
 * the page are the user's own address inside [data-user-address] and short tx hashes linked to the explorer.
 *
 * Localhost testing: ?rpc=http://127.0.0.1:<port>&engine=0x.. are honoured by js/rpc.js on localhost only. The app
 * also takes ?stock=NVDA (preselect) and, on localhost only, ?from=<block> (first block for the Arb event reads).
 */
import { shellReady, toast } from './shell.js';
import { PROTOCOL, CHAIN } from './config.js';
import { readUniverse, arbLogs } from './chain.js';
import * as E from './engine.js';
import * as W from './wallet.js';
import * as F from './format.js';
import { multicall, overrides } from './rpc.js';
import { mountPulse } from './pulse.js';

// ------------------------------------------------------------------------------------------------ helpers

const A = (name, root = document) => root.querySelector(`[data-app="${name}"]`);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const setText = (el, s) => { if (el && el.textContent !== s) el.textContent = s; };
const sentence = (s) => {
  const t = String(s || '').trim();
  if (!t) return '';
  const c = t[0].toUpperCase() + t.slice(1);
  return /[.!?]$/.test(c) ? c : `${c}.`;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const feeBps = () => (state.engine && Number.isFinite(state.engine.feeBps) ? state.engine.feeBps : PROTOCOL.feeBps);
const feePctText = () => F.pct(feeBps() / 1e4);
// $25, $500, $1K, $2.5K, $25K: short dollar labels for size chips and chart ticks
const kUsd = (n) => (n >= 1000 ? `$${Number((n / 1000).toFixed(n >= 10000 ? 0 : 1))}K` : `$${Number(n.toFixed(n < 10 ? 2 : 0))}`);
const txUrl = (hash) => `${CHAIN.explorer}/tx/${hash}`;
const txLink = (hash, cls = '') => `<a class="${cls}" href="${esc(txUrl(hash))}" target="_blank" rel="noopener noreferrer">tx ${esc(F.shortHash(hash))}</a>`;

// signed bigint in start units -> signed dollars
function usdOf(amount, route, eth) {
  if (amount === null || amount === undefined) return null;
  const a = BigInt(amount);
  const v = E.fromStartUnits(a < 0n ? -a : a, route, eth);
  if (v === null || !Number.isFinite(v)) return null;
  return a < 0n ? -v : v;
}
const tokenText = (amount, route) => (amount === null || amount === undefined ? F.EMPTY : `${F.units(amount, route.startDecimals, route.start === 'USDG' ? 4 : 6)} ${route.start}`);

function logoHtml(stock, big = false) {
  const cls = `app-logo${big ? ' app-logo--lg' : ''}`;
  if (stock && stock.logo) return `<span class="${cls}"><img src="${esc(stock.logo)}" width="96" height="96" alt="" decoding="async"></span>`;
  return `<span class="${cls}" aria-hidden="true">${esc(((stock && stock.symbol) || '?').slice(0, 1))}</span>`;
}

function routeSub(route) {
  if (!route) return '';
  if (route.hops > 2) return `${route.hops} hops, starts in ${route.start}, back through WETH/USDG`;
  return `${route.hops} hops, starts in ${route.start}`;
}

function apply(root) {
  // positions and widths go through the CSSOM (the CSP blocks style attributes)
  for (const el of root.querySelectorAll('[data-x]')) el.style.left = `${el.dataset.x}%`;
}

// ------------------------------------------------------------------------------------------------ state

const params = new URLSearchParams(location.search);
const local = overrides().local;
const fromBlock = local && /^\d+$/.test(params.get('from') || '') ? Number(params.get('from')) : undefined;

const state = {
  u: null,
  sym: null,
  routeId: null,
  showAllRoutes: false,
  sizeUsd: 1000,
  quote: null,          // { kind: 'engine' | 'estimate' | 'error', routeId, sizeUsd, cur, grid, block, eth, best }
  quoting: false,
  gas: null,
  guard: 50,
  tab: 'scan',
  sort: { key: 'edge', dir: -1 },
  openOnly: false,
  run: { phase: 'idle', lines: [], result: null },
  account: null,
  chainId: null,
  engine: null,         // { feeBps, paused, hops } when live
  logs: { tape: null, mine: null, error: null, loading: false },
  canQuote: null,
};

const BUSY = new Set(['check', 'wallet', 'pending']);

const stockOf = (sym) => (state.u ? state.u.stocks.find((s) => s.symbol === sym) || null : null);
const currentStock = () => stockOf(state.sym);
function currentRoute() {
  const s = currentStock();
  if (!s || !state.routeId) return null;
  return s.routes.find((r) => r.id === state.routeId) || null;
}

// ------------------------------------------------------------------------------------------------ universe refresh

let timer = 0;
let loadingU = false;
let ticks = 0;

async function refresh({ force = false } = {}) {
  clearTimeout(timer);
  if (document.hidden) return; // visibilitychange resumes
  if (!loadingU) {
    loadingU = true;
    try {
      const u = await readUniverse({ maxAgeMs: force ? 0 : Math.max(1000, PROTOCOL.refreshMs - 800) });
      applyUniverse(u);
    } catch { /* readUniverse falls back to the snapshot itself; never leave the page half drawn */ }
    finally { loadingU = false; }
  }
  ticks++;
  schedule();
}

function schedule() {
  clearTimeout(timer);
  if (!document.hidden) timer = setTimeout(() => refresh(), PROTOCOL.refreshMs);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearTimeout(timer); return; }
  refresh();
});

function applyUniverse(u) {
  const first = !state.u;
  const prevBlock = state.u ? state.u.block : null;
  state.u = u;
  if (first) {
    const want = (params.get('stock') || '').toUpperCase();
    if (want && stockOf(want)) {
      state.sym = want;
      state.tab = 'route';
    } else {
      const open = u.stocks.filter((s) => s.best).sort((a, b) => b.best.midEdgeBps - a.best.midEdgeBps)[0];
      state.sym = (open || u.stocks[0]).symbol;
    }
  }
  if (!currentStock()) state.sym = u.stocks[0] ? u.stocks[0].symbol : null;
  ensureRoute();
  renderTop(prevBlock);
  renderScan();
  renderPools();
  renderRouteHead();
  renderRoutes();
  renderPickList();
  if (first) setTab(state.tab, { focus: false });
  if (state.tab !== 'scan' && !BUSY.has(state.run.phase) && !state.quoting) requote();
  if (E.isLive() && (first || ticks % 3 === 0)) { loadLogs(); readEngine(); }
  pulse({ u: state.u, sym: state.sym, routeId: state.routeId });
}

// the Market.Pulse window (js/pulse.js): gauge, route flow, session sparklines, heat strip
let pulse = () => {};

function ensureRoute() {
  const s = currentStock();
  if (!s) { state.routeId = null; return; }
  if (!state.routeId || !s.routes.some((r) => r.id === state.routeId)) state.routeId = s.best ? s.best.id : null;
}

// ------------------------------------------------------------------------------------------------ top bar

let agoTimer = 0;
function renderTop(prevBlock) {
  const u = state.u;
  const s = currentStock();
  const src = A('source');
  if (u.source === 'snapshot') setText(src, `snapshot ${F.date(u.snapshotDate)}`);
  else setText(src, u.stale ? 'live, retrying' : 'live');

  // picker
  const logo = A('pick-logo');
  const key = s ? `${s.symbol}|${s.logo}` : '';
  if (logo.dataset.key !== key) { logo.innerHTML = s ? logoHtml(s, true) : ''; logo.dataset.key = key; }
  setText(A('pick-sym'), s ? s.symbol : 'Pick A Stock');
  setText(A('pick-sub'), s ? `${s.label} · ${s.livePools} ${s.livePools === 1 ? 'pool' : 'pools'}` : `${u.stocks.length} stocks`);

  // mid
  const mid = A('mid');
  mid.classList.remove('is-loading');
  setText(mid, s ? F.price(s.priceUsd) : F.EMPTY);

  // spread strip
  const strip = A('strip');
  const live = s ? s.pools.filter((p) => p.live && p.priceUsd > 0) : [];
  const lo = live.length ? Math.min(...live.map((p) => p.priceUsd)) : null;
  const hi = live.length ? Math.max(...live.map((p) => p.priceUsd)) : null;
  const pos = (v) => (hi > lo ? clamp(((v - lo) / (hi - lo)) * 100, 0, 100) : 50);
  let marks = '<span class="strip__line"></span>';
  if (s && live.length) {
    marks += `<span class="strip__mid" data-x="${pos(s.priceUsd).toFixed(2)}" title="Stock mid ${esc(F.price(s.priceUsd))}"></span>`;
    for (const p of live) marks += `<span class="strip__mark" data-x="${pos(p.priceUsd).toFixed(2)}" title="${esc(`${p.quote} ${F.feeTier(p.fee)}: ${F.price(p.priceUsd)}`)}"></span>`;
  }
  strip.innerHTML = marks;
  apply(strip);
  strip.setAttribute('aria-label', s && live.length
    ? `${live.length} live pools priced from ${F.price(lo)} to ${F.price(hi)}`
    : 'No live pools');
  setText(A('strip-min'), lo !== null ? F.price(lo) : F.EMPTY);
  setText(A('strip-max'), hi !== null ? F.price(hi) : F.EMPTY);
  setText(A('spread'), s && live.length >= 2 ? `${F.bps(s.spreadBps, { sign: false })} spread` : s ? 'one live pool' : F.EMPTY);

  renderEnginePill();

  // block
  const blk = A('block');
  blk.classList.remove('is-loading');
  setText(blk, u.block ? F.block(u.block) : F.EMPTY);
  if (prevBlock && u.block && u.block !== prevBlock) {
    blk.classList.add('is-tick');
    setTimeout(() => blk.classList.remove('is-tick'), 350);
  }
  paintAgo();
  clearInterval(agoTimer);
  agoTimer = setInterval(() => { if (!document.hidden) paintAgo(); }, 1000);
}

function paintAgo() {
  const u = state.u;
  if (!u) return;
  const el = A('block-ago');
  if (u.source === 'snapshot') setText(el, `snapshot ${F.date(u.snapshotDate)}`);
  else setText(el, `read ${F.ago(u.fetchedAt || u.at)}`);
}

function renderEnginePill() {
  const pill = A('engine-pill');
  const paused = !!(state.engine && state.engine.paused);
  const mode = !E.isLive() ? 'preview' : paused ? 'paused' : 'live';
  pill.dataset.mode = mode;
  setText(A('engine-state'), mode === 'live' ? 'Engine live' : mode === 'paused' ? 'Engine paused' : 'Engine preview');
  renderEngineWin();
}

// ------------------------------------------------------------------------------------------------ scan

const STATUS_RANK = { open: 0, band: 1, thin: 2 };
const statusOf = (s) => (s.open ? 'open' : s.best ? 'band' : 'thin');

function sortedStocks() {
  const list = state.u.stocks.slice();
  const { key, dir } = state.sort;
  const val = (s) => {
    if (key === 'symbol') return s.symbol;
    if (key === 'pools') return s.livePools;
    if (key === 'spread') return s.spreadBps;
    if (key === 'status') return -STATUS_RANK[statusOf(s)] * 1e6 + (s.best ? s.best.midEdgeBps : -1e5);
    return s.best ? s.best.midEdgeBps : -1e9;
  };
  list.sort((a, b) => {
    const x = val(a), y = val(b);
    if (typeof x === 'string') return x.localeCompare(y) * dir;
    return (x - y) * dir || a.symbol.localeCompare(b.symbol);
  });
  return state.openOnly ? list.filter((s) => s.open) : list;
}

function renderScan() {
  const u = state.u;
  const body = A('scan-body');
  const openN = u.stocks.filter((s) => s.open).length;
  const oc = A('open-count');
  oc.classList.remove('is-loading');
  setText(oc, `${openN} / ${u.stocks.length}`);
  setText(A('scan-note'), `stocks with an open gap at mid, ${u.livePoolCount} of ${u.poolCount} pools live${u.source === 'snapshot' ? `, snapshot ${F.date(u.snapshotDate)}` : ''}`);
  const maxSpread = Math.max(1, ...u.stocks.map((s) => s.spreadBps || 0));
  const list = sortedStocks();
  const focusedSym = document.activeElement && document.activeElement.closest && document.activeElement.closest('[data-app="scan-body"] tr')
    ? document.activeElement.closest('tr').dataset.sym : null;
  if (!list.length) {
    body.innerHTML = '<tr class="scan__loading"><td colspan="6">No stock has an open gap at mid right now.</td></tr>';
  } else {
    body.innerHTML = list.map((s) => {
      const st = statusOf(s);
      const chip = st === 'open' ? '<span class="chip chip--open">Open</span>' : st === 'band' ? '<span class="chip chip--band">In band</span>' : '<span class="chip chip--thin">One pool</span>';
      const edge = s.best ? F.bps(s.best.midEdgeBps) : F.EMPTY;
      const edgeCls = s.best && s.best.midEdgeBps > 0 ? 'up' : 'down';
      const x = clamp(((s.spreadBps || 0) / maxSpread) * 100, 0, 100).toFixed(1);
      return `<tr data-sym="${esc(s.symbol)}"${s.symbol === state.sym ? ' class="is-sel" aria-selected="true"' : ''}>
        <td><button class="stk__btn" type="button" data-pick="${esc(s.symbol)}" aria-label="Open ${esc(s.symbol)} routes">${logoHtml(s)}<span class="stk__text"><span class="stk__sym">${esc(s.symbol)}</span><span class="stk__name">${esc(s.label)}</span></span></button></td>
        <td class="c-pools">${s.livePools}/${s.pools.length}</td>
        <td class="c-spread">${esc(s.livePools >= 2 ? F.bps(s.spreadBps, { sign: false }) : F.EMPTY)}<span class="mini" aria-hidden="true"><span class="mini__mark" data-x="${x}"></span></span></td>
        <td class="c-route"><span class="rl">${esc(s.best ? s.best.label : 'No route')}</span></td>
        <td class="c-edge ${edgeCls}">${esc(edge)}</td>
        <td class="c-status">${chip}</td>
      </tr>`;
    }).join('');
    apply(body);
  }
  if (focusedSym) {
    const b = body.querySelector(`tr[data-sym="${CSS.escape(focusedSym)}"] button`);
    if (b) b.focus({ preventScroll: true });
  }
  for (const th of $$('.scan th[data-sort]')) {
    th.setAttribute('aria-sort', th.dataset.sort === state.sort.key ? (state.sort.dir > 0 ? 'ascending' : 'descending') : 'none');
  }
}

function initScan() {
  for (const th of $$('.scan th[data-sort]')) {
    th.querySelector('button').addEventListener('click', () => {
      const key = th.dataset.sort;
      if (state.sort.key === key) state.sort.dir = -state.sort.dir;
      else state.sort = { key, dir: key === 'symbol' || key === 'status' ? 1 : -1 };
      if (state.u) renderScan();
    });
  }
  A('scan-body').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-sym]');
    if (tr) selectStock(tr.dataset.sym, { tab: 'route' });
  });
  A('open-only').addEventListener('change', (e) => { state.openOnly = e.target.checked; if (state.u) renderScan(); });
}

// ------------------------------------------------------------------------------------------------ selection

function selectStock(sym, { tab } = {}) {
  if (!stockOf(sym)) return;
  const changed = sym !== state.sym;
  state.sym = sym;
  if (changed) {
    state.routeId = null;
    state.quote = null;
    state.gas = null;
    state.showAllRoutes = false;
  }
  ensureRoute();
  try {
    const q = new URLSearchParams(location.search);
    q.set('stock', sym);
    history.replaceState(null, '', `${location.pathname}?${q.toString()}${location.hash}`);
  } catch { /* sandboxed */ }
  renderTop(null);
  renderScan();
  renderPools();
  renderRouteHead();
  renderRoutes();
  renderPickList();
  renderQuote();
  renderChart();
  renderBreakdown();
  renderRun();
  renderAction();
  if (tab) setTab(tab);
  if (changed || !state.quote) requote();
  pulse({ u: state.u, sym: state.sym, routeId: state.routeId });
}

function selectRoute(id) {
  if (id === state.routeId) return;
  state.routeId = id;
  state.quote = null;
  state.gas = null;
  renderRoutes();
  renderPools();
  renderQuote();
  renderChart();
  renderBreakdown();
  renderRun();
  renderAction();
  requote();
  pulse({ u: state.u, sym: state.sym, routeId: state.routeId });
}

// ------------------------------------------------------------------------------------------------ tabs

function setTab(name, { focus = false } = {}) {
  state.tab = name;
  for (const t of $$('.app-tab')) {
    const on = t.dataset.tab === name;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    if (on && focus) t.focus();
  }
  for (const p of $$('.app-panel')) p.hidden = p.dataset.panel !== name;
  A('action').hidden = name === 'scan';
  if (name !== 'scan') {
    const q = state.quote;
    const stale = !q || q.routeId !== state.routeId || q.sizeUsd !== state.sizeUsd || (q.at && Date.now() - q.at > PROTOCOL.refreshMs);
    if (stale && !state.quoting && !BUSY.has(state.run.phase)) requote();
    renderChart();
  }
}

function initTabs() {
  const tabs = $$('.app-tab');
  for (const t of tabs) {
    t.addEventListener('click', () => setTab(t.dataset.tab));
    t.addEventListener('keydown', (e) => {
      const i = tabs.indexOf(t);
      let j = null;
      if (e.key === 'ArrowRight') j = (i + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') j = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') j = 0;
      else if (e.key === 'End') j = tabs.length - 1;
      if (j !== null) { e.preventDefault(); setTab(tabs[j].dataset.tab, { focus: true }); }
    });
  }
}

// ------------------------------------------------------------------------------------------------ route tab

function renderRouteHead() {
  const s = currentStock();
  const host = A('route-stock');
  if (!s) { host.innerHTML = '<span class="route-stock__empty">Pick a stock in Scan or in the picker above.</span>'; return; }
  const key = `${s.symbol}|${s.livePools}|${Math.round(s.spreadBps * 10)}|${F.price(s.priceUsd)}`;
  if (host.dataset.key === key) return;
  host.dataset.key = key;
  host.innerHTML = `${logoHtml(s, true)}<span class="route-stock__sym">${esc(s.symbol)}</span>
    <span class="route-stock__meta"><span class="route-stock__name">${esc(s.label)}</span>
    <span class="route-stock__sub">${esc(`mid ${F.price(s.priceUsd)} · ${s.livePools} of ${s.pools.length} pools live · spread ${s.livePools >= 2 ? F.bps(s.spreadBps, { sign: false }) : F.EMPTY}`)}</span></span>`;
}

const ROUTES_SHOWN = 6;
function renderRoutes() {
  const s = currentStock();
  const host = A('routes');
  const more = A('routes-more');
  if (!s) { host.innerHTML = ''; more.hidden = true; setText(A('route-count'), ''); return; }
  const routes = s.routes;
  setText(A('route-count'), routes.length ? `${routes.length} routes, net edge at mid` : '');
  if (!routes.length) {
    host.innerHTML = `<p class="app-empty">${esc(s.livePools < 2 ? `${s.symbol} has ${s.livePools === 1 ? 'one live pool' : 'no live pool'} right now, so there is nothing to close.` : 'No route right now.')}</p>`;
    more.hidden = true;
    return;
  }
  let list = routes;
  const selIdx = routes.findIndex((r) => r.id === state.routeId);
  if (!state.showAllRoutes && routes.length > ROUTES_SHOWN) {
    list = routes.slice(0, ROUTES_SHOWN);
    if (selIdx >= ROUTES_SHOWN) list = [...list, routes[selIdx]];
  }
  const focusedId = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.route : null;
  host.innerHTML = list.map((r) => {
    const on = r.id === state.routeId;
    return `<button class="route" type="button" role="radio" aria-checked="${on}" tabindex="${on ? 0 : -1}" data-route="${esc(r.id)}">
      <span class="route__radio" aria-hidden="true"></span>
      <span class="route__main"><span class="route__label">${esc(r.label)}</span><span class="route__sub">${esc(routeSub(r))}</span></span>
      <span class="route__edge ${r.midEdgeBps > 0 ? 'up' : 'down'}">${esc(F.bps(r.midEdgeBps))}</span>
    </button>`;
  }).join('');
  if (!host.querySelector('[tabindex="0"]')) { const b = host.querySelector('.route'); if (b) b.tabIndex = 0; }
  if (focusedId) { const b = host.querySelector(`[data-route="${CSS.escape(focusedId)}"]`); if (b) b.focus({ preventScroll: true }); }
  more.hidden = routes.length <= ROUTES_SHOWN;
  setText(more, state.showAllRoutes ? 'Show fewer routes' : `Show all ${routes.length} routes`);
}

function initRoutes() {
  const host = A('routes');
  host.addEventListener('click', (e) => {
    const b = e.target.closest('[data-route]');
    if (b) selectRoute(b.dataset.route);
  });
  host.addEventListener('keydown', (e) => {
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    const btns = $$('.route', host);
    const i = btns.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    const j = clamp(i + (e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1), 0, btns.length - 1);
    btns[j].focus();
    selectRoute(btns[j].dataset.route);
  });
  A('routes-more').addEventListener('click', () => { state.showAllRoutes = !state.showAllRoutes; renderRoutes(); });
}

// size input
const SIZE_CHIPS = [100, 500, 1000, 5000, 25000];
function parseSize(v) {
  const n = Number(String(v || '').replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}
const sizeText = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

function renderChips() {
  A('chips').innerHTML = SIZE_CHIPS.map((s) => `<button class="size-chip" type="button" data-size="${s}" aria-pressed="${state.sizeUsd === s}">${esc(kUsd(s))}</button>`).join('');
}

let sizeDebounce = 0;
function initSize() {
  const input = A('size');
  input.value = sizeText(state.sizeUsd);
  input.addEventListener('input', () => {
    const n = parseSize(input.value);
    clearTimeout(sizeDebounce);
    if (n === null) {
      state.sizeUsd = 0;
      state.quote = { kind: 'error', routeId: state.routeId, sizeUsd: 0, error: 'Enter a size in dollars above zero.' };
      renderQuote(); renderChart(); renderBreakdown(); renderRun(); renderAction(); renderChipsPressed();
      return;
    }
    state.sizeUsd = n;
    renderChipsPressed();
    sizeDebounce = setTimeout(() => requote(), 450);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(sizeDebounce); requote(); } });
  renderChips();
  A('chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-size]');
    if (!b) return;
    state.sizeUsd = Number(b.dataset.size);
    input.value = sizeText(state.sizeUsd);
    renderChipsPressed();
    requote();
  });
  A('best').addEventListener('click', onBest);
}
function renderChipsPressed() {
  for (const b of $$('[data-size]', A('chips'))) b.setAttribute('aria-pressed', String(Number(b.dataset.size) === state.sizeUsd));
}

// ------------------------------------------------------------------------------------------------ quotes

let qSeq = 0;
let qCtrl = null;

function estimateRows(route, sizes) {
  return sizes.map((s) => {
    const profitUsd = (s * route.midEdgeBps) / 1e4;
    return { sizeUsd: s, profitUsd, ok: true, est: true, profit: null };
  });
}

async function requote() {
  const route = currentRoute();
  const u = state.u;
  if (!route || !u) { state.quote = null; state.quoting = false; paintQuoteAll(); return; }
  const size = state.sizeUsd;
  if (!(size > 0)) return;
  const seq = ++qSeq;
  if (qCtrl) qCtrl.abort();
  const ctrl = new AbortController();
  qCtrl = ctrl;
  state.quoting = true;
  renderQuote();
  renderAction();
  if (state.canQuote === null) state.canQuote = await E.canQuote();
  try {
    if (!state.canQuote) {
      const grid = estimateRows(route, PROTOCOL.sizeGridUsd);
      const [cur] = estimateRows(route, [size]);
      state.quote = { kind: 'estimate', routeId: route.id, sizeUsd: size, cur, grid, block: u.block, eth: u.ethUsd, at: Date.now() };
    } else {
      const sizes = [...PROTOCOL.sizeGridUsd, size];
      const rows = await E.quoteGrid(route, sizes, u.ethUsd, { signal: ctrl.signal });
      if (seq !== qSeq) return;
      const prevBest = state.quote && state.quote.routeId === route.id ? state.quote.best : null;
      state.quote = { kind: 'engine', routeId: route.id, sizeUsd: size, cur: rows[rows.length - 1], grid: rows.slice(0, -1), block: u.block, eth: u.ethUsd, at: Date.now(), best: prevBest };
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    if (seq !== qSeq) return;
    state.quote = { kind: 'error', routeId: route.id, sizeUsd: size, error: E.explain(e), at: Date.now() };
  }
  if (seq !== qSeq) return;
  state.quoting = false;
  paintQuoteAll();
  updateGas(seq);
}

function paintQuoteAll() {
  renderQuote();
  renderChart();
  renderBreakdown();
  renderRun();
  renderAction();
}

async function updateGas(seq) {
  const route = currentRoute();
  const q = state.quote;
  if (!route || !q || q.routeId !== route.id || (q.kind === 'engine' && !q.cur.ok) || q.kind === 'error') { state.gas = null; renderBreakdown(); return; }
  try {
    const amountIn = q.kind === 'engine' ? q.cur.amountIn : E.toStartUnits(q.sizeUsd, route, state.u.ethUsd);
    const minProfit = q.kind === 'engine' && q.cur.profit > 0n ? E.minProfitFor(q.cur.profit, state.guard, feeBps()) : 0n;
    const g = await E.estimateGas(route, amountIn, state.account, { minProfit, ethUsd: state.u.ethUsd });
    if (seq !== qSeq) return;
    state.gas = g;
  } catch { if (seq === qSeq) state.gas = null; }
  renderBreakdown();
  renderRun();
  renderAction();
}

async function onBest() {
  const route = currentRoute();
  const u = state.u;
  if (!route || !u) { toast('Pick a route first.'); return; }
  if (state.canQuote === null) state.canQuote = await E.canQuote();
  if (!state.canQuote) { toast('Best size needs an engine quote. This page only has the mid estimate.', { kind: 'error', ms: 4000 }); return; }
  const btn = A('best');
  const seq = ++qSeq;
  if (qCtrl) qCtrl.abort();
  const ctrl = new AbortController();
  qCtrl = ctrl;
  btn.disabled = true;
  setText(btn, 'Sizing');
  state.quoting = true;
  renderQuote();
  renderAction();
  try {
    const bs = await E.bestSize(route, u.ethUsd, { signal: ctrl.signal });
    if (seq !== qSeq) return;
    if (!bs.ok) {
      state.quote = { kind: 'engine', routeId: route.id, sizeUsd: state.sizeUsd, cur: { ok: false, error: bs.error, sizeUsd: state.sizeUsd }, grid: bs.grid, block: u.block, eth: u.ethUsd, at: Date.now(), best: null };
    } else {
      const sz = Number(Number(bs.sizeUsd).toFixed(2));
      state.sizeUsd = sz;
      A('size').value = sizeText(sz);
      renderChipsPressed();
      const best = { sizeUsd: bs.sizeUsd, profitUsd: bs.profitUsd, profitable: bs.profitable };
      state.quote = { kind: 'engine', routeId: route.id, sizeUsd: sz, cur: bs, grid: bs.grid, block: u.block, eth: u.ethUsd, at: Date.now(), best };
      if (!bs.profitable) toast(`No size pays right now. The best is ${F.usd(bs.profitUsd, { sign: true })} at ${F.usd(bs.sizeUsd)}.`, { ms: 4200 });
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    if (seq !== qSeq) return;
    state.quote = { kind: 'error', routeId: route.id, sizeUsd: state.sizeUsd, error: E.explain(e), at: Date.now() };
  } finally {
    btn.disabled = false;
    setText(btn, 'Best Size');
  }
  if (seq !== qSeq) return;
  state.quoting = false;
  paintQuoteAll();
  updateGas(seq);
}

function quoteFor(route) {
  const q = state.quote;
  return q && route && q.routeId === route.id ? q : null;
}

// numbers of the current quote in dollars (engine or estimate)
function numbers() {
  const route = currentRoute();
  const q = quoteFor(route);
  if (!q || q.kind === 'error' || !q.cur || !q.cur.ok) return null;
  const eth = q.eth || (state.u && state.u.ethUsd);
  if (q.kind === 'estimate') {
    const gross = q.cur.profitUsd;
    const { fee, toYou } = E.split(gross, feeBps());
    return { kind: 'estimate', route, q, sizeUsd: q.sizeUsd, grossUsd: gross, feeUsd: fee, toYouUsd: toYou, profitPositive: gross > 0 };
  }
  const c = q.cur;
  const { fee, toYou } = E.split(c.profit, feeBps());
  const sizeUsd = c.amountInUsed > 0n ? E.fromStartUnits(c.amountInUsed, route, eth) : q.sizeUsd;
  return {
    kind: 'engine', route, q, c, eth,
    sizeUsd,
    grossUsd: usdOf(c.profit, route, eth),
    feeUsd: usdOf(fee, route, eth),
    toYouUsd: usdOf(toYou, route, eth),
    fee, toYou,
    minProfit: c.profit > 0n ? E.minProfitFor(c.profit, state.guard, feeBps()) : 0n,
    profitPositive: c.profit > 0n,
  };
}

function renderQuote() {
  const box = A('quote');
  const route = currentRoute();
  const q = quoteFor(route);
  const n = numbers();
  box.dataset.state = state.quoting ? 'loading' : 'ready';
  box.dataset.kind = q ? q.kind : 'none';
  const big1 = A('q-size'), big2 = A('q-profit'), sub1 = A('q-size-sub'), sub2 = A('q-profit-sub'), note = A('q-note');
  big2.classList.remove('up');
  if (!route) {
    setText(big1, F.EMPTY); setText(big2, F.EMPTY); setText(sub1, ''); setText(sub2, '');
    note.textContent = currentStock() ? 'This stock has no route to quote right now.' : 'Pick a stock to quote it.';
    return;
  }
  if (!q) {
    setText(big1, F.usd(state.sizeUsd)); setText(big2, 'quoting'); setText(sub1, ''); setText(sub2, '');
    note.textContent = 'Asking the engine for an exact quote.';
    return;
  }
  if (q.kind === 'error' || !q.cur || !q.cur.ok) {
    setText(big1, F.usd(q.sizeUsd || state.sizeUsd));
    setText(big2, F.EMPTY);
    setText(sub1, ''); setText(sub2, '');
    note.textContent = sentence((q.cur && q.cur.error) || q.error || 'No quote.');
    return;
  }
  if (n.kind === 'estimate') {
    setText(big1, F.usd(n.sizeUsd));
    setText(sub1, 'at the mid price');
    setText(big2, F.usd(n.grossUsd, { sign: true }));
    if (n.grossUsd > 0) big2.classList.add('up');
    setText(sub2, `${F.bps(route.midEdgeBps)} net edge at mid`);
    note.innerHTML = '<b>Estimate at mid, not a quote.</b> The engine code is not built into this page yet, so this is size times the mid edge after pool fees. Real price impact makes it smaller.';
    return;
  }
  setText(big1, F.usd(n.sizeUsd));
  setText(sub1, tokenText(n.c.amountInUsed, route));
  setText(big2, F.usd(n.grossUsd, { sign: true }));
  if (n.profitPositive) big2.classList.add('up');
  setText(sub2, tokenText(n.c.profit, route));
  const partial = n.c.amountInUsed < n.c.amountIn ? ' The pools filled less than the size you asked for.' : '';
  const where = E.isLive() ? 'the engine' : 'the engine code (preview, same numbers once deployed)';
  note.innerHTML = `<b>Exact quote</b> from ${esc(where)}, the whole cycle simulated at block ${esc(F.block(q.block).slice(1))}.${esc(partial)}`;
}

// ------------------------------------------------------------------------------------------------ profit curve

function niceStep(range, target) {
  const raw = range / Math.max(1, target);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const f = raw / mag;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * mag;
}
const axisUsd = (v) => {
  const a = Math.abs(v);
  if (a >= 1000) return F.usd(v, { compact: true });
  if (a >= 10) return F.usd(v, { digits: 0 });
  if (a >= 1) return F.usd(v, { digits: 1 });
  return F.usd(v);
};

function renderChart() {
  const host = A('chart');
  const route = currentRoute();
  const q = quoteFor(route);
  const meta = A('chart-meta');
  if (state.tab !== 'route' || !host.clientWidth) return; // drawn when visible (ResizeObserver repaints)
  if (!route || !q || q.kind === 'error' || !q.grid) {
    setText(meta, 'size grid');
    host.innerHTML = `<div class="chart__empty">${esc(!route ? 'Pick a route to draw its profit curve.' : state.quoting ? 'Quoting the size grid.' : sentence((q && q.error) || 'No curve for this route.'))}</div>`;
    return;
  }
  const est = q.kind === 'estimate';
  setText(meta, est ? 'estimate at mid' : `exact, ${PROTOCOL.sizeGridUsd.length} sizes, one call`);
  const Wd = host.clientWidth;
  const Ht = host.clientHeight || 230;
  const pad = { l: 58, r: 14, t: 16, b: 34 };
  const iw = Math.max(40, Wd - pad.l - pad.r);
  const ih = Math.max(40, Ht - pad.t - pad.b);
  const ok = q.grid.filter((g) => g.ok && Number.isFinite(g.profitUsd)).map((g) => ({ x: Number(g.sizeUsd), y: g.profitUsd }));
  const bad = q.grid.filter((g) => !g.ok).map((g) => Number(g.sizeUsd));
  const cur = q.cur && q.cur.ok && Number.isFinite(q.cur.profitUsd) ? { x: Number(q.cur.sizeUsd || q.sizeUsd), y: q.cur.profitUsd } : null;
  const best = q.best && Number.isFinite(q.best.profitUsd) ? { x: Number(q.best.sizeUsd), y: q.best.profitUsd } : null;
  const xsAll = [...PROTOCOL.sizeGridUsd, ...(cur ? [cur.x] : []), ...(best ? [best.x] : [])].filter((x) => x > 0);
  if (!ok.length) {
    host.innerHTML = `<div class="chart__empty">${esc(sentence((q.grid.find((g) => g.error) || {}).error || 'No size on the grid completes this cycle.'))}</div>`;
    return;
  }
  const x0 = Math.log10(Math.min(...xsAll)), x1 = Math.log10(Math.max(...xsAll));
  const ys = [0, ...ok.map((p) => p.y), ...(cur ? [cur.y] : []), ...(best ? [best.y] : [])];
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  if (y1 - y0 < 1e-9) { y0 -= 1; y1 += 1; }
  const span = y1 - y0;
  y0 -= span * 0.08; y1 += span * 0.12;
  const X = (v) => pad.l + ((Math.log10(v) - x0) / Math.max(1e-9, x1 - x0)) * iw;
  const Y = (v) => pad.t + (1 - (v - y0) / (y1 - y0)) * ih;
  let svg = `<svg viewBox="0 0 ${Wd} ${Ht}" width="${Wd}" height="${Ht}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">`;
  // y grid
  const step = niceStep(y1 - y0, Ht < 200 ? 3 : 4);
  for (let v = Math.ceil(y0 / step) * step; v <= y1 + 1e-12; v += step) {
    const yy = Y(v).toFixed(1);
    svg += `<line class="c-grid" x1="${pad.l}" x2="${pad.l + iw}" y1="${yy}" y2="${yy}"/>`;
    svg += `<text class="ax-label" x="${pad.l - 6}" y="${(Y(v) + 3).toFixed(1)}" text-anchor="end">${esc(axisUsd(Math.abs(v) < step / 1e6 ? 0 : v))}</text>`;
  }
  // zero line
  if (y0 < 0 && y1 > 0) svg += `<line class="c-zero" x1="${pad.l}" x2="${pad.l + iw}" y1="${Y(0).toFixed(1)}" y2="${Y(0).toFixed(1)}"/>`;
  // x ticks at grid sizes
  const ticks = PROTOCOL.sizeGridUsd.filter((v) => v > 0);
  let lastX = -1e9;
  for (const v of ticks) {
    const xx = X(v);
    svg += `<line class="c-tick" x1="${xx.toFixed(1)}" x2="${xx.toFixed(1)}" y1="${pad.t + ih}" y2="${pad.t + ih + 4}"/>`;
    if (xx - lastX >= 34) {
      svg += `<text class="ax-label" x="${xx.toFixed(1)}" y="${pad.t + ih + 16}" text-anchor="middle">${esc(kUsd(v))}</text>`;
      lastX = xx;
    }
  }
  svg += `<line class="c-axis" x1="${pad.l}" x2="${pad.l + iw}" y1="${pad.t + ih}" y2="${pad.t + ih}"/>`;
  svg += `<line class="c-axis" x1="${pad.l}" x2="${pad.l}" y1="${pad.t}" y2="${pad.t + ih}"/>`;
  svg += `<text class="ax-label" x="${pad.l + iw}" y="${Ht - 4}" text-anchor="end">cycle size</text>`;
  // sizes beyond pool depth
  for (const v of bad) {
    const xx = X(v).toFixed(1);
    const yy = (pad.t + ih - 7).toFixed(1);
    svg += `<path class="c-bad" d="M${xx - 3} ${yy - 3}l6 6M${xx - 3} ${+yy + 3}l6 -6"/>`;
  }
  // curve
  const pts = ok.slice().sort((a, b) => a.x - b.x);
  svg += `<polyline class="c-line${est ? ' c-line--est' : ''}" points="${pts.map((p) => `${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join(' ')}"/>`;
  for (const p of pts) {
    const cls = p.y > 0 ? 'c-pt' : 'c-pt c-pt--neg';
    svg += `<rect class="${cls}" x="${(X(p.x) - 3).toFixed(1)}" y="${(Y(p.y) - 3).toFixed(1)}" width="6" height="6"/>`;
  }
  if (best && best.y > 0) {
    svg += `<rect class="c-best" x="${(X(best.x) - 4.5).toFixed(1)}" y="${(Y(best.y) - 4.5).toFixed(1)}" width="9" height="9"/>`;
    svg += `<text class="c-best-t" x="${X(best.x).toFixed(1)}" y="${(Y(best.y) - 9).toFixed(1)}" text-anchor="middle">best</text>`;
  }
  if (cur) {
    svg += `<rect class="c-cur" x="${(X(cur.x) - 6).toFixed(1)}" y="${(Y(cur.y) - 6).toFixed(1)}" width="12" height="12"/>`;
  }
  svg += '</svg>';
  host.innerHTML = svg;
  host.setAttribute('aria-label', `Profit by cycle size: ${pts.map((p) => `${kUsd(p.x)} ${F.usd(p.y, { sign: true })}`).join(', ')}${bad.length ? `; ${bad.length} sizes larger than the pools can fill` : ''}`);
}

// ------------------------------------------------------------------------------------------------ breakdown, guard, run summary

function renderBreakdown() {
  const bd = A('breakdown');
  const set = (k, html) => { const el = bd.querySelector(`[data-bd="${k}"]`); if (el && el.innerHTML !== html) el.innerHTML = html; };
  const n = numbers();
  const route = currentRoute();
  const feeLabel = bd.querySelector('[data-bd="fee"]').previousElementSibling;
  setText(feeLabel, `Protocol fee, ${feePctText()} of profit`);
  setText(A('bd-kind'), n && n.kind === 'estimate' ? 'estimate at mid' : 'at this size');
  const gas = state.gas;
  const gasUsd = gas && Number.isFinite(gas.costUsd) ? gas.costUsd : null;
  const gasHtml = gasUsd !== null
    ? `about ${esc(F.usd(gasUsd))}<small>${esc(`${F.num(Number(gas.gas), { digits: 0 })} gas, ${gas.source === 'estimate' ? 'node estimate' : 'measured typical'}`)}</small>`
    : esc(F.EMPTY);
  if (!n) {
    for (const k of ['size', 'gross', 'fee', 'receive', 'net']) set(k, esc(F.EMPTY));
    set('gas', route ? gasHtml : esc(F.EMPTY));
    return;
  }
  set('size', `${esc(F.usd(n.sizeUsd))}${n.kind === 'engine' ? `<small>${esc(tokenText(n.c.amountInUsed, route))}, flash-borrowed</small>` : '<small>flash-borrowed</small>'}`);
  set('gross', `${esc(F.usd(n.grossUsd, { sign: true }))}${n.kind === 'engine' ? `<small>${esc(tokenText(n.c.profit, route))}</small>` : ''}`);
  if (n.profitPositive) {
    set('fee', esc(F.usd(n.feeUsd)));
    set('receive', `${esc(F.usd(n.toYouUsd))}${n.kind === 'engine' ? `<small>${esc(tokenText(n.toYou, route))}</small>` : ''}`);
    set('net', gasUsd !== null ? esc(F.usd(n.toYouUsd - gasUsd, { sign: true })) : esc(F.EMPTY));
  } else {
    set('fee', `${esc(F.usd(0))}<small>no profit, no fee</small>`);
    set('receive', `${esc(F.usd(0))}<small>the cycle would revert</small>`);
    set('net', gasUsd !== null ? `${esc(F.usd(-gasUsd, { sign: true }))}<small>gas of a reverted cycle</small>` : esc(F.EMPTY));
  }
  set('gas', gasHtml);
  renderGuard();
}

function renderGuard() {
  for (const b of $$('[data-guard]')) b.setAttribute('aria-checked', String(Number(b.dataset.guard) === state.guard));
  const n = numbers();
  const txt = A('guard-text');
  if (n && n.kind === 'engine' && n.profitPositive) {
    const minUsd = usdOf(n.minProfit, n.route, n.eth);
    setText(A('guard-note'), `reverts below ${F.usd(minUsd)}`);
    setText(txt, `The cycle reverts if you would receive less than ${F.usd(minUsd)} (${state.guard}% of the ${F.usd(n.toYouUsd)} quoted). Nothing moves except gas.`);
  } else {
    setText(A('guard-note'), 'of the quote');
    setText(txt, 'The cycle reverts if you would receive less than this share of the quote. Nothing moves except gas.');
  }
}

function initGuard() {
  A('guard').addEventListener('click', (e) => {
    const b = e.target.closest('[data-guard]');
    if (!b) return;
    state.guard = Number(b.dataset.guard);
    renderGuard();
    renderRun();
    renderAction();
  });
  A('guard').addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    const opts = [25, 50, 75];
    const i = opts.indexOf(state.guard);
    const j = clamp(i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1), 0, 2);
    state.guard = opts[j];
    e.preventDefault();
    renderGuard(); renderRun(); renderAction();
    const b = A('guard').querySelector(`[data-guard="${opts[j]}"]`);
    if (b) b.focus();
  });
}

function renderRun() {
  const s = currentStock();
  const route = currentRoute();
  const n = numbers();
  const sum = A('run-sum');
  const set = (k, v) => setText(sum.querySelector(`[data-run="${k}"]`), v);
  set('stock', s ? `${s.symbol} · ${s.label}` : F.EMPTY);
  set('route', route ? route.label : F.EMPTY);
  set('size', n ? F.usd(n.sizeUsd) : F.EMPTY);
  set('receive', n && n.profitPositive ? F.usd(n.toYouUsd) : n ? F.usd(0) : F.EMPTY);
  set('min', n && n.kind === 'engine' && n.profitPositive ? `${F.usd(usdOf(n.minProfit, n.route, n.eth))} (${state.guard}% guard)` : F.EMPTY);
}

// ------------------------------------------------------------------------------------------------ action button

function buttonState() {
  const ph = state.run.phase;
  if (ph === 'check') return { label: 'Checking Quote', disabled: true, busy: true, note: 'Quoting again at the latest block before you sign.' };
  if (ph === 'wallet') return { label: 'Confirm In Wallet', disabled: true, busy: true, note: 'Your wallet shows one transaction. Gas is the only cost.' };
  if (ph === 'pending') return { label: 'Cycle Pending', disabled: true, busy: true, note: 'Waiting for the block. Blocks here take a fraction of a second.' };
  const route = currentRoute();
  if (!route) return { label: 'Pick A Route', disabled: true, note: currentStock() ? 'This stock has no route right now. Pick another in Scan.' : 'Pick a stock and a route first.' };
  if (!E.isLive()) return { label: 'Engine Deploys Soon', disabled: true, note: 'The engine is not deployed yet. Quotes are real; cycles start once it is live.' };
  if (state.engine && state.engine.paused) return { label: 'Engine Paused', disabled: true, note: 'The owner paused cycles. Quotes still work.' };
  const q = quoteFor(route);
  if (!q) return { label: 'Quoting', disabled: true, note: 'Asking the engine for an exact quote.' };
  const n = numbers();
  if (!n || !n.profitPositive) {
    const why = q.kind === 'error' ? q.error : q.cur && !q.cur.ok ? q.cur.error : null;
    return { label: 'No Gap Right Now', disabled: true, note: why ? sentence(why) : 'At this size the cycle would not end with a profit, so it would revert. Try Best Size or another route.' };
  }
  const minUsd = usdOf(n.minProfit, n.route, n.eth);
  return {
    label: 'Run Cycle',
    disabled: false,
    note: state.account
      ? `You receive about ${F.usd(n.toYouUsd)}. It reverts below ${F.usd(minUsd)}. You send nothing but gas.`
      : 'Connect a wallet to run it. You send nothing but gas.',
  };
}

function renderAction() {
  const b = A('run');
  const st = buttonState();
  b.disabled = !!st.disabled;
  b.dataset.state = st.label.toLowerCase().replace(/\s+/g, '-');
  const html = st.busy ? `<span class="spin" aria-hidden="true"></span>${esc(st.label)}` : esc(st.label);
  if (b.innerHTML !== html) b.innerHTML = html;
  setText(A('run-note'), st.note || '');
}

// ------------------------------------------------------------------------------------------------ run a cycle

function runLog(lines, phase, meta) {
  state.run.lines = lines;
  state.run.phase = phase;
  const host = A('run-log');
  host.innerHTML = lines.map((l) => (l.html ? l.html : `<p class="run-line${l.cls ? ` run-line--${l.cls}` : ''}">${esc(l.text)}</p>`)).join('');
  setText(A('run-phase'), meta || phase);
  host.dataset.phase = phase;
  renderAction();
}

async function onRun() {
  const route = currentRoute();
  const n = numbers();
  if (A('run').disabled || !route || !n || n.kind !== 'engine' || !n.profitPositive) return;
  if (!W.account()) {
    await openWallets();
    if (!W.account()) return;
  }
  const s = currentStock();
  const amountIn = n.c.amountIn;
  const eth = n.eth;
  setTab('run');
  const lines = [{ text: `${s.symbol}: ${route.label}, ${F.usd(n.sizeUsd)}.`, cls: 'muted' }, { text: 'Checking the quote at the latest block.' }];
  runLog(lines, 'check', 'checking');
  let fresh;
  try { fresh = await E.quote(route, amountIn); } catch (e) { fresh = { ok: false, error: E.explain(e) }; }
  if (!fresh.ok || !(fresh.profit > 0n)) {
    lines.push({ text: fresh.ok ? 'The gap closed before you sent. Nothing was sent.' : `The quote changed before you sent. ${sentence(fresh.error)} Nothing was sent.`, cls: 'err' });
    runLog(lines, 'error', 'no gap');
    state.run.result = { ok: false, code: 'closed' };
    requote();
    return;
  }
  const { toYou } = E.split(fresh.profit, feeBps());
  const minProfit = E.minProfitFor(fresh.profit, state.guard, feeBps());
  lines.push({ text: `Quote holds: gross ${F.usd(usdOf(fresh.profit, route, eth), { sign: true })}, you receive ${F.usd(usdOf(toYou, route, eth))}, reverts below ${F.usd(usdOf(minProfit, route, eth))}.` });
  lines.push({ text: 'Confirm the transaction in your wallet.' });
  runLog(lines, 'wallet', 'wallet');
  let sent;
  try {
    sent = await W.sendArb({ route, amountIn, minProfit, deadlineSec: 120 });
  } catch (e) {
    lines.pop();
    lines.push({ text: sentence((e && e.message) || E.explain(e)), cls: 'err' });
    if (e && e.code === 'revert') lines.push({ text: 'Nothing was sent: the cycle was checked before your wallet asked you to sign.', cls: 'muted' });
    runLog(lines, 'error', e && e.code === 'rejected' ? 'rejected' : 'not sent');
    state.run.result = { ok: false, code: (e && e.code) || 'error' };
    requote();
    return;
  }
  lines.pop();
  lines.push({ html: `<p class="run-line">Sent. ${txLink(sent.hash)}. Waiting for the block.</p>` });
  runLog(lines, 'pending', 'pending');
  let res;
  try {
    res = await sent.wait({ timeoutMs: 180000, pollMs: 700 });
  } catch (e) {
    lines.push({ text: sentence((e && e.message) || E.explain(e)), cls: 'err' });
    runLog(lines, 'error', 'no receipt');
    state.run.result = { ok: false, code: (e && e.code) || 'timeout', hash: sent.hash };
    return;
  }
  if (res.status === 'success') {
    const a = res.arb;
    if (a) {
      const toYouUsd = usdOf(a.toYou, route, eth);
      lines.push({ html: `<p class="run-line run-line--ok">Landed in block ${esc(F.block(res.block))}.</p>` });
      lines.push({ html: `<p class="run-big" data-app="run-result" data-profit="${esc(String(a.profit))}" data-fee="${esc(String(a.fee))}" data-to-you="${esc(String(a.toYou))}" data-hash="${esc(res.hash)}">+${esc(F.usd(toYouUsd))} to you</p>` });
      lines.push({ text: `Gross profit ${F.usd(usdOf(a.profit, route, eth))} (${tokenText(a.profit, route)}). Protocol fee ${F.usd(usdOf(a.fee, route, eth))}. You received ${tokenText(a.toYou, route)}.`, cls: 'ok' });
      toast(`Cycle landed: +${F.usd(toYouUsd)} to you`);
    } else {
      lines.push({ html: `<p class="run-line run-line--ok" data-app="run-result" data-hash="${esc(res.hash)}">Landed in block ${esc(F.block(res.block))}. The Arb event could not be read here; the transaction shows the profit.</p>` });
    }
    lines.push({ html: `<p class="run-line">${txLink(res.hash)} on the explorer.</p>` });
    runLog(lines, 'success', 'landed');
    state.run.result = { ok: true, hash: res.hash, arb: a };
  } else {
    lines.push({ text: sentence(res.error || 'The cycle reverted on chain.'), cls: 'err' });
    lines.push({ html: `<p class="run-line run-line--muted">${txLink(res.hash)}. A reverted cycle moves nothing; you paid only its gas.</p>` });
    runLog(lines, 'error', 'reverted');
    state.run.result = { ok: false, code: 'reverted', hash: res.hash };
  }
  state.newHash = res.hash;
  await refresh({ force: true });
  loadLogs();
  requote();
}

// ------------------------------------------------------------------------------------------------ pools window

// $2.33M, $960K, $5.9K, $412: depth in the narrow Pools window
function depthUsd(n) {
  if (!Number.isFinite(n) || n < 0) return F.EMPTY;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e4) return `$${Math.round(n / 1e3)}K`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${Math.round(n)}`;
}

function renderPools() {
  const s = currentStock();
  const body = A('pools-body');
  if (!s) { body.innerHTML = '<tr><td colspan="4">Pick a stock.</td></tr>'; setText(A('pools-meta'), F.EMPTY); return; }
  setText(A('pools-meta'), `${s.symbol} · ${s.livePools} of ${s.pools.length} live`);
  const route = currentRoute();
  const buy = route ? route.buy.key : null;
  const sell = route ? route.sell.key : null;
  const pools = s.pools.slice().sort((a, b) => (b.live - a.live) || (b.depthUsd - a.depthUsd));
  body.innerHTML = pools.map((p) => {
    const tag = p.key === buy ? '<span class="chip chip--open tag">buy</span>' : p.key === sell ? '<span class="chip chip--open tag">sell</span>' : '';
    const thin = !p.live ? `<span class="chip chip--thin tag">${p.reason === 'thin' ? 'thin' : 'no price'}</span>` : '';
    const dev = p.priceUsd > 0 ? F.bps(p.devBps).replace(' bps', '') : F.EMPTY;
    return `<tr class="${p.live ? '' : 'is-thin'}" data-key="${esc(p.key)}">
      <td><span class="pool-name">${esc(`${p.quote} ${F.feeTier(p.fee)}`)}</span>${tag}${thin}</td>
      <td class="n">${esc(p.priceUsd > 0 ? F.price(p.priceUsd) : F.EMPTY)}</td>
      <td class="n ${p.devBps > 0 ? 'up' : ''}">${esc(dev)}</td>
      <td class="n"><span class="depth">${esc(depthUsd(p.stockUsd))}</span><span class="depth">${esc(depthUsd(p.quoteUsd))}</span></td>
    </tr>`;
  }).join('');
}

// ------------------------------------------------------------------------------------------------ logs: Your Cycles, Tape

let logSeq = 0;
async function loadLogs() {
  if (!E.isLive()) { renderLogs(); return; }
  const seq = ++logSeq;
  state.logs.loading = true;
  const acct = state.account;
  try {
    const [tape, mine] = await Promise.all([
      arbLogs({ limit: 20, fromBlock }),
      acct ? arbLogs({ account: acct, limit: 20, fromBlock }) : Promise.resolve(null),
    ]);
    if (seq !== logSeq) return;
    state.logs = { tape, mine, error: null, loading: false, account: acct };
  } catch (e) {
    if (seq !== logSeq) return;
    state.logs = { ...state.logs, error: E.explain(e), loading: false };
  }
  renderLogs();
}

function logUsd(amount, log) {
  if (amount === null || amount === undefined) return null;
  const n = Number(amount) / 10 ** (log.startDecimals || 18);
  if (!Number.isFinite(n)) return null;
  if (log.start === 'USDG') return n;
  const eth = state.u && state.u.ethUsd;
  return eth ? n * eth : null;
}
const logUnits = (amount, log) => `${F.units(amount, log.startDecimals || 18, log.start === 'USDG' ? 4 : 6)} ${log.start || ''}`.trim();

function itemHtml(l, { mine }) {
  const isNew = state.newHash && l.hash === state.newHash;
  const amt = mine ? `+${F.usd(logUsd(l.toYou, l))} to you` : `+${F.usd(logUsd(l.profit, l))} profit`;
  const sub = mine
    ? `${logUnits(l.toYou, l)} · ${l.at ? F.ago(l.at) : F.block(l.block)}`
    : `fee ${F.usd(logUsd(l.fee, l))} · ${l.pools ? l.pools.length : 2} hops · ${l.at ? F.ago(l.at) : F.block(l.block)}`;
  return `<div class="app-item${isNew ? ' is-new' : ''}" data-hash="${esc(l.hash || '')}">
    <span class="app-item__sym">${esc(l.symbol || l.start || 'Cycle')}</span>
    <span class="app-item__main"><span class="app-item__amt">${esc(amt)}</span><span class="app-item__sub">${esc(sub)}</span></span>
    ${l.hash ? txLink(l.hash, 'app-item__tx') : ''}
  </div>`;
}

function renderLogs() {
  const mineHost = A('mine');
  const tapeHost = A('tape');
  const live = E.isLive();
  const acct = state.account;
  const mm = A('mine-meta');
  setText(mm, acct ? F.shortAddr(acct) : 'wallet');
  if (acct) mm.setAttribute('data-user-address', ''); else mm.removeAttribute('data-user-address');
  if (!live) {
    mineHost.innerHTML = `<p class="app-empty">${acct ? 'The engine deploys soon. Your cycles show here once it is live.' : 'Connect a wallet to see your cycles. The engine deploys soon.'}</p>`;
    tapeHost.innerHTML = '<p class="app-empty">The engine deploys soon. Every cycle anyone runs lands here.</p>';
    setText(A('tape-meta'), 'all callers');
    return;
  }
  const L = state.logs;
  if (!acct) mineHost.innerHTML = '<p class="app-empty">Connect a wallet to see your cycles.</p>';
  else if (L.error && !L.mine) mineHost.innerHTML = `<p class="app-empty">${esc(L.error)}</p>`;
  else if (!L.mine || L.account !== acct) mineHost.innerHTML = '<p class="app-empty"><span class="live is-loading">reading your cycles</span></p>';
  else if (!L.mine.length) mineHost.innerHTML = '<p class="app-empty">No cycles from this wallet yet.</p>';
  else mineHost.innerHTML = L.mine.map((l) => itemHtml(l, { mine: true })).join('');

  if (L.error && !L.tape) tapeHost.innerHTML = `<p class="app-empty">${esc(L.error)}</p>`;
  else if (!L.tape) tapeHost.innerHTML = '<p class="app-empty"><span class="live is-loading">reading the tape</span></p>';
  else if (!L.tape.length) tapeHost.innerHTML = '<p class="app-empty">No cycles yet. The first one lands here.</p>';
  else tapeHost.innerHTML = L.tape.map((l) => itemHtml(l, { mine: false })).join('');
  setText(A('tape-meta'), L.tape ? `${L.tape.length} latest` : 'all callers');
}

// ------------------------------------------------------------------------------------------------ engine window

async function readEngine() {
  const eng = E.engineAddress();
  if (!eng) return;
  try {
    const res = await multicall([
      { target: eng, fn: 'function feeBps() view returns (uint16)' },
      { target: eng, fn: 'function paused() view returns (bool)' },
      { target: eng, fn: 'function MAX_HOPS() view returns (uint8)' },
    ]);
    state.engine = {
      feeBps: res[0].ok ? Number(res[0].value) : PROTOCOL.feeBps,
      paused: res[1].ok ? !!res[1].value : false,
      hops: res[2].ok ? Number(res[2].value) : PROTOCOL.maxHops,
    };
  } catch { /* keep the config values */ }
  renderEnginePill();
  renderAction();
}

function renderEngineWin() {
  const win = A('engine-win');
  const live = E.isLive();
  const e = state.engine;
  const set = (k, v) => setText(win.querySelector(`[data-eng="${k}"]`), v);
  set('status', !live ? 'Deploys soon' : e && e.paused ? 'Paused' : 'Live');
  set('fee', `${feePctText()} of profit`);
  set('hops', String(e && Number.isFinite(e.hops) ? e.hops : PROTOCOL.maxHops));
  set('cap', F.pct(PROTOCOL.maxFeeBps / 1e4));
  set('quotes', live ? 'Exact eth_call' : state.canQuote === false ? 'Mid estimate' : 'Exact, preview');
  setText(A('engine-meta'), !live ? 'preview' : e && e.paused ? 'paused' : 'live');
  setText(document.querySelector('.app-tabs-note'), `Fee ${feePctText()} of profit · 0 on a loss`);
}

// ------------------------------------------------------------------------------------------------ popovers

let openPop = null;
function placePop(pop, anchor, align = 'left') {
  pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  let left = align === 'right' ? r.right - w : r.left;
  left = clamp(left, 10, Math.max(10, document.documentElement.clientWidth - w - 10));
  pop.style.left = `${Math.round(left + window.scrollX)}px`;
  pop.style.top = `${Math.round(r.bottom + window.scrollY + 6)}px`;
}
function closePop() {
  if (!openPop) return;
  const { pop, anchor } = openPop;
  pop.hidden = true;
  anchor.setAttribute('aria-expanded', 'false');
  openPop = null;
}
function togglePop(pop, anchor, align) {
  if (openPop && openPop.pop === pop) { closePop(); return false; }
  closePop();
  placePop(pop, anchor, align);
  anchor.setAttribute('aria-expanded', 'true');
  openPop = { pop, anchor };
  return true;
}
document.addEventListener('click', (e) => {
  if (!openPop) return;
  if (openPop.pop.contains(e.target) || openPop.anchor.contains(e.target)) return;
  closePop();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!A('wallet-modal').hidden) { closeWallets(); return; }
  if (openPop) { const a = openPop.anchor; closePop(); a.focus(); }
});
window.addEventListener('resize', () => { if (openPop) placePop(openPop.pop, openPop.anchor, openPop.pop === A('wallet-pop') ? 'right' : 'left'); });

// stock picker
function renderPickList() {
  const pop = A('pick-pop');
  if (pop.hidden || !state.u) return;
  const q = (A('pick-search').value || '').trim().toLowerCase();
  const list = state.u.stocks.slice().sort((a, b) => a.symbol.localeCompare(b.symbol))
    .filter((s) => !q || s.symbol.toLowerCase().includes(q) || String(s.label).toLowerCase().includes(q));
  const host = A('pick-list');
  host.innerHTML = list.length ? list.map((s) => `<button class="pick__item" type="button" role="option" aria-selected="${s.symbol === state.sym}" data-pick="${esc(s.symbol)}">
      ${logoHtml(s)}<span class="pick__sym">${esc(s.symbol)}</span><span class="pick__name">${esc(s.label)}</span>
      <span class="pick__edge ${s.open ? 'up' : 'down'}">${esc(s.best ? F.bps(s.best.midEdgeBps) : 'one pool')}</span></button>`).join('')
    : '<p class="pick__none">No stock matches.</p>';
}
function initPicker() {
  const btn = A('pick');
  const pop = A('pick-pop');
  btn.addEventListener('click', () => {
    if (togglePop(pop, btn, 'left')) {
      A('pick-search').value = '';
      renderPickList();
      A('pick-search').focus();
    }
  });
  A('pick-search').addEventListener('input', renderPickList);
  A('pick-search').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); const f = A('pick-list').querySelector('.pick__item'); if (f) f.focus(); }
    if (e.key === 'Enter') { const f = A('pick-list').querySelector('.pick__item'); if (f) f.click(); }
  });
  A('pick-list').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = $$('.pick__item', A('pick-list'));
    const i = items.indexOf(document.activeElement);
    e.preventDefault();
    if (e.key === 'ArrowUp' && i <= 0) { A('pick-search').focus(); return; }
    const j = clamp(i + (e.key === 'ArrowDown' ? 1 : -1), 0, items.length - 1);
    items[j].focus();
  });
  A('pick-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    closePop();
    selectStock(b.dataset.pick, { tab: state.tab === 'scan' ? 'route' : state.tab });
    btn.focus();
  });
  pop.querySelector('[data-close]').addEventListener('click', () => { closePop(); btn.focus(); });
}

// ------------------------------------------------------------------------------------------------ wallet

let walletBtn = null;
let walletResolve = null;
let offWallets = null;

function renderWalletBtn() {
  if (!walletBtn) return;
  const a = state.account;
  if (a) {
    walletBtn.setAttribute('data-user-address', '');
    setText(walletBtn, F.shortAddr(a));
    walletBtn.setAttribute('aria-label', `Wallet ${F.shortAddr(a)}, open the wallet menu`);
    walletBtn.setAttribute('aria-haspopup', 'dialog');
  } else {
    walletBtn.removeAttribute('data-user-address');
    setText(walletBtn, 'Connect');
    walletBtn.setAttribute('aria-label', 'Connect a wallet');
    walletBtn.setAttribute('aria-haspopup', 'dialog');
    if (openPop && openPop.pop === A('wallet-pop')) closePop();
  }
  // wallet menu content
  setText(A('wallet-addr'), a || F.EMPTY);
  const w = W.wallet();
  const right = state.chainId === CHAIN.id;
  setText(A('wallet-meta'), a ? `${w ? w.name : 'Wallet'} · ${right ? CHAIN.name : state.chainId ? 'another network' : 'network unknown'}` : F.EMPTY);
  A('wallet-switch').hidden = !a || right;
}

function renderWalletList() {
  const host = A('wallet-list');
  const list = W.listWallets();
  if (!list.length) {
    host.innerHTML = '<p class="wallets__msg">No wallet found in this browser. Install a wallet that can add Robinhood Chain, then reload this page.</p>';
    return;
  }
  host.innerHTML = list.map((w) => `<button class="os-button wallet-opt" type="button" data-wallet="${esc(w.id)}">${w.icon ? `<img src="${esc(w.icon)}" width="22" height="22" alt="">` : '<span class="wallet-opt__ph" aria-hidden="true"></span>'}<span>${esc(w.name)}</span></button>`).join('');
}

function openWallets() {
  const modal = A('wallet-modal');
  closePop();
  const msg = A('wallet-msg');
  msg.textContent = '';
  msg.classList.remove('is-err');
  renderWalletList();
  if (offWallets) offWallets();
  offWallets = W.onWallets(() => { if (!modal.hidden) renderWalletList(); });
  modal.hidden = false;
  const first = modal.querySelector('[data-wallet]') || modal.querySelector('.app-x');
  if (first) first.focus();
  return new Promise((resolve) => { walletResolve = resolve; });
}

function closeWallets() {
  const modal = A('wallet-modal');
  modal.hidden = true;
  if (offWallets) { offWallets(); offWallets = null; }
  if (walletResolve) { const r = walletResolve; walletResolve = null; r(W.account()); }
  if (walletBtn) walletBtn.focus({ preventScroll: true });
}

function initWalletUi() {
  const modal = A('wallet-modal');
  for (const c of modal.querySelectorAll('[data-close]')) c.addEventListener('click', closeWallets);
  modal.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const f = [...modal.querySelectorAll('button:not([disabled])')];
    if (!f.length) return;
    const i = f.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); } else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
  });
  A('wallet-list').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-wallet]');
    if (!b) return;
    const msg = A('wallet-msg');
    msg.classList.remove('is-err');
    msg.textContent = 'Waiting for your wallet.';
    for (const x of $$('[data-wallet]', modal)) x.disabled = true;
    try {
      await W.connect(b.dataset.wallet);
      msg.textContent = '';
      closeWallets();
      toast('Wallet connected');
    } catch (err) {
      msg.textContent = sentence((err && err.message) || 'The wallet did not connect.');
      msg.classList.add('is-err');
      for (const x of $$('[data-wallet]', modal)) x.disabled = false;
    }
  });
  const pop = A('wallet-pop');
  pop.querySelector('[data-close]').addEventListener('click', () => { closePop(); if (walletBtn) walletBtn.focus(); });
  A('wallet-disconnect').addEventListener('click', () => {
    W.disconnect();
    closePop();
    toast('Wallet disconnected');
    if (walletBtn) walletBtn.focus();
  });
  A('wallet-switch').addEventListener('click', async () => {
    try { await W.ensureChain(); toast('Switched to Robinhood Chain'); } catch (err) { toast(sentence(err.message), { kind: 'error', ms: 4000 }); }
    renderWalletBtn();
  });
  W.onChange((st) => {
    const changed = st.account !== state.account;
    state.account = st.account;
    state.chainId = st.chainId;
    renderWalletBtn();
    renderAction();
    if (changed) {
      state.logs = { ...state.logs, mine: null, account: null };
      renderLogs();
      loadLogs();
    }
  });
}

async function initWalletButton() {
  await shellReady;
  walletBtn = document.querySelector('[data-shell="wallet"]');
  if (!walletBtn) return;
  walletBtn.addEventListener('click', () => {
    if (W.account()) togglePop(A('wallet-pop'), walletBtn, 'right');
    else openWallets();
  });
  renderWalletBtn();
  try {
    const a = await W.reconnect();
    if (a) { state.account = a; state.chainId = W.chainId(); renderWalletBtn(); }
  } catch { /* stay disconnected */ }
}

// ------------------------------------------------------------------------------------------------ chart styling hook + resize

function initChart() {
  const host = A('chart');
  if (typeof ResizeObserver === 'function') {
    let last = 0;
    new ResizeObserver(() => {
      const w = host.clientWidth;
      if (w && w !== last) { last = w; renderChart(); }
    }).observe(host);
  }
}

// ------------------------------------------------------------------------------------------------ boot

function boot() {
  pulse = mountPulse({ onSelect: (sym) => selectStock(sym) });
  initTabs();
  initScan();
  initRoutes();
  initSize();
  initGuard();
  initPicker();
  initWalletUi();
  initChart();
  A('run').addEventListener('click', onRun);
  renderEngineWin();
  renderEnginePill();
  renderLogs();
  renderAction();
  initWalletButton();
  E.canQuote().then((c) => { state.canQuote = c; renderEngineWin(); }).catch(() => { state.canQuote = false; });
  refresh();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();

// for the end to end test and debugging in a console: read-only view of the page state
Object.defineProperty(window, '__arbApp', { value: Object.freeze({ state, refresh: () => refresh({ force: true }) }), configurable: true });
