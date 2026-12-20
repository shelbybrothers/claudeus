#!/usr/bin/env node
/*
 * keeper.mjs: find profitable Claudeus cycles and (only when asked) run the best one.
 *
 *   node tools/keeper.mjs                                  scan once, print opportunities (dry run, sends nothing)
 *   node tools/keeper.mjs --symbols NVDA,SPY               only these stocks
 *   node tools/keeper.mjs --loop 15                        scan every 15 seconds until stopped
 *   node tools/keeper.mjs --json                           machine-readable output
 *   KEEPER_KEY=0x... node tools/keeper.mjs --send          run the best cycle if it clears --min-usd after gas
 *
 * Options
 *   --rpc URL        JSON-RPC to read and send through. Default: $RPC_URL, else the local forwarder on
 *                    127.0.0.1:8670 when it answers (node tools/rpc-local.mjs), else the public node.
 *   --engine 0x..    engine address, only honoured with a loopback --rpc (a local anvil fork). Otherwise the engine
 *                    is ENGINE.address in js/config.js; before deploy, quotes run on the compiled runtime through an
 *                    eth_call state override (preview) and --send refuses.
 *   --min-usd N      least net profit (caller's 90% minus gas) worth sending, default 0.50
 *   --guard P        minProfit = P% of the quoted amount you receive (default 50): the cycle reverts if another bot
 *                    takes most of the gap first, costing only gas
 *   --to 0x..        who receives the profit (default: the KEEPER_KEY address)
 *   --top N          rows to print (default 10)
 *   --own-reads      skip js/chain.js and js/engine.js and use the keeper's own reads
 *
 * The key comes only from the KEEPER_KEY environment variable and is never printed. The keeper needs no tokens: arb
 * is a flash cycle, the account only pays gas. Profit is never guaranteed: a cycle that no longer pays reverts.
 *
 * Reads go through js/chain.js (readUniverse, routes) and js/engine.js (bestSize, quote) when they import cleanly;
 * otherwise the keeper falls back to its own minimal reads (engine quoteMany over a size grid per route).
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ethers } from 'ethers';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => import(pathToFileURL(join(ROOT, rel)).href);
const cfg = await imp('js/config.js');
const { ENGINE_ABI } = await imp('js/abi.js');
const { ENGINE_RUNTIME } = await imp('js/engine-code.js');

// ------------------------------------------------------------------ arguments
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d = null) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
if (flag('help') || flag('h')) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\n?/, '').replace(/^ \* ?/gm, ''));
  process.exit(0);
}
const SEND = flag('send');
const JSON_OUT = flag('json');
const LOOP = Number(opt('loop', 0));
const MIN_USD = Number(opt('min-usd', 0.5));
const GUARD = Math.min(100, Math.max(0, Number(opt('guard', 50))));
const TOP = Number(opt('top', 10));
const SYMBOLS = (opt('symbols', '') || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const log = (...a) => { if (!JSON_OUT) console.log(...a); };
const die = (m) => { console.error(`keeper: ${m}`); process.exit(1); };

async function answers(url) {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), signal: AbortSignal.timeout(4000) });
    return (await r.json()).result === cfg.CHAIN.hex;
  } catch {
    return false;
  }
}
let RPC = opt('rpc') || process.env.RPC_URL || null;
if (!RPC) RPC = (await answers('http://127.0.0.1:8670')) ? 'http://127.0.0.1:8670' : cfg.CHAIN.rpc;
if (!(await answers(RPC))) die(`${RPC} does not answer as chain ${cfg.CHAIN.id}. On this machine start the forwarder first: node tools/rpc-local.mjs`);
const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(RPC);
let ENGINE_OVERRIDE = opt('engine');
if (ENGINE_OVERRIDE) {
  if (!ethers.isAddress(ENGINE_OVERRIDE)) die('--engine is not an address');
  if (!LOOPBACK) die('--engine is only honoured with a loopback --rpc (a local fork); mainnet uses ENGINE.address from js/config.js');
  ENGINE_OVERRIDE = ethers.getAddress(ENGINE_OVERRIDE);
}

const provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: ethers.Network.from(cfg.CHAIN.id), batchMaxCount: 1 });
const iface = new ethers.Interface(ENGINE_ABI);
const ENGINE_ADDR = ENGINE_OVERRIDE || (cfg.ENGINE.address ? ethers.getAddress(cfg.ENGINE.address) : null);
if (ENGINE_ADDR && (await provider.getCode(ENGINE_ADDR)) === '0x') die(`no engine code at the configured engine address on ${RPC}`);

let GAS = {};
try {
  GAS = JSON.parse(readFileSync(join(ROOT, 'contracts/gas.json'), 'utf8')).byHops || {};
} catch { /* no measurements yet */ }

// ------------------------------------------------------------------ reading
let lib = null; // { chain, engine } when the site modules import and work in Node
async function loadLib() {
  if (!existsSync(join(ROOT, 'js/chain.js')) || !existsSync(join(ROOT, 'js/engine.js'))) return null;
  try {
    const rpcMod = await imp('js/rpc.js');
    rpcMod.configure({ rpc: RPC, href: ENGINE_OVERRIDE ? `http://127.0.0.1/?engine=${ENGINE_OVERRIDE}` : null });
    const chain = await imp('js/chain.js');
    const engine = await imp('js/engine.js');
    if (typeof chain.readUniverse !== 'function' || typeof engine.bestSize !== 'function') return null;
    return { chain, engine };
  } catch (e) {
    log(`(js/chain.js or js/engine.js did not load in Node: ${String(e.message || e).slice(0, 120)}; using the keeper's own reads)`);
    return null;
  }
}

async function ethUsdLive() {
  const pool = new ethers.Contract(cfg.UNI.wethUsdgPool, ['function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)'], provider);
  const [s] = await pool.slot0();
  const x = Number(s) / 2 ** 96;
  return x * x * 1e12; // WETH is token0 (18 dp), USDG token1 (6 dp)
}

/** One eth_call of quoteMany on the engine, or on the preview runtime through a state override. */
async function quoteMany(entries) {
  const to = ENGINE_ADDR || cfg.ENGINE.previewAddress;
  const data = iface.encodeFunctionData('quoteMany', [entries.map((e) => e.pools), entries.map((e) => e.start), entries.map((e) => e.amountIn)]);
  const params = [{ to, data }, 'latest'];
  if (!ENGINE_ADDR) params.push({ [cfg.ENGINE.previewAddress]: { code: ENGINE_RUNTIME } });
  const res = await provider.send('eth_call', params);
  const [used, out, ok] = iface.decodeFunctionResult('quoteMany', res);
  return entries.map((e, i) => ({ ok: ok[i], amountIn: e.amountIn, amountInUsed: used[i], amountOut: out[i], profit: ok[i] ? out[i] - used[i] : null }));
}

/** Fallback: routes from js/config.js pools, a small size grid per route, the best row kept. */
async function scanOwn() {
  const ethUsd = await ethUsdLive().catch(() => cfg.POOLS_NOTE.ethUsd);
  const W = { address: cfg.UNI.wethUsdgPool, quote: 'WETH', fee: cfg.UNI.wethUsdgFee };
  const routes = [];
  for (const s of cfg.UNIVERSE) {
    if (SYMBOLS.length && !SYMBOLS.includes(s.symbol)) continue;
    for (const a of s.pools) for (const b of s.pools) {
      if (a === b) continue;
      const lab = (p) => `${p.quote} ${(p.fee / 1e4).toFixed(2)}%`;
      if (a.quote === b.quote) routes.push({ symbol: s.symbol, pools: [a.address, b.address], start: a.quote, label: `Buy ${lab(a)} · Sell ${lab(b)}` });
      else if (a.quote === 'USDG') {
        routes.push({ symbol: s.symbol, pools: [a.address, b.address, W.address], start: 'USDG', label: `Buy ${lab(a)} · Sell ${lab(b)}` });
        routes.push({ symbol: s.symbol, pools: [W.address, b.address, a.address], start: 'USDG', label: `Buy ${lab(b)} · Sell ${lab(a)}` });
      }
    }
  }
  const sizes = [50, 250, 1000, 5000];
  const units = (usd, start) => (start === 'USDG' ? BigInt(Math.round(usd * 1e6)) : ethers.parseEther((usd / ethUsd).toFixed(18)));
  const entries = [];
  for (const r of routes) for (const usd of sizes) {
    entries.push({ route: r, usd, pools: r.pools, start: r.start === 'USDG' ? cfg.USDG.address : cfg.WETH.address, amountIn: units(usd, r.start) });
  }
  const results = [];
  for (let i = 0; i < entries.length; i += 24) {
    const chunk = entries.slice(i, i + 24);
    let qs;
    try { qs = await quoteMany(chunk); } catch { qs = chunk.map(() => ({ ok: false })); }
    chunk.forEach((e, j) => results.push({ ...e, q: qs[j] }));
  }
  const best = new Map();
  for (const r of results) {
    if (!r.q.ok || r.q.profit <= 0n) continue;
    const k = r.route.pools.join();
    if (!best.has(k) || best.get(k).q.profit < r.q.profit) best.set(k, r);
  }
  return {
    ethUsd,
    rows: [...best.values()].map((r) => ({
      symbol: r.route.symbol,
      label: r.route.label,
      pools: r.route.pools,
      startSymbol: r.route.start,
      startAddress: r.start,
      hops: r.route.pools.length,
      sizeUsd: r.usd,
      amountIn: r.q.amountIn,
      profit: r.q.profit,
      profitUsd: r.route.start === 'USDG' ? Number(r.q.profit) / 1e6 : (Number(r.q.profit) / 1e18) * ethUsd,
    })),
    source: 'keeper',
  };
}

async function scanLib() {
  const u = await lib.chain.readUniverse();
  // a snapshot or stale universe has no live edges to act on: let the keeper's own live reads take over
  if (u.source !== 'live' || u.stale) {
    log(`(js/chain.js answered from its ${u.stale ? 'stale cache' : u.source}; using the keeper's own live reads)`);
    return null;
  }
  const rows = [];
  for (const s of u.stocks) {
    if (SYMBOLS.length && !SYMBOLS.includes(s.symbol)) continue;
    for (const route of (s.routes || []).filter((r) => r.midEdgeBps > 0)) {
      const b = await lib.engine.bestSize(route, u.ethUsd);
      if (!b.ok || !b.profitable) continue;
      rows.push({
        symbol: s.symbol,
        label: route.label,
        pools: route.pools,
        startSymbol: route.start,
        startAddress: route.startAddress,
        hops: route.pools.length,
        sizeUsd: b.sizeUsd,
        amountIn: b.amountIn,
        profit: b.profit,
        profitUsd: b.profitUsd,
        route,
      });
    }
  }
  return { ethUsd: u.ethUsd, block: u.block, source: u.source === 'live' ? 'chain.js' : `chain.js (${u.source})`, rows };
}

// ------------------------------------------------------------------ one pass
async function pass() {
  const scan = lib ? await scanLib().catch((e) => { log(`(chain.js scan failed: ${String(e.message || e).slice(0, 100)}; falling back)`); return null; }) : null;
  const res = scan || (await scanOwn());
  const gasPrice = BigInt(await provider.send('eth_gasPrice', []));
  const fee = BigInt(ENGINE_ADDR ? await new ethers.Contract(ENGINE_ADDR, ENGINE_ABI, provider).feeBps() : cfg.PROTOCOL.feeBps);
  for (const r of res.rows) {
    const cut = (r.profit * fee) / 10000n;
    r.toYou = r.profit - cut;
    r.toYouUsd = r.profitUsd * (Number(r.toYou) / Number(r.profit));
    const g = GAS[r.hops] ? BigInt(GAS[r.hops]) : null;
    r.gasUsd = g ? (Number(g * gasPrice) / 1e18) * res.ethUsd : null;
    r.netUsd = r.toYouUsd - (r.gasUsd ?? 0);
  }
  res.rows.sort((a, b) => b.netUsd - a.netUsd);

  const mode = ENGINE_ADDR ? 'live engine' : 'preview (engine not deployed: quotes run on the compiled runtime)';
  if (JSON_OUT && !SEND) {
    console.log(JSON.stringify({ at: new Date().toISOString(), rpc: RPC, mode, ethUsd: res.ethUsd, source: res.source, rows: res.rows.map(({ route, ...r }) => ({ ...r, amountIn: String(r.amountIn), profit: String(r.profit), toYou: String(r.toYou) })) }, null, 2));
  } else {
    log(`\n${new Date().toISOString()}  ${mode}  ETH $${res.ethUsd.toFixed(2)}  reads: ${res.source}  rpc: ${RPC.replace(/\/\/[^/]*@/, '//')}`);
    if (!res.rows.length) log('no profitable cycle right now (every gap is inside its pool fees)');
    else {
      log('  stock   hops  route                                   size $     profit $   you get $   gas $    net $');
      for (const r of res.rows.slice(0, TOP)) {
        log(`  ${r.symbol.padEnd(7)} ${String(r.hops).padStart(4)}  ${r.label.padEnd(38)} ${r.sizeUsd.toFixed(0).padStart(8)} ${r.profitUsd.toFixed(2).padStart(10)} ${r.toYouUsd.toFixed(2).padStart(10)} ${r.gasUsd === null ? '     n/a' : r.gasUsd.toFixed(3).padStart(8)} ${r.netUsd.toFixed(2).padStart(8)}`);
      }
    }
  }
  if (SEND) await sendBest(res);
}

// -------------------------------------------------------------------- send
async function sendBest(res) {
  const key = process.env.KEEPER_KEY;
  if (!key) die('--send needs KEEPER_KEY in the environment (a 0x private key that holds a little ETH for gas)');
  if (!ENGINE_ADDR) die('--send: the engine is not deployed yet (ENGINE.address is null). Nothing was sent.');
  const wallet = new ethers.Wallet(key.trim(), provider);
  const to = opt('to') ? ethers.getAddress(opt('to')) : wallet.address;
  const best = res.rows[0];
  if (!best || best.netUsd < MIN_USD) {
    const msg = best ? `best net $${best.netUsd.toFixed(2)} is under --min-usd ${MIN_USD}` : 'no profitable cycle';
    if (JSON_OUT) console.log(JSON.stringify({ sent: false, reason: msg }));
    else log(`not sending: ${msg}`);
    return;
  }
  const engine = new ethers.Contract(ENGINE_ADDR, ENGINE_ABI, wallet);
  // requote the exact size right before sending
  const [used, out] = await engine.quote.staticCall(best.pools, best.startAddress, best.amountIn);
  const profit = out - used;
  if (profit <= 0n) {
    log('not sending: the gap closed between the scan and the requote');
    return;
  }
  const feeBps = BigInt(await engine.feeBps());
  const toYou = profit - (profit * feeBps) / 10000n;
  const minProfit = (toYou * BigInt(Math.round(GUARD * 100))) / 10000n;
  const head = await provider.getBlock('latest');
  const deadline = BigInt(head.timestamp + 120);
  const args = [best.pools, best.startAddress, best.amountIn, minProfit, to, deadline];
  const gas = await engine.arb.estimateGas(...args);
  log(`sending ${best.symbol} ${best.label}: amountIn ${best.amountIn} (${best.startSymbol} units), quoted to you ${toYou}, minProfit ${minProfit}, from ${wallet.address}`);
  const tx = await engine.arb(...args, { gasLimit: (gas * 12n) / 10n });
  log(`  tx ${tx.hash}`);
  const rcpt = await tx.wait();
  const ev = rcpt.logs.map((l) => { try { return iface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === 'Arb');
  const out2 = {
    sent: true,
    hash: tx.hash,
    status: rcpt.status,
    gasUsed: String(rcpt.gasUsed),
    symbol: best.symbol,
    route: best.label,
    profit: ev ? String(ev.args.profit) : null,
    fee: ev ? String(ev.args.fee) : null,
    toYou: ev ? String(ev.args.profit - ev.args.fee) : null,
    start: best.startSymbol,
    to,
    reads: res.source,
  };
  if (JSON_OUT) console.log(JSON.stringify(out2));
  else log(`  mined in block ${rcpt.blockNumber}, gas ${rcpt.gasUsed}: profit ${out2.profit}, fee ${out2.fee}, to ${to} received ${out2.toYou} (${best.startSymbol} units)`);
}

// --------------------------------------------------------------------- main
lib = flag('own-reads') ? null : await loadLib();
do {
  try {
    await pass();
  } catch (e) {
    const reason = e?.shortMessage || e?.reason || e?.message || String(e);
    if (!LOOP) die(reason.slice(0, 300));
    log(`pass failed: ${reason.slice(0, 200)}`);
  }
  if (LOOP) await new Promise((r) => setTimeout(r, LOOP * 1000));
} while (LOOP);
