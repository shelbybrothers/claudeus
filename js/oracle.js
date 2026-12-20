/*
 * js/oracle.js (owner: app): the /oracle page. Read only, no wallet.
 * Per stock: the consensus price (depth-weighted mid of its live pools, js/chain.js), the 30 minute TWAP of its
 * deepest pool (chain.twapsUsd, one eth_call for every stock), dispersion (max over min pool price, in bps), depth
 * and pool count; then a heat table of every pool against its stock's consensus.
 * Refreshes every PROTOCOL.refreshMs while the tab is visible; TWAPs every fifth refresh. Never renders an address.
 */
import { shellReady } from './shell.js';
import { PROTOCOL } from './config.js';
import { readUniverse, twapsUsd } from './chain.js';
import * as F from './format.js';

const O = (name) => document.querySelector(`[data-or="${name}"]`);
const S = (name) => document.querySelector(`[data-stat="${name}"]`);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const setText = (el, s) => { if (el && el.textContent !== s) el.textContent = s; };
const loaded = (el, s) => { if (!el) return; el.classList.remove('is-loading'); setText(el, s); };

const state = { u: null, twaps: null, twapAt: 0, sort: { key: 'disp', dir: -1 } };

function logoHtml(stock) {
  if (stock.logo) return `<span class="app-logo"><img src="${esc(stock.logo)}" width="96" height="96" alt="" decoding="async"></span>`;
  return `<span class="app-logo" aria-hidden="true">${esc(stock.symbol.slice(0, 1))}</span>`;
}

const statusOf = (s) => (s.open ? 'open' : s.best ? 'band' : 'thin');
const RANK = { open: 0, band: 1, thin: 2 };

function twapOf(s) {
  return state.twaps ? state.twaps.get(s.symbol) || null : null;
}
function twapLabel(t) {
  if (!t) return '';
  if (t.spot) return 'spot';
  if (t.seconds >= 1800) return '30m';
  return t.seconds >= 60 ? `${Math.round(t.seconds / 60)}m` : `${t.seconds}s`;
}
const twapDev = (s) => {
  const t = twapOf(s);
  return t && s.priceUsd > 0 ? (t.priceUsd / s.priceUsd - 1) * 1e4 : null;
};

function sorted() {
  const list = state.u.stocks.slice();
  const { key, dir } = state.sort;
  const v = (s) => {
    switch (key) {
      case 'symbol': return s.symbol;
      case 'price': return s.priceUsd || 0;
      case 'twap': { const t = twapOf(s); return t ? t.priceUsd : -1; }
      case 'twapdev': { const d = twapDev(s); return d === null ? -1e9 : Math.abs(d); }
      case 'depth': return s.depthUsd || 0;
      case 'pools': return s.livePools;
      case 'status': return RANK[statusOf(s)] * 1e6 - (s.spreadBps || 0);
      default: return s.livePools >= 2 ? s.spreadBps : -1;
    }
  };
  list.sort((a, b) => {
    const x = v(a), y = v(b);
    if (typeof x === 'string') return x.localeCompare(y) * dir;
    return (x - y) * dir || a.symbol.localeCompare(b.symbol);
  });
  return list;
}

function renderStats() {
  const u = state.u;
  const withTwo = u.stocks.filter((s) => s.livePools >= 2);
  const disp = withTwo.map((s) => s.spreadBps).sort((a, b) => a - b);
  const median = disp.length ? (disp.length % 2 ? disp[(disp.length - 1) / 2] : (disp[disp.length / 2 - 1] + disp[disp.length / 2]) / 2) : null;
  const widest = withTwo.slice().sort((a, b) => b.spreadBps - a.spreadBps)[0] || null;
  loaded(S('stocks'), String(u.stocks.length));
  loaded(S('pools'), `${u.livePoolCount} / ${u.poolCount}`);
  loaded(S('median'), median === null ? F.EMPTY : F.bps(median, { sign: false }));
  loaded(S('widest'), widest ? F.bps(widest.spreadBps, { sign: false }) : F.EMPTY);
  setText(S('widest-s'), widest ? `${widest.symbol}, across ${widest.livePools} pools` : 'largest dispersion');
  loaded(S('eth'), F.usd(u.ethUsd));
  loaded(S('block'), u.block ? F.block(u.block) : F.EMPTY);
  setText(S('block-s'), u.source === 'snapshot' ? `snapshot ${F.date(u.snapshotDate)}` : u.stale ? 'last read, retrying' : 'Robinhood Chain');
  const at = u.source === 'snapshot'
    ? `snapshot ${F.date(u.snapshotDate)}, the chain did not answer`
    : `as of ${new Date(u.at).toISOString().slice(0, 16).replace('T', ' ')} UTC · block ${F.block(u.block).slice(1)}`;
  setText(O('asof'), at);
}

function renderTable() {
  const body = O('body');
  const list = sorted();
  body.innerHTML = list.map((s) => {
    const t = twapOf(s);
    const dev = twapDev(s);
    const st = statusOf(s);
    const chip = st === 'open' ? '<span class="chip chip--open">Open</span>' : st === 'band' ? '<span class="chip chip--band">In band</span>' : '<span class="chip chip--thin">One pool</span>';
    const twapCell = t ? `${esc(F.price(t.priceUsd))}<span class="sub">${esc(`${twapLabel(t)}, ${poolName(s, t.pool)}`)}</span>`
      : `${esc(F.EMPTY)}<span class="sub">${state.u.source === 'snapshot' ? 'needs the chain' : state.twaps ? 'no oracle' : 'reading'}</span>`;
    return `<tr data-sym="${esc(s.symbol)}">
      <td class="c-stock"><span class="stk">${logoHtml(s)}<span class="stk__text"><span class="stk__sym">${esc(s.symbol)}</span><span class="stk__name">${esc(s.label)}</span></span></span></td>
      <td class="n">${esc(F.price(s.priceUsd))}</td>
      <td class="n c-twap">${twapCell}</td>
      <td class="n c-twapdev">${esc(dev === null ? F.EMPTY : F.bps(dev))}</td>
      <td class="n">${esc(s.livePools >= 2 ? F.bps(s.spreadBps, { sign: false }) : F.EMPTY)}</td>
      <td class="n c-depth">${esc(F.usd(s.depthUsd, { compact: true }))}</td>
      <td class="n c-pools">${s.livePools}/${s.pools.length}</td>
      <td class="c-tag">${chip}</td>
    </tr>`;
  }).join('');
  setText(O('table-meta'), `${state.u.stocks.length} stocks`);
  for (const th of document.querySelectorAll('.otable th[data-sort]')) {
    th.setAttribute('aria-sort', th.dataset.sort === state.sort.key ? (state.sort.dir > 0 ? 'ascending' : 'descending') : 'none');
  }
}

function poolName(stock, key) {
  const p = stock.pools.find((x) => x.key === key);
  return p ? `${p.quote} ${F.feeTier(p.fee)}` : 'deepest pool';
}

const KEY_ORDER = (k) => (k[0] === 'U' ? 0 : 1) * 1e6 + Number(k.slice(1));
function heatClass(p) {
  if (!p) return 'h-none';
  if (!p.live) return 'h-thin';
  const d = p.devBps;
  const a = Math.abs(d);
  if (a < 5) return 'h-0';
  const lvl = a < 20 ? 1 : a < 50 ? 2 : a < 100 ? 3 : 4;
  return `h-${d > 0 ? 'p' : 'n'}${lvl}`;
}

function renderHeat() {
  const u = state.u;
  const keys = [...new Set(u.stocks.flatMap((s) => s.pools.map((p) => p.key)))].sort((a, b) => KEY_ORDER(a) - KEY_ORDER(b));
  const head = O('heat-head');
  const headHtml = `<tr><th scope="col">Stock</th>${keys.map((k) => `<th scope="col">${k[0] === 'U' ? 'USDG' : 'WETH'}<small>${esc(F.feeTier(Number(k.slice(1))))}</small></th>`).join('')}</tr>`;
  if (head.innerHTML !== headHtml) head.innerHTML = headHtml;
  const rows = u.stocks.slice().sort((a, b) => (b.livePools >= 2 ? b.spreadBps : -1) - (a.livePools >= 2 ? a.spreadBps : -1) || a.symbol.localeCompare(b.symbol));
  O('heat-body').innerHTML = rows.map((s) => `<tr><th scope="row" class="heat__sym">${esc(s.symbol)}</th>${keys.map((k) => {
    const p = s.pools.find((x) => x.key === k) || null;
    const cls = heatClass(p);
    if (!p) return `<td class="${cls}"></td>`;
    if (!p.live) return `<td class="${cls}" title="${esc(`${s.symbol} ${p.quote} ${F.feeTier(p.fee)}: thin, not in the mid`)}">thin</td>`;
    const r = Math.round(p.devBps);
    const txt = r === 0 ? '0' : `${r > 0 ? '+' : '-'}${Math.abs(r)}`;
    return `<td class="${cls}" title="${esc(`${s.symbol} ${p.quote} ${F.feeTier(p.fee)}: ${F.price(p.priceUsd)}, ${F.bps(p.devBps)} vs consensus`)}">${esc(txt)}</td>`;
  }).join('')}</tr>`).join('');
  setText(O('heat-meta'), `${u.livePoolCount} live of ${u.poolCount} pools`);
}

function render() {
  if (!state.u) return;
  renderStats();
  renderTable();
  renderHeat();
}

// ------------------------------------------------------------------ refresh

let timer = 0;
let ticks = 0;
let busy = false;

async function refresh() {
  clearTimeout(timer);
  if (document.hidden) return;
  if (!busy) {
    busy = true;
    try {
      const u = await readUniverse({ maxAgeMs: Math.max(1000, PROTOCOL.refreshMs - 800) });
      state.u = u;
      render();
      if (u.source === 'live' && (!state.twaps || ticks % 5 === 0)) {
        try {
          const t = await twapsUsd(u.stocks, 1800, { ethUsd: u.ethUsd });
          if (t && t.size) { state.twaps = t; state.twapAt = Date.now(); }
          else if (!state.twaps) state.twaps = new Map();
        } catch { if (!state.twaps) state.twaps = new Map(); }
        render();
      }
    } catch { /* readUniverse falls back to the snapshot on its own */ }
    finally { busy = false; }
  }
  ticks++;
  if (!document.hidden) timer = setTimeout(refresh, PROTOCOL.refreshMs);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(timer);
  else refresh();
});

function initSort() {
  for (const th of document.querySelectorAll('.otable th[data-sort]')) {
    th.querySelector('button').addEventListener('click', () => {
      const key = th.dataset.sort;
      if (state.sort.key === key) state.sort.dir = -state.sort.dir;
      else state.sort = { key, dir: key === 'symbol' || key === 'status' ? 1 : -1 };
      if (state.u) renderTable();
    });
  }
}

async function boot() {
  await shellReady;
  setText(O('every'), String(Math.round(PROTOCOL.refreshMs / 1000)));
  initSort();
  refresh();
}

boot();
