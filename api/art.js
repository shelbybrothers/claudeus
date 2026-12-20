// /art/<TICKER>.png (api/art.js?t=TICKER): the default logo of a coin launched by reply, drawn here with no library.
// A square in the house look: the hero's pale sky, then magenta, pink and ink ridges cut differently for every ticker, and the ticker in
// white block letters. Cached for a year: a ticker's picture never changes.
import { deflateSync } from 'node:zlib';

const SIZE = 512;
// 5 x 7 block letters, one string of 35 cells per character
const GLYPHS = {
  A: '01110100011000111111100011000110001', B: '11110100011000111110100011000111110', C: '01110100011000010000100001000101110',
  D: '11110100011000110001100011000111110', E: '11111100001000011110100001000011111', F: '11111100001000011110100001000010000',
  G: '01110100011000010111100011000101110', H: '10001100011000111111100011000110001', I: '11111001000010000100001000010011111',
  J: '00111000100001000010000101001001100', K: '10001100101010011000101001001010001', L: '10000100001000010000100001000011111',
  M: '10001110111010110101100011000110001', N: '10001110011010110011100011000110001', O: '01110100011000110001100011000101110',
  P: '11110100011000111110100001000010000', Q: '01110100011000110001101011001001101', R: '11110100011000111110101001001010001',
  S: '01111100001000001110000010000111110', T: '11111001000010000100001000010000100', U: '10001100011000110001100011000101110',
  V: '10001100011000110001100010101000100', W: '10001100011000110101101011101110001', X: '10001100010101000100010101000110001',
  Y: '10001100010101000100001000010000100', Z: '11111000010001000100010001000011111',
  0: '01110100011001110101110011000101110', 1: '00100011000010000100001000010001110', 2: '01110100010000100010001000100011111',
  3: '11110000010000101110000010000111110', 4: '00010001100101010010111110001000010', 5: '11111100001111000001000011000101110',
  6: '00110010001000011110100011000101110', 7: '11111000010001000100010000100001000', 8: '01110100011000101110100011000101110',
  9: '01110100011000101111000010001001100',
};

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export function draw(ticker) {
  const t = String(ticker || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) || 'AB';
  let seed = 2166136261;
  for (const ch of t) seed = Math.imul(seed ^ ch.charCodeAt(0), 16777619) >>> 0;
  const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 4294967296; };
  const px = Buffer.alloc(SIZE * SIZE * 3);
  // three ridges, far to near: where each crest runs across the picture
  const ridges = [[0.5, [217, 119, 87]], [0.66, [243, 128, 32]], [0.82, [20, 20, 19]]].map(([base, col]) => {
    const a = 0.05 + rnd() * 0.05, f1 = 2 + rnd() * 3, f2 = 5 + rnd() * 5, p1 = rnd() * 6.28, p2 = rnd() * 6.28;
    const crest = new Float32Array(SIZE);
    for (let x = 0; x < SIZE; x++) { const u = x / SIZE; crest[x] = (base - a * (0.5 + 0.5 * Math.sin(u * f1 * 6.28 + p1)) - a * 0.4 * Math.sin(u * f2 * 6.28 + p2)) * SIZE; }
    return { crest, col };
  });
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const k = y / SIZE;
      let c = [Math.round(217 + 20 * k), Math.round(239 - 36 * k), Math.round(255 - 10 * k)];
      for (const r of ridges) if (y >= r.crest[x]) c = r.col;
      if (((x * 7 + y * 13) ^ (x >> 1)) % 11 === 0) c = [Math.min(255, c[0] + 22), Math.min(255, c[1] + 22), Math.min(255, c[2] + 14)]; // grain
      const i = (y * SIZE + x) * 3; px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2];
    }
  }
  // the ticker, in rows of up to five letters
  const rows = t.length <= 5 ? [t] : [t.slice(0, Math.ceil(t.length / 2)), t.slice(Math.ceil(t.length / 2))];
  const widest = Math.max(...rows.map((r) => r.length));
  const cell = Math.max(6, Math.min(34, Math.floor((SIZE * 0.8) / (widest * 6 - 1)), Math.floor((SIZE * 0.5) / (rows.length * 8 - 1))));
  const blockH = rows.length * 7 * cell + (rows.length - 1) * cell;
  let top = Math.round(SIZE * 0.44 - blockH / 2);
  const put = (x, y, c) => { if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return; const i = (y * SIZE + x) * 3; px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; };
  for (const row of rows) {
    const w = row.length * 5 * cell + (row.length - 1) * cell;
    let left = Math.round((SIZE - w) / 2);
    for (const ch of row) {
      const g = GLYPHS[ch] || GLYPHS.A;
      for (let gy = 0; gy < 7; gy++) for (let gx = 0; gx < 5; gx++) {
        if (g[gy * 5 + gx] !== '1') continue;
        for (let dy = 0; dy < cell; dy++) for (let dx = 0; dx < cell; dx++) {
          put(left + gx * cell + dx + Math.round(cell / 4), top + gy * cell + dy + Math.round(cell / 4), [30, 30, 30]); // shadow
        }
      }
      for (let gy = 0; gy < 7; gy++) for (let gx = 0; gx < 5; gx++) {
        if (g[gy * 5 + gx] !== '1') continue;
        for (let dy = 0; dy < cell; dy++) for (let dx = 0; dx < cell; dx++) put(left + gx * cell + dx, top + gy * cell + dy, [255, 255, 255]);
      }
      left += 6 * cell;
    }
    top += 8 * cell;
  }
  const rawRows = Buffer.alloc(SIZE * (SIZE * 3 + 1));
  for (let y = 0; y < SIZE; y++) px.copy(rawRows, y * (SIZE * 3 + 1) + 1, y * SIZE * 3, (y + 1) * SIZE * 3);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(SIZE, 0); ihdr.writeUInt32BE(SIZE, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rawRows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

export default function handler(req, res) {
  const t = String(new URL(req.url || '/', 'http://x').searchParams.get('t') || '').replace(/\.png$/i, '');
  if (!/^[A-Za-z0-9]{2,10}$/.test(t)) { res.statusCode = 404; return res.end('not found'); }
  const png = draw(t);
  res.statusCode = 200;
  res.setHeader('content-type', 'image/png');
  res.setHeader('cache-control', 'public, max-age=31536000, immutable');
  res.end(png);
}
