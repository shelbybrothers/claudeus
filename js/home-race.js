/*
 * js/home-race.js (owner: landing): "Manual vs Flash", a two-terminal race.
 *
 *   initRace(stage)   left terminal streams a real engine quote for the best live route (bestSize in
 *                     js/engine.js); when the engine cannot quote it shows the mid-edge estimate and says so.
 *                     The right terminal types the manual path slowly: bridge, approve, buy, sell, capital locked.
 *   setRaceUniverse(u) feed each fresh universe (the next lap quotes its best route)
 *
 * Runs only while the stage is on screen; reduced motion shows both terminals finished.
 */
import { whenVisible, reducedMotion } from './shell.js';
import { usd, bps, units, block as fmtBlock, date as fmtDate } from './format.js';
import { USDG, WETH } from './config.js';

const ROWS = 28;           // body rows that fit a 440px terminal at 15px
const QUOTE_EVERY_MS = 45000;

let stage, flashEl, manualEl, flashState, manualState, sizeEl;
let universe = null;
let quoted = null;          // { at, key, lines, sizeUsd, estimate }
let running = false, lap = 0, timers = [];
let quoting = null;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function setRaceUniverse(u) {
  universe = u;
  if (running && !quoted && !quoting) runLap();
}

// ------------------------------------------------------------------ scripts

function jsonLine(key, value, last = false) {
  const v = typeof value === 'number' ? `<span class="n">${esc(value)}</span>` : `<span class="s">"${esc(value)}"</span>`;
  return `  <span class="k">"${esc(key)}"</span>: ${v}${last ? '' : ','}`;
}

function startUnits(route, raw) {
  const isUsdg = String(route.startAddress || '').toLowerCase() === USDG.address.toLowerCase() || route.start === 'USDG';
  return isUsdg ? `${units(raw, USDG.decimals, 2)} USDG` : `${units(raw, WETH.decimals, 5)} WETH`;
}

function flashScript(q) {
  const r = q.route;
  const head = [
    { html: '$ claudeus quote --best', strong: true },
    { html: q.estimate ? 'Engine quote not available here, estimating from mid prices ...' : 'Simulating the whole cycle against live pools, one eth_call ...' },
    { html: '' },
    { html: '{' },
  ];
  const body = [];
  body.push(['stock', r.symbol]);
  body.push(['route', r.label]);
  body.push(['hops', r.hops || (r.pools ? r.pools.length : 2)]);
  body.push(['poolFees', bps(r.feeBps, { sign: false })]);
  if (q.estimate) {
    body.push(['midEdge', bps(r.midEdgeBps)]);
    body.push(['size', usd(q.sizeUsd, { digits: q.sizeUsd >= 100 ? 0 : 2 })]);
    body.push(['estimate', `${usd(q.profitUsd, { sign: true })} before gas`]);
    body.push(['note', 'estimate from mid prices, not a quote']);
    body.push(['capital', '$0']);
    body.push(['transactions', 1]);
    body.push(['source', q.source]);
  } else {
    body.push(['size', usd(q.sizeUsd, { digits: q.sizeUsd >= 100 ? 0 : 2 })]);
    body.push(['amountIn', startUnits(r, q.amountInUsed)]);
    body.push(['amountOut', startUnits(r, q.amountOut)]);
    body.push(['profit', usd(q.profitUsd, { sign: true })]);
    if (q.profitable) {
      body.push(['protocolFee', usd(q.profitUsd - q.toYouUsd)]);
      body.push(['toYou', usd(q.toYouUsd, { sign: true })]);
    } else {
      body.push(['result', 'no gap right now: this cycle would revert, gas only']);
    }
    body.push(['capital', '$0']);
    body.push(['transactions', 1]);
    body.push(['source', q.source]);
  }
  const lines = head.concat(body.map(([k, v], i) => ({ html: jsonLine(k, v, i === body.length - 1) })), [{ html: '}' }]);
  return lines;
}

function manualScript(q) {
  const r = q.route;
  const sym = esc(r.symbol);
  const size = usd(q.sizeUsd, { digits: q.sizeUsd >= 100 ? 0 : 2 });
  const buy = r.buy ? `${r.buy.quote} ${(r.buy.fee / 1e4).toFixed(2)}%` : 'the cheap';
  const sell = r.sell ? `${r.sell.quote} ${(r.sell.fee / 1e4).toFixed(2)}%` : 'the rich';
  const needsSwap = r.buy && r.sell && r.buy.quote !== r.sell.quote;
  const lines = [
    { text: `$ manual arb ${r.symbol} --size ${size}`, strong: true },
    { text: `Bridging ${size} onto Robinhood Chain. Waiting ...` },
    { text: '' },
    { text: `tx 1  approve ${r.start || 'USDG'} for the router` },
    { text: '      waiting for your signature ...' },
    { text: `tx 2  buy ${sym} in the ${buy} pool` },
    { text: `      ${size} locked until it fills` },
    { text: `tx 3  sell ${sym} in the ${sell} pool` },
    { text: needsSwap ? '      plus a USDG / WETH swap to close the loop' : '      price moved while you waited' },
    { text: '' },
    { text: `capital locked   ${size}` },
    { text: 'transactions     3 or more' },
    { text: 'the gap may be gone by now' },
  ];
  return lines;
}

// ------------------------------------------------------------------ quoting

function estimateFrom(u) {
  const r = u && u.best;
  if (!r) return null;
  const sizeUsd = 1000;
  return {
    route: r, estimate: true, sizeUsd, profitUsd: (sizeUsd * r.midEdgeBps) / 1e4,
    source: u.source === 'live' && u.block ? `mid prices at block ${fmtBlock(u.block)}` : `snapshot ${fmtDate(u.snapshotDate)}`,
  };
}

// The best live routes by mid edge (one per stock), quoted in turn with bestSize until one pays. When none pays
// the first route is shown at the app's $100 grid size: a real quote that says there is no gap right now.
async function quoteBest(u) {
  const routes = (u && Array.isArray(u.stocks) ? u.stocks.map((s) => s.best) : [])
    .filter((r) => r && !r.estimateOnly && Array.isArray(r.pools))
    .sort((a, b) => b.midEdgeBps - a.midEdgeBps)
    .slice(0, 3);
  if (!routes.length) return estimateFrom(u);
  try {
    const eng = await import('./engine.js');
    if (!(await eng.canQuote())) return estimateFrom(u);
    const source = `engine ${eng.isLive() ? 'quote' : 'preview quote'}${u.block ? `, block ${fmtBlock(u.block)}` : ''}`;
    let first = null;
    for (const r of routes) {
      const res = await eng.bestSize(r, u.ethUsd);
      if (!res || !res.ok || res.profitUsd === null || !Number.isFinite(res.sizeUsd)) continue;
      if (res.profitable) {
        return { route: r, estimate: false, sizeUsd: res.sizeUsd, amountInUsed: res.amountInUsed, amountOut: res.amountOut, profitUsd: res.profitUsd, toYouUsd: res.toYouUsd ?? 0, profitable: true, source };
      }
      if (!first) first = { r, res };
    }
    if (!first) return estimateFrom(u);
    const grid = Array.isArray(first.res.grid) ? first.res.grid.filter((g) => g.ok) : [];
    const q = grid.find((g) => Number(g.sizeUsd) === 100) || grid[0] || first.res;
    return { route: first.r, estimate: false, sizeUsd: q.sizeUsd, amountInUsed: q.amountInUsed, amountOut: q.amountOut, profitUsd: q.profitUsd, toYouUsd: 0, profitable: false, source };
  } catch (e) {
    console.warn('home: quote failed, showing the estimate', e && e.message);
    return estimateFrom(u);
  }
}

function prepare() {
  if (quoting || !universe) return quoting;
  const fresh = quoted && Date.now() - quoted.at < QUOTE_EVERY_MS && quoted.key === (universe.best && universe.best.id);
  if (fresh) return Promise.resolve(quoted);
  const u = universe;
  quoting = quoteBest(u).then((q) => {
    if (q) quoted = { ...q, at: Date.now(), key: u.best && u.best.id };
    return quoted;
  }).finally(() => { quoting = null; });
  return quoting;
}

// ------------------------------------------------------------------ the race

function rows(el, n) {
  el.innerHTML = '<li></li>'.repeat(n);
  return [...el.children];
}

function clear() {
  for (const t of timers) clearTimeout(t);
  timers = [];
}
const later = (ms, fn) => { timers.push(setTimeout(fn, ms)); };

function paintFinished(q) {
  const f = flashScript(q);
  const fl = rows(flashEl, Math.min(ROWS, f.length));
  f.slice(0, ROWS).forEach((l, i) => { fl[i].innerHTML = l.html; fl[i].classList.toggle('is-strong', !!l.strong); fl[i].classList.add('is-done'); });
  const m = manualScript(q);
  const ml = rows(manualEl, Math.min(ROWS, m.length));
  m.slice(0, ROWS).forEach((l, i) => { ml[i].textContent = l.text; ml[i].classList.toggle('is-strong', !!l.strong); ml[i].classList.add('is-done'); });
  flashState.textContent = q.estimate ? 'estimate' : 'done, 1 tx';
  manualState.textContent = 'tx 3 of 3';
}

async function runLap() {
  clear();
  const my = ++lap;
  const q = await prepare();
  if (!running || my !== lap || !q) return;
  if (sizeEl) sizeEl.textContent = usd(q.sizeUsd, { digits: q.sizeUsd >= 100 ? 0 : 2 });
  if (reducedMotion()) { paintFinished(q); return; }

  const f = flashScript(q).slice(0, ROWS);
  const m = manualScript(q).slice(0, ROWS);
  const fl = rows(flashEl, f.length);
  const ml = rows(manualEl, m.length);
  flashState.textContent = 'quoting';
  manualState.textContent = 'tx 0 of 3';

  // flash: the command types fast, then the JSON streams line by line
  let t = 250;
  const cmd = f[0].html;
  for (let i = 1; i <= cmd.length; i++) later(t + i * 22, () => { fl[0].textContent = cmd.slice(0, i); });
  t += cmd.length * 22 + 120;
  later(t, () => { fl[0].classList.add('is-done', 'is-strong'); });
  f.slice(1).forEach((l, k) => {
    later(t + 160 + k * 55, () => { const li = fl[k + 1]; li.innerHTML = l.html; li.classList.add('is-done'); });
  });
  const flashEnd = t + 160 + f.length * 55;
  later(flashEnd, () => { flashState.textContent = q.estimate ? 'estimate' : 'done, 1 tx'; });

  // manual: types every line slowly and waits between transactions
  let mt = 300;
  m.forEach((l, i) => {
    const text = l.text;
    const speed = i < 2 ? 38 : 55;
    for (let c = 1; c <= text.length; c++) {
      later(mt + c * speed, () => { ml[i].innerHTML = `${esc(text.slice(0, c))}<span class="caret"></span>`; });
    }
    mt += text.length * speed + 60;
    later(mt, () => {
      ml[i].textContent = text;
      if (l.strong) ml[i].classList.add('is-strong');
      ml[i].classList.add('is-done');
      if (/^tx \d/.test(text)) manualState.textContent = `tx ${text[3]} of 3`;
    });
    mt += /^tx \d|Waiting/.test(text) ? 900 : 180;
  });
  later(mt + 4200, () => { if (running && my === lap) runLap(); });
}

function setRunning(on) {
  if (on === running) return;
  running = on;
  if (on) runLap();
  else { clear(); lap++; }
}

export function initRace(el) {
  stage = el;
  if (!stage) return;
  flashEl = stage.querySelector('[data-race="flash"]');
  manualEl = stage.querySelector('[data-race="manual"]');
  flashState = stage.querySelector('[data-race="flash-state"]');
  manualState = stage.querySelector('[data-race="manual-state"]');
  sizeEl = document.querySelector('[data-race="size"]');
  rows(flashEl, 1);
  rows(manualEl, 1);
  flashEl.firstChild.textContent = 'waiting for the scan ...';
  whenVisible(stage, setRunning, { threshold: 0.15 });
}
