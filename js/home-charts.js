/*
 * js/home-charts.js (owner: landing): the live charts of the home page, chart windows with live data.
 *
 *   renderHeat(root, u)     Spread.Heatmap: one cell per stock, shade = live best edge after pool fees, N / total OPEN
 *   renderScatter(svg, u)   Spread vs Depth: log depth (x) against spread (y), one diamond per stock, stars for open
 *   renderBands(el, u)      Fee Bands: widest spreads as bars, a tick at each stock's best route fee band
 *   renderTiers(el, u)      Fee Tiers: fee on $1,000 per Uniswap tier, live pool counts per tier, Claudeus' fee
 *
 * Every figure comes from the universe (live or the dated snapshot) or a protocol constant.
 */
import { bps, usd, feeTier, num } from './format.js';
import { PROTOCOL } from './config.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const edgeOf = (s) => (s.best && Number.isFinite(s.best.midEdgeBps) ? s.best.midEdgeBps : null);
const withSpread = (u) => u.stocks.filter((s) => (s.livePools ?? 0) >= 2 && Number.isFinite(s.spreadBps));

// ------------------------------------------------------------------ heatmap

function mix(a, b, t) {
  const pa = [parseInt(a.slice(1, 3), 16), parseInt(a.slice(3, 5), 16), parseInt(a.slice(5, 7), 16)];
  const pb = [parseInt(b.slice(1, 3), 16), parseInt(b.slice(3, 5), 16), parseInt(b.slice(5, 7), 16)];
  return `rgb(${pa.map((v, i) => Math.round(v + (pb[i] - v) * t)).join(', ')})`;
}

function shadeFor(edge) {
  if (edge === null) return '#f6f2ea';
  // -60 bps or worse reads almost white, 0 and above reads as ink (grey steps)
  const t = Math.max(0, Math.min(1, (edge + 60) / 60));
  return mix('#efe9df', '#141413', t);
}

export function renderHeat(root, u) {
  if (!root || !u) return;
  const grid = root.querySelector('[data-heat="grid"]');
  const line = root.querySelector('[data-heat="line"]');
  const open = root.querySelector('[data-heat="open"]');
  const stocks = u.stocks;
  const openN = stocks.filter((s) => s.open).length;
  if (open) open.textContent = `${openN} / ${stocks.length}`;
  const defaultLine = 'Live edge per stock, after pool fees ...';
  if (grid.children.length !== stocks.length) {
    grid.innerHTML = stocks.map(() => '<span class="h-heat__cell" role="img"></span>').join('');
    grid.addEventListener('mouseleave', () => { if (line) line.textContent = defaultLine; });
    grid.addEventListener('focusout', () => { if (line) line.textContent = defaultLine; });
  }
  stocks.forEach((s, i) => {
    const cell = grid.children[i];
    const e = edgeOf(s);
    const txt = e === null ? `${s.symbol}: no live route` : `${s.symbol}: best edge ${bps(e)}${s.open ? ', open' : ', in band'}`;
    cell.style.setProperty('--shade', shadeFor(e));
    cell.setAttribute('aria-label', txt);
    cell.dataset.tip = `${s.symbol} · ${e === null ? 'no route' : bps(e)} · ${s.livePools ?? 0} pools`;
    if (!cell.dataset.wired) {
      cell.dataset.wired = '1';
      const show = () => { if (line) line.textContent = cell.dataset.tip; };
      cell.addEventListener('mouseenter', show);
      cell.addEventListener('focus', show);
    }
  });
}

// ------------------------------------------------------------------ scatter (Spread vs Depth)

function niceMax(v) {
  // maxima whose quarters are round numbers (the axes show 0, 1/4, 1/2, 3/4)
  const steps = [20, 40, 60, 80, 100, 120, 160, 200, 240, 280, 320, 400, 600, 800, 1000, 1200, 1600, 2000];
  return steps.find((s) => s >= v) || Math.ceil(v / 1000) * 1000;
}
const kUsd = (v) => (v >= 1e6 ? `$${num(v / 1e6, { digits: 0 })}M` : v >= 1e3 ? `$${num(v / 1e3, { digits: 0 })}K` : `$${num(v, { digits: 0 })}`);

export function renderScatter(svg, u) {
  if (!svg || !u) return;
  const W = 368, H = 300;
  const L = 44, R = 22, T = 12, B = 30; // plot insets inside the frame
  const pts = withSpread(u).filter((s) => s.depthUsd > 0);
  if (!pts.length) return;
  const yMax = niceMax(Math.max(...pts.map((s) => s.spreadBps)) * 1.08);
  const dMin = Math.max(1e2, 10 ** Math.floor(Math.log10(Math.min(...pts.map((s) => s.depthUsd)))));
  const dMax = 10 ** Math.ceil(Math.log10(Math.max(...pts.map((s) => s.depthUsd))));
  const x = (d) => L + ((Math.log10(d) - Math.log10(dMin)) / (Math.log10(dMax) - Math.log10(dMin))) * (W - L - R);
  const y = (b) => T + (1 - b / yMax) * (H - T - B);
  let h = '';
  // grid: vertical per decade, horizontal per quarter
  for (let e = Math.log10(dMin); e <= Math.log10(dMax) + 1e-9; e++) {
    const gx = x(10 ** e);
    h += `<line class="grid" x1="${gx.toFixed(1)}" y1="${T}" x2="${gx.toFixed(1)}" y2="${H - B}"/>`;
    h += `<rect class="tickbox" x="${(gx - 17).toFixed(1)}" y="${H - B + 6}" width="34" height="13"/><text class="ax" x="${gx.toFixed(1)}" y="${H - B + 16}" text-anchor="middle">${esc(kUsd(10 ** e))}</text>`;
  }
  for (let q = 0; q <= 4; q++) {
    const v = (yMax * q) / 4;
    const gy = y(v);
    h += `<line class="grid" x1="${L}" y1="${gy.toFixed(1)}" x2="${W - R}" y2="${gy.toFixed(1)}"/>`;
    h += `<rect class="tickbox" x="${L - 32}" y="${(gy - 7).toFixed(1)}" width="26" height="13"/><text class="ax" x="${L - 19}" y="${(gy + 3).toFixed(1)}" text-anchor="middle">${num(v, { digits: 0 })}</text><line class="axis" x1="${L - 6}" y1="${gy.toFixed(1)}" x2="${L}" y2="${gy.toFixed(1)}"/>`;
  }
  h += `<line class="axis" x1="${L}" y1="${T}" x2="${L}" y2="${H - B}"/>`;
  h += `<text class="lab" transform="translate(9 ${((H - B + T) / 2).toFixed(1)}) rotate(-90)" text-anchor="middle">spread (bps)</text>`;
  // points: the widest six get labels
  const labelled = new Set();
  const placed = [];
  for (const s of pts.slice().sort((a, b) => b.spreadBps - a.spreadBps)) {
    if (labelled.size >= 6) break;
    const px = x(Math.min(dMax, Math.max(dMin, s.depthUsd))), py = y(s.spreadBps);
    if (placed.some(([qx, qy]) => Math.abs(qx - px) < 44 && Math.abs(qy - py) < 13)) continue;
    placed.push([px, py]);
    labelled.add(s.symbol);
  }
  for (const s of pts.sort((a, b) => a.spreadBps - b.spreadBps)) {
    const px = x(Math.min(dMax, Math.max(dMin, s.depthUsd)));
    const py = y(s.spreadBps);
    const e = edgeOf(s);
    const weth = s.best && s.best.start === 'WETH';
    const tip = `${s.symbol}: spread ${bps(s.spreadBps, { sign: false })}, depth ${usd(s.depthUsd, { compact: true })}${e === null ? '' : `, edge ${bps(e)}`}`;
    const shape = s.open
      ? `<path class="pt pt--open" d="${star(px, py, 6.5, 2.8)}"/>`
      : `<rect class="pt${weth ? ' pt--weth' : ''}" x="${(px - 3.6).toFixed(1)}" y="${(py - 3.6).toFixed(1)}" width="7.2" height="7.2" transform="rotate(45 ${px.toFixed(1)} ${py.toFixed(1)})"/>`;
    h += `<g class="pt-g" role="img" aria-label="${esc(tip)}"><title>${esc(tip)}</title>${shape}`;
    if (labelled.has(s.symbol)) h += `<text class="lab" x="${(px + (px > W - 60 ? -8 : 8)).toFixed(1)}" y="${(py + 4).toFixed(1)}" text-anchor="${px > W - 60 ? 'end' : 'start'}">${esc(s.symbol)}</text>`;
    h += '</g>';
  }
  svg.innerHTML = h;
}

function star(cx, cy, r1, r2) {
  let d = '';
  for (let i = 0; i < 10; i++) {
    const r = i % 2 ? r2 : r1;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    d += `${i ? 'L' : 'M'}${(cx + r * Math.cos(a)).toFixed(2)} ${(cy + r * Math.sin(a)).toFixed(2)}`;
  }
  return `${d}Z`;
}

// ------------------------------------------------------------------ bars (Fee Bands)

function barRow({ chip, chipClass = '', sub = '', w = 0, band = null, val }) {
  return `<div class="h-brow"><div class="h-brow__head"><span class="h-brow__chip ${chipClass}">${esc(chip)}</span><span>${esc(sub)}</span></div>`
    + `<div class="h-brow__track"><i></i><i></i><i></i><i></i><span class="h-brow__fill" data-w="${w.toFixed(2)}"></span>`
    + (band === null ? '' : `<span class="h-brow__band" data-b="${band.toFixed(2)}"></span>`)
    + `<span class="h-brow__val">${esc(val)}</span></div></div>`;
}

// The value sits at the right end of the track. It is reversed out only where the bar is really under it, which
// takes measuring: a long value like "164 bps" on a narrow column needs far more bar than a short one. The bar also
// grows over 0.8s, so the label turns white only once the bar has arrived, never over the empty grey track, and
// turns back the moment it does not cover it (a resize). Dark on grey is the safe state, so that is the default.
function fitBarLabels(el) {
  for (const track of el.querySelectorAll('.h-brow__track')) {
    const val = track.querySelector('.h-brow__val');
    const fill = track.querySelector('.h-brow__fill');
    if (!val || !fill) continue;
    const trackW = track.clientWidth;
    if (!trackW) continue; // no layout yet (a hidden column): leave the label dark
    const w = Number(fill.dataset.w);
    if (!Number.isFinite(w)) continue;
    // the bar has to cover the label's left edge with a little room to spare
    const covers = (trackW * w) / 100 >= trackW - val.offsetWidth - 2 + 3;
    if (!covers) { val.classList.remove('h-brow__val--ink'); continue; }
    if (val.classList.contains('h-brow__val--ink')) continue;
    const reverse = () => { if (track.isConnected) val.classList.add('h-brow__val--ink'); };
    fill.addEventListener('transitionend', reverse, { once: true });
    setTimeout(reverse, 900); // a hidden tab or reduced motion never fires transitionend
  }
}

const fitted = new WeakSet();

function applyWidths(el) {
  for (const f of el.querySelectorAll('[data-w]')) f.style.setProperty('--w', `${f.dataset.w}%`);
  for (const b of el.querySelectorAll('[data-b]')) b.style.setProperty('--b', `${b.dataset.b}%`);
  fitBarLabels(el);
  if (!fitted.has(el)) {
    fitted.add(el);
    window.addEventListener('resize', () => fitBarLabels(el));
  }
}

export function renderBands(el, u) {
  if (!el || !u) return;
  const rows = withSpread(u).sort((a, b) => b.spreadBps - a.spreadBps).slice(0, 9);
  if (!rows.length) return;
  const max = niceMax(Math.max(...rows.map((s) => Math.max(s.spreadBps, s.best ? s.best.feeBps || 0 : 0))) * 1.02);
  let h = rows.map((s) => {
    const band = s.best && Number.isFinite(s.best.feeBps) ? s.best.feeBps : null;
    return barRow({
      chip: s.symbol,
      chipClass: s.open ? 'h-brow__chip--open' : s.best && s.best.start === 'WETH' ? 'h-brow__chip--weth' : '',
      sub: band === null ? `${s.livePools} pools` : `band ${bps(band, { sign: false })}`,
      w: Math.min(100, (s.spreadBps / max) * 100),
      band: band === null ? null : Math.min(99.5, (band / max) * 100),
      val: bps(s.spreadBps, { sign: false }),
    });
  }).join('');
  h += `<div class="h-bars__axis" aria-hidden="true">${[0, 1, 2, 3].map((q) => `<span data-l="${q * 25}">${num((max * q) / 4, { digits: 0 })}</span>`).join('')}</div>`;
  el.innerHTML = h;
  applyWidths(el);
  for (const s of el.querySelectorAll('.h-bars__axis span')) s.style.left = `${s.dataset.l}%`;
}

// ------------------------------------------------------------------ Fee Tiers

const TIERS = [10000, 3000, 500, 100];

export function renderTiers(el, u) {
  if (!el || !u) return;
  const feeCol = el.querySelector('[data-col="fee"]');
  const poolCol = el.querySelector('[data-col="pools"]');
  const count = new Map();
  let total = 0;
  for (const s of u.stocks) for (const p of s.pools || []) {
    if (!p.live) continue;
    const k = `${p.quote}.${p.fee}`;
    count.set(k, (count.get(k) || 0) + 1);
    total++;
  }
  const rows = [];
  for (const fee of TIERS) for (const q of ['USDG', 'WETH']) rows.push({ q, fee, n: count.get(`${q}.${fee}`) || 0 });
  const maxN = Math.max(1, ...rows.map((r) => r.n));
  const feeRows = rows.map((r) => barRow({
    chip: `${r.q} ${feeTier(r.fee)}`, chipClass: r.q === 'WETH' ? 'h-brow__chip--weth' : '', sub: 'Uniswap v3',
    w: (r.fee / 10000) * 100, val: usd((1000 * r.fee) / 1e6),
  })).join('') + barRow({ chip: 'Claudeus', chipClass: 'h-brow__chip--open', sub: '0 on a loss', w: 0, val: `${PROTOCOL.feeBps / 100}% of profit` });
  const poolRows = rows.map((r) => barRow({
    chip: `${r.q} ${feeTier(r.fee)}`, chipClass: r.q === 'WETH' ? 'h-brow__chip--weth' : '', sub: 'Uniswap v3',
    w: (r.n / maxN) * 100, val: String(r.n),
  })).join('') + barRow({ chip: 'Claudeus', chipClass: 'h-brow__chip--open', sub: 'scans every one', w: 0, val: String(total) });
  feeCol.innerHTML = `<p class="h-price__h">fee on $1,000 swapped ...</p>${feeRows}`;
  poolCol.innerHTML = `<p class="h-price__h">live pools ...</p>${poolRows}`;
  applyWidths(el);
}
