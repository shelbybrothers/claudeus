/*
 * js/engine.js: exact quotes from the Claudeus engine, sizing, fee split and plain-words errors.
 * Browser ES module, no DOM access at import time; Node imports it too.
 *
 * Quotes are eth_calls of the engine's own quote()/quoteMany(), which run the whole flash cycle against live
 * pool state and revert with the result. They go to the deployed engine at ENGINE.address. With no
 * address and no ?engine= override on localhost the compiled runtime from js/engine-code.js is placed at
 * ENGINE.previewAddress with an eth_call state override instead, which gives the same numbers. While that file holds
 * ENGINE_RUNTIME = null (contract not built yet) every quote returns { ok: false, error: 'engine code not built' }.
 *
 * SHIPPED API (amounts are bigint in the route's start token units: USDG 6 dp, WETH 18 dp)
 *   engineAddress()              ENGINE.address, or the ?engine= override on localhost, or null. Never render it.
 *   isLive()                     true when an engine address is known (arb can be sent)
 *   mode()                       'live' | 'preview'
 *   async canQuote()             true when live, or when the preview runtime exists
 *   async quote(route, amountIn, { signal })
 *       -> { ok, amountIn, amountInUsed, amountOut, profit (signed bigint: amountOut - amountInUsed), error }
 *          one eth_call of quote(); error is plain words when ok is false.
 *   async quoteMany(entries, { signal })  entries: [{ route, amountIn }] -> [{ ok, amountIn, amountInUsed,
 *          amountOut, profit }] in ONE eth_call of quoteMany() (many routes and sizes at once)
 *   async quoteGrid(route, sizesUsd = PROTOCOL.sizeGridUsd, ethUsd)
 *       -> [{ sizeUsd, amountIn, amountInUsed, amountOut, profit, profitUsd, toYou, toYouUsd, ok }]  (one eth_call)
 *          profit/profitUsd are gross (before the protocol fee); toYou is the caller's 90%. When ok is false
 *          profit, profitUsd, toYou and toYouUsd are null.
 *   async bestSize(route, ethUsd, { signal })   grid, then 3 batched golden-section style rounds around the best
 *       -> { ok, profitable, sizeUsd, amountIn, amountInUsed, amountOut, profit, profitUsd, toYou, toYouUsd,
 *            grid, quotes (eth_calls used), error }
 *   split(profit, feeBps = PROTOCOL.feeBps) -> { fee, toYou }   bigint or number in, same type out; a profit
 *          <= 0 gives { fee: 0, toYou: 0 } (such a cycle reverts, nothing moves)
 *   minProfitFor(profit, guardPct = 50, feeBps)  -> bigint minProfit for arb(): guardPct % of what the caller
 *          would receive at the quote (minProfit is what the caller must RECEIVE, after the 10% fee)
 *   toStartUnits(sizeUsd, route, ethUsd) -> bigint        fromStartUnits(amount, route, ethUsd) -> dollars
 *   async estimateGas(route, amountIn, from, { minProfit, ethUsd })
 *       -> { gas, gasPrice, costWei, costUsd, source: 'estimate' | 'typical' | 'unknown' }
 *   explain(error) -> short plain-words sentence (user rejected, no gap, deadline, paused, network...)
 *   decodeRevert(data) -> { name, args, reason } | null     revertData(error) -> '0x..' | null
 *   decodeArbLog(log) -> { caller, to, start, startAddress, pools, amountIn, amountOut, profit, fee, toYou,
 *          hash, block, logIndex } | null     ARB_TOPIC  the Arb event topic0
 *   GAS_TYPICAL  { [hops]: gas units } measured by the forge fork tests (contracts/gas.json)
 *   quoteJson(route, q, { ethUsd, block } = {}) -> a plain, JSON-safe object for showing a quote as text (the landing
 *          terminal): no addresses, no BigInt. { engine: 'quote', route, path, start, hops, amountIn, amountOut,
 *          profit, fee, toYou (decimal strings in start units), sizeUsd, profitUsd, toYouUsd, midEdgeBps, ok, block }
 */
import { ENGINE, PROTOCOL, USDG, WETH, POOLS_NOTE } from './config.js';
import { ENGINE_ABI } from './abi.js';
import {
  rpc, rpcBatch, ethCall, fragment, encodeCall, decodeResult, decodeAbi, errorsOf, overrides, getAddress, isAddress,
} from './rpc.js';

// Gas per cycle by hop count, measured by the fork tests: contracts/gas.json byHops (arb() gasUsed on an anvil fork
// of Robinhood Chain, 2026-09-19). Used before the engine is live; once live, estimateGas asks the node.
export const GAS_TYPICAL = Object.freeze({ 2: 356890, 3: 548848, 4: 604661 });

const F = {
  quote: () => fragment(ENGINE_ABI, 'quote'),
  quoteMany: () => fragment(ENGINE_ABI, 'quoteMany'),
  arb: () => fragment(ENGINE_ABI, 'arb'),
  Arb: () => fragment(ENGINE_ABI, 'Arb'),
};
export const ARB_TOPIC = F.Arb().topic;

// ---------------------------------------------------------------------------------------------------------
// where the engine is

export function engineAddress() {
  const o = overrides();
  if (o.engine) return o.engine;
  return ENGINE.address && isAddress(ENGINE.address) ? getAddress(ENGINE.address) : null;
}

export function isLive() {
  return engineAddress() !== null;
}

export function mode() {
  return isLive() ? 'live' : 'preview';
}

let runtime; // undefined: not loaded yet; null: not built
let runtimeLoading = null;
async function loadRuntime() {
  if (runtime !== undefined) return runtime;
  if (!runtimeLoading) {
    runtimeLoading = import('./engine-code.js')
      .then((m) => { runtime = typeof m.ENGINE_RUNTIME === 'string' && /^0x[0-9a-fA-F]{2,}$/.test(m.ENGINE_RUNTIME) ? m.ENGINE_RUNTIME : null; return runtime; })
      .catch(() => { runtime = null; return null; });
  }
  return runtimeLoading;
}

export async function canQuote() {
  return isLive() || !!(await loadRuntime());
}

async function target() {
  const live = engineAddress();
  if (live) return { to: live, stateOverride: null, live: true };
  const code = await loadRuntime();
  if (!code) return null;
  return { to: ENGINE.previewAddress, stateOverride: { [ENGINE.previewAddress]: { code } }, live: false };
}

const NOT_BUILT = 'engine code not built';

// eth_call gas: the node caps a call somewhere between 46M and 83M gas (measured on RH mainnet 2026-09-19).
// A quote entry costs about 145k gas per hop, so one eth_call carries up to 36M gas of quotes.
const QUOTE_GAS_PER_HOP = 150_000;
const QUOTE_GAS_BUDGET = 36_000_000;
// No explicit gas on quote calls: the node then allows its full cap. A quote whose size exhausts a pool walks the
// tick bitmap to the price limit and costs 20M to 40M gas, so sizes above a route's capacity are not sent, and a
// group that still runs out of gas is split and retried.
const CAPACITY_SHARE = 0.9;

// ---------------------------------------------------------------------------------------------------------
// units

function ethOf(route, ethUsd) {
  const e = Number(ethUsd ?? (route && route.ethUsd) ?? POOLS_NOTE.ethUsd);
  return Number.isFinite(e) && e > 0 ? e : POOLS_NOTE.ethUsd;
}

function startIsUsdg(route) {
  return String(route.startAddress).toLowerCase() === USDG.address.toLowerCase();
}

export function toStartUnits(sizeUsd, route, ethUsd) {
  const s = Number(sizeUsd);
  if (!Number.isFinite(s) || s <= 0) return 0n;
  if (startIsUsdg(route)) return BigInt(Math.round(s * 10 ** USDG.decimals));
  return BigInt(Math.round((s / ethOf(route, ethUsd)) * 1e18));
}

export function fromStartUnits(amount, route, ethUsd) {
  if (amount === null || amount === undefined) return null;
  const a = Number(BigInt(amount));
  if (startIsUsdg(route)) return a / 10 ** USDG.decimals;
  return (a / 10 ** WETH.decimals) * ethOf(route, ethUsd);
}

// ---------------------------------------------------------------------------------------------------------
// fee split

export function split(profit, feeBps = PROTOCOL.feeBps) {
  if (typeof profit === 'bigint') {
    if (profit <= 0n) return { fee: 0n, toYou: 0n };
    const fee = (profit * BigInt(feeBps)) / 10000n;
    return { fee, toYou: profit - fee };
  }
  const p = Number(profit);
  if (!Number.isFinite(p) || p <= 0) return { fee: 0, toYou: 0 };
  const fee = (p * feeBps) / 10000;
  return { fee, toYou: p - fee };
}

export function minProfitFor(profit, guardPct = 50, feeBps = PROTOCOL.feeBps) {
  const p = typeof profit === 'bigint' ? profit : BigInt(profit || 0);
  const { toYou } = split(p, feeBps);
  const pct = BigInt(Math.max(0, Math.min(100, Math.round(Number(guardPct) || 0))));
  return (toYou * pct) / 100n;
}

// ---------------------------------------------------------------------------------------------------------
// errors in plain words

const ERRORS = errorsOf(ENGINE_ABI);
const ERROR_STRING = '0x08c379a0';
const PANIC = '0x4e487b71';

/** Revert data hex from any error shape (RpcError, EIP-1193 wallet errors, ethers errors). */
export function revertData(e) {
  const seen = new Set();
  const walk = (x, depth) => {
    if (!x || depth > 5 || seen.has(x)) return null;
    if (typeof x === 'string') return /^0x[0-9a-fA-F]{8,}$/.test(x) ? x : null;
    if (typeof x !== 'object') return null;
    seen.add(x);
    for (const k of ['data', 'error', 'originalError', 'cause', 'info', 'body']) {
      const v = x[k];
      if (k === 'body' && typeof v === 'string') { try { const j = JSON.parse(v); const r = walk(j, depth + 1); if (r) return r; } catch { /* no */ } continue; }
      const r = walk(v, depth + 1);
      if (r) return r;
    }
    return null;
  };
  const direct = walk(e, 0);
  if (direct) return direct;
  const m = String((e && e.message) || '').match(/0x[0-9a-fA-F]{8,}/);
  return m ? m[0] : null;
}

export function decodeRevert(data) {
  if (typeof data !== 'string' || data.length < 10) return null;
  const sel = data.slice(0, 10).toLowerCase();
  try {
    if (sel === ERROR_STRING) return { name: 'Error', args: decodeAbi(['string'], '0x' + data.slice(10)), reason: decodeAbi(['string'], '0x' + data.slice(10))[0] };
    if (sel === PANIC) { const [code] = decodeAbi(['uint256'], '0x' + data.slice(10)); return { name: 'Panic', args: [code], reason: `panic 0x${code.toString(16)}` }; }
    const f = ERRORS.get(sel);
    if (f) return { name: f.name, args: decodeAbi(f.inputs, '0x' + data.slice(10)), reason: f.name };
  } catch { /* fall through */ }
  return { name: null, args: [], reason: sel };
}

// Uniswap v3 pool revert strings
const UNI_REASONS = {
  TF: 'A token transfer failed. A stock token on this route may be paused right now.',
  LOK: 'A pool on this route is locked. Try again in a moment.',
  SPL: 'A pool price moved past its limit.',
  AS: 'A pool refused a zero size swap.',
  IIA: 'A pool was not paid in full.',
  STF: 'A token transfer failed.',
};

// the engine's custom errors (contracts/src/Claudeus.sol), in plain words
const ENGINE_REASONS = {
  Unprofitable: 'No gap right now: this cycle would not end with a profit, so it reverts.',
  MinProfit: 'The gap shrank below your minimum receive before the cycle landed. Nothing moved except gas.',
  Expired: 'The cycle waited too long and expired. Quote again and resend.',
  IsPaused: 'The engine is paused. Quotes still work; cycles do not run.',
  NotCanonical: 'A pool on this route is not a canonical Uniswap v3 pool.',
  TokenNotAllowed: 'A token on this route is not USDG, WETH or a Robinhood stock token.',
  BadCodeHash: 'A token on this route is not a Robinhood stock token.',
  BadStart: 'A cycle has to start in USDG or WETH.',
  NotCyclic: 'This route does not come back to its start token.',
  NotOnPath: 'This route is not a valid cycle for the engine.',
  RepeatedPool: 'This route uses the same pool twice.',
  RouteLength: 'A cycle needs 2 to 4 pools.',
  LengthMismatch: 'The quote request was malformed.',
  PartialFill: 'A pool could not fill the whole size. Try a smaller size.',
  AmountTooLarge: 'This size is too large for the engine. Try a smaller size.',
  ZeroAmount: 'Pick a size above zero.',
  ZeroAddress: 'The recipient address is missing.',
  BadRecipient: 'The recipient address is not valid.',
  TransferFailed: 'A token transfer failed. A stock token on this route may be paused right now.',
  Reentrancy: 'The engine is busy with another call. Try again.',
  UnexpectedCallback: 'A pool callback did not check out, so the engine stopped.',
  BadDeltas: 'A pool answered with unexpected amounts, so the engine stopped.',
  NotQuoted: 'The engine could not quote this cycle.',
  NotOwner: 'Only the engine owner can do that.',
  NotPendingOwner: 'Only the pending owner can do that.',
  FeeTooHigh: 'The fee cannot go above 20% of profit.',
  RenounceDisabled: 'Ownership cannot be renounced.',
};

function byName(name) {
  const n = String(name || '');
  if (ENGINE_REASONS[n]) return ENGINE_REASONS[n];
  if (/min.?profit|slippage|too.?little|below.?min|insufficient.?out/i.test(n)) return 'The gap shrank below your minimum receive before the cycle landed. Nothing moved except gas.';
  if (/no.?profit|not.?profit|unprofit|loss|no.?gap/i.test(n)) return 'No gap right now: this cycle would not end with a profit, so it reverts.';
  if (/deadline|expired/i.test(n)) return 'The cycle waited too long and expired. Quote again and resend.';
  if (/paused/i.test(n)) return 'The engine is paused. Quotes still work; cycles do not run.';
  if (/canonical|pool/i.test(n)) return 'A pool on this route is not a canonical Uniswap v3 pool.';
  if (/token|code|stock/i.test(n)) return 'A token on this route is not USDG, WETH or a Robinhood stock token.';
  if (/hop|route|path|start|cycle|length|duplicate/i.test(n)) return 'This route is not a valid cycle for the engine.';
  if (/reentr|lock/i.test(n)) return 'The engine is busy with another call. Try again.';
  if (/callback|unauthori|caller/i.test(n)) return 'A pool callback did not check out, so the engine stopped.';
  return null;
}

// never echo addresses, URLs, IPs or long hex from a node message into the UI
const clean = (s) => String(s)
  .replace(/https?:\/\/\S+/g, '')
  .replace(/0x[0-9a-fA-F]{10,}/g, '')
  .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '')
  .replace(/[\u2013\u2014]/g, ',')
  .replace(/\s+/g, ' ')
  .trim();

export function explain(e) {
  if (!e) return 'Something went wrong.';
  if (typeof e === 'string') return clean(e);
  const code = e.code ?? (e.error && e.error.code) ?? (e.info && e.info.error && e.info.error.code);
  const msg = String(e.shortMessage || e.message || (e.error && e.error.message) || '');
  if (code === 4001 || code === 'ACTION_REJECTED' || /user (rejected|denied|cancel)|rejected by user|denied transaction/i.test(msg)) return 'You rejected the request in your wallet.';
  if (code === 4100) return 'Your wallet has not authorised this site. Connect again.';
  if (code === 4900 || code === 4901) return 'Your wallet is not connected to Robinhood Chain.';
  if (/insufficient funds/i.test(msg)) return 'Your wallet does not hold enough ETH on Robinhood Chain for gas.';
  if (e.name === 'AbortError') return 'Cancelled.';
  if (msg === NOT_BUILT) return 'The engine preview is not built yet.';
  const data = revertData(e);
  if (data) {
    const d = decodeRevert(data);
    if (d && d.name === 'Error') return UNI_REASONS[d.reason] || byName(d.reason) || clean(`The cycle reverted: ${d.reason}.`);
    if (d && d.name === 'Panic') return 'The cycle reverted on an arithmetic check.';
    if (d && d.name) return byName(d.name) || `The engine refused the cycle (${d.name}).`;
    return 'The cycle reverted.';
  }
  const m = msg.match(/execution reverted:?\s*(.*)$/i);
  if (m) {
    const r = m[1].trim();
    if (!r) return 'The cycle reverted.';
    return UNI_REASONS[r] || byName(r) || clean(`The cycle reverted: ${r.slice(0, 80)}.`);
  }
  if (e.transient || /unreachable|timeout|timed out|network|fetch|HTTP [45]\d\d|429|rate|connection|dial tcp|refused|reset|EOF|upstream/i.test(msg)) return 'The network did not answer. Try again in a moment.';
  if (/out of gas|gas required exceeds/i.test(msg)) return 'This size is larger than the pools on this route can fill.';
  return 'The request failed. Try again in a moment.';
}

// ---------------------------------------------------------------------------------------------------------
// quotes

function blank(amountIn, error) {
  return { ok: false, amountIn, amountInUsed: 0n, amountOut: 0n, profit: null, error };
}

export async function quote(route, amountIn, { signal } = {}) {
  const amt = BigInt(amountIn || 0);
  if (!route || !Array.isArray(route.pools)) return blank(amt, 'no route');
  if (amt <= 0n) return blank(amt, 'size must be above zero');
  const t = await target();
  if (!t) return blank(amt, NOT_BUILT);
  try {
    if (tooBig(route, amt)) return blank(amt, TOO_BIG);
    const raw = await ethCall({ to: t.to, data: encodeCall(F.quote(), [route.pools, route.startAddress, amt]) }, { stateOverride: t.stateOverride, signal });
    const [used, out] = decodeResult(F.quote(), raw);
    return { ok: true, amountIn: amt, amountInUsed: used, amountOut: out, profit: out - used, error: null, live: t.live };
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    return blank(amt, explain(e));
  }
}

const TOO_BIG = 'this size is larger than the pools on this route can fill';
const NO_FILL = 'this size does not complete the cycle';

// true when a size is beyond what the route's thinnest output side can pay (see Route.capacityUsd in chain.js)
function tooBig(route, amountIn) {
  const cap = Number(route && route.capacityUsd);
  if (!Number.isFinite(cap) || cap <= 0) return false;
  const usd = fromStartUnits(amountIn, route);
  return usd !== null && usd > cap * CAPACITY_SHARE;
}

const outOfGas = (e) => /out of gas|gas required exceeds|gas limit/i.test(String((e && e.message) || ''));

function packCalls(t, groups) {
  return groups.map((grp) => {
    const data = encodeCall(F.quoteMany(), [grp.map((x) => x.route.pools), grp.map((x) => x.route.startAddress), grp.map((x) => x.amountIn)]);
    const params = [{ to: t.to, data }, 'latest'];
    if (t.stateOverride) params.push(t.stateOverride);
    return { method: 'eth_call', params };
  });
}

// Quotes a list of groups (one eth_call each, all in one JSON-RPC batch). A group that runs out of gas is split
// in halves and retried, so one runaway entry cannot sink the others; a single entry out of gas is TOO_BIG.
async function runGroups(t, groups, signal, depth = 0) {
  const answers = await rpcBatch(packCalls(t, groups), { signal });
  const out = [];
  const retry = [];
  groups.forEach((grp, gi) => {
    const a = answers[gi];
    if (a && a.ok) {
      let decoded = null;
      try { decoded = decodeResult(F.quoteMany(), a.result); } catch { decoded = null; }
      grp.forEach((x, i) => {
        if (!decoded) { out.push([x, blank(x.amountIn, 'the quote did not decode')]); return; }
        const [used, amtOut, ok] = decoded;
        out.push([x, ok[i]
          ? { ok: true, amountIn: x.amountIn, amountInUsed: used[i], amountOut: amtOut[i], profit: amtOut[i] - used[i], error: null, live: t.live }
          : blank(x.amountIn, NO_FILL)]);
      });
      return;
    }
    if (a && outOfGas(a.error) && grp.length > 1 && depth < 6) {
      const mid = Math.ceil(grp.length / 2);
      retry.push(grp.slice(0, mid), grp.slice(mid));
      return;
    }
    const why = a && outOfGas(a.error) ? TOO_BIG : explain(a && a.error);
    for (const x of grp) out.push([x, blank(x.amountIn, why)]);
  });
  if (retry.length) out.push(...(await runGroups(t, retry, signal, depth + 1)));
  return out;
}

export async function quoteMany(entries, { signal } = {}) {
  const list = entries.map((x) => ({ route: x.route, amountIn: BigInt(x.amountIn || 0) }));
  if (!list.length) return [];
  const t = await target();
  if (!t) return list.map((x) => blank(x.amountIn, NOT_BUILT));
  const result = new Map();
  const use = [];
  for (const x of list) {
    if (!x.route || !Array.isArray(x.route.pools)) result.set(x, blank(x.amountIn, 'no route'));
    else if (x.amountIn <= 0n) result.set(x, blank(x.amountIn, 'size must be above zero'));
    else if (tooBig(x.route, x.amountIn)) result.set(x, blank(x.amountIn, TOO_BIG));
    else use.push(x);
  }
  // The node caps eth_call gas (a quote costs about 150k gas per hop): a call site's quotes go out as one
  // eth_call when they fit the budget (every grid and refine step does), else as several eth_calls in ONE
  // JSON-RPC batch request.
  const groups = [];
  let g = [];
  let gas = 0;
  for (const x of use) {
    const cost = QUOTE_GAS_PER_HOP * x.route.pools.length;
    if (g.length && gas + cost > QUOTE_GAS_BUDGET) { groups.push(g); g = []; gas = 0; }
    g.push(x);
    gas += cost;
  }
  if (g.length) groups.push(g);
  if (groups.length) {
    try {
      for (const [x, r] of await runGroups(t, groups, signal)) result.set(x, r);
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      const why = explain(e);
      for (const x of use) if (!result.has(x)) result.set(x, blank(x.amountIn, why));
    }
  }
  return list.map((x) => result.get(x) || blank(x.amountIn, 'no quote'));
}

function row(route, sizeUsd, q, ethUsd) {
  if (!q.ok) return { sizeUsd, amountIn: q.amountIn, amountInUsed: q.amountInUsed, amountOut: q.amountOut, profit: null, profitUsd: null, toYou: null, toYouUsd: null, ok: false, error: q.error };
  const { toYou } = split(q.profit);
  const usedUsd = fromStartUnits(q.amountInUsed, route, ethUsd);
  return {
    sizeUsd: q.amountInUsed < q.amountIn ? usedUsd : sizeUsd,
    amountIn: q.amountIn,
    amountInUsed: q.amountInUsed,
    amountOut: q.amountOut,
    profit: q.profit,
    profitUsd: fromStartUnits(q.profit < 0n ? -q.profit : q.profit, route, ethUsd) * (q.profit < 0n ? -1 : 1),
    toYou,
    toYouUsd: fromStartUnits(toYou, route, ethUsd),
    ok: true,
    error: null,
  };
}

export async function quoteGrid(route, sizesUsd = PROTOCOL.sizeGridUsd, ethUsd, { signal } = {}) {
  const eth = ethOf(route, ethUsd);
  const sizes = Array.from(sizesUsd).map(Number).filter((s) => Number.isFinite(s) && s > 0);
  const qs = await quoteMany(sizes.map((s) => ({ route, amountIn: toStartUnits(s, route, eth) })), { signal });
  return sizes.map((s, i) => row(route, s, qs[i], eth));
}

const better = (a, b) => (!b || (a.ok && (!b.ok || a.profit > b.profit)));

export async function bestSize(route, ethUsd, { signal, rounds = 3, points = 5 } = {}) {
  const eth = ethOf(route, ethUsd);
  const grid = await quoteGrid(route, PROTOCOL.sizeGridUsd, eth, { signal });
  let calls = 1;
  const okRows = grid.filter((g) => g.ok);
  const base = { grid, quotes: calls };
  if (!okRows.length) {
    return { ...base, ok: false, profitable: false, sizeUsd: null, amountIn: null, amountInUsed: null, amountOut: null, profit: null, profitUsd: null, toYou: null, toYouUsd: null, error: (grid[0] && grid[0].error) || 'no quote' };
  }
  // evaluated points sorted by size
  const pts = grid.filter((g) => g.ok).map((g) => ({ size: Number(g.sizeUsd), r: g })).sort((a, b) => a.size - b.size);
  let best = okRows.reduce((acc, g) => (better(g, acc) ? g : acc), null);
  if (best.profit > 0n) {
    const minSize = PROTOCOL.sizeGridUsd[0] / 5;
    const maxSize = PROTOCOL.sizeGridUsd[PROTOCOL.sizeGridUsd.length - 1] * 2;
    for (let r = 0; r < rounds; r++) {
      const k = pts.findIndex((p) => p.r === best);
      const lo = k > 0 ? pts[k - 1].size : Math.max(minSize, pts[k].size / 3);
      const hi = k < pts.length - 1 ? pts[k + 1].size : Math.min(maxSize, pts[k].size * 2.5);
      if (!(hi > lo * 1.02)) break;
      // log-spaced interior points: each round shrinks the bracket to about 2 / (points + 1) of its log width
      const probe = [];
      for (let i = 1; i <= points; i++) {
        const s = Math.exp(Math.log(lo) + ((Math.log(hi) - Math.log(lo)) * i) / (points + 1));
        if (!pts.some((p) => Math.abs(p.size / s - 1) < 0.005)) probe.push(Number(s.toPrecision(6)));
      }
      if (!probe.length) break;
      const rows = await quoteGrid(route, probe, eth, { signal });
      calls++;
      for (const row2 of rows) {
        if (!row2.ok) continue;
        pts.push({ size: Number(row2.sizeUsd), r: row2 });
        if (better(row2, best)) best = row2;
      }
      pts.sort((a, b) => a.size - b.size);
    }
  }
  return { ...best, ok: true, profitable: best.profit > 0n, grid, quotes: calls, error: null };
}

// ---------------------------------------------------------------------------------------------------------
// gas

export async function estimateGas(route, amountIn, from, { minProfit = 0n, ethUsd, deadlineSec = 120 } = {}) {
  const eth = ethOf(route, ethUsd);
  let gasPrice = null;
  try { gasPrice = BigInt(await rpc('eth_gasPrice', [])); } catch { gasPrice = null; }
  const finish = (gas, source) => {
    const costWei = gas !== null && gasPrice !== null ? gas * gasPrice : null;
    return { gas, gasPrice, costWei, costUsd: costWei !== null ? (Number(costWei) / 1e18) * eth : null, source };
  };
  const engine = engineAddress();
  if (engine && from && isAddress(from)) {
    try {
      const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineSec);
      const data = encodeCall(F.arb(), [route.pools, route.startAddress, BigInt(amountIn), BigInt(minProfit), from, deadline]);
      const g = BigInt(await rpc('eth_estimateGas', [{ from, to: engine, data }]));
      return finish(g, 'estimate');
    } catch { /* a cycle without a gap cannot be estimated: fall back to the measured typical */ }
  }
  const typical = GAS_TYPICAL[route && route.pools ? route.pools.length : 2];
  return typical ? finish(BigInt(typical), 'typical') : finish(null, 'unknown');
}

// ---------------------------------------------------------------------------------------------------------
// the Arb event

const topicAddr = (t) => getAddress('0x' + String(t).slice(-40));

export function decodeArbLog(log) {
  try {
    if (!log || !Array.isArray(log.topics) || String(log.topics[0]).toLowerCase() !== ARB_TOPIC) return null;
    const f = F.Arb();
    const idxTypes = [];
    const dataTypes = [];
    const order = [];
    f.inputs.forEach((t, i) => { if (f.indexed[i]) { idxTypes.push(t); order.push(['t', idxTypes.length]); } else { dataTypes.push(t); order.push(['d', dataTypes.length - 1]); } });
    const data = decodeAbi(dataTypes, log.data);
    const vals = order.map(([k, j]) => (k === 't' ? topicAddr(log.topics[j]) : data[j]));
    const named = {};
    f.names.forEach((n, i) => { named[n || `arg${i}`] = vals[i]; });
    const startAddress = named.start;
    const start = startAddress && startAddress.toLowerCase() === USDG.address.toLowerCase() ? 'USDG'
      : startAddress && startAddress.toLowerCase() === WETH.address.toLowerCase() ? 'WETH' : null;
    return {
      caller: named.caller,
      to: named.to,
      start,
      startAddress,
      startDecimals: start === 'USDG' ? USDG.decimals : 18,
      pools: named.pools,
      amountIn: named.amountIn,
      amountOut: named.amountOut,
      profit: named.profit,
      fee: named.fee,
      toYou: named.profit - named.fee,
      hash: log.transactionHash || null,
      block: log.blockNumber !== undefined && log.blockNumber !== null ? Number(BigInt(log.blockNumber)) : null,
      logIndex: log.logIndex !== undefined && log.logIndex !== null ? Number(BigInt(log.logIndex)) : null,
      address: log.address || null,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------
// display

function dec(v, decimals) {
  if (v === null || v === undefined) return null;
  let x = BigInt(v);
  const neg = x < 0n;
  if (neg) x = -x;
  const s = x.toString().padStart(decimals + 1, '0');
  const int = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return (neg ? '-' : '') + int + (frac ? '.' + frac : '');
}

const round = (n, d) => (typeof n === 'number' && Number.isFinite(n) ? Number(n.toFixed(d)) : null);

/** A quote as a plain object for text display: pool keys instead of addresses, decimal strings instead of BigInt. */
export function quoteJson(route, q, { ethUsd, block = null } = {}) {
  const d = route.startDecimals;
  const ok = !!(q && q.ok);
  const profit = ok ? q.profit : null;
  const { fee, toYou } = ok ? split(profit) : { fee: null, toYou: null };
  const usd = (v) => (v === null ? null : round(fromStartUnits(v < 0n ? -v : v, route, ethUsd) * (v < 0n ? -1 : 1), 6));
  return {
    engine: 'quote',
    route: route.id,
    path: route.keys ? route.keys.join(' > ') : null,
    label: route.label,
    start: route.start,
    hops: route.hops,
    ok,
    amountIn: q ? dec(q.amountInUsed && q.amountInUsed > 0n ? q.amountInUsed : q.amountIn, d) : null,
    amountOut: ok ? dec(q.amountOut, d) : null,
    profit: ok ? dec(profit, d) : null,
    fee: ok ? dec(fee, d) : null,
    toYou: ok ? dec(toYou, d) : null,
    sizeUsd: q ? round(fromStartUnits(q.amountInUsed && q.amountInUsed > 0n ? q.amountInUsed : q.amountIn, route, ethUsd), 2) : null,
    profitUsd: ok ? usd(profit) : null,
    toYouUsd: ok ? usd(toYou) : null,
    midEdgeBps: round(route.midEdgeBps, 2),
    feeBps: PROTOCOL.feeBps,
    block,
    error: ok ? null : (q && q.error) || null,
  };
}
