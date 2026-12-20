/*
 * js/deck.js (owner: docs): the /deck keyboard slides.
 *
 *  Stack mode (default): the 12 slides are 1280 x 720 stages scaled to the page width (--s), stacked one
 *  under another; under 810 px they reflow into cards (css/docs.css). Keys: ArrowRight / ArrowDown / PageDown / Space / j move
 *  to the next slide, ArrowLeft / ArrowUp / PageUp / Shift+Space / k to the previous one, Home / End jump, P presents.
 *  A horizontal swipe on a slide moves too. The dock (bottom right) has previous, count, next and present.
 *  Present mode: one slide fills the screen (full screen where allowed), same keys, swipe, buttons, Esc leaves.
 *
 *  Slide 3 reads the live universe (js/chain.js readUniverse); slide 11 renders the $CLAUDEUS controls from TOKEN
 *  (live now: a working Buy link and a working Copy CA; blank while TOKEN has no ca or buyUrl).
 *  CSP is strict: styles only through the CSSOM (style.setProperty), never inline style attributes.
 */
import { shellReady, whenVisible, copyText, toast, reducedMotion } from './shell.js';
import { TOKEN, TOKEN_CA_BLANK, UNIVERSE, POOLS_NOTE, PROTOCOL } from './config.js';
import * as fmt from './format.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const pad = (n) => String(n).padStart(2, '0');

const root = $('[data-deck-root]');
const frames = root ? $$('.deck-frame', root) : [];
const N = frames.length;
const overlay = $('[data-deck-present]');
const stage = $('[data-deck-stage]');
const html = document.documentElement;
let current = 0;
let presenting = false;
let wentFullscreen = false;
let lastFocus = null;
let lockUntil = 0; // while a programmatic scroll runs, the scroll spy keeps its hands off

const small = () => window.matchMedia('(max-width: 809px)').matches;

// ------------------------------------------------------------------ config facts

function fillConfig() {
  const pct = (b) => `${Number((b / 100).toFixed(2))}%`;
  let pools = 0;
  for (const s of UNIVERSE) pools += s.pools.length;
  const nvda = UNIVERSE.find((s) => s.symbol === 'NVDA');
  const f = {
    stocks: String(UNIVERSE.length),
    pools: String(pools),
    nvdaPools: nvda ? String(nvda.pools.length) : '',
    scanDate: fmt.date(POOLS_NOTE.scannedAt),
    feePct: pct(PROTOCOL.feeBps),
    keepPct: pct(10000 - PROTOCOL.feeBps),
    maxFeePct: pct(PROTOCOL.maxFeeBps),
  };
  for (const el of $$('[data-cfg]')) {
    const v = f[el.dataset.cfg];
    if (v && v !== fmt.EMPTY) el.textContent = v;
  }
}

// ------------------------------------------------------------------ $CLAUDEUS controls (slide 11)

function renderToken() {
  for (const buy of $$('[data-token="buy"]')) {
    if (!TOKEN.buyUrl) continue;
    buy.href = TOKEN.buyUrl;
    buy.target = '_blank';
    buy.rel = 'noopener noreferrer';
    buy.removeAttribute('aria-disabled');
    buy.removeAttribute('role');
    buy.setAttribute('aria-label', `Buy $${TOKEN.symbol}`);
    buy.textContent = `Buy $${TOKEN.symbol}`;
  }
  for (const ca of $$('[data-token="ca"]')) {
    if (!TOKEN.ca) continue;
    ca.disabled = false;
    ca.removeAttribute('aria-label');
    ca.textContent = 'Copy CA';
  }
  for (const note of $$('[data-token-note]')) {
    note.textContent = TOKEN.ca ? `$${TOKEN.symbol} is live. Copy CA copies its contract address.` : `${TOKEN_CA_BLANK}.`;
  }
}

document.addEventListener('click', async (e) => {
  const buy = e.target.closest('[data-token="buy"][aria-disabled="true"]');
  if (buy) { e.preventDefault(); return; }
  const ca = e.target.closest('[data-token="ca"]');
  if (ca && TOKEN.ca && !ca.disabled) {
    const ok = await copyText(TOKEN.ca);
    toast(ok ? `$${TOKEN.symbol} CA copied` : 'Could not copy. Try again.', { kind: ok ? 'info' : 'error' });
  }
});

// ------------------------------------------------------------------ live numbers (slide 3)

function setLive(key, text) {
  for (const el of $$(`[data-live="${key}"]`)) {
    el.textContent = text;
    el.classList.remove('is-loading');
  }
}

function renderUniverse(u) {
  const live = u.source === 'live';
  setLive('stocks', fmt.num(u.stocks.length));
  setLive('pools', fmt.num(live ? u.livePoolCount : u.poolCount));
  setLive('open', `${fmt.num(u.openCount)} / ${fmt.num(u.stocks.length)}`);
  const widest = [...u.stocks].filter((s) => Number.isFinite(s.spreadBps)).sort((a, b) => b.spreadBps - a.spreadBps)[0];
  if (widest) {
    setLive('widest', fmt.bps(widest.spreadBps, { sign: false }));
    setLive('widestWho', `${widest.symbol}, between its own pools`);
  } else {
    setLive('widest', '0 bps');
    setLive('widestWho', 'no stock has two live pools');
  }
  const b = u.best;
  setLive('best', b
    ? `${b.symbol} · ${b.label} · mid edge ${fmt.bps(b.midEdgeBps)}${b.midEdgeBps > 0 ? '' : ' (inside its fee band: no gap pays right now)'}`
    : 'No stock has two live pools right now.');
  setLive('block', live && u.block ? fmt.block(u.block) : `snapshot ${u.snapshotDate || POOLS_NOTE.scannedAt}`);
  const note = live
    ? (u.stale ? `Last live read ${fmt.ago(u.fetchedAt)}.` : 'Live from Robinhood Chain.')
    : `Snapshot of ${fmt.date(u.snapshotDate || POOLS_NOTE.scannedAt)}: the live read did not answer.`;
  for (const el of $$('[data-live-note]')) el.textContent = `${note} Mid edge is the edge at zero size after pool fees, not a profit.`;
}

function renderFallback() {
  let pools = 0;
  for (const s of UNIVERSE) pools += s.pools.length;
  setLive('stocks', String(UNIVERSE.length));
  setLive('pools', String(pools));
  setLive('open', 'snapshot');
  setLive('widest', 'snapshot');
  setLive('widestWho', `pool scan of ${fmt.date(POOLS_NOTE.scannedAt)}`);
  setLive('best', 'The live read did not answer. The app retries on its own.');
  setLive('block', `snapshot ${POOLS_NOTE.scannedAt}`);
}

async function startLive() {
  if (!$('[data-live]')) return;
  let chain = null;
  try { chain = await import('./chain.js'); } catch { chain = null; }
  const readOnce = async () => {
    if (!chain) return renderFallback();
    try {
      const u = await chain.readUniverse();
      if (u && Array.isArray(u.stocks)) renderUniverse(u); else renderFallback();
    } catch {
      renderFallback();
    }
  };
  await readOnce();
  let timer = 0;
  const every = Math.max(6000, (PROTOCOL.refreshMs || 6000) * 2);
  whenVisible(frames[2] || root, (on) => {
    clearInterval(timer);
    if (on || presenting) timer = setInterval(() => { if (!document.hidden) readOnce(); }, every);
  });
}

// ------------------------------------------------------------------ scale

function fit() {
  if (!root) return;
  const s = Math.min(1, root.clientWidth / 1280);
  root.style.setProperty('--s', s.toFixed(4));
  if (presenting) fitStage();
}

function fitStage() {
  const s = Math.min((window.innerWidth - 40) / 1280, (window.innerHeight - 130) / 720);
  overlay.style.setProperty('--s', Math.max(0.1, s).toFixed(4));
}

// ------------------------------------------------------------------ current slide

function paint() {
  const label = `${pad(current + 1)} / ${pad(N)}`;
  for (const el of $$('[data-deck-count]')) el.textContent = label;
  for (const b of $$('[data-deck="prev"]')) b.disabled = current === 0;
  for (const b of $$('[data-deck="next"]')) b.disabled = current === N - 1;
  frames.forEach((f, i) => f.classList.toggle('is-current', i === current));
}

function go(i, { from = 'key' } = {}) {
  const next = Math.max(0, Math.min(N - 1, i));
  const dir = next - current;
  current = next;
  paint();
  try { history.replaceState(null, '', `#slide-${current + 1}`); } catch { /* sandboxed */ }
  if (presenting) {
    renderStage(dir);
    return;
  }
  const frame = frames[current];
  lockUntil = performance.now() + 900;
  frame.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: small() ? 'start' : 'center' });
  if (from === 'key') frame.focus({ preventScroll: true });
}

// the slide nearest the middle of the viewport is the current one
function spy() {
  if (presenting || performance.now() < lockUntil) return;
  const mid = window.innerHeight / 2;
  let best = current, dist = Infinity;
  frames.forEach((f, i) => {
    const r = f.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) return;
    const d = Math.abs((r.top + r.bottom) / 2 - mid);
    if (d < dist) { dist = d; best = i; }
  });
  if (best !== current) { current = best; paint(); }
}

// ------------------------------------------------------------------ present mode

function renderStage(dir = 0) {
  const src = $('.slide', frames[current]);
  if (!src || !stage) return;
  const clone = src.cloneNode(true);
  clone.classList.remove('from-left');
  if (dir < 0) clone.classList.add('from-left');
  for (const el of $$('[id]', clone)) el.removeAttribute('id');
  stage.replaceChildren(clone);
  stage.setAttribute('aria-label', `Slide ${current + 1} of ${N}`);
}

function openPresent() {
  if (!overlay || presenting) return;
  presenting = true;
  lastFocus = document.activeElement;
  overlay.hidden = false;
  html.classList.add('is-presenting');
  fitStage();
  renderStage(0);
  paint();
  $('[data-deck="next"]', overlay)?.focus({ preventScroll: true });
  if (!small() && overlay.requestFullscreen && !document.fullscreenElement) {
    try {
      overlay.requestFullscreen().then(() => { wentFullscreen = true; fitStage(); }).catch(() => {});
    } catch { /* not allowed here */ }
  }
}

function closePresent() {
  if (!presenting) return;
  presenting = false;
  overlay.hidden = true;
  html.classList.remove('is-presenting');
  stage.replaceChildren();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  wentFullscreen = false;
  lockUntil = performance.now() + 400;
  frames[current].scrollIntoView({ behavior: 'auto', block: small() ? 'start' : 'center' });
  (lastFocus && lastFocus.isConnected ? lastFocus : frames[current]).focus({ preventScroll: true });
}

document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && presenting && wentFullscreen) closePresent();
  else if (presenting) fitStage();
});

// ------------------------------------------------------------------ input

const NEXT = new Set(['ArrowRight', 'ArrowDown', 'PageDown', 'j', 'J']);
const PREV = new Set(['ArrowLeft', 'ArrowUp', 'PageUp', 'k', 'K']);

function deckInView() {
  const r = root.getBoundingClientRect();
  return r.top < window.innerHeight * 0.6 && r.bottom > window.innerHeight * 0.4;
}

function onKey(e) {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  const onControl = t && t.closest && t.closest('a, button, summary, [role="button"]');
  if (presenting) {
    if (e.key === 'Escape') { e.preventDefault(); closePresent(); return; }
    if (e.key === ' ' && onControl) return; // let Space press the focused button
  } else {
    if (e.key === 'p' || e.key === 'P') { e.preventDefault(); openPresent(); return; }
    if (!deckInView()) return; // above or below the deck the keys scroll the page as usual
    if (e.key === ' ' && onControl) return;
  }
  if (NEXT.has(e.key) || (e.key === ' ' && !e.shiftKey)) { e.preventDefault(); if (current < N - 1) go(current + 1); return; }
  if (PREV.has(e.key) || (e.key === ' ' && e.shiftKey)) { e.preventDefault(); if (current > 0) go(current - 1); return; }
  if (e.key === 'Home') { e.preventDefault(); go(0); return; }
  if (e.key === 'End') { e.preventDefault(); go(N - 1); }
}

// horizontal swipe: left = next, right = previous (vertical scrolling stays native)
function swipe(el) {
  let x0 = null, y0 = 0, t0 = 0, id = null;
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    x0 = e.clientX; y0 = e.clientY; t0 = performance.now(); id = e.pointerId;
  }, { passive: true });
  el.addEventListener('pointerup', (e) => {
    if (x0 === null || e.pointerId !== id) return;
    const dx = e.clientX - x0, dy = e.clientY - y0;
    x0 = null;
    if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.5 || performance.now() - t0 > 900) return;
    if (dx < 0 && current < N - 1) go(current + 1, { from: 'swipe' });
    if (dx > 0 && current > 0) go(current - 1, { from: 'swipe' });
  }, { passive: true });
  el.addEventListener('pointercancel', () => { x0 = null; }, { passive: true });
}

function wire() {
  for (const b of $$('[data-deck="next"]')) b.addEventListener('click', () => go(current + 1, { from: 'button' }));
  for (const b of $$('[data-deck="prev"]')) b.addEventListener('click', () => go(current - 1, { from: 'button' }));
  for (const b of $$('[data-deck="present"]')) b.addEventListener('click', openPresent);
  for (const b of $$('[data-deck="close"]')) b.addEventListener('click', closePresent);
  frames.forEach((f, i) => f.addEventListener('focus', () => { if (!presenting && current !== i) { current = i; paint(); } }));
  document.addEventListener('keydown', onKey);
  swipe(root);
  if (overlay) swipe(overlay);
  let raf = 0;
  window.addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; spy(); }); }, { passive: true });
  window.addEventListener('resize', () => { fit(); spy(); }, { passive: true });
}

// ------------------------------------------------------------------ boot

if (root && N) {
  fillConfig();
  renderToken();
  fit();
  paint();
  shellReady.then(() => {
    wire();
    fit();
    const m = /^#slide-(\d+)$/.exec(location.hash || '');
    if (m) {
      const i = Math.max(0, Math.min(N - 1, Number(m[1]) - 1));
      current = i;
      paint();
      lockUntil = performance.now() + 600;
      frames[i].scrollIntoView({ behavior: 'auto', block: small() ? 'start' : 'center' });
    } else {
      spy();
    }
    startLive();
  });
}
