#!/usr/bin/env node
/*
 * tools/chain-test.mjs: gates for the chain layer (js/rpc.js, js/chain.js, js/engine.js, js/wallet.js, js/format.js,
 * api/rpc.js). Runs in Node against a dev server and, when the engine is built, an anvil fork.
 *
 *   PORT=6076 node tools/dev.mjs &                      a dev server (the proxy /api/rpc and /data/pools.json)
 *   node tools/chain-test.mjs                           base http://127.0.0.1:6076, fork on :8675 when possible
 *   node tools/chain-test.mjs --base http://127.0.0.1:6066
 *   node tools/chain-test.mjs --rpc http://127.0.0.1:8671   use an anvil fork that is already running
 *   node tools/chain-test.mjs --no-fork                 skip the fork end to end
 *   node tools/chain-test.mjs --no-browser              skip the headless Chrome run (CDP port CHROME_PORT, 9487)
 *   ANVIL_PORT=8675                                     where this script starts anvil
 *   FORWARDER=http://127.0.0.1:8670                     fork through an existing tools/rpc-local.mjs; by default the
 *                                                       script starts a private one on FORWARDER_PORT (8676) and stops it
 *
 * Checks: no module touches the DOM at import time; ?rpc=/?engine= overrides only on localhost; the proxy passes an
 * eth_call state override through and refuses writes; readUniverse returns every stock of the scan priced within 5% of
 * data/pools.json in one eth_call; routes have sane, exactly recomputable edges; the snapshot fallback; format.js
 * never renders NaN/undefined/Infinity; quotes (when js/engine-code.js holds the runtime) agree with mid edges;
 * quoteGrid is one eth_call and bestSize terminates. Fork end to end (when contracts/out has the engine): deploy the
 * engine on the fork, push a pool out of line with a big swap, quote, send arb through js/wallet.js with an
 * EIP-1193 provider that signs via anvil, and check profit to the caller, fee to the treasury, engine empty.
 */
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(name + '='));
  return eq ? eq.slice(name.length + 1) : dflt;
};
const BASE = (arg('--base') || argv.find((a) => /^https?:\/\//.test(a)) || 'http://127.0.0.1:6076').replace(/\/+$/, '');
const FORK_RPC = arg('--rpc');
const NO_FORK = argv.includes('--no-fork');
const NO_BROWSER = argv.includes('--no-browser');
const CHROME_PORT = Number(process.env.CHROME_PORT || 9487);
const ANVIL_PORT = Number(process.env.ANVIL_PORT || 8675);
const FORWARDER_PORT = Number(process.env.FORWARDER_PORT || 8676);
let FORWARDER = process.env.FORWARDER || null;
const t00 = Date.now();
const stamp = () => `${((Date.now() - t00) / 1000).toFixed(0)}s`;

let passed = 0;
let failed = 0;
const pass = (name, detail = '') => { passed++; console.log(`PASS ${name}${detail ? ': ' + detail : ''}`); };
const fail = (name, detail = '') => { failed++; console.log(`FAIL ${name}${detail ? ': ' + detail : ''}`); };
const check = (cond, name, detail = '') => (cond ? pass(name, detail) : fail(name, detail));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DASH = /[\u2013\u2014]/;
const ADDR = /0x[0-9a-fA-F]{40}/;

// ---------------------------------------------------------------------------------------------------------
// 1. no DOM at import time: trap every browser global before the first import of a project module

const TRAPPED = ['window', 'document', 'localStorage', 'sessionStorage', 'location', 'navigator', 'HTMLElement', 'customElements', 'requestAnimationFrame'];
const saved = new Map();
const touched = [];
for (const k of TRAPPED) {
  saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  try {
    Object.defineProperty(globalThis, k, { configurable: true, get() { touched.push(k); return undefined; } });
  } catch { console.log(`note: ${k} cannot be trapped in this Node`); }
}
const mods = {};
for (const m of ['rpc', 'format', 'engine', 'chain', 'wallet']) mods[m] = await import(`../js/${m}.js`);
for (const k of TRAPPED) {
  const d = saved.get(k);
  try { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } catch { /* left trapped */ }
}
check(touched.length === 0, 'no DOM at import time', touched.length ? `touched ${[...new Set(touched)].join(', ')}` : '5 modules imported with every browser global trapped');

const R = mods.rpc;
const F = mods.format;
const E = mods.engine;
const C = mods.chain;
const Wm = mods.wallet;
const { UNIVERSE, ENGINE, PROTOCOL, USDG, WETH, UNI, RH_TOKEN_CODEHASH, CHAIN } = await import('../js/config.js');
// counts come from the scan in js/config.js, so a rescan (tools/scan-pools.mjs) does not break the gates
const N_STOCKS = UNIVERSE.length;
const N_POOLS = UNIVERSE.reduce((n, s) => n + s.pools.length, 0);
const pools = JSON.parse(readFileSync(join(ROOT, 'data', 'pools.json'), 'utf8'));

// count HTTP requests and eth_calls that leave rpc.js
const origFetch = globalThis.fetch;
const traffic = { http: 0, ethCalls: 0 };
globalThis.fetch = async (url, init) => {
  if (init && init.method === 'POST' && typeof init.body === 'string') {
    traffic.http++;
    try {
      const b = JSON.parse(init.body);
      for (const c of Array.isArray(b) ? b : [b]) if (c && c.method === 'eth_call') traffic.ethCalls++;
    } catch { /* not JSON */ }
  }
  return origFetch(url, init);
};
const measure = async (fn) => {
  const h0 = traffic.http;
  const c0 = traffic.ethCalls;
  const t0 = Date.now();
  const value = await fn();
  return { value, http: traffic.http - h0, ethCalls: traffic.ethCalls - c0, ms: Date.now() - t0 };
};

// walk a value and report the first NaN / Infinity / undefined number-ish field
function badNumbers(v, path = '$', seen = new Set(), out = []) {
  if (out.length > 5) return out;
  if (typeof v === 'number' && !Number.isFinite(v)) out.push(`${path}=${v}`);
  else if (v && typeof v === 'object' && !(v instanceof Date) && !seen.has(v)) {
    seen.add(v);
    for (const [k, x] of Object.entries(v)) badNumbers(x, `${path}.${k}`, seen, out);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// 2. overrides only on localhost

{
  const ENG = '0x00000000000000000000000000000000000000Aa';
  const prod = R.overrides(`https://claudeus.app/app?rpc=http://127.0.0.1:8675&engine=${ENG}`);
  const www = R.overrides(`https://www.claudeus.app/app?rpc=http://127.0.0.1:8675&engine=${ENG}`);
  const vercel = R.overrides(`https://claudeus.vercel.app/app?rpc=http://localhost:8675&engine=${ENG}`);
  const local = R.overrides(`http://127.0.0.1:6076/app?rpc=http://127.0.0.1:8675&engine=${ENG}`);
  const localhost = R.overrides(`http://localhost:6076/app?rpc=http://localhost:8675&engine=${ENG}`);
  const remote = R.overrides('http://127.0.0.1:6076/app?rpc=https://evil.example/rpc&engine=0x12');
  check(!prod.rpc && !prod.engine && !www.rpc && !www.engine && !vercel.rpc && !vercel.engine, 'overrides ignored off localhost', 'claudeus.app, www, vercel.app all give null rpc and engine');
  check(local.rpc === 'http://127.0.0.1:8675' && local.engine === R.getAddress(ENG) && localhost.rpc === 'http://localhost:8675', 'overrides honoured on localhost', `${local.rpc}, engine override set`);
  check(!remote.rpc && !remote.engine, 'override values validated', 'a non-loopback ?rpc= and a malformed ?engine= are dropped');
  R.configure({ base: BASE, href: `https://claudeus.app/app?rpc=http://127.0.0.1:8675&engine=${ENG}` });
  const endProd = R.endpoint();
  const engProd = E.engineAddress();
  R.configure({ base: BASE, href: `http://127.0.0.1:6076/app?rpc=http://127.0.0.1:8675&engine=${ENG}` });
  const endLocal = R.endpoint();
  const engLocal = E.engineAddress();
  R.configure({ base: BASE });
  check(endProd === `${BASE}/api/rpc` && engProd === (ENGINE.address || null) && endLocal === 'http://127.0.0.1:8675' && engLocal === R.getAddress(ENG),
    'endpoint() and engineAddress() follow the rule', `prod -> ${endProd.replace(BASE, '')}, engine ${engProd}; local -> ${endLocal}`);
}

// ---------------------------------------------------------------------------------------------------------
// 3. the proxy

async function proxy(body) {
  const r = await origFetch(`${BASE}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let j = null;
  try { j = await r.json(); } catch { /* none */ }
  return { status: r.status, j };
}

{
  const T = '0x000000000000000000000000000000000000a4b1';
  const code = '0x602a60005260206000f3'; // returns 42
  const r = await proxy({ jsonrpc: '2.0', id: 7, method: 'eth_call', params: [{ to: T, data: '0x' }, 'latest', { [T]: { code } }] });
  check(r.status === 200 && r.j && r.j.result === '0x' + '2a'.padStart(64, '0'), 'proxy forwards an eth_call state override', `status ${r.status}, result ...${r.j && r.j.result ? r.j.result.slice(-4) : JSON.stringify(r.j)}`);
  const viaModule = await R.ethCall({ to: T, data: '0x' }, { stateOverride: { [T]: { code } } });
  check(BigInt(viaModule) === 42n, 'rpc.ethCall passes stateOverride', `returned ${BigInt(viaModule)}`);
  const w1 = await proxy({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: ['0x00'] });
  const w2 = await proxy({ jsonrpc: '2.0', id: 1, method: 'eth_sendTransaction', params: [{}] });
  const w3 = await proxy([{ jsonrpc: '2.0', id: 1, method: 'eth_chainId' }, { jsonrpc: '2.0', id: 2, method: 'personal_sign', params: [] }]);
  const w4 = await proxy({ jsonrpc: '2.0', id: 1, method: 'debug_traceCall', params: [] });
  check(w1.status === 403 && w2.status === 403 && w3.status === 403 && w4.status === 403, 'proxy refuses writes and unknown methods', `sendRaw ${w1.status}, sendTx ${w2.status}, batch with personal_sign ${w3.status}, debug_ ${w4.status}`);
  const six = await proxy(Array.from({ length: 6 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'eth_chainId' })));
  const five = await proxy(Array.from({ length: 5 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'eth_chainId' })));
  check(six.status === 400 && five.status === 200 && Array.isArray(five.j) && five.j.every((x) => x.result === CHAIN.hex), 'proxy batch cap is 5', `6 -> ${six.status}, 5 -> ${five.status}`);
  const get = await origFetch(`${BASE}/api/rpc`);
  check(get.status === 405, 'proxy refuses GET', `${get.status}`);
}

// ---------------------------------------------------------------------------------------------------------
// 4. snapshot fallback (before any live read, so there is no recent live read to fall back to)

{
  R.configure({ base: BASE, rpc: 'http://127.0.0.1:9' });
  const m = await measure(() => C.readUniverse());
  const u = m.value;
  R.configure({ base: BASE });
  const bad = badNumbers(u.stocks);
  check(u.source === 'snapshot' && u.snapshotDate === pools.scannedAt && u.stocks.length === N_STOCKS && bad.length === 0 && u.stocks.every((s) => s.priceUsd > 0),
    'snapshot fallback when the chain cannot be read', `source ${u.source}, date ${u.snapshotDate}, ${u.stocks.length} stocks, ${u.stocks.filter((s) => s.routes.length).length} with routes, ${m.ms} ms${bad.length ? ', bad ' + bad.join(' ') : ''}`);
}

// ---------------------------------------------------------------------------------------------------------
// 5. live universe

const um = await measure(() => C.readUniverse());
const U = um.value;
{
  const bySnap = new Map(pools.stocks.map((s) => [s.address.toLowerCase(), s]));
  const off = U.stocks.filter((s) => {
    const p = bySnap.get(s.address.toLowerCase());
    return !p || !(Math.abs(s.priceUsd / p.priceUsd - 1) <= 0.05);
  });
  check(U.source === 'live' && U.stocks.length === N_STOCKS && U.poolCount === N_POOLS && U.block > 0 && U.ethUsd > 100,
    'readUniverse live', `block ${U.block}, ETH $${U.ethUsd.toFixed(2)}, ${N_STOCKS} stocks,${U.poolCount} pools (${U.livePoolCount} live), ${U.openCount} open, ${um.ms} ms`);
  check(um.ethCalls === 1 && um.http === 1, 'readUniverse is one eth_call', `${um.ethCalls} eth_call in ${um.http} HTTP request`);
  check(off.length === 0, 'prices within 5% of data/pools.json', off.length ? off.map((s) => s.symbol).join(', ') : `max drift ${Math.max(...U.stocks.map((s) => Math.abs(s.priceUsd / bySnap.get(s.address.toLowerCase()).priceUsd - 1) * 100)).toFixed(2)}%`);
  const bad = badNumbers(U.stocks);
  check(bad.length === 0, 'no NaN or Infinity in the universe', bad.join(' ') || 'every numeric field finite');
  const lookup = U.stocks.every((s) => UNIVERSE.some((c) => c.address === s.address && c.symbol === s.symbol));
  check(lookup, 'stocks matched by address', 'every stock object carries its config address');
}

// ---------------------------------------------------------------------------------------------------------
// 6. routes

{
  const problems = [];
  let n = 0;
  for (const s of U.stocks) {
    const live = s.pools.filter((p) => p.live);
    const u = live.filter((p) => p.quote === 'USDG').length;
    const w = live.filter((p) => p.quote === 'WETH').length;
    const expect = u * (u - 1) + w * (w - 1) + 2 * u * w;
    if (s.routes.length !== expect) problems.push(`${s.symbol} has ${s.routes.length} routes, expected ${expect}`);
    const ids = new Set();
    for (let i = 0; i < s.routes.length; i++) {
      const r = s.routes[i];
      n++;
      if (ids.has(r.id)) problems.push(`${r.id} duplicated`);
      ids.add(r.id);
      if (new Set(r.pools.map((a) => a.toLowerCase())).size !== r.pools.length) problems.push(`${r.id} repeats a pool`);
      if (r.hops !== r.pools.length || (r.hops !== 2 && r.hops !== 3)) problems.push(`${r.id} hops ${r.hops}`);
      if (!Number.isFinite(r.midEdgeBps) || r.midEdgeBps < -3000 || r.midEdgeBps > 1000) problems.push(`${r.id} edge ${r.midEdgeBps}`);
      if (i && s.routes[i - 1].midEdgeBps < r.midEdgeBps) problems.push(`${s.symbol} routes not sorted`);
      if (ADDR.test(r.id) || ADDR.test(r.label) || DASH.test(r.label)) problems.push(`${r.id} id/label carries an address or a dash`);
      if (r.startAddress !== (r.start === 'USDG' ? USDG.address : WETH.address)) problems.push(`${r.id} start mismatch`);
      // independent recomputation: product over hops of mid in the direction of travel x (1 - fee)
      const byAddr = new Map(s.pools.map((p) => [p.address, p]));
      let amt = 1;
      let tok = r.start;
      for (const a of r.pools) {
        if (a === UNI.wethUsdgPool) {
          amt = tok === 'USDG' ? (amt / U.ethUsd) * (1 - UNI.wethUsdgFee / 1e6) : amt * U.ethUsd * (1 - UNI.wethUsdgFee / 1e6);
          tok = tok === 'USDG' ? 'WETH' : 'USDG';
          continue;
        }
        const p = byAddr.get(a);
        const px = p.priceQuote; // quote tokens per stock
        if (tok === 'STOCK') { amt = amt * px * (1 - p.fee / 1e6); tok = p.quote; } else { amt = (amt / px) * (1 - p.fee / 1e6); tok = 'STOCK'; }
      }
      const edge = (amt - 1) * 1e4;
      if (tok !== r.start || Math.abs(edge - r.midEdgeBps) > 1e-6 * Math.max(1, Math.abs(edge))) problems.push(`${r.id} edge ${r.midEdgeBps} vs recomputed ${edge} (${tok})`);
    }
    if (s.best !== (s.routes[0] || null) || s.open !== !!(s.best && s.best.midEdgeBps > 0)) problems.push(`${s.symbol} best/open inconsistent`);
  }
  check(problems.length === 0, 'routes complete, sorted, exact', problems.slice(0, 5).join('; ') || `${n} routes over ${N_STOCKS} stocks, every mid edge recomputed hop by hop`);
  const b = U.best;
  if (b) pass('best route', `${b.id} ${F.bps(b.midEdgeBps)} (${b.label}), capacity ${F.usd(b.capacityUsd, { compact: true })}`);
}

// ---------------------------------------------------------------------------------------------------------
// 7. format.js

{
  const weird = [NaN, Infinity, -Infinity, undefined, null, '', 'abc', {}, [], 1e300, -0];
  const outs = [];
  for (const v of weird) {
    outs.push(F.usd(v), F.usd(v, { compact: true, sign: true }), F.price(v), F.bps(v), F.pct(v), F.num(v), F.feeTier(v), F.ago(v), F.date(v), F.shortHash(v), F.shortAddr(v), F.block(v), F.units(v, 18), F.units(v, 'x'));
  }
  const leaks = outs.filter((s) => typeof s !== 'string' || s === '' || /NaN|undefined|Infinity|\[object/.test(s) || DASH.test(s));
  check(leaks.length === 0, 'format never renders NaN/undefined/Infinity', leaks.length ? JSON.stringify(leaks.slice(0, 5)) : `${outs.length} weird inputs, all render as text`);
  const cases = [
    [F.usd(1234.5), '$1,234.50'], [F.usd(2863032), '$2,863,032'], [F.usd(2863032, { compact: true }), '$2.86M'],
    [F.usd(0.0034), '$0.0034'], [F.usd(-0.0034, { sign: true }), '-$0.0034'], [F.usd(1.2, { sign: true }), '+$1.20'], [F.usd(0), '$0.00'],
    [F.price(222.448), '$222.45'], [F.price(0.5), '$0.50'], [F.price(0.012), '$0.012'],
    [F.bps(1.234), '+1.2 bps'], [F.bps(12.34), '+12 bps'], [F.bps(-4), '-4 bps'], [F.bps(-4.25), '-4.3 bps'], [F.bps(88.2), '+88 bps'], [F.bps(0.01), '0 bps'], [F.bps(-120.6), '-121 bps'],
    [F.pct(0.1), '10%'], [F.pct(0.0005), '0.05%'], [F.feeTier(500), '0.05%'], [F.feeTier(10000), '1.00%'],
    [F.units(1234567n, 6), '1.2346'], [F.units(1500000n, 6, 2), '1.5'], [F.units(-2500000000000000000n, 18), '-2.5'], [F.units(123n, 18), '0.0000000000000001'],
    [F.units(123456789012345678901234n, 18, 2), '123,456.79'],
    [F.shortHash('0x' + 'ab'.repeat(32)), '0xabab…abab'], [F.shortAddr('0x1234567890123456789012345678901234567890'), '0x12…7890'],
    [F.ago(Date.now() - 5000), '5s ago'], [F.ago(Date.now() - 3 * 3600e3), '3h ago'], [F.date('2026-09-19'), 'Sep 19, 2026'], [F.block(66634619), '#66,634,619'],
  ];
  const wrong = cases.filter(([a, b]) => a !== b);
  check(wrong.length === 0, 'format outputs', wrong.length ? wrong.map(([a, b]) => `${JSON.stringify(a)} != ${JSON.stringify(b)}`).join('; ') : `${cases.length} cases`);
}

// ---------------------------------------------------------------------------------------------------------
// 8. engine: split, errors, quotes

{
  const s1 = E.split(1000n);
  const s2 = E.split(-5n);
  const s3 = E.split(12.5);
  check(s1.fee === 100n && s1.toYou === 900n && s2.fee === 0n && s2.toYou === 0n && Math.abs(s3.toYou - 11.25) < 1e-12 && E.minProfitFor(1000n, 50) === 450n,
    'split and minProfitFor', 'fee 10% of profit, nothing on a loss, minProfit = 50% of the 90% share');
  const samples = [
    { code: 4001, message: 'User rejected the request.' },
    { message: 'execution reverted', data: '0x' + R.selector('Unprofitable(uint256,uint256)').slice(2) + '0'.repeat(128) },
    { message: 'execution reverted', data: '0x' + R.selector('MinProfit(uint256,uint256)').slice(2) + '0'.repeat(128) },
    { message: 'execution reverted', data: R.selector('Expired()') },
    { message: 'execution reverted: TF' },
    { message: 'Post "http://10.31.48.11:8547/rpc": dial tcp 10.31.48.11:8547: connect: connection refused' },
    { message: 'insufficient funds for gas * price + value' },
    { message: 'weird failure at 0x1234567890123456789012345678901234567890' },
  ];
  const texts = samples.map((e) => E.explain(e));
  const leak = texts.filter((t) => DASH.test(t) || /0x[0-9a-fA-F]{6,}|https?:|\d+\.\d+\.\d+\.\d+/.test(t) || !t);
  check(leak.length === 0 && /No gap/.test(texts[1]) && /minimum receive/.test(texts[2]) && /expired/i.test(texts[3]) && /network/.test(texts[5]), 'explain() in plain words',
    leak.length ? JSON.stringify(leak) : texts.slice(1, 4).join(' | '));
}

const canQuote = await E.canQuote();
if (!canQuote) {
  const q = await E.quote(U.best, 1000000n);
  check(!q.ok && q.error === 'engine code not built', 'quote without engine code', q.error);
} else {
  // every route at $1 in one call site (gas-budgeted eth_calls in one JSON-RPC batch)
  const routes = U.stocks.flatMap((s) => s.routes);
  const m = await measure(() => E.quoteMany(routes.map((r) => ({ route: r, amountIn: E.toStartUnits(1, r, U.ethUsd) }))));
  const qs = m.value;
  const ok = qs.filter((q) => q.ok).length;
  check(ok >= routes.length * 0.95, 'quoteMany every route', `${ok}/${routes.length} quoted at $1 in ${m.ethCalls} eth_calls, ${m.http} HTTP request, ${m.ms} ms`);

  // Same-block consistency: thin pools move between blocks, so compare each quote with the mid edge computed from
  // the SAME state: one aggregate3 eth_call holds every pool's slot0 and the engine's quoteMany (state override),
  // and the mids come from chain.js itself (poolPriceUsd + routesFor over the same-block prices).
  const SLOT0 = 'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)';
  const allPools = U.stocks.flatMap((st) => st.pools.map((p) => ({ st, p })));
  const code = (await import('../js/engine-code.js')).ENGINE_RUNTIME;
  const eng = E.engineAddress() || ENGINE.previewAddress;
  const so = E.isLive() ? null : { [ENGINE.previewAddress]: { code } };
  const QM = R.fragment((await import('../js/abi.js')).ENGINE_ABI, 'quoteMany');
  const groups = [];
  for (let i = 0; i < routes.length; i += 90) groups.push(routes.slice(i, i + 90));
  const diffs = [];
  const better = [];
  let sameBlockCalls = 0;
  for (const grp of groups) {
    const calls = [{ target: UNI.wethUsdgPool, fn: SLOT0 }, ...allPools.map(({ p }) => ({ target: p.address, fn: SLOT0 })),
      { target: eng, data: R.encodeCall(QM, [grp.map((r) => r.pools), grp.map((r) => r.startAddress), grp.map((r) => E.toStartUnits(1, r, U.ethUsd))]) }];
    const res = await R.multicall(calls, { stateOverride: so, chunk: 5000 });
    sameBlockCalls++;
    if (!res[0].ok || !res.at(-1).ok) { fail('same-block quotes', 'multicall part failed'); break; }
    const s0 = Number(res[0].value[0]) / 2 ** 96;
    const eth = s0 * s0 * 1e12;
    const priced = new Map();
    allPools.forEach(({ st, p }, i) => {
      const r0 = res[1 + i];
      if (!r0.ok) return;
      const sq = Number(r0.value[0]) / 2 ** 96;
      const px = C.poolPriceUsd(p, sq * sq, eth);
      if (!priced.has(st)) priced.set(st, []);
      priced.get(st).push({ ...p, priceUsd: px });
    });
    const mids = new Map();
    for (const [st, ps] of priced) for (const r of C.routesFor({ ...st, pools: ps }, { ethUsd: eth, wethUsdg: U.wethUsdg })) mids.set(r.id, r.midEdgeBps);
    const [used, out, okq] = R.decodeResult(QM, res.at(-1).data);
    grp.forEach((r, i) => {
      if (!okq[i] || !mids.has(r.id)) return;
      const edge = (Number(out[i]) / Number(used[i]) - 1) * 1e4;
      const mid = mids.get(r.id);
      diffs.push(edge - mid);
      // an exact-input swap never beats the mid of the same state; allow the start token's 1-unit rounding
      if (edge > mid + 0.02) better.push(`${r.id} quote ${edge.toFixed(3)} > mid ${mid.toFixed(3)}`);
    });
  }
  diffs.sort((a, b) => Math.abs(a) - Math.abs(b));
  const median = Math.abs(diffs[Math.floor(diffs.length / 2)] || 0);
  const within1 = diffs.filter((d) => Math.abs(d) <= 1).length;
  check(better.length === 0 && median < 1 && diffs.length >= routes.length * 0.95, 'quotes consistent with same-block mid edges', better.slice(0, 3).join('; ') || `${diffs.length} routes in ${sameBlockCalls} eth_calls (slot0 + quoteMany together): never above the mid, median |quote - mid| ${median.toFixed(3)} bps, ${within1}/${diffs.length} within 1 bps (the rest: price impact of $1 on thin ticks)`);
  const best = U.best;
  const one = await E.quote(best, E.toStartUnits(25, best, U.ethUsd));
  check(one.ok && typeof one.profit === 'bigint', 'quote() one route', `${best.id} at $25: in ${one.amountInUsed}, out ${one.amountOut}, profit ${F.usd(E.fromStartUnits(one.profit < 0n ? -one.profit : one.profit, best) * (one.profit < 0n ? -1 : 1), { sign: true })}${one.error ? ' ' + one.error : ''}`);
  const gm = await measure(() => E.quoteGrid(best, PROTOCOL.sizeGridUsd, U.ethUsd));
  check(gm.ethCalls === 1 && gm.value.length === PROTOCOL.sizeGridUsd.length && gm.value.every((g) => g.ok ? typeof g.profit === 'bigint' && Number.isFinite(g.profitUsd) : g.profit === null && typeof g.error === 'string'),
    'quoteGrid is one eth_call', `${gm.value.length} sizes in ${gm.ethCalls} eth_call: ${gm.value.map((g) => `$${g.sizeUsd}:${g.ok ? F.usd(g.profitUsd, { sign: true }) : 'n/a'}`).join(' ')}`);
  const bm = await measure(() => E.bestSize(best, U.ethUsd));
  const bs = bm.value;
  const gridBest = bs.grid.filter((g) => g.ok).reduce((a, g) => (a === null || g.profit > a ? g.profit : a), null);
  check(bs.ok !== undefined && bm.ethCalls <= 4 && bm.ms < 30000 && (!bs.ok || bs.profit >= gridBest), 'bestSize terminates', `${bm.ethCalls} eth_calls, ${bm.ms} ms, best ${F.usd(bs.sizeUsd)} -> gross ${F.usd(bs.profitUsd, { sign: true })}, to caller ${F.usd(bs.toYouUsd)}, profitable ${bs.profitable}`);
  const neg = U.stocks[0].routes.at(-1);
  const bn = await E.bestSize(neg, U.ethUsd);
  check(bn.ok && bn.profitable === false && typeof bn.sizeUsd === 'number', 'bestSize on a route with no gap', `${neg.id} ${F.bps(neg.midEdgeBps)}: profitable ${bn.profitable}`);
  const big = await E.quote(best, E.toStartUnits(10_000_000, best, U.ethUsd));
  check(!big.ok && /larger than the pools/.test(big.error), 'oversized quote refused before the node', big.error);
  const gas = await E.estimateGas(best, 1000000n, '0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
  check(gas.source !== 'estimate' || gas.gas > 0n, 'estimateGas', `source ${gas.source}, gas ${gas.gas}, gas price ${gas.gasPrice} wei, cost ${F.usd(gas.costUsd)}`);
}

// oracle helpers
{
  const deep = U.stocks[0].pools.filter((p) => p.live).sort((a, b) => b.depthUsd - a.depthUsd)[0];
  const t = await C.twap(deep.address, 1800);
  const tu = await measure(() => C.twapsUsd(U.stocks, 1800));
  const nv = tu.value.get(U.stocks[0].symbol);
  check(t.ok && Number.isFinite(t.price) && tu.value.size >= 45 && tu.ethCalls === 1 && nv && Math.abs(nv.priceUsd / U.stocks[0].priceUsd - 1) < 0.05,
    'twap and twapsUsd', `${U.stocks[0].symbol} ${deep.key}: ${t.seconds}s window${t.spot ? ' (spot)' : ''}; ${tu.value.size} stocks in ${tu.ethCalls} eth_call, ${U.stocks[0].symbol} ${F.price(nv && nv.priceUsd)} vs mid ${F.price(U.stocks[0].priceUsd)}`);
  const logs = await C.arbLogs({ limit: 5 });
  check(Array.isArray(logs) && (E.isLive() || logs.length === 0), 'arbLogs', E.isLive() ? `${logs.length} events` : 'engine not deployed: []');
}

// wallet without a browser: no wallets, clear errors
{
  const list = Wm.listWallets();
  let err = null;
  try { await Wm.connect(); } catch (e) { err = e; }
  let err2 = null;
  try { await Wm.sendArb({ route: U.best, amountIn: 1n, minProfit: 0n }); } catch (e) { err2 = e; }
  check(list.length === 0 && err && err.code === 'no-wallet' && err2 && (err2.code === 'not-live' || err2.code === 'no-account'), 'wallet errors without a wallet', `${err && err.message} | ${err2 && err2.message}`);
}

// ---------------------------------------------------------------------------------------------------------
// 9. fork end to end

const ARTIFACT = join(ROOT, 'contracts', 'out', 'Claudeus.sol', 'Claudeus.json');
let anvil = null;
let forwarder = null;

async function jsonRpc(url, method, params = []) {
  const r = await origFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data });
  return j.result;
}

async function up(url) {
  try { await jsonRpc(url, 'eth_chainId'); return true; } catch { return false; }
}

async function forkE2E() {
  if (NO_FORK) { console.log('SKIP fork end to end: --no-fork'); return; }
  if (!existsSync(ARTIFACT)) { console.log('SKIP fork end to end: contracts/out has no Claudeus build yet'); return; }
  let url = FORK_RPC;
  if (!url) {
    url = `http://127.0.0.1:${ANVIL_PORT}`;
    if (await up(url)) { fail('fork', `something already answers on ${url}; stop it or pass --rpc ${url}`); return; }
    if (!FORWARDER) {
      // a private, lightly paced forwarder: anvil fetches fork state one slot at a time, so a shared queue is slow
      FORWARDER = `http://127.0.0.1:${FORWARDER_PORT}`;
      if (await up(FORWARDER)) { fail('fork', `something already answers on ${FORWARDER}; set FORWARDER= to use it`); return; }
      forwarder = spawn(process.execPath, [join(ROOT, 'tools', 'rpc-local.mjs')], { env: { ...process.env, PORT: String(FORWARDER_PORT), RPC_PACE_MS: '10', RPC_CONCURRENCY: '12', RPC_QUIET: '1' }, stdio: 'ignore' });
      for (let i = 0; i < 60 && !(await up(FORWARDER)); i++) await sleep(500);
    }
    if (!(await up(FORWARDER))) { fail('fork', `no forwarder on ${FORWARDER} (PORT=8670 node tools/rpc-local.mjs)`); return; }
    anvil = spawn('anvil', ['--fork-url', FORWARDER, '--port', String(ANVIL_PORT), '--silent', '--no-rate-limit', '--timeout', '60000'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    anvil.stderr.on('data', (d) => { stderr += d; });
    for (let i = 0; i < 120 && !(await up(url)); i++) await sleep(500);
    if (!(await up(url))) { fail('fork', `anvil did not start: ${stderr.slice(0, 200)}`); return; }
  }
  const call = (m, p) => jsonRpc(url, m, p);
  const accounts = await call('eth_accounts');
  const [deployer, caller, , treasury] = accounts.map((a) => R.getAddress(a));
  const chain = Number(BigInt(await call('eth_chainId')));
  check(chain === CHAIN.id, 'fork chain id', `${chain}`);

  const send = async (tx) => {
    const hash = await call('eth_sendTransaction', [{ from: deployer, ...tx }]);
    // anvil fetches untouched fork state through the paced forwarder, so a first touch can take a while
    for (let i = 0; i < 600; i++) {
      const r = await call('eth_getTransactionReceipt', [hash]);
      if (r) { if (r.status !== '0x1') throw new Error(`tx reverted: ${JSON.stringify(tx).slice(0, 120)}`); return r; }
      await sleep(250);
    }
    throw new Error(`no receipt for ${JSON.stringify(tx).slice(0, 160)}`);
  };
  const bal = async (token, who) => BigInt(await call('eth_call', [{ to: token, data: R.encodeCall('function balanceOf(address) view returns (uint256)', [who]) }, 'latest']));

  // deploy the engine with the mainnet immutables; treasury is a fresh anvil account so the fee is measurable
  const art = JSON.parse(readFileSync(ARTIFACT, 'utf8'));
  const args = R.encodeAbi(['address', 'address', 'address', 'bytes32', 'address', 'address', 'uint16'], [UNI.factory, USDG.address, WETH.address, RH_TOKEN_CODEHASH, deployer, treasury, PROTOCOL.feeBps]).slice(2);
  const dep = await send({ data: art.bytecode.object + args, gas: '0x1c9c380' });
  const engine = R.getAddress(dep.contractAddress);
  pass('fork deploy', `engine deployed on the fork (gas ${BigInt(dep.gasUsed)}, ${stamp()})`);

  // point the chain layer at the fork and the fork's engine, exactly as ?rpc=&engine= does on localhost
  // a cold fork fetches every untouched slot through the forwarder: allow minutes per request, never abandon a
  // call half way (anvil keeps executing an aborted call and starves the next one)
  R.configure({ base: BASE, href: `http://127.0.0.1:6076/app?rpc=${encodeURIComponent(url)}&engine=${engine}`, timeoutMs: 600000 });
  check(E.isLive() && E.engineAddress() === engine && R.endpoint() === url, 'fork overrides active', 'engine live via ?engine=, reads via ?rpc=');

  // push two thin pools out of line (few ticks to cross, so the fork fetches little state): wrap ETH, buy NVDA
  // in its WETH 1.00% pool, swap WETH to USDG, buy NVDA in its USDG 0.30% pool
  const nvda = UNIVERSE.find((s) => s.symbol === 'NVDA');
  const wPushed = nvda.pools.find((p) => p.quote === 'WETH' && p.fee === 10000);
  const u3000 = nvda.pools.find((p) => p.quote === 'USDG' && p.fee === 3000);
  const router = UNI.swapRouter02;
  const EXACT_IN = 'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)';
  const APPROVE = 'function approve(address spender, uint256 amount) returns (bool)';
  await send({ to: WETH.address, data: R.selector('deposit()'), value: R.toHex(5n * 10n ** 18n) });
  await send({ to: WETH.address, data: R.encodeCall(APPROVE, [router, (1n << 255n)]) });
  await send({ to: router, data: R.encodeCall(EXACT_IN, [[WETH.address, nvda.address, 10000, deployer, 6n * 10n ** 17n, 0n, 0n]]), gas: '0x2dc6c0' });
  console.log(`  ${stamp()} pushed NVDA WETH 1.00%`);
  await send({ to: router, data: R.encodeCall(EXACT_IN, [[WETH.address, USDG.address, 100, deployer, 15n * 10n ** 17n, 0n, 0n]]), gas: '0x2dc6c0' });
  await send({ to: USDG.address, data: R.encodeCall(APPROVE, [router, (1n << 255n)]) });
  await send({ to: router, data: R.encodeCall(EXACT_IN, [[USDG.address, nvda.address, 3000, deployer, 3000n * 10n ** 6n, 0n, 0n]]), gas: '0x2dc6c0' });
  console.log(`  ${stamp()} pushed NVDA USDG 0.30%`);

  const u = await C.readUniverse();
  console.log(`  ${stamp()} universe read on the fork`);
  const s = u.stocks.find((x) => x.symbol === 'NVDA');
  check(u.source === 'live' && s.spreadBps > 100, 'fork imbalance', `NVDA spread ${F.bps(s.spreadBps)} on the fork (block ${u.block}), best ${s.best.id} ${F.bps(s.best.midEdgeBps)}`);

  // Wallet: an EIP-1193 provider that signs through anvil's unlocked accounts
  const provider = {
    async request({ method, params = [] }) {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [caller];
      return jsonRpc(url, method, params);
    },
    on() {}, removeListener() {},
  };
  const id = Wm.useProvider(provider, { name: 'Anvil', id: 'anvil' });
  const acct = await Wm.connect(id);
  await Wm.ensureChain();
  check(acct === caller && Wm.chainId() === CHAIN.id, 'wallet connect + ensureChain', `caller account, chain ${Wm.chainId()}`);

  const runCycle = async (label, route) => {
    const bs = await E.bestSize(route, u.ethUsd);
    if (!bs.ok || !bs.profitable) { fail(`${label} quote`, `${route.id}: ${bs.error || 'no profit'} ${F.usd(bs.profitUsd)}`); return; }
    pass(`${label} quote`, `${route.id} mid ${F.bps(route.midEdgeBps)}: best size ${F.usd(bs.sizeUsd)}, gross ${F.usd(bs.profitUsd)}, to caller ${F.usd(bs.toYouUsd)} (${bs.quotes} eth_calls)`);
    const start = route.startAddress;
    const before = { to: await bal(start, caller), treasury: await bal(start, treasury), engStart: await bal(start, engine), engStock: await bal(nvda.address, engine) };
    const ethBefore = BigInt(await call('eth_getBalance', [caller, 'latest']));
    const minProfit = E.minProfitFor(bs.profit, 50);
    const sent = await Wm.sendArb({ route, amountIn: bs.amountIn, minProfit, deadlineSec: 120 });
    const res = await sent.wait({ timeoutMs: 300000, pollMs: 250 });
    const after = { to: await bal(start, caller), treasury: await bal(start, treasury), engStart: await bal(start, engine), engStock: await bal(nvda.address, engine) };
    const a = res.arb;
    const ok = res.status === 'success' && a && a.profit > 0n && a.fee === (a.profit * BigInt(PROTOCOL.feeBps)) / 10000n
      && after.to - before.to === a.toYou && after.treasury - before.treasury === a.fee && after.engStart === 0n && after.engStock === 0n
      && a.toYou >= minProfit && a.caller === caller && a.to === caller;
    const gasCost = ethBefore - BigInt(await call('eth_getBalance', [caller, 'latest']));
    check(ok, `${label} arb end to end`, `${res.status}, tx ${F.shortHash(res.hash)}, profit ${F.units(a ? a.profit : 0n, route.startDecimals, 6)} ${route.start}, fee ${F.units(a ? a.fee : 0n, route.startDecimals, 6)} to treasury, caller got ${F.units(after.to - before.to, route.startDecimals, 6)} (quoted ${F.units(bs.toYou, route.startDecimals, 6)}, min ${F.units(minProfit, route.startDecimals, 6)}), engine holds 0, gas ${res.gasUsed} (${F.units(gasCost, 18, 8)} ETH)`);
    return res;
  };

  // (a) same-quote WETH route: buy NVDA in another WETH pool, sell in the pushed WETH 1.00% pool
  const wethRoute = s.routes.find((r) => r.start === 'WETH' && r.hops === 2 && r.sell.pool === wPushed.address);
  if (wethRoute) await runCycle('fork WETH 2-hop', wethRoute); else fail('fork WETH 2-hop', 'no WETH route into the pushed pool');

  // (b) cross-quote route through the WETH/USDG pool, selling in the pushed USDG 0.30% pool
  const u2 = await C.readUniverse();
  const s2 = u2.stocks.find((x) => x.symbol === 'NVDA');
  const cross = s2.routes.find((r) => r.hops === 3 && r.sell.pool === u3000.address && r.buy.quote === 'WETH');
  if (cross) await runCycle('fork cross 3-hop', cross); else fail('fork cross 3-hop', 'no cross route into the pushed USDG pool');

  // (c) the same cycle again: the gap is gone, so sendArb refuses before the wallet prompt, in plain words
  const u3 = await C.readUniverse();
  const again = u3.stocks.find((x) => x.symbol === 'NVDA').routes.find((r) => wethRoute && r.id === wethRoute.id);
  let refused = null;
  try { await Wm.sendArb({ route: again, amountIn: E.toStartUnits(1000, again, u3.ethUsd), minProfit: 1n }); } catch (e) { refused = e; }
  check(refused && refused.code === 'revert' && !DASH.test(refused.message) && !ADDR.test(refused.message), 'closed gap refused before signing', refused ? refused.message : 'sendArb did not refuse');

  // (d) the tape: Arb events for the caller
  const logs = await C.arbLogs({ account: caller, fromBlock: Number(BigInt(dep.blockNumber)) });
  check(logs.length === 2 && logs.every((l) => l.symbol === 'NVDA' && l.at instanceof Date && l.profit > 0n), 'arbLogs on the fork', `${logs.length} events, ${logs.map((l) => `${l.symbol} ${l.start} ${F.ago(l.at)}`).join(', ')}`);
  Wm.disconnect();
  R.configure({ base: BASE });
}

// ---------------------------------------------------------------------------------------------------------
// 10. in a real page: headless Chrome, the site CSP, the EIP-6963 mock wallet

async function browserRun() {
  if (NO_BROWSER) { console.log('SKIP browser: --no-browser'); return; }
  const { launchChrome, openPage } = await import('./lib/cdp.mjs');
  const chrome = await launchChrome({ port: CHROME_PORT });
  try {
    const page = await openPage({ port: CHROME_PORT, width: 1280, height: 800 });
    const mock = readFileSync(join(ROOT, 'tools', 'mock-wallet.js'), 'utf8');
    const cfg = { chainId: '0x1', unknownChain: true, dry: true, authorized: false, name: 'Test Wallet', rdns: 'com.claudeus.testwallet', persist: false };
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__MOCK_WALLET_CONFIG__ = ${JSON.stringify(cfg)};\n${mock}` });
    await page.goto(`${BASE}/data/pools.json`);
    const r = await page.eval(async () => {
      const [C, E, W, F] = await Promise.all(['/js/chain.js', '/js/engine.js', '/js/wallet.js', '/js/format.js'].map((m) => import(m)));
      const u = await C.readUniverse();
      const grid = await E.quoteGrid(u.best, undefined, u.ethUsd);
      const seen = [];
      W.onChange((st) => seen.push(`${st.account ? 'acct' : 'none'}@${st.chainId}`));
      const wallets = W.listWallets();
      const acct = await W.connect(wallets[0] && wallets[0].id);
      await W.ensureChain();
      const chain = W.chainId();
      const remembered = localStorage.getItem('claudeus.wallet');
      let sendErr = null;
      try { await W.sendArb({ route: u.best, amountIn: 1000000n, minProfit: 0n }); } catch (e) { sendErr = `${e.code}: ${e.message}`; }
      W.disconnect();
      return {
        source: u.source, stocks: u.stocks.length, block: u.block, live: E.isLive(), mode: E.mode(),
        gridOk: grid.filter((g) => g.ok).length, first: F.usd(grid[0].profitUsd, { sign: true }),
        wallets: wallets.map((w) => w.name), acct: !!acct, chain, remembered, after: W.account(), forgotten: localStorage.getItem('claudeus.wallet'),
        sendErr, seen, calls: window.__mockWallet.calls.map((c) => c.method),
      };
    });
    check(r.source === 'live' && r.stocks === N_STOCKS&& r.block > 0 && r.gridOk > 0, 'browser: readUniverse + quoteGrid under the site CSP', `${r.source}, ${r.stocks} stocks, block ${r.block}, ${r.mode}, ${r.gridOk}/10 grid quotes, $25 -> ${r.first}`);
    const flow = r.calls.join(' > ');
    check(r.acct && r.chain === CHAIN.id && r.remembered === 'com.claudeus.testwallet' && r.after === null && r.forgotten === null
      && /wallet_switchEthereumChain > wallet_addEthereumChain/.test(flow),
    'browser: EIP-6963 connect, add + switch chain, disconnect', `${r.wallets.join(', ')}; ${flow}; events ${r.seen.join(' ')}`);
    // before the engine exists sendArb stops at "the engine deploys soon"; with it live the request reaches the
    // wallet, which this mock refuses, and nothing is signed. Either way nothing is sent and the words are plain.
    const sendWant = ENGINE.address ? /^rejected: /
      : /^not-live: /;
    check(sendWant.test(r.sendErr || '') && !DASH.test(r.sendErr || '') && !ADDR.test(r.sendErr || ''),
      `browser: sendArb ${ENGINE.address ? 'refused by the wallet' : 'in preview'}`, r.sendErr);
    const errs = page.errors.filter((e) => !/favicon/.test(e.url || ''));
    check(errs.length === 0, 'browser: no console errors or failed requests', errs.slice(0, 3).map((e) => `${e.kind} ${e.text}`).join('; ') || 'clean');
    // the localhost ?rpc= override inside a page: an unreachable local node falls back to the snapshot
    const p2 = await openPage({ port: CHROME_PORT, width: 390, height: 844 });
    await p2.goto(`${BASE}/data/pools.json?rpc=http://127.0.0.1:9&engine=0x00000000000000000000000000000000000000Aa`);
    const r2 = await p2.eval(async () => {
      const [C, E, R] = await Promise.all(['/js/chain.js', '/js/engine.js', '/js/rpc.js'].map((m) => import(m)));
      const u = await C.readUniverse();
      return { endpoint: R.endpoint(), live: E.isLive(), source: u.source, date: u.snapshotDate, stocks: u.stocks.length };
    });
    // on localhost the overrides are honoured (an unreachable node falls back to the snapshot); on the real site
    // they are ignored on purpose, so the page keeps reading the proxy and the engine from js/config.js.
    const localBase = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(BASE);
    const overridesOk = localBase
      ? r2.endpoint === 'http://127.0.0.1:9' && r2.live && r2.source === 'snapshot' && r2.stocks === N_STOCKS
      : r2.endpoint === `${BASE}/api/rpc` && r2.live === !!ENGINE.address && r2.stocks === N_STOCKS;
    check(overridesOk, `browser: ?rpc= and ?engine= ${localBase ? 'on localhost' : 'ignored off localhost'}`,
      `reads -> ${r2.endpoint}, engine override live ${r2.live}, read ${r2.source} ${r2.date || ''}`);
    await p2.close();
    await page.close();
  } finally {
    await chrome.close();
  }
}

try {
  await browserRun();
} catch (e) {
  fail('browser', String((e && e.stack) || e).slice(0, 400));
}

try {
  await forkE2E();
} catch (e) {
  fail('fork end to end', String((e && e.stack) || e).slice(0, 400));
} finally {
  if (anvil) { anvil.kill('SIGTERM'); await sleep(300); }
  if (forwarder) { forwarder.kill('SIGTERM'); await sleep(100); }
}

console.log(`\nchain-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
