#!/usr/bin/env node
/*
 * tools/brand.mjs: every Claudeus brand file from the owner's logo (~/Experimental/claudeus.png:
 * a black ringed planet on magenta #E244B8, 1254 x 1254).
 *
 *   node tools/brand.mjs [path/to/claudeus.png]
 *
 * Writes
 *   favicon.ico (PNG-in-ICO 16/32/48), favicon-32.png, apple-touch-icon.png (180), icon-192.png, icon-512.png
 *   img/brand/square-{64,128,256,512,1024}.png   the whole square logo, magenta ground kept
 *   img/brand/planet-{black,white,pink}-{256,512,1024}.png  the planet alone on transparent, cropped to its box
 *
 * sharp comes from the monorepo's node_modules (one folder up), so nothing is installed here.
 */
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(ROOT, '..', 'package.json'));
const sharp = require('sharp');

const SRC = process.argv[2] || join(os.homedir(), 'Experimental', 'claudeus.png');
if (!existsSync(SRC)) throw new Error(`logo not found: ${SRC}`);
const OUT = join(ROOT, 'img', 'brand');
mkdirSync(OUT, { recursive: true });

// 1. square logo at every size the pages and the OS ask for
const square = (n) => sharp(SRC).resize(n, n, { kernel: 'lanczos3' }).png({ compressionLevel: 9 });
for (const n of [64, 128, 256, 512, 1024]) await square(n).toFile(join(OUT, `square-${n}.png`));
await square(32).toFile(join(ROOT, 'favicon-32.png'));
await square(180).toFile(join(ROOT, 'apple-touch-icon.png'));
await square(192).toFile(join(ROOT, 'icon-192.png'));
await square(512).toFile(join(ROOT, 'icon-512.png'));

// favicon.ico: PNG-in-ICO with 16, 32 and 48
const icoSizes = [16, 32, 48];
const pngs = await Promise.all(icoSizes.map((n) => square(n).toBuffer()));
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(icoSizes.length, 4);
const dir = Buffer.alloc(16 * icoSizes.length);
let offset = 6 + dir.length;
icoSizes.forEach((n, i) => {
  const o = 16 * i;
  dir.writeUInt8(n, o); dir.writeUInt8(n, o + 1); dir.writeUInt8(0, o + 2); dir.writeUInt8(0, o + 3);
  dir.writeUInt16LE(1, o + 4); dir.writeUInt16LE(32, o + 6);
  dir.writeUInt32LE(pngs[i].length, o + 8); dir.writeUInt32LE(offset, o + 12);
  offset += pngs[i].length;
});
writeFileSync(join(ROOT, 'favicon.ico'), Buffer.concat([header, dir, ...pngs]));

// 2. the planet alone: alpha from darkness (magenta reads ~106 luma, the ink ~23), cropped to its box
const { data, info } = await sharp(SRC).removeAlpha().toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
const W = info.width, H = info.height;
const INK = 30, GROUND = 100;
const alpha = Buffer.alloc(W * H);
let x0 = W, y0 = H, x1 = 0, y1 = 0;
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const l = data[y * W + x];
  const a = Math.max(0, Math.min(255, Math.round(((GROUND - l) / (GROUND - INK)) * 255)));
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
    await sharp(rgba, { raw: { width: cw, height: ch, channels: 4 } })
      .resize(n, Math.round((n * ch) / cw), { kernel: 'lanczos3' })
      .png({ compressionLevel: 9 })
      .toFile(join(OUT, `planet-${name}-${n}.png`));
  }
}
console.log(`brand: square + icons + planet ${cw}x${ch} (aspect ${(cw / ch).toFixed(4)}) from ${SRC}`);
