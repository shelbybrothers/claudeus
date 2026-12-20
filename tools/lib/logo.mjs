// tools/lib/logo.mjs: are the favicons and the brand images really made from the owner's logo?
//
//   const findings = await checkLogoFiles()      // [{ gate: 'logo', msg }]
//
// The source is ~/Experimental/claudeus.png (LOGO_SRC overrides). Every square file (favicon.ico's 16/32/48
// PNGs, favicon-32, apple-touch-icon, icon-192/512, img/brand/square-*) must equal a lanczos3 resize of it, and
// every img/brand/planet-* must equal the planet cut out of it the way tools/brand.mjs cuts it. sharp comes from
// the monorepo's node_modules (one folder up), as in tools/brand.mjs; without it only sizes are checked.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ROOT } from './site.mjs';
import { decodePng, pngSize } from './png.mjs';

export const LOGO_SRC = process.env.LOGO_SRC || path.join(os.homedir(), 'Experimental', 'claudeus.png');

const SQUARES = [
  ['favicon-32.png', 32], ['apple-touch-icon.png', 180], ['icon-192.png', 192], ['icon-512.png', 512],
  ['img/brand/square-64.png', 64], ['img/brand/square-128.png', 128], ['img/brand/square-256.png', 256],
  ['img/brand/square-512.png', 512], ['img/brand/square-1024.png', 1024],
];
const TOLERANCE = 3; // max channel difference allowed (sharp/libvips versions may round differently)

function loadSharp() {
  try { return createRequire(path.join(ROOT, '..', 'package.json'))('sharp'); } catch { /* fall through */ }
  try { return createRequire(path.join(ROOT, 'package.json'))('sharp'); } catch { return null; }
}

function maxDiff(a, b) {
  if (a.length !== b.length) return 255;
  let m = 0;
  for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); if (d > m) m = d; }
  return m;
}

function icoImages(buf) {
  const n = buf.readUInt16LE(4);
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = 6 + 16 * i;
    const size = buf.readUInt32LE(o + 8), off = buf.readUInt32LE(o + 12);
    out.push({ w: buf[o] || 256, png: buf.subarray(off, off + size) });
  }
  return out;
}

export async function checkLogoFiles() {
  const out = [];
  const push = (msg) => out.push({ gate: 'logo', msg, zone: 'files', sel: '' });
  for (const [f, n] of SQUARES) {
    const file = path.join(ROOT, f);
    if (!fs.existsSync(file)) { push(`${f} is missing`); continue; }
    const s = pngSize(fs.readFileSync(file));
    if (s.width !== n || s.height !== n) push(`${f} is ${s.width}x${s.height}, want ${n}x${n}`);
  }
  const ico = path.join(ROOT, 'favicon.ico');
  if (!fs.existsSync(ico)) push('favicon.ico is missing');
  if (!fs.existsSync(LOGO_SRC)) { push(`logo source ${LOGO_SRC} not found, so the icons cannot be compared with it`); return out; }
  const sharp = loadSharp();
  if (!sharp) return out;

  const square = async (n) => (await sharp(LOGO_SRC).resize(n, n, { kernel: 'lanczos3' }).ensureAlpha().raw().toBuffer());
  for (const [f, n] of SQUARES) {
    const file = path.join(ROOT, f);
    if (!fs.existsSync(file)) continue;
    const mine = decodePng(fs.readFileSync(file));
    if (mine.width !== n) continue;
    const d = maxDiff(mine.data, await square(n));
    if (d > TOLERANCE) push(`${f} is not claudeus.png resized to ${n} (max channel difference ${d})`);
  }
  if (fs.existsSync(ico)) {
    const imgs = icoImages(fs.readFileSync(ico));
    const sizes = imgs.map((i) => i.w).sort((a, b) => a - b).join('/');
    if (sizes !== '16/32/48') push(`favicon.ico holds ${sizes}, want 16/32/48`);
    for (const im of imgs) {
      try {
        const d = maxDiff(decodePng(Buffer.from(im.png)).data, await square(im.w));
        if (d > TOLERANCE) push(`favicon.ico ${im.w}px is not claudeus.png (max channel difference ${d})`);
      } catch (e) { push(`favicon.ico ${im.w}px entry is not a PNG (${e.message})`); }
    }
  }

  // the planet alone, exactly as tools/brand.mjs derives it
  const { data, info } = await sharp(LOGO_SRC).removeAlpha().toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height, INK = 30, GROUND = 100;
  const alpha = Buffer.alloc(W * H);
  let x0 = W, y0 = H, x1 = 0, y1 = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const a = Math.max(0, Math.min(255, Math.round(((GROUND - data[y * W + x]) / (GROUND - INK)) * 255)));
    alpha[y * W + x] = a;
    if (a > 40) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  const pad = 6;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(W - 1, x1 + pad); y1 = Math.min(H - 1, y1 + pad);
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const COLORS = { black: [30, 30, 30], white: [254, 254, 254], pink: [243, 134, 161] };
  for (const [name, [r, g, b]] of Object.entries(COLORS)) {
    const rgba = Buffer.alloc(cw * ch * 4);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const o = (y * cw + x) * 4;
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = alpha[(y + y0) * W + (x + x0)];
    }
    for (const n of [256, 512, 1024]) {
      const f = `img/brand/planet-${name}-${n}.png`;
      const file = path.join(ROOT, f);
      if (!fs.existsSync(file)) { push(`${f} is missing`); continue; }
      const want = await sharp(rgba, { raw: { width: cw, height: ch, channels: 4 } }).resize(n, Math.round((n * ch) / cw), { kernel: 'lanczos3' }).raw().toBuffer();
      const mine = decodePng(fs.readFileSync(file));
      const d = maxDiff(mine.data, want);
      if (d > TOLERANCE) push(`${f} is not the planet cut from claudeus.png (max channel difference ${d})`);
    }
  }
  return out;
}
