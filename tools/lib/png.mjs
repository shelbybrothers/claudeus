// tools/lib/png.mjs: a small PNG decoder and encoder (no dependencies) plus the image maths fidelity.mjs needs.
//
//   const img = decodePng(fs.readFileSync('a.png'))        // -> { width, height, data: Uint8Array RGBA }
//   fs.writeFileSync('b.png', encodePng(img))
//   pngSize(buf)                                          // -> { width, height } from the IHDR only
//   diffScores(a, b)                                      // -> { pixel, layout } in 0..1 (0 = identical)
//   diffHeatmap(a, b)                                     // -> RGBA image: a in light grey, differences in magenta
//
// Decodes 8 and 16 bit grey, grey+alpha, RGB, RGBA and palette images (non-interlaced), which covers every
// PNG Chrome and sharp write.

import zlib from 'node:zlib';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let CRC_TABLE = null;
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function pngSize(buf) {
  if (!buf.subarray(0, 8).equals(SIG)) throw new Error('not a PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

export function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(SIG)) throw new Error('not a PNG');
  let off = 8;
  let width = 0, height = 0, depth = 8, ctype = 6, interlace = 0;
  let palette = null, trns = null;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const body = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === 'IHDR') {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4);
      depth = body[8]; ctype = body[9]; interlace = body[12];
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
  }
  if (interlace) throw new Error('interlaced PNG is not supported');
  if (depth !== 8 && depth !== 16 && !(ctype === 3 && depth <= 8) && !(ctype === 0 && depth <= 8)) throw new Error(`PNG bit depth ${depth} (type ${ctype}) is not supported`);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
  if (!channels) throw new Error(`PNG colour type ${ctype} is not supported`);
  const bitsPP = channels * depth;
  const bpp = Math.max(1, bitsPP >> 3);
  const stride = Math.ceil((width * bitsPP) / 8);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = px.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[x] = v & 0xff;
    }
    prev = out;
  }
  const data = new Uint8Array(width * height * 4);
  const sample = (row, i) => {
    // i-th sample of the row at the image bit depth, scaled to 8 bits
    if (depth === 8) return row[i];
    if (depth === 16) return row[i * 2];
    const perByte = 8 / depth;
    const byte = row[Math.floor(i / perByte)];
    const shift = 8 - depth * ((i % perByte) + 1);
    const v = (byte >> shift) & ((1 << depth) - 1);
    return ctype === 3 ? v : Math.round((v * 255) / ((1 << depth) - 1));
  };
  for (let y = 0; y < height; y++) {
    const row = px.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (ctype === 6) { data[o] = sample(row, x * 4); data[o + 1] = sample(row, x * 4 + 1); data[o + 2] = sample(row, x * 4 + 2); data[o + 3] = sample(row, x * 4 + 3); }
      else if (ctype === 2) { data[o] = sample(row, x * 3); data[o + 1] = sample(row, x * 3 + 1); data[o + 2] = sample(row, x * 3 + 2); data[o + 3] = 255; }
      else if (ctype === 0) { const g = sample(row, x); data[o] = g; data[o + 1] = g; data[o + 2] = g; data[o + 3] = 255; }
      else if (ctype === 4) { const g = sample(row, x * 2); data[o] = g; data[o + 1] = g; data[o + 2] = g; data[o + 3] = sample(row, x * 2 + 1); }
      else {
        const idx = sample(row, x);
        data[o] = palette ? palette[idx * 3] : 0; data[o + 1] = palette ? palette[idx * 3 + 1] : 0; data[o + 2] = palette ? palette[idx * 3 + 2] : 0;
        data[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return { width, height, data };
}

function chunk(type, body) {
  const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
  const tb = Buffer.concat([Buffer.from(type, 'latin1'), body]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(tb));
  return Buffer.concat([len, tb, crc]);
}

// RGBA 8-bit, "Sub" filter on every row (good enough for screenshots, fast).
export function encodePng({ width, height, data }, { level = 6 } = {}) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const o = y * (stride + 1);
    raw[o] = 1;
    const row = y * stride;
    for (let x = 0; x < stride; x++) raw[o + 1 + x] = (data[row + x] - (x >= 4 ? data[row + x - 4] : 0)) & 0xff;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0))]);
}

// Composite over white, so transparent screenshots compare like what a viewer sees.
function rgbAt(img, x, y) {
  const o = (y * img.width + x) * 4;
  const a = img.data[o + 3] / 255;
  return [img.data[o] * a + 255 * (1 - a), img.data[o + 1] * a + 255 * (1 - a), img.data[o + 2] * a + 255 * (1 - a)];
}

// Average luminance per cell x cell block: the coarse "where is ink, where is colour" map of a page.
export function lumaGrid(img, cell = 16) {
  const gw = Math.ceil(img.width / cell), gh = Math.ceil(img.height / cell);
  const sum = new Float64Array(gw * gh), n = new Uint32Array(gw * gh);
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    const [r, g, b] = rgbAt(img, x, y);
    const i = Math.floor(y / cell) * gw + Math.floor(x / cell);
    sum[i] += 0.2126 * r + 0.7152 * g + 0.0722 * b; n[i]++;
  }
  const out = new Float32Array(gw * gh);
  for (let i = 0; i < out.length; i++) out[i] = n[i] ? sum[i] / n[i] / 255 : 1;
  return { w: gw, h: gh, v: out };
}

// pixel: mean |RGB difference| over every pixel (0..1). layout: mean |luma difference| of the 16 px block
// averages (0..1), which ignores glyph-level detail and measures where masses of ink and colour sit.
// Both images are compared over the common area; the size mismatch is reported separately by the caller.
export function diffScores(a, b, { cell = 16 } = {}) {
  const w = Math.min(a.width, b.width), h = Math.min(a.height, b.height);
  let s = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = rgbAt(a, x, y), q = rgbAt(b, x, y);
    s += (Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2])) / 765;
  }
  const ga = lumaGrid(crop(a, w, h), cell), gb = lumaGrid(crop(b, w, h), cell);
  let l = 0;
  for (let i = 0; i < ga.v.length; i++) l += Math.abs(ga.v[i] - gb.v[i]);
  return { pixel: s / (w * h), layout: l / ga.v.length };
}

export function crop(img, w, h) {
  if (img.width === w && img.height === h) return img;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) data.set(img.data.subarray(y * img.width * 4, y * img.width * 4 + w * 4), y * w * 4);
  return { width: w, height: h, data };
}

export function diffHeatmap(a, b) {
  const w = Math.min(a.width, b.width), h = Math.min(a.height, b.height);
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = rgbAt(a, x, y), q = rgbAt(b, x, y);
    const d = Math.min(1, ((Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2])) / 765) * 2.2);
    const grey = 200 + ((0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]) / 255) * 55;
    const o = (y * w + x) * 4;
    // magenta #d45bb6 for differences over a light grey copy of image a
    data[o] = Math.round(grey * (1 - d) + 212 * d);
    data[o + 1] = Math.round(grey * (1 - d) + 91 * d * 0.6);
    data[o + 2] = Math.round(grey * (1 - d) + 182 * d);
    data[o + 3] = 255;
  }
  return { width: w, height: h, data };
}
