/*
 * js/pages.js (owner: pages): behaviour of the inner pages.
 *   /manifesto, /notes/*, /legal/*, /404   facts from js/config.js into [data-fact]
 *   /desk                                  the same, plus the planet dithers ([data-dither] canvases) and the
 *                                          universe strip ([data-universe-strip]) built from UNIVERSE
 * Pages carry the same figures as static text, so nothing is blank before or without this script.
 * Canvases run only while on screen and the tab is visible (whenVisible) and draw one still frame under
 * prefers-reduced-motion. No inline styles: every style set here goes through the CSSOM.
 */
import { whenVisible, reducedMotion, shellReady } from './shell.js';
import { UNIVERSE, PROTOCOL, POOLS_NOTE } from './config.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ------------------------------------------------------------------ facts

const poolCount = UNIVERSE.reduce((n, s) => n + s.pools.length, 0);
const fmtDate = (iso) => {
  const d = new Date(`${iso}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? iso : new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(d);
};

/** Every figure a page prints that comes from js/config.js. */
export const FACTS = Object.freeze({
  stocks: String(UNIVERSE.length),
  pools: String(poolCount),
  maxHops: String(PROTOCOL.maxHops),
  feePct: `${PROTOCOL.feeBps / 100}%`,
  keepPct: `${100 - PROTOCOL.feeBps / 100}%`,
  maxFeePct: `${PROTOCOL.maxFeeBps / 100}%`,
  scanDate: fmtDate(POOLS_NOTE.scannedAt),
  minSideUsd: `$${POOLS_NOTE.minSideUsd}`,
  ...Object.fromEntries([100, 500, 3000, 10000].map((fee) => [`tier${fee}`, String(UNIVERSE.reduce((n, s) => n + s.pools.filter((p) => p.fee === fee).length, 0))])),
});

function fillFacts(root = document) {
  for (const el of root.querySelectorAll('[data-fact]')) {
    const v = FACTS[el.dataset.fact];
    if (v !== undefined && v !== '' && el.textContent !== v) el.textContent = v;
  }
}

// ------------------------------------------------------------------ planet dither

// two-colour palettes [light, dark]
const PALETTES = {
  'pink-ink': ['#f38020', '#141413'],
  'cream-teal': ['#f3ece2', '#c45f16'],
  'ice-magenta': ['#ffe6cc', '#d97757'],
  'pink-vermilion': ['#fbd3b0', '#e0452c'],
  'blue-navy': ['#fbad41', '#3a1d0e'],
  'grey-ink': ['#efe9df', '#141413'],
};

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);

// pattern(x, y, tone 0..1) -> true when the pixel takes the dark colour
const PATTERNS = {
  bayer: (x, y, t) => t > BAYER[(y & 3) * 4 + (x & 3)],
  dots: (x, y, t) => {
    const c = 5, cx = (x % c) - 2, cy = (y % c) - 2;
    return Math.sqrt(cx * cx + cy * cy) < Math.sqrt(t) * c * 0.62;
  },
  lines: (x, y, t) => ((y % 4) + 0.5) / 4 < t,
  diagonal: (x, y, t) => (((x + y) % 5) + 0.5) / 5 < t,
  waves: (x, y, t) => {
    const yy = y + 2.2 * Math.sin(x * 0.45);
    const m = ((yy % 5) + 5) % 5;
    return (m + 0.5) / 5 < t;
  },
};

let planetImg = null;
function loadPlanet() {
  if (!planetImg) {
    planetImg = new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('planet image failed'));
      img.src = '/img/brand/mark-ink.svg';
    });
  }
  return planetImg;
}

/**
 * Masks for the glyph at a given internal size: line (the drawn strokes) and fill (areas the strokes enclose:
 * the planet's disc and the ring band), found by flood-filling the transparent pixels from the border.
 */
function glyphMasks(img, W, H, scale, dx, dy) {
  const off = document.createElement('canvas');
  off.width = W;
  off.height = H;
  const c = off.getContext('2d', { willReadFrequently: true });
  const gw = W * scale;
  const gh = gw / (img.naturalWidth / img.naturalHeight);
  c.drawImage(img, (W - gw) / 2 + dx, (H - gh) / 2 + dy, gw, gh);
  const a = c.getImageData(0, 0, W, H).data;
  const line = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) line[i] = a[i * 4 + 3] / 255;
  const outside = new Uint8Array(W * H);
  const stack = [];
  const push = (x, y) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = y * W + x;
    if (outside[i] || line[i] > 0.35) return;
    outside[i] = 1;
    stack.push(i);
  };
  for (let x = 0; x < W; x++) { push(x, 0); push(x, H - 1); }
  for (let y = 0; y < H; y++) { push(0, y); push(W - 1, y); }
  while (stack.length) {
    const i = stack.pop();
    const x = i % W, y = (i / W) | 0;
    push(x + 1, y); push(x - 1, y); push(x, y + 1); push(x, y - 1);
  }
  // centre of the enclosed area (for the sphere shading)
  let sx = 0, sy = 0, n = 0;
  for (let i = 0; i < W * H; i++) if (!outside[i] && line[i] < 0.35) { sx += i % W; sy += (i / W) | 0; n++; }
  return { line, outside, cx: n ? sx / n : W / 2, cy: n ? sy / n : H / 2, r: Math.max(8, gh * 0.46) };
}

/** Starts one dithered planet on a canvas. Returns stop(). */
function startDither(canvas) {
  const pal = (PALETTES[canvas.dataset.palette] || PALETTES['pink-ink']).map(hexToRgba32);
  const pattern = PATTERNS[canvas.dataset.dither] || PATTERNS.bayer;
  const px = Math.max(1, Number(canvas.dataset.pixel) || 2); // css pixels per dither pixel
  const scale = Math.min(0.95, Math.max(0.3, Number(canvas.dataset.scale) || 0.78));
  const seed = Number(canvas.dataset.seed) || 0;
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};
  let W = 0, H = 0, masks = null, img = null, frame = null, raf = 0, running = false, last = 0, t = seed;

  const draw = () => {
    if (!masks || !frame) return;
    const { line, outside, cx, cy, r } = masks;
    const out = new Uint32Array(frame.data.buffer);
    const lx = Math.cos(t * 0.35 + seed), ly = Math.sin(t * 0.35 + seed) * 0.6 - 0.4; // light direction
    for (let y = 0; y < H; y++) {
      const gy = y / H;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        let tone;
        if (line[i] > 0.35) {
          tone = 0.97;
        } else if (!outside[i]) {
          // enclosed: a lit sphere, darker away from the light
          const nx = (x - cx) / r, ny = (y - cy) / r;
          const lit = Math.max(0, 1 - Math.hypot(nx - lx * 0.45, ny - ly * 0.45));
          tone = 0.62 - 0.5 * lit;
        } else {
          // sky: a soft vertical ramp with a slow drifting swell (the dither shimmer)
          tone = 0.1 + 0.3 * gy + 0.09 * Math.sin(x / W * 5 + t * 0.9 + gy * 3) + 0.05 * Math.sin(gy * 11 - t * 0.6);
        }
        out[i] = pattern(x, y, Math.min(1, Math.max(0, tone))) ? pal[1] : pal[0];
      }
    }
    ctx.putImageData(frame, 0, 0);
  };

  const size = () => {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(24, Math.round(rect.width / px));
    const h = Math.max(24, Math.round(rect.height / px));
    if (w === W && h === H && masks) return;
    W = w; H = h;
    canvas.width = W;
    canvas.height = H;
    frame = ctx.createImageData(W, H);
    if (img) masks = glyphMasks(img, W, H, scale, Number(canvas.dataset.dx) || 0, Number(canvas.dataset.dy) || 0);
    draw();
  };

  const tick = (now) => {
    if (!running) return;
    if (now - last > 140) { // about 7 frames a second: a shimmer, not a video
      t += Math.min(0.3, (now - last) / 1000);
      last = now;
      draw();
    }
    raf = requestAnimationFrame(tick);
  };
  const setRunning = (on) => {
    if (reducedMotion()) on = false;
    if (on === running) return;
    running = on;
    if (on) { last = performance.now(); raf = requestAnimationFrame(tick); } else cancelAnimationFrame(raf);
  };

  let stopVis = () => {};
  let ro = null;
  loadPlanet().then((im) => {
    img = im;
    masks = null;
    size();
    ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => size()) : null;
    ro?.observe(canvas);
    stopVis = whenVisible(canvas, setRunning);
  }).catch(() => { /* the canvas keeps its grey ground; nothing else depends on it */ });
  return () => { setRunning(false); ro?.disconnect(); stopVis(); };
}

function hexToRgba32(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (255 << 24 | b << 16 | g << 8 | r) >>> 0; // little-endian ImageData word
}

// ------------------------------------------------------------------ universe strip (desk)

function buildStrip(host) {
  const track = host.querySelector('.dk-strip__track');
  if (!track) return;
  const tile = (s, dup) => `
    <li class="dk-tile"${dup ? ' aria-hidden="true"' : ''}>
      <div class="dk-tile__top"><span class="dk-tile__sym">${esc(s.symbol)}</span><span class="dk-tile__pools">${s.pools.length} pools</span></div>
      <img class="dk-tile__logo" src="/img/stocks/${esc(s.symbol)}.png" width="96" height="96" alt="" loading="lazy" decoding="async">
      <span class="dk-tile__name">${esc(s.label)}</span>
    </li>`;
  const list = UNIVERSE.filter((s) => s.logo);
  track.innerHTML = list.map((s) => tile(s, false)).join('') + list.map((s) => tile(s, true)).join('');
  if (reducedMotion()) return;
  whenVisible(host, (on) => host.classList.toggle('is-paused', !on));
}

// ------------------------------------------------------------------ mount

function mount() {
  fillFacts();
  for (const c of document.querySelectorAll('canvas[data-dither]')) startDither(c);
  const strip = document.querySelector('[data-universe-strip]');
  if (strip) buildStrip(strip);
}

shellReady.then(mount);
