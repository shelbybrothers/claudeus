/*
 * js/home-crt.js (landing): the CRT chapters of the home page.
 *
 *   initCrt()          hero clock, typewriter, mascot (3D flight, js/fly3d.js), CA box, the ASCII market canvas, lore mascot,
 *                      salute counter
 *   paintCrt(u)        everything that reads the live universe: hero live line, ticker tape (every stock with its
 *                      logo), the $ANT panel, the lore's "quote --best" line, and the ASCII market's bar heights
 *
 * Numbers only come from the universe (js/home-data.js: live chain read, or the dated data/pools.json snapshot).
 */
import { TOKEN } from './config.js';
import { markSVG } from './mark.js';
import { attachFly3d } from './fly3d.js';
import { startClock, whenVisible, reducedMotion, copyText, toast } from './shell.js';
import { price as fmtPrice, bps as fmtBps, usd as fmtUsd, block as fmtBlock, date as fmtDate } from './format.js';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fin = (n) => typeof n === 'number' && Number.isFinite(n);

// ------------------------------------------------------------------ hero

function initHero() {
  const clock = $('#crt-clock');
  if (clock) startClock(clock, { format: 'time' });

  const mascot = $('#crt-mascot');
  if (mascot) {
    mascot.innerHTML = markSVG({ eyeClass: 'eye' });
    mascot.addEventListener('click', () => { salute(1); bump(mascot); });
    attachFly3d(mascot); // hover or tap: it leaves the screen in 3D, tours the page, lands back
  }

  // typewriter: types the subtitle once, then leaves the block cursor blinking
  const type = $('#crt-type');
  if (type && !reducedMotion()) {
    const full = type.textContent;
    type.textContent = '';
    let i = 0;
    const step = () => {
      type.textContent = full.slice(0, ++i);
      if (i < full.length) setTimeout(step, 55 + Math.random() * 60);
    };
    setTimeout(step, 450);
  }

  // contract address box: blank until TOKEN.ca is set in js/config.js
  const val = $('[data-ca-value]');
  const btn = $('[data-ca-copy]');
  if (val && btn && TOKEN.ca) {
    val.textContent = TOKEN.ca;
    val.setAttribute('data-user-address', ''); // the one address allowed on screen (the CA control)
    btn.disabled = false;
    btn.addEventListener('click', async () => {
      const ok = await copyText(TOKEN.ca);
      toast(ok ? `$${TOKEN.symbol} CA copied` : 'Could not copy. Try again.', { kind: ok ? 'info' : 'error' });
    });
  }
}

// the tilted ribbon: a pixel star after every phrase, then the whole run twice so the -50% loop is seamless
const STAR = '<svg class="ribbon__star" viewBox="0 0 8 8" aria-hidden="true" focusable="false" shape-rendering="crispEdges"><path fill="currentColor" d="M3 0h2v3h3v2H5v3H3V5H0V3h3z"/></svg>';
function initRibbon() {
  const track = $('#ribbon-track');
  if (!track || track.dataset.built) return;
  track.dataset.built = '1';
  for (const item of track.querySelectorAll('.ribbon__item')) item.insertAdjacentHTML('beforeend', STAR);
  track.insertAdjacentHTML('beforeend', track.innerHTML);
}

function bump(el) {
  el.classList.remove('is-salute');
  void el.offsetWidth;
  el.classList.add('is-salute');
}

// ------------------------------------------------------------------ ASCII market (hero canvas)
// Stars above, a skyline of ASCII bars below: one bar per pool of the live universe, its height the pool's
// deviation from its stock's mid (a flat line when the pools agree). It breathes a little so it reads as live.

let bars = [];

function initSky() {
  const canvas = $('#crt-sky');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  let w = 0, h = 0, dpr = 1, raf = 0, running = false, t = 0, last = 0;
  const stars = [];
  const size = () => {
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(2, devicePixelRatio || 1);
    w = Math.max(1, Math.round(r.width));
    h = Math.max(1, Math.round(r.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    stars.length = 0;
    const n = Math.round((w * h) / 16000);
    for (let i = 0; i < n; i++) stars.push({ x: Math.random() * w, y: Math.random() * h * 0.62, c: '.+*'[Math.floor(Math.random() * 3)], p: Math.random() * 6.28 });
    draw();
  };
  const draw = () => {
    ctx.clearRect(0, 0, w, h);
    ctx.textBaseline = 'top';
    // stars
    ctx.font = '12px "JetBrains Mono", monospace';
    for (const s of stars) {
      const a = 0.18 + 0.22 * (0.5 + 0.5 * Math.sin(t * 1.3 + s.p));
      ctx.fillStyle = `rgba(243, 236, 226, ${a.toFixed(3)})`;
      ctx.fillText(s.c, s.x, s.y);
    }
    // skyline
    const cw = w < 700 ? 8 : 10, ch = w < 700 ? 12 : 14;
    ctx.font = `${ch - 2}px "JetBrains Mono", monospace`;
    const cols = Math.ceil(w / cw);
    const base = h - (w < 700 ? 64 : 78); // the skyline stands inside the frame, above the $ANT link
    for (let c = 0; c < cols; c++) {
      const v = barAt(c / cols);
      const wave = 0.5 + 0.5 * Math.sin(c * 0.37 + t * 0.9) * Math.sin(c * 0.11 - t * 0.4);
      const rows = Math.max(1, Math.round(2 + v * 9 + wave * 3));
      for (let r = 0; r < rows; r++) {
        const y = base - (r + 1) * ch;
        const top = r === rows - 1;
        const k = r / Math.max(1, rows - 1);
        const glyph = top ? (v > 0.55 ? '#' : '.') : (c + r) % 3 === 0 ? ':' : '|';
        const g = Math.round(120 + 80 * k), b = Math.round(30 + 20 * k);
        ctx.fillStyle = `rgba(${Math.round(200 + 55 * k)}, ${g}, ${b}, ${(0.16 + 0.5 * k).toFixed(3)})`;
        ctx.fillText(glyph, c * cw, y);
      }
    }
    // dotted ground line
    ctx.fillStyle = 'rgba(251, 173, 65, 0.35)';
    for (let x = 0; x < w; x += cw * 2) ctx.fillText('_', x, base - ch + 2);
  };
  const frame = (now) => {
    if (!running) return;
    if (now - last > 80) { t += (now - last) / 1000; last = now; draw(); }
    raf = requestAnimationFrame(frame);
  };
  size();
  if (typeof ResizeObserver === 'function') new ResizeObserver(size).observe(canvas);
  whenVisible(canvas, (on) => {
    if (reducedMotion()) on = false;
    if (on === running) return;
    running = on;
    if (on) { last = performance.now(); raf = requestAnimationFrame(frame); } else cancelAnimationFrame(raf);
  });
  initSky.redraw = draw;
}

function barAt(x) {
  if (!bars.length) return 0.25 + 0.15 * Math.sin(x * 19);
  const i = Math.min(bars.length - 1, Math.floor(x * bars.length));
  return bars[i];
}

// ------------------------------------------------------------------ salute counter (localStorage)

const SALUTE_KEY = 'claudeus.salutes';
const RANKS = [[0, 'Recruit'], [10, 'Legionary'], [50, 'Centurion'], [200, 'Legate'], [1000, 'Imperator']];
let salutes = 0;

function rankOf(n) { let r = RANKS[0][1]; for (const [min, name] of RANKS) if (n >= min) r = name; return r; }

function paintSalutes() {
  const c = $('#salute-count');
  const r = $('#salute-rank');
  if (c) c.textContent = String(salutes);
  if (r) r.textContent = rankOf(salutes);
}

function salute(by) {
  const before = rankOf(salutes);
  salutes += by;
  try { localStorage.setItem(SALUTE_KEY, String(salutes)); } catch { /* private mode */ }
  paintSalutes();
  const after = rankOf(salutes);
  if (after !== before) toast(`Promoted: ${after}`);
}

function initJoin() {
  try { salutes = Math.max(0, parseInt(localStorage.getItem(SALUTE_KEY) || '0', 10) || 0); } catch { salutes = 0; }
  const btn = $('#salute');
  if (btn) {
    btn.insertAdjacentHTML('afterbegin', markSVG({ eyeClass: 'eye' }));
    btn.addEventListener('click', () => { salute(1); bump(btn); });
  }
  const lore = $('#lore-mascot');
  if (lore) { lore.innerHTML = markSVG({ eyeClass: 'eye' }); attachFly3d(lore); }
  paintSalutes();
}

// ------------------------------------------------------------------ live: hero line, tape, $ANT, lore

function liveLine(u) {
  const open = u.stocks.filter((s) => s.open).length;
  const tracked = u.stocks.filter((s) => (s.livePools ?? 0) >= 2).length || u.stocks.length;
  const where = u.source === 'live' && u.block ? `block ${fmtBlock(u.block)}` : u.source === 'live' ? 'live' : `snapshot ${fmtDate(u.snapshotDate)}`;
  return `${tracked} stocks · ${fin(u.livePoolCount) ? u.livePoolCount : u.poolCount} pools · ${open} open now · ${where}`;
}

let tapeKey = '';
function paintTape(u) {
  const el = $('[data-tape]');
  if (!el) return;
  const stocks = [...u.stocks].sort((a, b) => (b.depthUsd || 0) - (a.depthUsd || 0));
  const item = (s) => {
    const logo = s.logo
      ? `<img src="${esc(s.logo)}" width="96" height="96" alt="" loading="lazy" decoding="async">`
      : `<span class="h-tick__noimg" aria-hidden="true">${esc(s.symbol.slice(0, 3))}</span>`;
    const px = fin(s.priceUsd) ? fmtPrice(s.priceUsd) : '';
    const sp = fin(s.spreadBps) && (s.livePools ?? 0) >= 2 ? fmtBps(s.spreadBps, { sign: false }) : '';
    return `<a class="h-tick" href="/app?stock=${encodeURIComponent(s.symbol)}" title="${esc(s.label || s.symbol)}">${logo}<span class="h-tick__sym">${esc(s.symbol)}</span>${px ? `<span class="h-tick__px">${esc(px)}</span>` : ''}${sp ? `<span class="h-tick__bps${s.open ? ' is-open' : ''}">${esc(sp)}</span>` : ''}</a>`;
  };
  const html = stocks.map(item).join('');
  if (html === tapeKey) return;
  tapeKey = html;
  // twice, so the -50% loop is seamless; the copy is hidden from assistive tech and from tab order
  el.innerHTML = `<div class="h-tape__set">${html}</div><div class="h-tape__set" aria-hidden="true">${html.replaceAll('<a class="h-tick"', '<a tabindex="-1" class="h-tick"')}</div>`;
}

function paintAnt(u) {
  const panel = $('#ant-panel');
  if (!panel) return;
  const s = u.stocks.find((x) => x.symbol === 'ANT');
  const set = (k, v) => { const el = panel.querySelector(`[data-ant="${k}"]`); if (el && el.textContent !== v) el.textContent = v; };
  set('src', u.source === 'live' ? 'live' : `snapshot ${fmtDate(u.snapshotDate)}`);
  if (!s) { set('price', 'not listed'); set('pools', 'no live pools'); return; }
  set('price', fin(s.priceUsd) ? fmtPrice(s.priceUsd) : 'no price');
  const live = s.livePools ?? s.pools?.length ?? 0;
  set('pools', `${live} live pool${live === 1 ? '' : 's'}`);
  set('spread', fin(s.spreadBps) && live >= 2 ? fmtBps(s.spreadBps, { sign: false }) : 'one pool, no spread');
  set('route', s.best?.label || 'none open');
  set('edge', s.best && fin(s.best.midEdgeBps) ? fmtBps(s.best.midEdgeBps) : 'n/a');
  set('depth', fin(s.depthUsd) ? fmtUsd(s.depthUsd, { compact: true }) : 'n/a');
}

function paintLore(u) {
  const el = $('[data-lore="best"]');
  if (!el) return;
  const best = u.stocks.filter((s) => s.best && fin(s.best.midEdgeBps)).sort((a, b) => b.best.midEdgeBps - a.best.midEdgeBps)[0];
  const text = best
    ? `${best.symbol}: ${best.best.label}, ${fmtBps(best.best.midEdgeBps)} after pool fees${best.best.midEdgeBps > 0 ? '. Open.' : '. In the fee band, so it waits.'}`
    : 'no route quoted yet';
  if (el.textContent !== text) el.textContent = text;
}

function paintBars(u) {
  const devs = [];
  for (const s of u.stocks) for (const p of s.pools || []) if (fin(p.devBps)) devs.push(Math.abs(p.devBps));
  if (!devs.length) return;
  const max = Math.max(...devs, 1);
  // spread the pools across the width in a stable order, softened so one outlier does not flatten the rest
  bars = devs.map((d) => Math.sqrt(d / max));
  initSky.redraw?.();
}

export function paintCrt(u) {
  const live = $('#crt-live');
  if (live) live.textContent = liveLine(u);
  paintTape(u);
  paintAnt(u);
  paintLore(u);
  paintBars(u);
}

export function initCrt() {
  initHero();
  initRibbon();
  initSky();
  initJoin();
}
