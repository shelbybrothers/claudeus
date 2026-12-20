/*
 * js/fly3d.js: the helmet forces its way out of the screen. On hover (mouse) or tap:
 *   1. push   the flat pixel mark shoves the glass from inside, three times, harder each time: the glass bulges,
 *             the screen shakes and glitches, and cracks run out from the spot
 *   2. break  its pixels are pushed out one by one toward the viewer while a round 3D helmet (js/helmet3d.js)
 *             inflates out of a flat disc, squashes, and pops free with a shockwave and flying glass
 *   3. tour   it spins over a few spots of the page with two echo ghosts (over text is fine: the layer ignores the
 *             pointer)
 *   4. back   it comes home facing front, flattens into a disc and sinks back into the screen; the flat mark returns
 *
 *   attachFly3d(el)   el: the element holding the flat mark (its <svg>). One flight at a time, page wide.
 *
 * Everything moves with CSS transforms in a fixed layer with perspective, so "toward the viewer" really grows it;
 * the helmet's rotation and depth are drawn by the renderer, so it stays a ball from every angle. CSP-safe (CSSOM
 * only). Reduced motion: no flight.
 */
import { createHelmet } from './helmet3d.js';
import { ROWS, PALETTE, MARK_W, MARK_H } from './mark.js';

const PUSH = 700;            // ms: the three shoves against the glass
const POP = 1260;            // the moment it breaks out
const BREAK = 1500;          // out and flying
const TOUR = 3200;
const BACK = 800;            // home, flat, back into the screen
const END = BREAK + TOUR + BACK;
const ECHO_LAG = [110, 220];
const ECHO_ALPHA = [0.3, 0.14];
const SPAN = 1.55;           // js/helmet3d.js: half the view, in helmet radii
const SPARK_COLORS = ['#ff5a1f', '#fbad41', '#ff9a3d', '#ffd9a0'];
const FIELDS = ['x', 'y', 'z', 'rx', 'ry', 'rz', 'sx', 'sy', 'k', 'o'];
const NS = 'http://www.w3.org/2000/svg';

let flying = false;
let coolUntil = 0;
let tour = 0;

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const px = (n) => `${n.toFixed(1)}px`;
const inOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const outCubic = (t) => 1 - (1 - t) ** 3;
const lerp = (a, b, t) => a + (b - a) * t;
const clamp01 = (t) => Math.min(1, Math.max(0, t));
const done = (anim) => anim.finished.catch(() => {});

export function attachFly3d(el) {
  if (!el || typeof requestAnimationFrame !== 'function') return;
  const go = () => {
    if (flying || reduced() || performance.now() < coolUntil) return;
    flying = true;
    fly(el)
      .catch(() => {})
      .finally(() => { flying = false; coolUntil = performance.now() + 900; });
  };
  el.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') go(); });
  el.addEventListener('click', go);
}

/* three spots spread over the viewport, in a different order each flight */
function route(size, vw, vh) {
  const clampX = (x) => Math.min(Math.max(8, x), Math.max(8, vw - size - 8));
  const clampY = (y) => Math.min(Math.max(56, y), Math.max(56, vh - size - 8));
  const spots = [
    { x: clampX(vw * 0.06), y: clampY(vh * 0.14) },
    { x: clampX(vw * 0.94 - size), y: clampY(vh * 0.34) },
    { x: clampX(vw * 0.5 - size / 2), y: clampY(vh * 0.74 - size / 2) },
    { x: clampX(vw * 0.1), y: clampY(vh * 0.6 - size / 2) },
  ];
  const order = [[0, 1, 2], [1, 3, 0], [3, 2, 1], [2, 0, 3]][tour++ % 4];
  return order.map((i) => spots[i]);
}

function sample(keys, ms) {
  if (ms <= keys[0].at) return keys[0];
  const last = keys[keys.length - 1];
  if (ms >= last.at) return last;
  let i = 1;
  while (keys[i].at < ms) i++;
  const a = keys[i - 1];
  const b = keys[i];
  const t = (ms - a.at) / (b.at - a.at);
  const e = b.ease === 'out' ? outCubic(t) : inOut(t);
  const out = {};
  for (const f of FIELDS) out[f] = lerp(a[f], b[f], e);
  return out;
}

async function fly(el) {
  const art = el.querySelector('svg') || el;
  const r = art.getBoundingClientRect();
  if (r.width < 8 || r.bottom < 0 || r.top > innerHeight) return;
  const vw = innerWidth;
  const vh = innerHeight;
  const small = vw < 700;
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  // the ball's dome lines up with the flat mark's: radius 0.4 of the mark's width, centre 0.09 of it below the middle
  const size = Math.round(r.width * 0.4 * 2 * SPAN);
  const ox = cx - size / 2;
  const oy = cy + r.width * 0.09 - size / 2;
  const lift = small ? 170 : 300;            // px toward the viewer
  const glassD = Math.round(r.width * 1.3);
  const frame = el.closest('.h-crt__frame');

  const layer = document.createElement('div');
  layer.className = 'm3d';
  layer.setAttribute('aria-hidden', 'true');
  const glass = document.createElement('div');
  glass.className = 'm3d__glass';
  glass.style.width = px(glassD);
  glass.style.height = px(glassD);
  glass.style.opacity = '0';
  const crack = document.createElementNS(NS, 'svg');
  crack.setAttribute('class', 'm3d__crack');
  crack.setAttribute('viewBox', '-50 -50 100 100');
  glass.append(crack);
  const canvas = (cls) => {
    const c = document.createElement('canvas');
    c.className = cls;
    c.style.width = px(size);
    c.style.height = px(size);
    c.style.opacity = '0';
    return c;
  };
  const echoes = [canvas('m3d__obj m3d__obj--echo'), canvas('m3d__obj m3d__obj--echo')];
  const main = canvas('m3d__obj');
  layer.append(glass, ...echoes, main);
  document.body.append(layer);
  const res = small ? 72 : 88;
  const views = [createHelmet(main, { res }), ...echoes.map((c) => createHelmet(c, { res }))];

  // the path: every key keeps what the one before set, unless it says otherwise
  const home = { x: ox, y: oy, z: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, k: 0.06, o: 0 };
  const K = [];
  const put = (at, patch = {}, ease = '') => K.push({ ...(K.length ? K[K.length - 1] : home), ...patch, at, ease });
  const [a, b, c] = route(size, vw, vh);
  put(0);
  put(PUSH + 110);
  put(PUSH + 230, { o: 1, k: 0.22, z: 12, sx: 1.08, sy: 0.93 });                                  // a disc comes up
  put(POP - 70, { k: 1, z: lift * 0.2, y: oy - 6, rx: -6, ry: -14, sx: 1.18, sy: 0.83 });       // a ball, squashed
  put(POP + 90, { z: lift * 0.95, y: oy - (small ? 26 : 52), rx: -22, ry: -60, rz: 8, sx: 0.8, sy: 1.26 }, 'out'); // pop
  put(BREAK, { z: lift, y: oy - (small ? 20 : 40), rx: -18, ry: -84, rz: 6, sx: 1.05, sy: 0.96 });
  put(BREAK + TOUR * 0.25, { ...a, z: lift * 0.7, rx: 25, ry: 180, rz: -14, sx: 1, sy: 1 });
  put(BREAK + TOUR * 0.55, { ...b, z: lift * 1.15, rx: -30, ry: 400, rz: 16 });
  put(BREAK + TOUR * 0.82, { ...c, z: lift * 0.55, rx: 40, ry: 580, rz: -8 });
  put(END - BACK, { x: ox, y: oy - (small ? 34 : 64), z: lift * 0.45, rx: -12, ry: 700, rz: 0 });
  put(END - 330, { x: ox, y: oy, z: 40, rx: 0, ry: 720, k: 0.55, sx: 1.14, sy: 0.88 });            // facing front, landing
  put(END - 140, { z: 0, k: 0.06, sx: 1.04, sy: 0.97 });                                           // flat, in the glass
  put(END, { o: 0, sx: 1, sy: 1 });

  const cues = [
    [0, () => push(el, frame, glass, cx, cy, glassD)],
    [PUSH, () => { el.classList.add('is-flying'); voxels(layer, r, size); sparks(cx, cy, 8); }],
    [POP, () => { pop(layer, main, frame, cx, cy, glassD); sparks(cx, cy, 16); }],
    [END - 170, () => { el.classList.remove('is-flying'); ring(layer, cx, cy, glassD * 0.8, 0.45); }],
  ];
  const place = (cv, view, st, alpha) => {
    cv.style.transform = `translate3d(${px(st.x)}, ${px(st.y)}, ${px(st.z)}) scale(${st.sx.toFixed(3)}, ${st.sy.toFixed(3)})`;
    cv.style.opacity = alpha.toFixed(3);
    if (alpha > 0.01) view.draw(st.rx, st.ry, st.rz, st.k);
  };
  const echoAlpha = (ms) => clamp01((ms - POP) / 160) * clamp01((END - BACK + 160 - ms) / 160);

  const t0 = performance.now();
  try {
    await new Promise((finish) => {
      const tick = (now) => {
        const ms = now - t0;
        while (cues.length && cues[0][0] <= ms) cues.shift()[1]();
        const st = sample(K, ms);
        place(main, views[0], st, st.o);
        const ea = echoAlpha(ms);
        echoes.forEach((cv, i) => place(cv, views[i + 1], sample(K, ms - ECHO_LAG[i]), ea * ECHO_ALPHA[i]));
        if (ms < END) requestAnimationFrame(tick);
        else finish();
      };
      requestAnimationFrame(tick);
    });
  } finally {
    layer.remove();
    el.classList.remove('is-flying');
    el.classList.remove('is-land');
    void el.offsetWidth; // restart the landing squash
    el.classList.add('is-land');
    const settle = (e) => {
      if (e.target !== el || e.animationName !== 'land') return;
      el.classList.remove('is-land'); // the idle bob comes back
      el.removeEventListener('animationend', settle);
    };
    el.addEventListener('animationend', settle);
  }
}

/* 1. push: the mark shoves the glass three times, the glass bulges, the screen shakes, cracks run out */
function push(el, frame, glass, cx, cy, d) {
  const split = (n) => `drop-shadow(${-n}px 0 0 rgba(255, 60, 40, 0.7)) drop-shadow(${n}px 0 0 rgba(80, 220, 255, 0.55)) drop-shadow(0 0 22px rgba(243, 128, 32, 0.6))`;
  const shove = 'cubic-bezier(0.3, 0, 0.2, 1)';
  el.animate([
    { transform: 'none', filter: split(0), easing: shove },
    { transform: 'translateY(-2px) scale(1.07, 0.95)', filter: split(2), offset: 0.16, easing: shove },
    { transform: 'scale(0.98, 1.02)', filter: split(0), offset: 0.3, easing: shove },
    { transform: 'translateY(-4px) scale(1.13, 0.91)', filter: split(4), offset: 0.5, easing: shove },
    { transform: 'scale(1, 1)', filter: split(1), offset: 0.64, easing: shove },
    { transform: 'translateY(-6px) scale(1.2, 0.87)', filter: split(6), offset: 0.86 },
    { transform: 'translateY(-7px) scale(1.24, 0.85)', filter: split(8) },
  ], { duration: PUSH });

  const at = (s, o) => ({ transform: `translate(${px(cx - d / 2)}, ${px(cy - d / 2)}) scale(${s})`, opacity: o });
  glass.animate([
    at(0.62, 0),
    { ...at(0.9, 0.7), offset: 0.08 },
    { ...at(0.8, 0.5), offset: 0.15 },
    { ...at(1.02, 0.85), offset: 0.25 },
    { ...at(0.9, 0.6), offset: 0.32 },
    { ...at(1.16, 1), offset: 0.43 },
    { ...at(1.1, 1), offset: 0.7 },
    { ...at(1.22, 1), offset: POP / 1400 },
    at(1.75, 0),
  ], { duration: 1400, fill: 'both' });

  // cracks: jagged lines from the middle out, drawn in a few hard steps on the last shove
  const crack = glass.querySelector('.m3d__crack');
  for (let i = 0; i < 7; i++) {
    const ang = (i / 7) * Math.PI * 2 + Math.random() * 0.6;
    const len = 32 + Math.random() * 16;
    let path = `M${(Math.cos(ang) * 7).toFixed(1)} ${(Math.sin(ang) * 7).toFixed(1)}`;
    for (let s = 1; s <= 4; s++) {
      const rr = 7 + ((len - 7) * s) / 4;
      const a2 = ang + (Math.random() - 0.5) * 0.55;
      path += ` L${(Math.cos(a2) * rr).toFixed(1)} ${(Math.sin(a2) * rr).toFixed(1)}`;
    }
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', path);
    p.setAttribute('pathLength', '1');
    p.style.strokeDasharray = '1';
    crack.append(p);
    p.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], { duration: 220, delay: 440 + i * 22, easing: 'steps(4, end)', fill: 'both' });
  }

  if (!frame) return;
  const shake = [{ transform: 'none' }];
  for (let i = 1; i < 14; i++) {
    const amp = (i / 14) ** 1.4 * 4;
    const j = () => (Math.random() * 2 - 1) * amp;
    shake.push({ transform: `translate(${px(j())}, ${px(j())}) skewX(${(j() * 0.25).toFixed(2)}deg)` });
  }
  shake.push({ transform: 'none' });
  frame.animate(shake, { duration: PUSH, easing: 'steps(14, end)' });
}

/* 2. break: each pixel of the flat mark is pushed out toward the viewer, the middle first, like a bulge */
function voxels(layer, r, size) {
  const cell = r.width / MARK_W;
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const half = r.width / 2;
  const R = size / (2 * SPAN); // the ball's radius on screen
  const spin = () => ((Math.random() * 2 - 1) * 40).toFixed(0);
  const anims = [];
  const nodes = [];
  for (let y = 0; y < MARK_H; y++) {
    for (let x = 0; x < MARK_W; x++) {
      const ch = ROWS[y][x];
      if (ch === '.') continue;
      const x0 = r.left + x * cell;
      const y0 = r.top + y * cell;
      const dx = (x0 + cell / 2 - cx) / half;
      const dy = (y0 + cell / 2 - cy) / half;
      const d2 = Math.min(1, dx * dx + dy * dy);
      const z = Math.sqrt(1 - d2) * R * 1.5 + 8 + Math.random() * 14;
      const v = document.createElement('i');
      v.className = 'm3d__vox';
      v.style.width = px(cell + 0.5);
      v.style.height = px(cell + 0.5);
      v.style.background = PALETTE[ch];
      layer.append(v);
      nodes.push(v);
      anims.push(done(v.animate([
        { transform: `translate3d(${px(x0)}, ${px(y0)}, 0px)`, opacity: 1 },
        { transform: `translate3d(${px(x0 + dx * cell * 1.2)}, ${px(y0 + dy * cell * 1.2 - 4)}, ${px(z)}) rotateX(${spin()}deg) rotateY(${spin()}deg)`, opacity: 1, offset: 0.55 },
        { transform: `translate3d(${px(cx + dx * R * 0.8 - cell / 2)}, ${px(cy + dy * R * 0.8 - cell / 2)}, ${px(z * 0.7 + 30)}) rotateX(${spin()}deg) rotateY(${spin()}deg) scale(0.6)`, opacity: 0 },
      ], { duration: 640, delay: Math.sqrt(d2) * 170 + Math.random() * 130, easing: 'cubic-bezier(0.25, 0.8, 0.3, 1)', fill: 'both' })));
    }
  }
  Promise.allSettled(anims).then(() => nodes.forEach((v) => v.remove()));
}

/* the pop: a shockwave, glass shards flying at the viewer, an RGB tear on the helmet, a thump through the screen */
function pop(layer, main, frame, cx, cy, d) {
  ring(layer, cx, cy, d, 1);
  for (let i = 0; i < 12; i++) {
    const s = document.createElement('i');
    s.className = 'm3d__shard';
    const ang = (i / 12) * Math.PI * 2 + Math.random() * 0.4;
    const dist = d * (0.5 + Math.random() * 0.7);
    const sc = (0.6 + Math.random() * 0.9).toFixed(2);
    const from = `translate3d(${px(cx + Math.cos(ang) * d * 0.25)}, ${px(cy + Math.sin(ang) * d * 0.25)}, 0px) rotate(${((ang * 180) / Math.PI).toFixed(0)}deg) scale(${sc})`;
    const to = `translate3d(${px(cx + Math.cos(ang) * dist)}, ${px(cy + Math.sin(ang) * dist + 60)}, ${px(220 + Math.random() * 260)}) rotate3d(1, 1, 0, ${(200 + Math.random() * 300).toFixed(0)}deg) scale(${sc})`;
    layer.append(s);
    done(s.animate([{ transform: from, opacity: 1 }, { transform: to, opacity: 0 }], { duration: 700 + Math.random() * 250, easing: 'cubic-bezier(0.15, 0.6, 0.35, 1)', fill: 'both' })).then(() => s.remove());
  }
  main.animate(
    [{ filter: 'drop-shadow(-6px 0 0 rgba(255, 60, 40, 0.8)) drop-shadow(6px 0 0 rgba(80, 220, 255, 0.65))' }, { filter: 'drop-shadow(0 0 18px rgba(243, 128, 32, 0.55))' }],
    { duration: 420, easing: 'steps(6, end)' },
  );
  if (frame) frame.animate([{ transform: 'none' }, { transform: 'translateY(4px) scale(0.988)' }, { transform: 'translateY(-1px) scale(1.003)' }, { transform: 'none' }], { duration: 320, easing: 'ease-out' });
}

/* a ring that spreads over the glass: the shockwave out, a ripple on the way back in */
function ring(layer, cx, cy, d, power) {
  const g = document.createElement('i');
  g.className = 'm3d__ring';
  g.style.width = px(d);
  g.style.height = px(d);
  layer.append(g);
  const at = (s, o) => ({ transform: `translate(${px(cx - d / 2)}, ${px(cy - d / 2)}) scale(${s})`, opacity: o });
  done(g.animate([at(0.35, 0.95 * power), at(1.2 + 1.4 * power, 0)], { duration: 560, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)', fill: 'both' })).then(() => g.remove());
}

/* a burst of pixel sparks at a viewport point */
function sparks(x, y, n) {
  const box = document.createElement('div');
  box.className = 'm3d m3d--sparks';
  box.setAttribute('aria-hidden', 'true');
  document.body.append(box);
  const all = [];
  for (let i = 0; i < n; i++) {
    const s = document.createElement('i');
    s.className = 'm3d__spark';
    s.style.background = SPARK_COLORS[i % SPARK_COLORS.length];
    const ang = (i / n) * Math.PI * 2 + Math.random() * 0.5;
    const dist = 40 + Math.random() * 90;
    const dx = Math.cos(ang) * dist;
    const dy = Math.sin(ang) * dist - 20;
    all.push(done(s.animate(
      [{ transform: `translate(${px(x)}, ${px(y)}) scale(1)`, opacity: 1 },
        { transform: `translate(${px(x + dx)}, ${px(y + dy)}) scale(0.4)`, opacity: 0 }],
      { duration: 520 + Math.random() * 260, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)', fill: 'forwards' },
    )));
    box.append(s);
  }
  Promise.allSettled(all).then(() => box.remove());
}
