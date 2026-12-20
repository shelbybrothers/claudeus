#!/usr/bin/env node
/*
 * tools/logos.mjs: fetch a 96px PNG logo for every stock in data/pools.json that has none yet.
 *   NODE_PATH=<monorepo>/node_modules node tools/logos.mjs      (needs sharp from the monorepo)
 * Sources, in order: parqet by symbol, then Clearbit by the issuer's domain (DOMAINS below).
 * Output: img/stocks/<SYMBOL>.png, square, transparent corners kept. Rerun tools/scan-pools.mjs afterwards
 * so `logo: true` lands in js/config.js.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const sharp = require('sharp');
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOMAINS = { GLD: 'spdrgoldshares.com', HIMS: 'hims.com', CRCL: 'circle.com', SPCX: 'spacex.com', RDDT: 'reddit.com', USO: 'uscfinvestments.com', MU: 'micron.com', AMZN: 'amazon.com', AMC: 'amctheatres.com', TSLA: 'tesla.com', MSTR: 'strategy.com', DJT: 'tmtgcorp.com', GME: 'gamestop.com', SLV: 'ishares.com', RBLX: 'roblox.com', COIN: 'coinbase.com', IBM: 'ibm.com', NFLX: 'netflix.com', QUBT: 'quantumcomputinginc.com', BA: 'boeing.com', GLXY: 'galaxy.com', TSM: 'tsmc.com', NVDA: 'nvidia.com', SGOV: 'ishares.com', SPY: 'ssga.com', GOOGL: 'abc.xyz', LLY: 'lilly.com', QQQ: 'invesco.com', MSFT: 'microsoft.com', AAPL: 'apple.com', COST: 'costco.com', META: 'meta.com', MRNA: 'modernatx.com', INTC: 'intel.com', BE: 'bloomenergy.com', BABA: 'alibaba.com', DELL: 'dell.com', SNDK: 'sandisk.com', PLTR: 'palantir.com', AMD: 'amd.com', UPS: 'ups.com', NU: 'nu.com.mx', RIVN: 'rivian.com', SNAP: 'snap.com', F: 'ford.com', MRVL: 'marvell.com', ASML: 'asml.com', NET: 'cloudflare.com', SKHY: 'skhynix.com', BB: 'blackberry.com', INDA: 'ishares.com', PFE: 'pfizer.com', JNJ: 'jnj.com' };
const { stocks } = JSON.parse(readFileSync(join(ROOT, 'data', 'pools.json'), 'utf8'));
const force = process.argv.includes('--force');
async function grab(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { 'user-agent': 'Mozilla/5.0 (claudeus.app logo fetch)' } });
  if (!r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 200) return null;
  return buf;
}
for (const s of stocks) {
  const out = join(ROOT, 'img', 'stocks', `${s.symbol}.png`);
  if (existsSync(out) && !force) continue;
  const tries = [`https://assets.parqet.com/logos/symbol/${s.symbol}?format=png`, `https://financialmodelingprep.com/image-stock/${s.symbol}.png`, DOMAINS[s.symbol] ? `https://logo.clearbit.com/${DOMAINS[s.symbol]}?size=128` : null, DOMAINS[s.symbol] ? `https://www.google.com/s2/favicons?domain=${DOMAINS[s.symbol]}&sz=128` : null].filter(Boolean);
  let done = false;
  for (const url of tries) {
    try {
      const buf = await grab(url);
      if (!buf) { console.log(`  ${s.symbol}: nothing from ${url}`); continue; }
      const png = await sharp(buf).resize(96, 96, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 0 } }).png().toBuffer();
      writeFileSync(out, png);
      console.log(`  ${s.symbol}: ${png.length} bytes from ${url}`);
      done = true;
      break;
    } catch (e) { console.log(`  ${s.symbol}: ${url} failed: ${e.message}`); }
  }
  if (!done) console.log(`  ${s.symbol}: NO LOGO`);
}
