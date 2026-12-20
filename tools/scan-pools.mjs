#!/usr/bin/env node
/*
 * tools/scan-pools.mjs: the arbitrage universe. Every Robinhood stock token that trades in two or more
 * live Uniswap v3 pools on Robinhood Chain (against USDG and/or WETH, any fee tier).
 *
 *   node tools/scan-pools.mjs          scan, write data/pools.json and the GENERATED:POOLS block in js/config.js
 *   node tools/scan-pools.mjs --dry    scan and print, write nothing
 *   MIN_SIDE_USD=200                   a pool is live when both of its real balances hold at least this (default 200)
 *
 * For every token in data/rh-tokens.json (the Robinhood stock token factory's deployments) whose name carries
 * "Robinhood Token": the v3 pools against USDG and WETH at 100/500/3000/10000, each pool's real ERC-20
 * balances (never liquidity(): launch positions are single-sided) and its slot0 mid price in dollars (WETH
 * pools priced through the WETH/USDG 0.01% pool). Pools with an absurd price (uninitialised or one-sided pools
 * read as 1e12 dollars) or with a side under MIN_SIDE_USD are dropped. A stock needs two live pools to be listed.
 *
 * Reads go to the node with the DoH fallback from api/_doh.mjs, paced by api/_chain.mjs.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { multicall, read } from '../api/_chain.mjs';
import { UNI, USDG, WETH, RH_TOKEN_CODEHASH } from '../js/config.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DRY = process.argv.includes('--dry');
const MIN_SIDE_USD = Number(process.env.MIN_SIDE_USD || 200);

const FACTORY_ABI = ['function getPool(address,address,uint24) view returns (address)'];
const ERC20_ABI = ['function balanceOf(address) view returns (uint256)'];
const POOL_ABI = ['function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)', 'function token0() view returns (address)', 'function liquidity() view returns (uint128)'];

const registry = JSON.parse(readFileSync(join(ROOT, 'data', 'rh-tokens.json'), 'utf8'));
const named = registry.tokens.filter((t) => /Robinhood Token/.test(t.name));
const lower = (a) => String(a).toLowerCase();
const LABELS = { ANT: 'Anthropic', SPCX: 'SpaceX', MSTR: 'Strategy', TSM: 'Taiwan Semiconductor', SGOV: 'iShares 0-3 Month Treasury', DJT: 'Trump Media', GLXY: 'Galaxy Digital', QUBT: 'Quantum Computing Inc.', SPY: 'SPDR S&P 500 ETF', GLD: 'SPDR Gold Trust', SLV: 'iShares Silver Trust', USO: 'United States Oil Fund', HIMS: 'Hims & Hers', CRCL: 'Circle', GOOGL: 'Alphabet', META: 'Meta', LLY: 'Eli Lilly', AMC: 'AMC Entertainment', BABA: 'Alibaba', JNJ: 'Johnson & Johnson', NU: 'Nu Holdings', F: 'Ford', BB: 'BlackBerry', INDA: 'iShares MSCI India', SKHY: 'SK hynix', BE: 'Bloom Energy', UPS: 'UPS', NET: 'Cloudflare' };

// 0. only real stock tokens: data/rh-tokens.json comes from the Robinhood stock token factory's Deployed events
// so every entry is a beacon proxy; the name check drops anything else.
const tokens = named;
console.log(`${tokens.length} Robinhood Tokens in the registry snapshot of ${registry.takenAt}`);

// 1. ETH in dollars
const [ws, wt0] = await Promise.all([read(UNI.wethUsdgPool, POOL_ABI, 'slot0'), read(UNI.wethUsdgPool, POOL_ABI, 'token0')]);
const rawWeth = (Number(ws[0]) / 2 ** 96) ** 2;
const ethUsd = lower(wt0) === lower(WETH.address) ? rawWeth * 1e12 : (1 / rawWeth) * 1e12;
if (!(ethUsd > 100 && ethUsd < 100000)) throw new Error(`ETH price read as ${ethUsd}, refusing to continue`);
console.log(`ETH ${ethUsd.toFixed(2)} USDG`);

// 2. every pool that exists
const quotes = [{ key: 'USDG', address: USDG.address, decimals: USDG.decimals }, { key: 'WETH', address: WETH.address, decimals: WETH.decimals }];
const poolCalls = [];
for (const t of tokens) for (const q of quotes) for (const fee of UNI.fees) poolCalls.push({ target: UNI.factory, abi: FACTORY_ABI, fn: 'getPool', args: [t.address, q.address, fee] });
const poolRows = await multicall(poolCalls, { chunk: 40 });
const pools = [];
let k = 0;
for (const t of tokens) for (const q of quotes) for (const fee of UNI.fees) {
  const r = poolRows[k++];
  if (r.ok && !/^0x0{40}$/i.test(r.value)) pools.push({ token: t, quote: q, fee, address: r.value });
}
console.log(`${pools.length} pools exist`);

// 3. balances and prices
const stateRows = await multicall(pools.flatMap((p) => [
  { target: p.token.address, abi: ERC20_ABI, fn: 'balanceOf', args: [p.address] },
  { target: p.quote.address, abi: ERC20_ABI, fn: 'balanceOf', args: [p.address] },
  { target: p.address, abi: POOL_ABI, fn: 'slot0' },
]), { chunk: 40 });
const measured = pools.map((p, i) => {
  const [bs, bq, s0] = stateRows.slice(3 * i, 3 * i + 3);
  if (!bs.ok || !bq.ok || !s0.ok) return null;
  const stock = Number(bs.value) / 1e18;
  const quote = Number(bq.value) / 10 ** p.quote.decimals;
  const stockIsToken0 = lower(p.token.address) < lower(p.quote.address);
  const raw = (Number(s0.value[0]) / 2 ** 96) ** 2;
  const perStock = (stockIsToken0 ? raw : 1 / raw) * 10 ** (18 - p.quote.decimals);
  const priceUsd = p.quote.key === 'USDG' ? perStock : perStock * ethUsd;
  const quoteUsd = p.quote.key === 'USDG' ? quote : quote * ethUsd;
  return { ...p, stockIsToken0, priceUsd, stockUsd: stock * priceUsd, quoteUsd };
}).filter(Boolean);

// 4. live pools per stock; a stock with two or more joins the universe
const bySym = new Map();
for (const p of measured) {
  if (!(p.priceUsd > 0.01 && p.priceUsd < 1e6)) continue;
  if (p.stockUsd < MIN_SIDE_USD || p.quoteUsd < MIN_SIDE_USD) continue;
  if (!bySym.has(p.token.address)) bySym.set(p.token.address, []);
  bySym.get(p.token.address).push(p);
}
const universe = [];
for (const [addr, ps] of bySym) {
  if (ps.length < 2) continue;
  const t = ps[0].token;
  ps.sort((a, b) => Math.min(b.stockUsd, b.quoteUsd) - Math.min(a.stockUsd, a.quoteUsd));
  const depth = ps.reduce((s, p) => s + Math.min(p.stockUsd, p.quoteUsd), 0);
  const ref = ps[0].priceUsd; // the deepest pool's mid
  const hi = Math.max(...ps.map((p) => p.priceUsd)), lo = Math.min(...ps.map((p) => p.priceUsd));
  universe.push({
    symbol: t.symbol,
    label: LABELS[t.symbol] || t.name.replace(/\s*•\s*Robinhood Token\s*$/, '').replace(/,? Inc\.?$|,? Corp(oration)?\.?$/, ''),
    name: t.name,
    address: t.address,
    priceUsd: +ref.toPrecision(6),
    spreadBps: Math.round((hi / lo - 1) * 1e4),
    depthUsd: Math.round(depth),
    logo: existsSync(join(ROOT, 'img', 'stocks', `${t.symbol}.png`)),
    pools: ps.map((p) => ({ quote: p.quote.key, fee: p.fee, address: p.address, stockIsToken0: p.stockIsToken0, priceUsd: +p.priceUsd.toPrecision(6), stockUsd: Math.round(p.stockUsd), quoteUsd: Math.round(p.quoteUsd) })),
  });
}
universe.sort((a, b) => b.depthUsd - a.depthUsd);
const scannedAt = new Date().toISOString().slice(0, 10);
console.log(`${universe.length} stocks trade in two or more live pools (${universe.reduce((s, u) => s + u.pools.length, 0)} pools)`);
for (const u of universe) console.log(`  ${u.symbol.padEnd(6)} ${String(u.pools.length).padStart(2)} pools  spread ${String(u.spreadBps).padStart(4)} bps  depth $${u.depthUsd.toLocaleString('en-US')}  ${u.logo ? '' : '(no logo)'}`);
if (DRY) process.exit(0);

writeFileSync(join(ROOT, 'data', 'pools.json'), JSON.stringify({
  about: 'The Claudeus universe: Robinhood stock tokens with two or more live Uniswap v3 pools on Robinhood Chain. Written by tools/scan-pools.mjs; a snapshot the app refreshes live.',
  scannedAt, ethUsd: +ethUsd.toFixed(2), minSideUsd: MIN_SIDE_USD, codehash: RH_TOKEN_CODEHASH,
  wethUsdg: { fee: UNI.wethUsdgFee, address: UNI.wethUsdgPool },
  stocks: universe,
}, null, 2) + '\n');

const q = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const lines = [
  `export const POOLS_NOTE = Object.freeze({ scannedAt: '${scannedAt}', ethUsd: ${ethUsd.toFixed(2)}, minSideUsd: ${MIN_SIDE_USD} });`,
  'export const UNIVERSE = Object.freeze([',
  ...universe.map((u) => `  Object.freeze({ symbol: ${q(u.symbol)}, label: ${q(u.label)}, name: ${q(u.name)}, address: '${u.address}', decimals: 18, priceUsd: ${u.priceUsd}, logo: ${u.logo},\n    pools: Object.freeze([${u.pools.map((p) => `\n      Object.freeze({ quote: '${p.quote}', fee: ${p.fee}, address: '${p.address}', stockIsToken0: ${p.stockIsToken0} })`).join(',')},\n    ]) }),`),
  ']);',
];
const cfgPath = join(ROOT, 'js', 'config.js');
const cfg = readFileSync(cfgPath, 'utf8');
const next = cfg.replace(/(\/\/ GENERATED:POOLS:BEGIN\n)[\s\S]*?(\/\/ GENERATED:POOLS:END)/, `$1${lines.join('\n')}\n$2`);
if (next === cfg) throw new Error('GENERATED:POOLS block not found in js/config.js');
writeFileSync(cfgPath, next);
console.log('wrote data/pools.json and the GENERATED:POOLS block');
