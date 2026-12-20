/*
 * js/chain.js: the live arbitrage universe. Every pool of every stock in UNIVERSE (js/config.js) read in ONE
 * Multicall3 aggregate3 eth_call, priced in dollars, with every directional route and its exact mid edge.
 * Browser ES module, no DOM access at import time; Node imports it too.
 *
 * SHIPPED API
 *   async readUniverse({ signal, maxAgeMs = 0 } = {}) -> Universe
 *       Concurrent callers share one read; maxAgeMs > 0 returns the last result when it is younger than that.
 *       Never throws for a chain failure: a failed live read returns the last live read (stale: true) when it
 *       is under 2 minutes old, else the data/pools.json snapshot (source 'snapshot', snapshotDate set).
 *   lastUniverse() -> the last Universe returned (or null)
 *   routesFor(stock) -> [Route]   every directional route over the stock's LIVE pools, sorted by midEdgeBps desc
 *   async twap(poolAddress, seconds = 1800, { signal }) -> { ok, tick, price, seconds, spot, error }
 *       price is token1 per token0 in RAW units (1.0001^tick); the caller converts. When the pool's oracle
 *       cannot reach back that far, shorter windows are tried, then the spot price (spot: true, seconds: 0).
 *   async twapsUsd(stocks, seconds = 1800, { signal, ethUsd }) -> Map(symbol -> { priceUsd, seconds, spot, pool })
 *       the TWAP of each stock's deepest live pool in dollars, all stocks in ONE eth_call (the /oracle page)
 *   poolPriceUsd(pool, rawPrice, ethUsd) -> dollars per stock from a raw token1/token0 price
 *   async arbLogs({ fromBlock, caller, to, account, limit = 50, withTime = true, signal } = {}) -> [ArbLog]
 *       Arb events of the engine, newest first. account = caller OR to. [] while the engine is not deployed.
 *       ArbLog: decodeArbLog() fields (js/engine.js) + { at: Date | null, symbol } (caller/to are addresses:
 *       only render them inside [data-user-address]).
 *
 *   Universe: { block, at: Date, fetchedAt, ethUsd, wethUsdg: { ethUsd, wethUsd, usdgUsd } | null,
 *               source: 'live' | 'snapshot', stale, snapshotDate, error,
 *               stocks: [Stock], poolCount, livePoolCount, openCount, best: Route | null }
 *   Stock:    { symbol, label, name, address, decimals, logo ('/img/stocks/NVDA.png' | null),
 *               priceUsd (depth-weighted mid of live pools), spreadBps (max/min - 1 over live pools),
 *               depthUsd (sum over live pools of min(stock side, quote side) in dollars), livePools,
 *               minPriceUsd, maxPriceUsd, pools: [Pool], routes: [Route], best: Route | null, open }
 *   Pool:     { address, key ('U500' | 'W3000': unique per stock, safe for DOM ids), quote: 'USDG' | 'WETH',
 *               fee, stockIsToken0, sqrtPriceX96 (bigint | null), tick, liquidity (bigint | null),
 *               priceQuote (quote tokens per stock), priceUsd, stockBal, quoteBal (token units, numbers),
 *               stockUsd, quoteUsd, depthUsd, live (both sides >= POOLS_NOTE.minSideUsd and a sane price),
 *               reason (null | 'thin' | 'price' | 'unread'), devBps (vs the stock mid) }
 *   Route:    { id ('NVDA.U500.W3000.E100': no addresses), symbol, stockAddress, pools: [address], keys,
 *               start: 'USDG' | 'WETH', startAddress, startDecimals, hops, cross,
 *               buy: { pool, key, quote, fee, priceUsd }, sell: { ... }, grossBps (sell/buy - 1),
 *               feeBps (sum of pool fees on the path), rate (product over hops of mid x (1 - fee)),
 *               midEdgeBps ((rate - 1) in bps, about grossBps - feeBps), label ('Buy USDG 0.05% · Sell WETH 0.30%'),
 *               capacityUsd (smallest output-side balance on the path in dollars, or null), ethUsd }
 *   best on a stock is its top route even when negative (the scan shows it); open = best.midEdgeBps > 0.
 */
import { UNIVERSE, POOLS_NOTE, UNI, USDG, WETH, ENGINE, CHAIN, MULTICALL3 } from './config.js';
import { rpc, rpcBatch, multicall, siteUrl, getAddress, toHex } from './rpc.js';
import { engineAddress, decodeArbLog, ARB_TOPIC } from './engine.js';

const SLOT0 = 'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)';
const LIQUIDITY = 'function liquidity() view returns (uint128)';
const BALANCE = 'function balanceOf(address) view returns (uint256)';
const TIMESTAMP = 'function getCurrentBlockTimestamp() view returns (uint256)';
const ARB_BLOCK = 'function arbBlockNumber() view returns (uint256)';
const OBSERVE = 'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)';
const ARBSYS = '0x0000000000000000000000000000000000000064'; // Nitro precompile: block.number is the L1 block there

const QUOTES = {
  USDG: { address: USDG.address, decimals: USDG.decimals },
  WETH: { address: WETH.address, decimals: WETH.decimals },
};
const W = Object.freeze({ address: UNI.wethUsdgPool, fee: UNI.wethUsdgFee, key: 'E' + UNI.wethUsdgFee });
const WETH_IS_TOKEN0 = WETH.address.toLowerCase() < USDG.address.toLowerCase();
const MIN_SIDE = Number(POOLS_NOTE.minSideUsd) || 200;
const STALE_OK_MS = 2 * 60 * 1000;
const lower = (a) => String(a).toLowerCase();

const FEE_LABEL = (fee) => `${(fee / 10000).toFixed(2)}%`;
const poolKey = (p) => `${p.quote === 'USDG' ? 'U' : 'W'}${p.fee}`;

// raw token1/token0 price -> quote tokens per stock
function quotePerStock(raw, stockIsToken0, quoteDecimals) {
  if (!(raw > 0) || !Number.isFinite(raw)) return null;
  const v = (stockIsToken0 ? raw : 1 / raw) * 10 ** (18 - quoteDecimals);
  return Number.isFinite(v) && v > 0 ? v : null;
}

const sqrtToRaw = (sqrt) => {
  const s = Number(sqrt) / 2 ** 96;
  return s * s;
};

function ethFromRaw(raw) {
  if (!(raw > 0)) return null;
  const v = (WETH_IS_TOKEN0 ? raw : 1 / raw) * 10 ** (WETH.decimals - USDG.decimals);
  return Number.isFinite(v) ? v : null;
}

/** Dollars per stock for a pool from a raw token1/token0 price (e.g. a TWAP). */
export function poolPriceUsd(pool, rawPrice, ethUsd) {
  const q = quotePerStock(rawPrice, pool.stockIsToken0, QUOTES[pool.quote].decimals);
  if (q === null) return null;
  return pool.quote === 'USDG' ? q : q * ethUsd;
}

// ---------------------------------------------------------------------------------------------------------
// routes

function hopInfo(p) {
  return { pool: p.address, key: p.key, quote: p.quote, fee: p.fee, priceUsd: p.priceUsd };
}

// The most a route can move, in dollars: the smallest output side along the path (a pool can pay out at most the
// token balance on its output side). Sizes near it exhaust a pool, which costs tens of millions of gas to quote.
function capacityOf(list, buy, sell, wethUsdg) {
  const caps = [];
  list.forEach((p, i) => {
    if (p === buy) caps.push(p.stockUsd);
    else if (p === sell) caps.push(p.quoteUsd);
    else if (p.isW && wethUsdg) caps.push(i === 0 ? wethUsdg.wethUsd : wethUsdg.usdgUsd); // USDG->WETH first, WETH->USDG last
  });
  const finite = caps.filter((c) => typeof c === 'number' && Number.isFinite(c) && c > 0);
  return finite.length ? Math.min(...finite) : null;
}

function makeRoute(stock, buy, sell, list, start, ethUsd, wethUsdg) {
  const fees = list.map((p) => p.fee);
  const keep = fees.reduce((acc, f) => acc * (1 - f / 1e6), 1);
  const ratio = sell.priceUsd / buy.priceUsd;
  const rate = ratio * keep;
  const keys = list.map((p) => p.key);
  return {
    id: `${stock.symbol}.${keys.join('.')}`,
    symbol: stock.symbol,
    stockAddress: stock.address,
    pools: list.map((p) => p.address),
    keys,
    start,
    startAddress: QUOTES[start].address,
    startDecimals: QUOTES[start].decimals,
    hops: list.length,
    cross: list.length > 2,
    buy: hopInfo(buy),
    sell: hopInfo(sell),
    grossBps: (ratio - 1) * 1e4,
    feeBps: fees.reduce((s, f) => s + f / 100, 0),
    rate,
    midEdgeBps: (rate - 1) * 1e4,
    label: `Buy ${buy.quote} ${FEE_LABEL(buy.fee)} · Sell ${sell.quote} ${FEE_LABEL(sell.fee)}`,
    capacityUsd: capacityOf(list, buy, sell, wethUsdg),
    ethUsd,
  };
}

/**
 * Every directional route over the stock's live pools:
 *   two USDG pools a, b:  [a, b] start USDG (buy in a, sell in b), and [b, a]
 *   two WETH pools a, b:  [a, b] start WETH, and [b, a]
 *   USDG pool a + WETH pool b:  [a, b, W] start USDG (buy in a, sell in b, WETH back to USDG in W)
 *                               [W, b, a] start USDG (USDG to WETH in W, buy in b, sell in a)
 * where W is the WETH/USDG 0.01% pool. Mid edge = product over hops of (mid in the direction of travel) x (1 - fee), minus 1.
 */
export function routesFor(stock, { ethUsd, wethUsdg } = {}) {
  const eth = ethUsd ?? stock.ethUsd ?? null;
  const wu = wethUsdg ?? stock.wethUsdg ?? null;
  const live = (stock.pools || []).filter((p) => p.live && p.priceUsd > 0);
  const wPool = { address: W.address, key: W.key, quote: 'WETH', fee: W.fee, isW: true };
  const out = [];
  for (const a of live) {
    for (const b of live) {
      if (a === b) continue;
      if (a.quote === b.quote) {
        out.push(makeRoute(stock, a, b, [a, b], a.quote, eth, wu));
      } else if (a.quote === 'USDG' && b.quote === 'WETH') {
        out.push(makeRoute(stock, a, b, [a, b, wPool], 'USDG', eth, wu));
        out.push(makeRoute(stock, b, a, [wPool, b, a], 'USDG', eth, wu));
      }
    }
  }
  out.sort((x, y) => y.midEdgeBps - x.midEdgeBps);
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// building stocks from priced pools

function finishStock(cfg, pools, ethUsd, wethUsdg = null) {
  const live = pools.filter((p) => p.live);
  let priceUsd = null;
  let depthUsd = 0;
  if (live.length) {
    const wSum = live.reduce((s, p) => s + p.depthUsd, 0);
    priceUsd = wSum > 0 ? live.reduce((s, p) => s + p.priceUsd * p.depthUsd, 0) / wSum : live[0].priceUsd;
    depthUsd = wSum;
  } else {
    const priced = pools.filter((p) => p.priceUsd > 0);
    priceUsd = priced.length ? priced.reduce((s, p) => s + p.priceUsd, 0) / priced.length : cfg.priceUsd;
  }
  const prices = live.map((p) => p.priceUsd);
  const minPriceUsd = prices.length ? Math.min(...prices) : priceUsd;
  const maxPriceUsd = prices.length ? Math.max(...prices) : priceUsd;
  for (const p of pools) p.devBps = p.priceUsd > 0 && priceUsd > 0 ? (p.priceUsd / priceUsd - 1) * 1e4 : 0;
  const stock = {
    symbol: cfg.symbol,
    label: cfg.label,
    name: cfg.name,
    address: cfg.address,
    decimals: cfg.decimals || 18,
    logo: cfg.logo ? `/img/stocks/${cfg.symbol}.png` : null,
    priceUsd,
    spreadBps: live.length >= 2 ? (maxPriceUsd / minPriceUsd - 1) * 1e4 : 0,
    depthUsd,
    livePools: live.length,
    minPriceUsd,
    maxPriceUsd,
    pools,
    ethUsd,
    wethUsdg,
  };
  stock.routes = routesFor(stock, { ethUsd, wethUsdg });
  stock.best = stock.routes[0] || null;
  stock.open = !!(stock.best && stock.best.midEdgeBps > 0);
  return stock;
}

function summarize(u) {
  const all = u.stocks.flatMap((s) => s.pools);
  u.poolCount = all.length;
  u.livePoolCount = all.filter((p) => p.live).length;
  u.openCount = u.stocks.filter((s) => s.open).length;
  u.best = u.stocks.map((s) => s.best).filter(Boolean).sort((a, b) => b.midEdgeBps - a.midEdgeBps)[0] || null;
  return u;
}

// ---------------------------------------------------------------------------------------------------------
// live read: one aggregate3 eth_call

async function readLive({ signal } = {}) {
  const flat = [];
  for (const s of UNIVERSE) for (const p of s.pools) flat.push({ s, p });
  const calls = [
    { target: W.address, fn: SLOT0 },
    { target: MULTICALL3, fn: TIMESTAMP },
    { target: ARBSYS, fn: ARB_BLOCK },
    { target: WETH.address, fn: BALANCE, args: [W.address] },
    { target: USDG.address, fn: BALANCE, args: [W.address] },
  ];
  const HEAD = calls.length;
  for (const { s, p } of flat) {
    calls.push({ target: p.address, fn: SLOT0 });
    calls.push({ target: p.address, fn: LIQUIDITY });
    calls.push({ target: s.address, fn: BALANCE, args: [p.address] });
    calls.push({ target: QUOTES[p.quote].address, fn: BALANCE, args: [p.address] });
  }
  const res = await multicall(calls, { signal, chunk: 2000 });
  const [w, ts, ab, wb, ub] = res;
  if (!w.ok) throw w.error || new Error('WETH/USDG pool unreadable');
  const ethUsd = ethFromRaw(sqrtToRaw(w.value[0]));
  if (!(ethUsd > 100 && ethUsd < 100000)) throw new Error('ETH price out of range');
  let block = ab.ok ? Number(ab.value) : null;
  if (block === null) {
    try { block = Number(BigInt(await rpc('eth_blockNumber', [], { signal }))); } catch { block = null; }
  }
  const at = ts.ok ? new Date(Number(ts.value) * 1000) : new Date();
  const wethUsdg = {
    ethUsd,
    wethUsd: wb.ok ? (Number(wb.value) / 10 ** WETH.decimals) * ethUsd : null,
    usdgUsd: ub.ok ? Number(ub.value) / 10 ** USDG.decimals : null,
  };

  let unread = 0;
  const byStock = new Map();
  flat.forEach(({ s, p }, i) => {
    const [s0, liq, bs, bq] = res.slice(HEAD + i * 4, HEAD + 4 + i * 4);
    const q = QUOTES[p.quote];
    const pool = {
      address: p.address, key: poolKey(p), quote: p.quote, fee: p.fee, stockIsToken0: p.stockIsToken0,
      sqrtPriceX96: null, tick: null, liquidity: null, priceQuote: null, priceUsd: null,
      stockBal: null, quoteBal: null, stockUsd: 0, quoteUsd: 0, depthUsd: 0, live: false, reason: 'unread', devBps: 0,
    };
    if (s0.ok && bs.ok && bq.ok) {
      pool.sqrtPriceX96 = s0.value[0];
      pool.tick = Number(s0.value[1]);
      pool.liquidity = liq.ok ? liq.value : null;
      pool.priceQuote = quotePerStock(sqrtToRaw(s0.value[0]), p.stockIsToken0, q.decimals);
      pool.priceUsd = pool.priceQuote === null ? null : p.quote === 'USDG' ? pool.priceQuote : pool.priceQuote * ethUsd;
      pool.stockBal = Number(bs.value) / 10 ** (s.decimals || 18);
      pool.quoteBal = Number(bq.value) / 10 ** q.decimals;
      if (pool.priceUsd !== null && pool.priceUsd > 0.01 && pool.priceUsd < 1e6) {
        pool.stockUsd = pool.stockBal * pool.priceUsd;
        pool.quoteUsd = p.quote === 'USDG' ? pool.quoteBal : pool.quoteBal * ethUsd;
        pool.depthUsd = Math.min(pool.stockUsd, pool.quoteUsd);
        pool.live = pool.stockUsd >= MIN_SIDE && pool.quoteUsd >= MIN_SIDE;
        pool.reason = pool.live ? null : 'thin';
      } else {
        pool.priceUsd = null;
        pool.reason = 'price';
      }
    } else {
      unread++;
    }
    if (!byStock.has(s)) byStock.set(s, []);
    byStock.get(s).push(pool);
  });
  if (unread > flat.length / 2) throw new Error(`${unread} of ${flat.length} pools unreadable`);
  const stocks = UNIVERSE.map((s) => finishStock(s, byStock.get(s) || [], ethUsd, wethUsdg));
  return summarize({ block, at, fetchedAt: Date.now(), ethUsd, wethUsdg, source: 'live', stale: false, snapshotDate: null, error: null, stocks });
}

// ---------------------------------------------------------------------------------------------------------
// snapshot: data/pools.json (or, failing that, the config UNIVERSE without pool prices)

let snapshotJson = null;
async function readSnapshot(err) {
  if (!snapshotJson) {
    try {
      const r = await fetch(siteUrl('/data/pools.json'), { headers: { accept: 'application/json' } });
      if (r.ok) snapshotJson = await r.json();
    } catch { snapshotJson = null; }
  }
  const snap = snapshotJson;
  const ethUsd = Number((snap && snap.ethUsd) || POOLS_NOTE.ethUsd);
  const byAddr = new Map(((snap && snap.stocks) || []).map((s) => [lower(s.address), s]));
  const stocks = UNIVERSE.map((cfg) => {
    const ss = byAddr.get(lower(cfg.address));
    const snapPools = new Map(((ss && ss.pools) || []).map((p) => [lower(p.address), p]));
    const pools = cfg.pools.map((p) => {
      const sp = snapPools.get(lower(p.address));
      const priceUsd = sp && sp.priceUsd > 0 ? Number(sp.priceUsd) : null;
      const stockUsd = sp ? Number(sp.stockUsd) || 0 : 0;
      const quoteUsd = sp ? Number(sp.quoteUsd) || 0 : 0;
      const live = !!(priceUsd && stockUsd >= MIN_SIDE && quoteUsd >= MIN_SIDE);
      return {
        address: p.address, key: poolKey(p), quote: p.quote, fee: p.fee, stockIsToken0: p.stockIsToken0,
        sqrtPriceX96: null, tick: null, liquidity: null,
        priceQuote: priceUsd === null ? null : p.quote === 'USDG' ? priceUsd : priceUsd / ethUsd,
        priceUsd,
        stockBal: priceUsd ? stockUsd / priceUsd : null,
        quoteBal: p.quote === 'USDG' ? quoteUsd : quoteUsd / ethUsd,
        stockUsd, quoteUsd, depthUsd: Math.min(stockUsd, quoteUsd),
        live, reason: live ? null : priceUsd ? 'thin' : 'unread', devBps: 0,
      };
    });
    return finishStock(cfg, pools, ethUsd);
  });
  const snapshotDate = (snap && snap.scannedAt) || POOLS_NOTE.scannedAt;
  return summarize({
    block: null,
    at: new Date(`${snapshotDate}T00:00:00Z`),
    fetchedAt: Date.now(),
    ethUsd,
    source: 'snapshot',
    stale: false,
    snapshotDate,
    error: err ? String((err && err.message) || err).slice(0, 160) : null,
    stocks,
  });
}

// ---------------------------------------------------------------------------------------------------------
// readUniverse

let last = null;
let lastLive = null;
let inflight = null;

export function lastUniverse() {
  return last;
}

function withSignal(p, signal) {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  return new Promise((ok, fail) => {
    const onAbort = () => fail(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then((v) => { signal.removeEventListener('abort', onAbort); ok(v); }, (e) => { signal.removeEventListener('abort', onAbort); fail(e); });
  });
}

export async function readUniverse({ signal, maxAgeMs = 0 } = {}) {
  if (maxAgeMs > 0 && last && Date.now() - last.fetchedAt < maxAgeMs) return last;
  if (!inflight) {
    inflight = (async () => {
      try {
        let u;
        try {
          u = await readLive();
        } catch (e1) {
          try { u = await readLive(); } catch { throw e1; } // one quiet second try
        }
        lastLive = u;
        return u;
      } catch (e) {
        if (lastLive && Date.now() - lastLive.fetchedAt < STALE_OK_MS) {
          return { ...lastLive, stale: true, error: String((e && e.message) || e).slice(0, 160) };
        }
        return readSnapshot(e);
      }
    })().then((u) => { last = u; return u; }).finally(() => { inflight = null; });
  }
  return withSignal(inflight, signal);
}

// ---------------------------------------------------------------------------------------------------------
// TWAP

function avgTick(c0, c1, secs) {
  const d = BigInt(c1) - BigInt(c0);
  const s = BigInt(secs);
  let t = d / s;
  if (d < 0n && d % s !== 0n) t -= 1n; // round toward negative infinity, like OracleLibrary
  return Number(t);
}

function windows(seconds) {
  const out = [];
  for (const w of [seconds, Math.floor(seconds / 2), Math.floor(seconds / 6), 60]) if (w > 0 && !out.includes(w)) out.push(w);
  return out;
}

export async function twap(poolAddress, seconds = 1800, { signal } = {}) {
  const ws = windows(Math.max(1, Math.floor(seconds)));
  const calls = ws.map((w) => ({ target: poolAddress, fn: OBSERVE, args: [[w, 0]] }));
  calls.push({ target: poolAddress, fn: SLOT0 });
  let res;
  try {
    res = await multicall(calls, { signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    return { ok: false, tick: null, price: null, seconds: 0, spot: false, error: String((e && e.message) || e) };
  }
  for (let i = 0; i < ws.length; i++) {
    if (!res[i].ok) continue;
    const [cum] = res[i].value;
    const tick = avgTick(cum[0], cum[1], ws[i]);
    return { ok: true, tick, price: 1.0001 ** tick, seconds: ws[i], spot: false, error: null };
  }
  const s0 = res[ws.length];
  if (s0 && s0.ok) return { ok: true, tick: Number(s0.value[1]), price: sqrtToRaw(s0.value[0]), seconds: 0, spot: true, error: null };
  return { ok: false, tick: null, price: null, seconds: 0, spot: false, error: 'pool unreadable' };
}

/** TWAP in dollars of each stock's deepest live pool, every stock in one eth_call. */
export async function twapsUsd(stocks, seconds = 1800, { signal, ethUsd } = {}) {
  const ws = windows(Math.max(1, Math.floor(seconds)));
  const picks = stocks.map((s) => {
    const live = (s.pools || []).filter((p) => p.live);
    const pool = (live.length ? live : s.pools || []).slice().sort((a, b) => b.depthUsd - a.depthUsd)[0] || null;
    return { s, pool };
  });
  const targets = [...picks.filter((x) => x.pool).map((x) => x.pool.address), W.address];
  const calls = [];
  for (const t of targets) {
    for (const w of ws) calls.push({ target: t, fn: OBSERVE, args: [[w, 0]] });
    calls.push({ target: t, fn: SLOT0 });
  }
  const per = ws.length + 1;
  const out = new Map();
  let res;
  try {
    res = await multicall(calls, { signal, chunk: 2000 });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    return out;
  }
  const readAt = (ti) => {
    const slice = res.slice(ti * per, ti * per + per);
    for (let i = 0; i < ws.length; i++) {
      if (!slice[i].ok) continue;
      const tick = avgTick(slice[i].value[0][0], slice[i].value[0][1], ws[i]);
      return { raw: 1.0001 ** tick, seconds: ws[i], spot: false };
    }
    const s0 = slice[ws.length];
    return s0 && s0.ok ? { raw: sqrtToRaw(s0.value[0]), seconds: 0, spot: true } : null;
  };
  const wIdx = targets.length - 1;
  const wr = readAt(wIdx);
  const eth = wr ? ethFromRaw(wr.raw) : null;
  const ethFallback = Number(ethUsd ?? (last && last.ethUsd) ?? POOLS_NOTE.ethUsd);
  let ti = 0;
  for (const { s, pool } of picks) {
    if (!pool) continue;
    const r = readAt(ti++);
    if (!r) continue;
    const priceUsd = poolPriceUsd(pool, r.raw, pool.quote === 'WETH' ? (eth || ethFallback) : 1);
    if (priceUsd && Number.isFinite(priceUsd)) out.set(s.symbol, { priceUsd, seconds: r.seconds, spot: r.spot, pool: pool.key });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Arb events

const pad32 = (a) => '0x' + lower(a).replace(/^0x/, '').padStart(64, '0');

let poolIndex = null;
function symbolOfPools(pools) {
  if (!poolIndex) {
    poolIndex = new Map();
    for (const s of UNIVERSE) for (const p of s.pools) poolIndex.set(lower(p.address), s.symbol);
  }
  for (const p of pools || []) {
    const sym = poolIndex.get(lower(p));
    if (sym) return sym;
  }
  return null;
}

async function logsRange(address, topics, from, to, signal) {
  return rpc('eth_getLogs', [{ address, topics, fromBlock: toHex(from), toBlock: toHex(to) }], { signal });
}

export async function arbLogs({ fromBlock, caller, to, account, limit = 50, withTime = true, signal } = {}) {
  const engine = engineAddress();
  if (!engine) return [];
  const queries = [];
  if (account) {
    queries.push([ARB_TOPIC, pad32(account)]);
    queries.push([ARB_TOPIC, null, pad32(account)]);
  } else {
    queries.push([ARB_TOPIC, caller ? pad32(caller) : null, to ? pad32(to) : null]);
  }
  const latest = Number(BigInt(await rpc('eth_blockNumber', [], { signal })));
  const floor = Math.max(0, Number(fromBlock ?? ENGINE.block ?? Math.max(0, latest - CHAIN.logsChunk)));
  const span = CHAIN.logsChunk || 10_000_000;
  const seen = new Map();
  let hi = latest;
  let rounds = 0;
  while (hi >= floor && seen.size < limit && rounds < 24) {
    const lo = Math.max(floor, hi - span + 1);
    const lists = await Promise.all(queries.map((t) => logsRange(engine, t, lo, hi, signal)));
    for (const list of lists) {
      for (const log of list || []) {
        const d = decodeArbLog(log);
        if (!d) continue;
        seen.set(`${d.hash}:${d.logIndex}`, d);
      }
    }
    hi = lo - 1;
    rounds++;
  }
  const out = [...seen.values()]
    .sort((a, b) => (b.block - a.block) || (b.logIndex - a.logIndex))
    .slice(0, limit)
    .map((d) => ({ ...d, symbol: symbolOfPools(d.pools), at: null }));
  if (withTime && out.length) {
    const blocks = [...new Set(out.map((d) => d.block))];
    const res = await rpcBatch(blocks.map((b) => ({ method: 'eth_getBlockByNumber', params: [toHex(b), false] })), { signal });
    const times = new Map();
    res.forEach((r, i) => { if (r.ok && r.result && r.result.timestamp) times.set(blocks[i], new Date(Number(BigInt(r.result.timestamp)) * 1000)); });
    for (const d of out) d.at = times.get(d.block) || null;
  }
  return out;
}

// re-exported for callers that only import chain.js
export { getAddress };
