/*
 * Server-side chain helpers shared by the API routes (api/*.js).
 *
 *   import { read, multicall, cached, sendJson, sendError, query, allowMethods, toPlain } from './_chain.mjs';
 *
 * What every route gets from this file:
 *  - reads retry the node's random 429 and 5xx answers, and fall back to DoH when DNS lies;
 *  - a failed read is an error (thrown, or { ok: false } inside a multicall), never a zero;
 *  - the in-memory cache keeps successes only (30 s by default) and reports how old a value is;
 *  - JSON responses carry CDN cache headers on success and no-store on errors.
 *
 * Files in /api that start with an underscore are private helpers: Vercel does not
 * expose them as routes and tools/dev.mjs refuses them too.
 */
import { Interface } from 'ethers';
import { postJson, looksLikeDnsFailure } from './_doh.mjs';
import { CHAIN, MULTICALL3 } from '../js/config.js';

export const RPC_URL = process.env.RH_RPC_URL || CHAIN.rpc;
const MAX_BATCH = 5;

export class ChainError extends Error {
  constructor(message, { code = null, data = null, method = null, transient = false } = {}) {
    super(message);
    this.name = 'ChainError';
    this.code = code;
    this.data = data;
    this.method = method;
    this.transient = transient;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let dohUntil = 0;
let idSeq = 1;

async function postOnce(text, timeoutMs) {
  if (Date.now() < dohUntil) return postJson(RPC_URL, text, { accept: 'application/json' }, timeoutMs);
  try {
    const r = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: text,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: r.status, text: await r.text() };
  } catch (e) {
    if (!looksLikeDnsFailure(e)) throw e;
    dohUntil = Date.now() + 10 * 60 * 1000;
    return postJson(RPC_URL, text, { accept: 'application/json' }, timeoutMs);
  }
}

const TRANSIENT = /rate|too many|429|limit exceeded|timeout|timed out|header not found|temporar|try again|busy|unavailable|bad gateway|502|503|504/i;
function isTransient(err) {
  if (!err) return false;
  if (err.code === -32005 || err.code === 429) return true;
  if (typeof err.data === 'string' && err.data.startsWith('0x') && err.data.length > 2) return false; // revert data
  if (/revert/i.test(err.message || '')) return false;
  return TRANSIENT.test(err.message || '');
}

// One HTTP request of at most 5 calls, retried as a whole on transport failures
// and per call on transient JSON-RPC errors. A revert is final, never retried.
async function sendChunk(chunk, { retries, timeoutMs }) {
  const results = new Array(chunk.length);
  let pending = chunk.map((_, i) => i);
  let lastErr = null;
  for (let attempt = 0; attempt <= retries && pending.length; attempt++) {
    if (attempt) await sleep(Math.min(4000, 300 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 150));
    const ids = pending.map(() => idSeq++);
    const body = pending.map((idx, j) => ({ jsonrpc: '2.0', id: ids[j], method: chunk[idx].method, params: chunk[idx].params || [] }));
    let r;
    try {
      r = await postOnce(JSON.stringify(body), timeoutMs);
    } catch (e) {
      lastErr = new ChainError(`RPC unreachable: ${String((e && e.message) || e).slice(0, 160)}`, { transient: true });
      continue;
    }
    if (r.status !== 200) {
      lastErr = new ChainError(`RPC answered HTTP ${r.status}`, { code: r.status, transient: true });
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(r.text);
    } catch {
      lastErr = new ChainError('RPC answered with something that is not JSON', { transient: true });
      continue;
    }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const byId = new Map(list.map((x) => [x && x.id, x]));
    const still = [];
    pending.forEach((idx, j) => {
      const item = byId.get(ids[j]);
      const method = chunk[idx].method;
      if (!item) {
        const single = !Array.isArray(parsed) && parsed && parsed.error ? parsed.error : null;
        lastErr = new ChainError(single ? single.message || 'RPC error' : 'RPC dropped a call from the batch', { code: single && single.code, method, transient: true });
        still.push(idx);
        return;
      }
      if (item.error) {
        const err = new ChainError(item.error.message || 'RPC error', { code: item.error.code, data: item.error.data, method });
        if (isTransient(item.error)) { err.transient = true; lastErr = err; still.push(idx); } else results[idx] = { ok: false, error: err };
        return;
      }
      if (!('result' in item)) {
        lastErr = new ChainError('RPC answer had neither result nor error', { method, transient: true });
        still.push(idx);
        return;
      }
      results[idx] = { ok: true, result: item.result };
    });
    pending = still;
  }
  for (const idx of pending) results[idx] = { ok: false, error: lastErr || new ChainError('RPC read failed', { transient: true }) };
  return results;
}

/**
 * Send any number of calls, 5 per HTTP request, two requests in flight.
 * calls: [{ method, params }] -> [{ ok: true, result } | { ok: false, error: ChainError }] in the same order.
 */
export async function rpcBatch(calls, { retries = 3, timeoutMs = 10000 } = {}) {
  const out = new Array(calls.length);
  const chunks = [];
  for (let i = 0; i < calls.length; i += MAX_BATCH) chunks.push([i, calls.slice(i, i + MAX_BATCH)]);
  let next = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const [at, chunk] = chunks[next++];
      const res = await sendChunk(chunk, { retries, timeoutMs });
      res.forEach((r, j) => { out[at + j] = r; });
    }
  };
  await Promise.all([worker(), worker()]);
  return out;
}

/** One JSON-RPC call. Resolves to the raw result or throws ChainError. */
export async function rpc(method, params = [], opts) {
  const [r] = await rpcBatch([{ method, params }], opts);
  if (!r.ok) throw r.error;
  return r.result;
}

const ifaces = new Map();
/** Accepts an ethers Interface, a human-readable ABI array, or one signature string. */
export function toInterface(abi) {
  if (abi instanceof Interface) return abi;
  const list = typeof abi === 'string' ? [abi] : abi;
  const key = JSON.stringify(list);
  let i = ifaces.get(key);
  if (!i) { i = new Interface(list); ifaces.set(key, i); }
  return i;
}

const unwrap = (decoded) => (decoded.length === 1 ? decoded[0] : decoded);

/**
 * eth_call one view function and decode it. Single outputs are unwrapped.
 *   const m = await read(stock, ['function uiMultiplier() view returns (uint256)'], 'uiMultiplier');
 * Throws ChainError on a revert, on empty return data (no contract there), or after retries.
 */
export async function read(target, abi, fn, args = [], { blockTag = 'latest', ...opts } = {}) {
  const i = toInterface(abi);
  const data = i.encodeFunctionData(fn, args);
  const raw = await rpc('eth_call', [{ to: target, data }, blockTag], opts);
  if (!raw || raw === '0x') throw new ChainError(`${fn}() on ${target} returned no data`, { method: 'eth_call' });
  return unwrap(i.decodeFunctionResult(fn, raw));
}

const MC3 = new Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);

/**
 * Many view calls through Multicall3.aggregate3, 40 per eth_call by default.
 *   calls: [{ target, abi, fn, args }]
 *   -> [{ ok: true, value } | { ok: false, error }] in the same order.
 * Each call fails on its own (allowFailure). Empty return data counts as a failure,
 * because a zero decoded from nothing is exactly the lie this file exists to prevent.
 */
export async function multicall(calls, { chunk = 40, blockTag = 'latest', ...opts } = {}) {
  const out = new Array(calls.length);
  const prepared = [];
  calls.forEach((c, idx) => {
    try {
      const i = toInterface(c.abi);
      prepared.push({ idx, i, fn: c.fn, target: c.target, callData: i.encodeFunctionData(c.fn, c.args || []) });
    } catch (e) {
      out[idx] = { ok: false, error: new ChainError(`could not encode ${c && c.fn}: ${(e && (e.shortMessage || e.message)) || e}`) };
    }
  });
  const groups = [];
  for (let k = 0; k < prepared.length; k += chunk) groups.push(prepared.slice(k, k + chunk));
  const answers = await rpcBatch(groups.map((g) => ({
    method: 'eth_call',
    params: [{ to: MULTICALL3, data: MC3.encodeFunctionData('aggregate3', [g.map((p) => ({ target: p.target, allowFailure: true, callData: p.callData }))]) }, blockTag],
  })), opts);
  groups.forEach((g, gi) => {
    const a = answers[gi];
    if (!a.ok) { for (const p of g) out[p.idx] = { ok: false, error: a.error }; return; }
    let rows;
    try {
      rows = MC3.decodeFunctionResult('aggregate3', a.result)[0];
    } catch {
      for (const p of g) out[p.idx] = { ok: false, error: new ChainError('Multicall3 answer did not decode') };
      return;
    }
    g.forEach((p, j) => {
      const row = rows[j];
      if (!row || !row.success) { out[p.idx] = { ok: false, error: new ChainError(`${p.fn}() reverted on ${p.target}`, { data: row ? row.returnData : null }) }; return; }
      if (!row.returnData || row.returnData === '0x') { out[p.idx] = { ok: false, error: new ChainError(`${p.fn}() on ${p.target} returned no data`) }; return; }
      try {
        out[p.idx] = { ok: true, value: unwrap(p.i.decodeFunctionResult(p.fn, row.returnData)) };
      } catch {
        out[p.idx] = { ok: false, error: new ChainError(`${p.fn}() answer from ${p.target} did not decode`) };
      }
    });
  });
  return out;
}

const memo = new Map(); // key -> { value, at } | { pending }
/**
 * In-memory cache for one warm serverless instance. Stores successes only.
 *   const { value, at, stale } = await cached('series', loadSeries);
 * ttlMs: how long a value is served without a new read (default 30 s).
 * staleMs: if a refresh fails and the last good value is younger than this, it is
 * returned with stale: true (and error) so the route can say so. Older than that, the error is thrown.
 * Concurrent callers share one in-flight read.
 */
export async function cached(key, fn, { ttlMs = 30000, staleMs = 5 * 60 * 1000 } = {}) {
  const hit = memo.get(key);
  if (hit && hit.at && Date.now() - hit.at < ttlMs) return { value: hit.value, at: hit.at, stale: false };
  if (hit && hit.pending) return hit.pending;
  const pending = (async () => {
    try {
      const value = await fn();
      const at = Date.now();
      memo.set(key, { value, at });
      return { value, at, stale: false };
    } catch (e) {
      if (hit && hit.at && Date.now() - hit.at < staleMs) {
        memo.set(key, { value: hit.value, at: hit.at });
        return { value: hit.value, at: hit.at, stale: true, error: e };
      }
      memo.delete(key);
      throw e;
    }
  })();
  memo.set(key, { value: hit && hit.value, at: hit && hit.at, pending });
  return pending;
}

/** bigint -> decimal string, ethers Result -> array or named object, recursively. */
export function toPlain(v) {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v) || (v && typeof v.toArray === 'function')) {
    if (v && typeof v.toObject === 'function') {
      try {
        const o = v.toObject();
        const keys = Object.keys(o);
        if (keys.length === v.length && keys.every((k) => !/^\d+$/.test(k))) {
          return Object.fromEntries(keys.map((k) => [k, toPlain(o[k])]));
        }
      } catch { /* unnamed values: fall through to an array */ }
    }
    return Array.from(v, toPlain);
  }
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toPlain(x)]));
  return v;
}

/** Exact decimal string for a token amount: formatUnitsExact(1500000n, 6) === '1.5'. */
export function formatUnitsExact(value, decimals = 18) {
  const v = BigInt(value);
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(decimals + 1, '0');
  const int = s.slice(0, s.length - decimals);
  const frac = decimals ? s.slice(s.length - decimals).replace(/0+$/, '') : '';
  return (neg ? '-' : '') + int + (frac ? '.' + frac : '');
}

/**
 * JSON response. 200s get CDN caching (s-maxage, stale-while-revalidate); anything
 * else is no-store so an error is never cached. BigInts are written as strings.
 */
export function sendJson(res, status, body, { sMaxAge = 30, swr = 120 } = {}) {
  const text = JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', status === 200 && sMaxAge > 0
    ? `public, max-age=0, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`
    : 'no-store');
  res.end(text);
}

/** Error response: { ok: false, error: message, ...extra } with no-store. */
export function sendError(res, status, message, extra = {}) {
  sendJson(res, status, { ok: false, error: message, ...extra }, { sMaxAge: 0 });
}

/** Query string as a plain object. Works the same under Vercel and tools/dev.mjs. */
export function query(req) {
  return Object.fromEntries(new URL(req.url || '/', 'http://localhost').searchParams);
}

/** Returns false (and has already answered 405) when the method is not allowed. */
export function allowMethods(req, res, methods = ['GET', 'HEAD']) {
  if (methods.includes(req.method)) return true;
  res.setHeader('allow', methods.join(', '));
  sendError(res, 405, `use ${methods.join(' or ')}`);
  return false;
}
