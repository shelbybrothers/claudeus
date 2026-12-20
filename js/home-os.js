/*
 * js/home-os.js (owner: landing): the pink OS field of the home page.
 *
 *   initOs(field)            clock, drag-and-snap windows, pause animations off screen
 *   ditherPlanet(canvas, o)  the dithered window art, as a canvas: a ringed planet
 *                            (our mark in 3D), lit and turned, then ordered (Bayer 8x8) dithered to one ink colour
 *   renderSpread(el, u)      the live spread table in the big CLAUDEUS window
 */
import { startClock, whenVisible, reducedMotion } from './shell.js';
import { bps } from './format.js';

// ------------------------------------------------------------------ drag and snap back

function makeDraggable(win) {
  let id = null, x0 = 0, y0 = 0, moved = false;
  const set = (dx, dy) => { win.style.setProperty('--dx', `${dx}px`); win.style.setProperty('--dy', `${dy}px`); };
  win.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch' || e.button !== 0) return;
    if (e.target.closest('a, button, input, [tabindex]')) return;
    id = e.pointerId; x0 = e.clientX; y0 = e.clientY; moved = false;
    win.classList.remove('is-snapping');
    win.classList.add('is-dragging');
    try { win.setPointerCapture(id); } catch { /* ok */ }
    e.preventDefault();
  });
  win.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return;
    const dx = e.clientX - x0, dy = e.clientY - y0;
    if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
    set(dx, dy);
  });
  const end = (e) => {
    if (e.pointerId !== id) return;
    id = null;
    win.classList.remove('is-dragging');
    if (!moved) { set(0, 0); return; }
    win.classList.add('is-snapping');
    requestAnimationFrame(() => set(0, 0));
    setTimeout(() => win.classList.remove('is-snapping'), 500);
  };
  win.addEventListener('pointerup', end);
  win.addEventListener('pointercancel', end);
}

export function initOs(field) {
  if (!field) return;
  const clock = field.querySelector('#os-clock');
  if (clock) startClock(clock);
  for (const w of field.querySelectorAll('[data-drag]')) makeDraggable(w);
  whenVisible(field, (on) => field.classList.toggle('is-paused', !on));
}

// ------------------------------------------------------------------ dithered planet (canvas)

const BAYER8 = [
  0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22,
  3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21,
].map((v) => (v + 0.5) / 64);

/**
 * A turning, zooming ringed planet (our mark as a 3D object), lit from a drifting light and drawn as a 1-bit
 * ordered dither (Bayer 8x8), ink on transparent. `cell` is css pixels per dither dot. Runs at ~12 fps only while the canvas is on screen and the tab is
 * visible; reduced motion draws one still frame. Returns stop().
 */
export function ditherPlanet(canvas, { cell = 2, ink = [30, 30, 30], zoom = 1, spin = 1, seed = 0 } = {}) {
  if (!canvas || !canvas.getContext) return () => {};
  const ctx = canvas.getContext('2d');
  const gw = Math.max(8, Math.round(canvas.width / cell));
  const gh = Math.max(8, Math.round(canvas.height / cell));
  const small = document.createElement('canvas');
  small.width = gw; small.height = gh;
  const sctx = small.getContext('2d');
  const out = sctx.createImageData(gw, gh);
  let raf = 0, running = false, last = 0, t = 4.2 + seed;

  const draw = () => {
    const d = out.data;
    const z = zoom * (0.92 + 0.12 * Math.sin(t * 0.33));
    const R = Math.min(gw, gh) * 0.215 * z;          // sphere radius (grid cells)
    const cx = gw / 2, cy = gh * 0.43;
    const tilt = 0.42 + 0.22 * Math.sin(t * 0.27);    // ring tilt toward the viewer
    const roll = -0.38 + 0.3 * Math.sin(t * 0.19) * spin; // ring roll in the screen plane
    const cr = Math.cos(roll), sr = Math.sin(roll);
    const ct = Math.cos(tilt), st = Math.sin(tilt);
    const spinA = t * 0.8 * spin;                     // surface bands turn with the planet
    const lx = Math.cos(t * 0.23) * 0.6 - 0.35, ly = -0.55, lz = 0.75;
    const ll = Math.hypot(lx, ly, lz);
    const Lx = lx / ll, Ly = ly / ll, Lz = lz / ll;
    const r1 = R * 1.4, r2 = R * 2.0;               // ring inner / outer radius
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const i = (y * gw + x) * 4;
        // screen coords rotated into the ring's roll frame
        const px = x + 0.5 - cx, py = y + 0.5 - cy;
        const qx = px * cr + py * sr, qy = -px * sr + py * cr;
        let cover = 0;
        // sphere
        const dd = qx * qx + qy * qy;
        let sphereZ = -Infinity;
        if (dd < R * R) {
          const nz = Math.sqrt(R * R - dd) / R, nx = qx / R, ny = qy / R;
          sphereZ = nz * R;
          const lam = Math.max(0, nx * Lx + ny * Ly + nz * Lz);
          const lon = Math.atan2(nx, nz) + spinA;
          const band = 0.5 + 0.5 * Math.sin(ny * 7.5 + Math.sin(lon * 2) * 0.9);
          cover = 0.18 + 0.7 * (1 - lam) + 0.16 * band;
        }
        // ring: a flat annulus in the plane tilted by `tilt` around the x axis
        if (Math.abs(st) > 0.02) {
          const ry = qy / st;               // unproject onto the ring plane
          const rr = Math.hypot(qx, ry);
          if (rr > r1 && rr < r2) {
            const ringZ = ry * ct;          // depth of the ring point (toward the viewer is +; the near side sits low)
            if (ringZ > sphereZ || sphereZ === -Infinity) {
              const k = (rr - r1) / (r2 - r1);
              cover = 0.42 + 0.35 * Math.abs(Math.sin(k * 9.4)) + (ringZ > 0 ? 0.12 : -0.08);
            }
          }
        }
        const on = cover > BAYER8[(y & 7) * 8 + (x & 7)];
        d[i] = ink[0]; d[i + 1] = ink[1]; d[i + 2] = ink[2]; d[i + 3] = on ? 255 : 0;
      }
    }
    sctx.putImageData(out, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(small, 0, 0, canvas.width, canvas.height);
  };
  const frame = (now) => {
    if (!running) return;
    raf = requestAnimationFrame(frame);
    if (now - last < 80) return;
    t += last ? Math.min(0.25, (now - last) / 1000) : 0.08;
    last = now;
    draw();
  };
  const setRunning = (on) => {
    if (reducedMotion()) on = false;
    if (on === running) return;
    running = on;
    if (on) { last = 0; raf = requestAnimationFrame(frame); } else cancelAnimationFrame(raf);
  };
  draw();
  const stop = whenVisible(canvas, setRunning);
  return () => { setRunning(false); stop(); };
}

// ------------------------------------------------------------------ live spread table

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const TRACK = 555; // px the marker can travel (565 line minus the 10px marker)

export function renderSpread(el, u) {
  if (!el || !u) return;
  const rows = u.stocks
    .filter((s) => (s.livePools ?? 0) >= 2 && Number.isFinite(s.spreadBps))
    .sort((a, b) => b.spreadBps - a.spreadBps)
    .slice(0, 5);
  if (!rows.length) return;
  const max = Math.max(...rows.map((s) => s.spreadBps), 1);
  el.innerHTML = rows.map((s, k) => {
    const edge = s.best && Number.isFinite(s.best.midEdgeBps) ? s.best.midEdgeBps : null;
    const end = edge !== null && edge > 0 ? `${bps(edge)} edge` : 'in band';
    return `<div class="h-speed__row" role="row" data-k="${k}">`
      + `<span class="h-speed__chip" role="cell">${esc(s.symbol)}</span>`
      + `<span class="h-speed__mid" role="cell">${esc(s.livePools)} pools · ${esc(bps(s.spreadBps, { sign: false }))}</span>`
      + `<span class="h-speed__end" role="cell">${esc(end)}</span>`
      + '<span class="h-speed__line" aria-hidden="true"></span><span class="h-speed__mark" aria-hidden="true"></span></div>';
  }).join('');
  rows.forEach((s, k) => {
    const row = el.children[k];
    row.style.top = `${32 + 49 * k}px`;
    const x = Math.round((s.spreadBps / max) * TRACK);
    const mark = row.querySelector('.h-speed__mark');
    mark.style.setProperty('--x', `${x}px`);
    mark.style.setProperty('--x0', `${Math.round(x * 0.08)}px`);
    mark.style.setProperty('--t', `${(1.2 + (x / TRACK) * 2.2).toFixed(2)}s`);
    mark.style.animationDelay = `-${(k * 0.9 + 0.3).toFixed(1)}s`;
  });
  el.classList.toggle('is-live', !reducedMotion());
}
