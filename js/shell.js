/*
 * js/shell.js: the shared chrome of every Claudeus page (owner: shell). Import it once per page:
 *
 *   <script type="module" src="/js/shell.js"></script>          (or import { toast } from '/js/shell.js')
 *
 * On import it mounts the nav into <header data-shell="nav"></header> and the footer into
 * <footer data-shell="footer"></footer>, marks the active nav box, renders the $CLAUDEUS buy link and
 * Copy CA from TOKEN (js/config.js), starts the footer cube and turns on reveal-on-scroll for every
 * [data-reveal] element. Pages whose <body data-page> is "app" or "oracle" get the wallet button
 * <button data-shell="wallet" type="button">Connect</button> in place of "Launch App" (the app wires it).
 *
 * Exports:
 *   reveal(root)                 observe [data-reveal] under root (call again for content added later)
 *   toast(message, { kind, ms }) small status toast; kind 'info' | 'error'
 *   startClock(el, opts)         clock: "Saturday, Sep 19, 2026" / "06:23:49"; returns stop()
 *   whenVisible(el, onChange)    onChange(true|false) as el enters/leaves view or the tab hides; returns stop()
 *   copyText(text)               clipboard write with fallback; resolves true/false
 *   reducedMotion()              prefers-reduced-motion is on
 *   shellReady                   promise, resolves after nav and footer are mounted ('shell:ready' event too)
 *   NAV_LINKS, FOOTER_LINKS, B64_LINE
 */
import { TOKEN, BRAND } from './config.js';
import { markSVG } from './mark.js';

export const NAV_LINKS = Object.freeze([
  { href: '/app', label: 'app' },
  { href: '/oracle', label: 'oracle' },
  { href: '/launch', label: 'launch' },
  { href: '/manifesto', label: 'manifesto' },
  { href: '/desk', label: 'desk' },
  { href: '/docs', label: 'docs' },
]);

export const FOOTER_LINKS = Object.freeze({
  legal: Object.freeze([
    { href: '/legal/terms', label: 'Terms of Use' },
    { href: '/legal/privacy', label: 'Privacy Policy' },
    { href: '/security', label: 'Security' },
  ]),
  more: Object.freeze([
    { href: '/docs', label: 'Docs' },
    { href: '/connect', label: 'Connect Claude' },
    { href: '/deck', label: 'Deck' },
    ...(BRAND.github ? [{ href: BRAND.github, label: 'GitHub', external: true }] : []),
    { href: BRAND.x, label: 'X', external: true, x: true },
  ]),
});

// base64 of "Claudeus Every Stock One Price"
export const B64_LINE = 'Q2xhdWRldXMgRXZlcnkgU3RvY2sgT25lIFByaWNl';

const WALLET_PAGES = new Set(['app', 'oracle', 'launch']);

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function reducedMotion() {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

/** Normalised current path: no trailing slash, no .html, "/" for home. */
export function currentPath() {
  let p = (location.pathname || '/').replace(/\/index(\.html)?$/, '/').replace(/\.html$/, '');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p || '/';
}

function isActive(href, path) {
  if (href === '/') return path === '/';
  return path === href || path.startsWith(`${href}/`);
}

// ------------------------------------------------------------------ nav

function buyControl() {
  if (TOKEN.buyUrl) {
    return `<a class="ts-nav__box" data-shell="buy" href="${esc(TOKEN.buyUrl)}" target="_blank" rel="noopener noreferrer">$${esc(TOKEN.symbol)}</a>`;
  }
  return `<a class="ts-nav__box" data-shell="buy" role="link" aria-disabled="true" aria-label="$${esc(TOKEN.symbol)}, launching soon">$${esc(TOKEN.symbol)}<span class="ts-soon" aria-hidden="true">SOON</span></a>`;
}

function caControl() {
  if (TOKEN.ca) {
    return `<button class="ts-nav__box" data-shell="ca" type="button" data-ca="${esc(TOKEN.ca)}">copy ca</button>`;
  }
  return `<button class="ts-nav__box" data-shell="ca" type="button" disabled aria-label="Copy CA, available at launch">copy ca<span class="ts-soon" aria-hidden="true">SOON</span></button>`;
}

function rightButton(page) {
  if (WALLET_PAGES.has(page)) {
    return '<button class="ts-nav__box ts-nav__box--dark" data-shell="wallet" type="button">Connect</button>';
  }
  return '<a class="ts-nav__box ts-nav__box--dark" data-shell="launch" href="/app">launch app &#8599;</a>';
}

const X_GLYPH = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M17.75 3h3.07l-6.7 7.66L22 21h-6.17l-4.83-6.32L5.47 21H2.4l7.17-8.2L2 3h6.33l4.37 5.77L17.75 3Zm-1.08 16.2h1.7L7.4 4.73H5.58L16.67 19.2Z"/></svg>';

const GH_GLYPH = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 .3a12 12 0 0 0-3.8 23.38c.6.12.83-.26.83-.57l-.02-2.04c-3.34.72-4.04-1.61-4.04-1.61-.55-1.39-1.33-1.76-1.33-1.76-1.09-.74.08-.73.08-.73 1.2.08 1.84 1.24 1.84 1.24 1.07 1.83 2.8 1.3 3.49 1 .11-.78.42-1.31.76-1.61-2.66-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.14-.3-.54-1.52.1-3.18 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.28-1.55 3.29-1.23 3.29-1.23.64 1.66.24 2.88.12 3.18a4.65 4.65 0 0 1 1.23 3.22c0 4.61-2.8 5.63-5.48 5.92.43.37.81 1.1.81 2.22l-.01 3.29c0 .31.2.69.82.57A12 12 0 0 0 12 .3"/></svg>';

function githubControl() {
  if (!BRAND.github) return '';
  return `<a class="ts-nav__box ts-nav__icon" href="${esc(BRAND.github)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(BRAND.name)} source code on GitHub">${GH_GLYPH}</a>`;
}

function xControl() {
  if (BRAND.x) return `<a class="ts-nav__box ts-nav__icon" href="${esc(BRAND.x)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(BRAND.name)} on X">${X_GLYPH}</a>`;
  return `<a class="ts-nav__box ts-nav__icon" role="link" aria-disabled="true" aria-label="${esc(BRAND.name)} on X, coming soon">${X_GLYPH}</a>`;
}

/**
 * Every <a data-xlink> on a page points at BRAND.x. While BRAND.x is blank the link goes nowhere, reads
 * "soon" and is aria-disabled, so no page ever sends a visitor to an account that is not ours.
 */
export function wireXLinks(root = document) {
  for (const a of root.querySelectorAll('a[data-xlink]')) {
    if (BRAND.x) { a.href = BRAND.x; continue; }
    a.removeAttribute('href');
    a.removeAttribute('target');
    a.setAttribute('role', 'link');
    a.setAttribute('aria-disabled', 'true');
    if (!a.querySelector('.ts-soon')) a.insertAdjacentHTML('beforeend', '<span class="ts-soon" aria-hidden="true">SOON</span>');
    a.addEventListener('click', (e) => e.preventDefault());
  }
}

export function renderNav(host, page = document.body?.dataset.page || '') {
  const path = currentPath();
  host.classList.add('ts-nav');
  const links = NAV_LINKS.map((l) => {
    const cur = isActive(l.href, path) ? ' aria-current="page"' : '';
    return `<a class="ts-nav__box ts-nav__link" href="${l.href}"${cur}>${esc(l.label)}</a>`;
  }).join('');
  host.innerHTML = `
    <nav class="ts-nav__row" aria-label="Main">
      <div class="ts-nav__group">
        <a class="ts-nav__box ts-nav__brand" href="/"${path === '/' ? ' aria-current="page"' : ''} aria-label="${esc(BRAND.name)} home">${markSVG({ cls: 'ts-nav__mark' })}<span><span class="ts-nav__path">~/</span>${esc(BRAND.name.toLowerCase())}</span><span class="ts-nav__cursor" aria-hidden="true"></span></a>
      </div>
      <div class="ts-nav__group">${links}</div>
      <div class="ts-nav__group">${githubControl()}${xControl()}${caControl()}${buyControl()}${rightButton(page)}</div>
    </nav>`;

  const ca = host.querySelector('[data-shell="ca"]');
  if (ca && TOKEN.ca) {
    ca.addEventListener('click', async () => {
      const ok = await copyText(TOKEN.ca);
      toast(ok ? `$${TOKEN.symbol} CA copied` : 'Could not copy. Try again.', { kind: ok ? 'info' : 'error' });
    });
  }
  for (const off of host.querySelectorAll('[aria-disabled="true"]')) off.addEventListener('click', (e) => e.preventDefault());

  // phones: the row scrolls sideways; bring the active box into view
  const row = host.querySelector('.ts-nav__row');
  const active = host.querySelector('.ts-nav__box[aria-current="page"]:not(.ts-nav__brand)');
  if (row && active && row.scrollWidth > row.clientWidth) {
    const r = active.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    if (r.right > rr.right || r.left < rr.left) row.scrollLeft += r.left - rr.left - 12;
  }
  return host;
}

// ------------------------------------------------------------------ footer

export function renderFooter(host) {
  const link = (l) => {
    if (l.x && !l.href) return `<a class="ts-footer__item" role="link" aria-disabled="true">${esc(l.label)}<span class="ts-soon" aria-hidden="true">SOON</span></a>`;
    return `<a class="ts-footer__item" href="${esc(l.href)}"${l.external ? ' target="_blank" rel="noopener noreferrer"' : ''}>${esc(l.label)}</a>`;
  };
  host.classList.add('ts-footer');
  host.innerHTML = `
    <div class="ts-footer__stage">
      <canvas class="ts-footer__cube" aria-hidden="true"></canvas>
      <a class="ts-footer__word" href="/" aria-label="${esc(BRAND.name)} home">$${esc(TOKEN.symbol)}</a>
      <p class="ts-footer__tag">${esc(BRAND.tagline.toLowerCase().replace(/\.$/, ''))}<span class="ts-nav__cursor" aria-hidden="true"></span></p>
      <p class="ts-footer__b64" aria-hidden="true">${B64_LINE}</p>
    </div>
    <nav class="ts-footer__bar" aria-label="Footer">
      <div class="ts-footer__group"><span class="ts-footer__item">2026 Claudeus Gitwork Lab LLC</span></div>
      <div class="ts-footer__group">${FOOTER_LINKS.legal.map(link).join('')}</div>
      <div class="ts-footer__group">${FOOTER_LINKS.more.map(link).join('')}</div>
    </nav>
    <p class="ts-footer__art">${esc(BRAND.name)} is independent software, not affiliated with or endorsed by Anthropic, Cloudflare, Robinhood, Uniswap or Nasdaq. Paintings on some pages: <a href="https://www.clevelandart.org/open-access" target="_blank" rel="noopener noreferrer">The Cleveland Museum of Art, Open Access</a> (public domain).</p>`;
  for (const off of host.querySelectorAll('[aria-disabled="true"]')) off.addEventListener('click', (e) => e.preventDefault());
  const canvas = host.querySelector('.ts-footer__cube');
  if (canvas) startCube(canvas);
  return host;
}

// ------------------------------------------------------------------ scroll rail
// The little helmet walks down a dashed rail on the right edge as the page scrolls (wide screens only).
// Pages opt in with <body data-rail>.

export function mountRail() {
  if (document.querySelector('.rail')) return;
  const rail = document.createElement('div');
  rail.className = 'rail';
  rail.setAttribute('aria-hidden', 'true');
  rail.innerHTML = `<div class="rail__walker">${markSVG()}<span class="rail__pct">0%</span></div>`;
  document.body.appendChild(rail);
  const walker = rail.firstElementChild;
  const pct = rail.querySelector('.rail__pct');
  let raf = 0;
  const paint = () => {
    raf = 0;
    const max = Math.max(1, document.documentElement.scrollHeight - innerHeight);
    const p = Math.min(1, Math.max(0, scrollY / max));
    const room = Math.max(0, rail.clientHeight - walker.offsetHeight);
    walker.style.setProperty('--rail-y', `${Math.round(p * room)}px`);
    pct.textContent = `${Math.round(p * 100)}%`;
  };
  const onScroll = () => { if (!raf) raf = requestAnimationFrame(paint); };
  addEventListener('scroll', onScroll, { passive: true });
  addEventListener('resize', onScroll, { passive: true });
  paint();
}

// ------------------------------------------------------------------ footer cube
// a slowly turning wireframe of three stacked cuboids around one centre, thin paper lines on ink.

const BOXES = [
  // [x0, x1, y0, y1, z0, z1]: three 2x1x1 bars in a spiral, like stacked cubes
  [-1, 1, 0, 1, -1, 0],
  [0, 1, -1, 1, 0, 1],
  [-1, 0, -1, 0, -1, 1],
];
const EDGES = [[0, 1], [1, 3], [3, 2], [2, 0], [4, 5], [5, 7], [7, 6], [6, 4], [0, 4], [1, 5], [2, 6], [3, 7]];

function boxCorners([x0, x1, y0, y1, z0, z1]) {
  const out = [];
  for (const x of [x0, x1]) for (const y of [y0, y1]) for (const z of [z0, z1]) out.push([x, y, z]);
  // index = xi*4 + yi*2 + zi ; EDGES above are written for that order
  return out;
}
const CORNERS = BOXES.map(boxCorners);

export function drawCube(ctx, w, h, t) {
  const yaw = 0.62 + t * 0.26;
  const pitch = 0.42;
  const D = 6.2;
  const f = (0.44 * Math.min(w, h) * D) / 1.9;
  const cy0 = Math.cos(yaw), sy0 = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cx = w / 2, cyc = h / 2;
  const proj = ([x, y, z]) => {
    const x1 = x * cy0 + z * sy0;
    const z1 = -x * sy0 + z * cy0;
    const y2 = y * cp - z1 * sp;
    const z2 = y * sp + z1 * cp;
    const d = D - z2;
    return [cx + (f * x1) / d, cyc - (f * y2) / d];
  };
  ctx.clearRect(0, 0, w, h);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(243, 128, 32, 0.42)';
  ctx.beginPath();
  for (const corners of CORNERS) {
    const p = corners.map(proj);
    for (const [a, b] of EDGES) {
      ctx.moveTo(Math.round(p[a][0]) + 0.5, Math.round(p[a][1]) + 0.5);
      ctx.lineTo(Math.round(p[b][0]) + 0.5, Math.round(p[b][1]) + 0.5);
    }
  }
  ctx.stroke();
}

function startCube(canvas) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};
  let w = 0, h = 0, dpr = 1, raf = 0, running = false, t0 = performance.now(), elapsed = 0;
  const size = () => {
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(2, window.devicePixelRatio || 1);
    w = Math.max(1, Math.round(r.width));
    h = Math.max(1, Math.round(r.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawCube(ctx, w, h, elapsed);
  };
  const frame = (now) => {
    if (!running) return;
    elapsed += Math.min(0.1, (now - t0) / 1000);
    t0 = now;
    drawCube(ctx, w, h, elapsed);
    raf = requestAnimationFrame(frame);
  };
  const setRunning = (on) => {
    if (reducedMotion()) on = false;
    if (on === running) return;
    running = on;
    if (on) { t0 = performance.now(); raf = requestAnimationFrame(frame); } else cancelAnimationFrame(raf);
  };
  size();
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(size) : null;
  ro?.observe(canvas);
  const stopVis = whenVisible(canvas, setRunning);
  return () => { setRunning(false); ro?.disconnect(); stopVis(); };
}

// ------------------------------------------------------------------ visibility helper

/** Calls onChange(true) while el is on screen and the tab is visible, onChange(false) otherwise. */
export function whenVisible(el, onChange, { rootMargin = '0px', threshold = 0 } = {}) {
  let inView = false, last = null;
  const emit = () => {
    const v = inView && !document.hidden;
    if (v !== last) { last = v; onChange(v); }
  };
  const io = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => { for (const e of entries) inView = e.isIntersecting; emit(); }, { rootMargin, threshold })
    : null;
  if (io) io.observe(el); else { inView = true; emit(); }
  document.addEventListener('visibilitychange', emit);
  return () => { io?.disconnect(); document.removeEventListener('visibilitychange', emit); };
}

// ------------------------------------------------------------------ reveal on scroll

const observed = new WeakSet();
let revealIO = null;

function revealObserver() {
  if (revealIO) return revealIO;
  revealIO = new IntersectionObserver((entries) => {
    const vh = window.innerHeight || 800;
    for (const e of entries) {
      const el = e.target;
      // threshold .5; tall elements count as in once half the viewport is covered
      const need = Math.min(0.5, (0.5 * vh) / Math.max(1, e.boundingClientRect.height));
      const on = e.isIntersecting && e.intersectionRatio >= need - 0.001;
      if (on && !el.classList.contains('is-in')) {
        el.classList.add('is-in');
        el.dispatchEvent(new CustomEvent('reveal:in'));
        if (!('revealRepeat' in el.dataset)) revealIO.unobserve(el);
      } else if (!on && !e.isIntersecting && el.classList.contains('is-in') && 'revealRepeat' in el.dataset) {
        el.classList.remove('is-in');
        el.dispatchEvent(new CustomEvent('reveal:out'));
      }
    }
  }, { threshold: [0, 0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.75, 1] });
  return revealIO;
}

/**
 * Reveal-on-scroll for every [data-reveal] under root: "" or "fade" (opacity), "pop" (scale 0 -> 1,
 * window pop-in), "pop-sm" (scale .6 -> 1), "rise" (24px up). data-reveal-delay="120" (ms) staggers.
 * data-reveal-repeat hides again when the element leaves the view. Elements get .is-in and fire
 * 'reveal:in' / 'reveal:out' events.
 */
export function reveal(root = document) {
  const html = document.documentElement;
  const els = [...(root.querySelectorAll ? root.querySelectorAll('[data-reveal]') : [])];
  if (root instanceof Element && root.hasAttribute('data-reveal')) els.unshift(root);
  if (reducedMotion() || typeof IntersectionObserver !== 'function') {
    for (const el of els) el.classList.add('is-in');
    html.classList.add('reveal-on');
    return;
  }
  html.classList.add('reveal-on');
  const io = revealObserver();
  for (const el of els) {
    if (observed.has(el)) continue;
    observed.add(el);
    if (el.dataset.revealDelay) el.style.transitionDelay = `${Number(el.dataset.revealDelay) || 0}ms`;
    io.observe(el);
  }
}

// ------------------------------------------------------------------ toast

let toastRegion = null;

/** Show a short status message. kind: 'info' | 'error'. */
export function toast(message, { kind = 'info', ms = 2600 } = {}) {
  if (!toastRegion || !toastRegion.isConnected) {
    toastRegion = document.createElement('div');
    toastRegion.className = 'toast-region';
    toastRegion.setAttribute('role', 'status');
    toastRegion.setAttribute('aria-live', 'polite');
    document.body.appendChild(toastRegion);
  }
  const el = document.createElement('div');
  el.className = `toast${kind === 'error' ? ' toast--error' : ''}`;
  el.textContent = String(message);
  toastRegion.appendChild(el);
  while (toastRegion.children.length > 3) toastRegion.firstElementChild.remove();
  setTimeout(() => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), reducedMotion() ? 0 : 220);
  }, ms);
  return el;
}

// ------------------------------------------------------------------ clipboard

export async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(String(text)); return true; }
  } catch { /* fall through */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = String(text);
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-100px;left:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

// ------------------------------------------------------------------ clock

export function clockParts(d = new Date(), locale = 'en-US') {
  return {
    date: new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' }).format(d),
    time: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(d),
  };
}

/**
 * Ticks a clock inside el, aligned to the second, paused while the tab is hidden.
 * If el contains [data-clock="date"] and/or [data-clock="time"], those are filled; otherwise el gets
 * `format`: 'time' (default), 'date' or 'both' ("date · time"). Returns stop().
 */
export function startClock(el, { format = 'time', locale = 'en-US' } = {}) {
  const dateEl = el.querySelector('[data-clock="date"]');
  const timeEl = el.querySelector('[data-clock="time"]');
  let timer = 0;
  const paint = () => {
    const { date, time } = clockParts(new Date(), locale);
    if (dateEl || timeEl) {
      if (dateEl && dateEl.textContent !== date) dateEl.textContent = date;
      if (timeEl) timeEl.textContent = time;
    } else {
      el.textContent = format === 'date' ? date : format === 'both' ? `${date} · ${time}` : time;
    }
  };
  const schedule = () => {
    clearTimeout(timer);
    if (document.hidden) return;
    const now = Date.now();
    timer = setTimeout(() => { paint(); schedule(); }, 1000 - (now % 1000) + 5);
  };
  const onVis = () => { if (!document.hidden) paint(); schedule(); };
  paint();
  schedule();
  document.addEventListener('visibilitychange', onVis);
  return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', onVis); };
}

// ------------------------------------------------------------------ mount

function mount() {
  document.documentElement.classList.add('js');
  const nav = document.querySelector('header[data-shell="nav"]');
  if (nav) renderNav(nav);
  const foot = document.querySelector('footer[data-shell="footer"]');
  if (foot) renderFooter(foot);
  wireXLinks(document);
  if (document.body?.hasAttribute('data-rail')) mountRail();
  const main = document.getElementById('main');
  if (main && !document.querySelector('.skip-link')) {
    const a = document.createElement('a');
    a.className = 'skip-link';
    a.href = '#main';
    a.textContent = 'Skip to content';
    document.body.prepend(a);
  }
  reveal(document);
  document.dispatchEvent(new CustomEvent('shell:ready'));
  mountCompanionLater();
}

// the helmet companion (js/companion.js) in the bottom-right corner, loaded once the page is idle; not on the deck,
// whose slides use the whole screen
function mountCompanionLater() {
  if (document.body?.dataset.page === 'deck') return;
  const go = () => import('./companion.js').then((m) => m.mountCompanion()).catch(() => {});
  if (typeof requestIdleCallback === 'function') requestIdleCallback(go, { timeout: 2500 });
  else setTimeout(go, 1200);
}

export const shellReady = new Promise((resolve) => {
  const run = () => { mount(); resolve(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
  else run();
});
