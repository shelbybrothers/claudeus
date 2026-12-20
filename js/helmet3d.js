/*
 * js/helmet3d.js: the Claudeus helmet as a real round 3D object, drawn in pixels.
 *
 *   const h = createHelmet(canvas, { res: 84 })
 *   h.draw(rx, ry, rz, depth) degrees; 0, 0, 0 faces the viewer. depth 1 is the ball; toward 0 it squashes front to
 *                             back into a flat disc (the helmet pushing out of the screen, or going back into it)
 *
 * Each frame ray-casts a small scene at low resolution: a ball dome (open at the bottom), a transverse crest
 * (the upper half of a flat ellipsoid standing ear to ear, striped), a clay brow band, a dark visor with two lit eyes, and the dark inside
 * when you look under it. Light is banded into four steps and every sprite edge gets a one-pixel outline, so the
 * upscaled canvas (image-rendering: pixelated) reads as pixel art from any angle, and it stays round when it spins.
 */

const RAMPS = {
  dome: ['#7d3410', '#c45f16', '#f38020', '#ff9a3d'],
  guard: ['#6a2c0d', '#a84f12', '#d86c1a', '#f38020'],
  band: ['#5e2818', '#a9543a', '#d97757', '#eba085'],
  crestA: ['#6e200e', '#b03c18', '#ff6a2b', '#ff9466'],
  crestB: ['#521709', '#86290f', '#c8431b', '#e0603a'],
  face: ['#0c0a09', '#121110', '#181614', '#201d1a'],
};
const EYE = [255, 217, 160];
const INSIDE = [42, 19, 8];
const SHINE = [255, 214, 160];
const OUTLINE = [26, 13, 6];
const LEVELS = [0.38, 0.6, 0.8];   // band thresholds for the 4-step light

const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const RGB = Object.fromEntries(Object.entries(RAMPS).map(([k, v]) => [k, v.map(hex)]));

const CREST_C = [0, 0.74, 0];       // a transverse fan: the upper half of a flat ellipsoid standing ear to ear
const CREST_R = [1.12, 0.56, 0.17];
const CUT_Y = -0.84;               // the dome is open below this
const SPAN = 1.55;                 // half the view, in helmet units

function norm(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
const LIGHT = norm([-0.45, 0.62, 0.65]);
const HALF = norm([LIGHT[0], LIGHT[1], LIGHT[2] + 1]);

/* rotation matrix (object -> view) for X then Y then Z, degrees */
function matrix(rx, ry, rz) {
  const [a, b, c] = [rx, ry, rz].map((d) => (d * Math.PI) / 180);
  const [ca, sa, cb, sb, cc, sc] = [Math.cos(a), Math.sin(a), Math.cos(b), Math.sin(b), Math.cos(c), Math.sin(c)];
  // Rz * Ry * Rx
  return [
    cc * cb, cc * sb * sa - sc * ca, cc * sb * ca + sc * sa,
    sc * cb, sc * sb * sa + cc * ca, sc * sb * ca - cc * sa,
    -sb, cb * sa, cb * ca,
  ];
}

function region(p) {
  const [x, y, z] = p;
  if (z > 0.45 && y > -0.46 && y < -0.17 && Math.abs(x) > 0.11 && Math.abs(x) < 0.43) return 'eye';
  if (z > 0.12 && y > -0.84 && y < -0.04 && Math.abs(x) < 0.62) return 'face';
  if (y > -0.06 && y < 0.13) return 'band';
  if (y < -0.34) return 'guard';
  return 'dome';
}

export function createHelmet(canvas, { res = 84 } = {}) {
  canvas.width = res;
  canvas.height = res;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(res, res);
  const data = img.data;
  const filled = new Uint8Array(res * res);

  function draw(rx = 0, ry = 0, rz = 0, depth = 1) {
    const m = matrix(rx, ry, rz);
    const k = Math.min(1, Math.max(0.04, depth));
    // view -> object is the transpose. Ray direction in view space is (0, 0, -1). The depth squash scales object z by
    // k, so the ray goes into the unsquashed shape with its z divided by k (t stays the same along the ray).
    const d = [-m[6], -m[7], -m[8] / k];
    const dd = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
    data.fill(0);
    filled.fill(0);
    for (let j = 0; j < res; j++) {
      const vy = SPAN - ((j + 0.5) / res) * 2 * SPAN;
      for (let i = 0; i < res; i++) {
        const vx = ((i + 0.5) / res) * 2 * SPAN - SPAN;
        // ray origin in object space: R^T * (vx, vy, 6)
        const o = [m[0] * vx + m[3] * vy + m[6] * 6, m[1] * vx + m[4] * vy + m[7] * 6, (m[2] * vx + m[5] * vy + m[8] * 6) / k];
        let best = Infinity;
        let kind = '';
        let hit = null;
        let n = null;
        // dome: unit sphere, open at the bottom (look under it and you see the inside)
        const b = o[0] * d[0] + o[1] * d[1] + o[2] * d[2];
        const c = o[0] * o[0] + o[1] * o[1] + o[2] * o[2] - 1;
        const disc = b * b - dd * c;
        if (disc > 0) {
          const s = Math.sqrt(disc);
          for (const [t, outer] of [[(-b - s) / dd, true], [(-b + s) / dd, false]]) {
            const p = [o[0] + t * d[0], o[1] + t * d[1], o[2] + t * d[2]];
            if (p[1] < CUT_Y) continue;
            if (t < best) {
              best = t;
              hit = p;
              kind = outer ? region(p) : 'inside';
              n = outer ? p : [-p[0], -p[1], -p[2]];
            }
            break;
          }
        }
        // crest: the upper half of a flat ellipsoid, ear to ear
        const q = [(o[0] - CREST_C[0]) / CREST_R[0], (o[1] - CREST_C[1]) / CREST_R[1], (o[2] - CREST_C[2]) / CREST_R[2]];
        const e = [d[0] / CREST_R[0], d[1] / CREST_R[1], d[2] / CREST_R[2]];
        const A = e[0] * e[0] + e[1] * e[1] + e[2] * e[2];
        const B = q[0] * e[0] + q[1] * e[1] + q[2] * e[2];
        const C = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] - 1;
        const dc = B * B - A * C;
        if (dc > 0) {
          const sq = Math.sqrt(dc);
          let t = (-B - sq) / A;
          let p = [o[0] + t * d[0], o[1] + t * d[1], o[2] + t * d[2]];
          if (p[1] < CREST_C[1]) { // the near side is below the fan's base: try the far side
            t = (-B + sq) / A;
            p = [o[0] + t * d[0], o[1] + t * d[1], o[2] + t * d[2]];
          }
          if (p[1] >= CREST_C[1] && t < best) {
            best = t;
            hit = p;
            kind = Math.floor((p[0] + 2) * 5.2) % 2 ? 'crestA' : 'crestB';
            n = [(p[0] - CREST_C[0]) / (CREST_R[0] * CREST_R[0]), (p[1] - CREST_C[1]) / (CREST_R[1] * CREST_R[1]), (p[2] - CREST_C[2]) / (CREST_R[2] * CREST_R[2])];
          }
        }
        if (!hit) continue;
        const at = (j * res + i) * 4;
        filled[j * res + i] = 1;
        let rgb;
        if (kind === 'eye') rgb = EYE;
        else if (kind === 'inside') rgb = INSIDE;
        else {
          const nn = norm([n[0], n[1], n[2] / k]); // the squash tilts normals toward the viewer
          const nv = [m[0] * nn[0] + m[1] * nn[1] + m[2] * nn[2], m[3] * nn[0] + m[4] * nn[1] + m[5] * nn[2], m[6] * nn[0] + m[7] * nn[1] + m[8] * nn[2]];
          const lit = Math.max(0, nv[0] * LIGHT[0] + nv[1] * LIGHT[1] + nv[2] * LIGHT[2]);
          const lum = 0.3 + 0.7 * lit;
          const step = lum < LEVELS[0] ? 0 : lum < LEVELS[1] ? 1 : lum < LEVELS[2] ? 2 : 3;
          rgb = RGB[kind][step];
          const spec = Math.max(0, nv[0] * HALF[0] + nv[1] * HALF[1] + nv[2] * HALF[2]);
          if (kind !== 'face' && spec ** 90 > 0.6) rgb = SHINE;
        }
        data[at] = rgb[0];
        data[at + 1] = rgb[1];
        data[at + 2] = rgb[2];
        data[at + 3] = 255;
      }
    }
    // one-pixel outline around the sprite
    for (let j = 0; j < res; j++) {
      for (let i = 0; i < res; i++) {
        if (filled[j * res + i]) continue;
        const near = (i > 0 && filled[j * res + i - 1]) || (i < res - 1 && filled[j * res + i + 1])
          || (j > 0 && filled[(j - 1) * res + i]) || (j < res - 1 && filled[(j + 1) * res + i]);
        if (!near) continue;
        const at = (j * res + i) * 4;
        data[at] = OUTLINE[0];
        data[at + 1] = OUTLINE[1];
        data[at + 2] = OUTLINE[2];
        data[at + 3] = 235;
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  return { draw, res };
}
