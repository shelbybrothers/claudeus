/*
 * js/home-data.js (owner: landing): the live universe for the home page.
 *
 *   onUniverse(cb)      cb(u) now (if a read finished) and after every refresh; returns unsubscribe
 *   startUniverse()     first read, then a quiet refresh every REFRESH_MS while the tab is visible
 *   stats(u)            { stocks, pools, open, tracked, block, source, snapshotDate, ethUsd }
 *
 * Reads go through js/chain.js readUniverse(), which already falls back to data/pools.json on an RPC
 * failure. If that module itself cannot load or throws, this file builds the same shape from
 * /data/pools.json (SPEC rule 6: snapshot values carry a 'snapshot <date>' note, never NaN).
 */
import { UNIVERSE, POOLS_NOTE, PROTOCOL } from './config.js';

const REFRESH_MS = Math.max(8000, 2 * (PROTOCOL.refreshMs || 6000));
const subs = new Set();
let current = null;
let started = false;
let timer = 0;
let chainMod = null;

export function onUniverse(cb) {
  subs.add(cb);
  if (current) { try { cb(current); } catch (e) { console.warn('home: subscriber failed', e); } }
  return () => subs.delete(cb);
}

export function currentUniverse() {
  return current;
}

function publish(u) {
  current = u;
  for (const cb of subs) {
    try { cb(u); } catch (e) { console.warn('home: subscriber failed', e); }
  }
}

// ------------------------------------------------------------------ fallback: our own read of the snapshot

let snapJson = null;
async function snapshotUniverse(err) {
  if (!snapJson) {
    try {
      const r = await fetch('/data/pools.json', { headers: { accept: 'application/json' } });
      if (r.ok) snapJson = await r.json();
    } catch { snapJson = null; }
  }
  const snap = snapJson || { stocks: [] };
  const ethUsd = Number(snap.ethUsd) || POOLS_NOTE.ethUsd;
  const bySym = new Map((snap.stocks || []).map((s) => [String(s.address).toLowerCase(), s]));
  const minSide = Number(POOLS_NOTE.minSideUsd) || 200;
  const stocks = UNIVERSE.map((cfg) => {
    const ss = bySym.get(String(cfg.address).toLowerCase());
    const pools = cfg.pools.map((p) => {
      const sp = ss && (ss.pools || []).find((x) => String(x.address).toLowerCase() === String(p.address).toLowerCase());
      const priceUsd = sp && sp.priceUsd > 0 ? Number(sp.priceUsd) : null;
      const stockUsd = sp ? Number(sp.stockUsd) || 0 : 0;
      const quoteUsd = sp ? Number(sp.quoteUsd) || 0 : 0;
      return { quote: p.quote, fee: p.fee, priceUsd, stockUsd, quoteUsd, depthUsd: Math.min(stockUsd, quoteUsd), live: !!(priceUsd && stockUsd >= minSide && quoteUsd >= minSide) };
    });
    const live = pools.filter((p) => p.live);
    const prices = live.map((p) => p.priceUsd);
    const lo = live.length ? live[prices.indexOf(Math.min(...prices))] : null;
    const hi = live.length ? live[prices.indexOf(Math.max(...prices))] : null;
    const spreadBps = live.length >= 2 ? (hi.priceUsd / lo.priceUsd - 1) * 1e4 : 0;
    const depthUsd = live.reduce((s, p) => s + p.depthUsd, 0);
    let best = null;
    if (lo && hi && lo !== hi) {
      const cross = lo.quote !== hi.quote;
      const feeBps = (lo.fee + hi.fee) / 100 + (cross ? 1 : 0);
      best = {
        symbol: cfg.symbol, hops: cross ? 3 : 2, start: lo.quote, feeBps, grossBps: spreadBps, midEdgeBps: spreadBps - feeBps,
        buy: { quote: lo.quote, fee: lo.fee, priceUsd: lo.priceUsd }, sell: { quote: hi.quote, fee: hi.fee, priceUsd: hi.priceUsd },
        label: `Buy ${lo.quote} ${(lo.fee / 1e4).toFixed(2)}% · Sell ${hi.quote} ${(hi.fee / 1e4).toFixed(2)}%`, ethUsd, estimateOnly: true,
      };
    }
    const priceUsd = depthUsd > 0 ? live.reduce((s, p) => s + p.priceUsd * p.depthUsd, 0) / depthUsd : Number(cfg.priceUsd) || null;
    return { symbol: cfg.symbol, label: cfg.label, priceUsd, spreadBps, depthUsd, livePools: live.length, pools, routes: best ? [best] : [], best, open: !!(best && best.midEdgeBps > 0) };
  });
  const all = stocks.flatMap((s) => s.pools);
  return {
    block: null, at: null, fetchedAt: Date.now(), ethUsd, source: 'snapshot', stale: false,
    snapshotDate: snap.scannedAt || POOLS_NOTE.scannedAt, error: err ? String(err.message || err).slice(0, 120) : null,
    stocks, poolCount: all.length, livePoolCount: all.filter((p) => p.live).length, openCount: stocks.filter((s) => s.open).length,
    best: stocks.map((s) => s.best).filter(Boolean).sort((a, b) => b.midEdgeBps - a.midEdgeBps)[0] || null,
  };
}

// ------------------------------------------------------------------ reads

async function readOnce() {
  try {
    if (!chainMod) chainMod = await import('./chain.js');
    const u = await chainMod.readUniverse();
    if (!u || !Array.isArray(u.stocks) || !u.stocks.length) throw new Error('empty universe');
    return u;
  } catch (e) {
    return snapshotUniverse(e);
  }
}

async function tick() {
  clearTimeout(timer);
  if (document.hidden) return;
  const u = await readOnce();
  publish(u);
  timer = setTimeout(tick, REFRESH_MS);
}

export function startUniverse() {
  if (started) return;
  started = true;
  tick();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { clearTimeout(timer); return; }
    const age = current ? Date.now() - (current.fetchedAt || 0) : Infinity;
    if (age > REFRESH_MS) tick();
    else { clearTimeout(timer); timer = setTimeout(tick, REFRESH_MS - age); }
  });
}

// ------------------------------------------------------------------ derived figures (all read from u, never invented)

export function stats(u) {
  const stocks = u.stocks.filter((s) => (s.livePools ?? 0) >= 2).length || u.stocks.length;
  return {
    tracked: u.stocks.length,
    stocks,
    pools: Number.isFinite(u.livePoolCount) ? u.livePoolCount : u.poolCount,
    open: u.stocks.filter((s) => s.open).length,
    block: u.block,
    source: u.source,
    stale: !!u.stale,
    snapshotDate: u.snapshotDate || POOLS_NOTE.scannedAt,
    ethUsd: u.ethUsd,
  };
}

/** Short provenance note: "block #66,654,431" live, "snapshot Sep 18, 2026" otherwise. */
export function provenance(u, fmtBlock, fmtDate) {
  if (u.source === 'live' && u.block) return `block ${fmtBlock(u.block)}${u.stale ? ' (catching up)' : ''}`;
  if (u.source === 'live') return 'live';
  return `snapshot ${fmtDate(u.snapshotDate || POOLS_NOTE.scannedAt)}`;
}
