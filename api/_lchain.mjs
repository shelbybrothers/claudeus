/*
 * Server-side chain path shared by the API routes (api/rpc.js, api/market.js). Private: never routed.
 *
 * One way to reach Robinhood Chain from a function: plain fetch to the node, and after a real DNS failure (the name
 * did not resolve, or the address it resolved to refused the connection), DNS-over-HTTPS (./_doh.mjs) for ten
 * minutes. A slow answer is not a DNS failure: a request that times out is retried once on the same path and never
 * moves the proxy to DoH. The node answers 429 and 5xx at random under load, so a request is retried quietly (up to
 * four tries inside a short time budget) before anyone sees a failure.
 *
 * Also a tiny dependency-free Multicall3.aggregate3 codec, enough for the market snapshot: no npm packages ship.
 */
import { postJson } from './_doh.mjs';

export const UPSTREAM = process.env.RH_RPC_URL || 'https://rpc.mainnet.chain.robinhood.com';
export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const TIMEOUT_MS = 9000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// After one real DNS failure, go straight to DoH for ten minutes instead of paying for a doomed normal lookup on
// every request. Only these count: the name did not resolve (ENOTFOUND, EAI_AGAIN and kin) or the resolved address
// refused the connection (ECONNREFUSED, what a hijacked record to a private address looks like). A timeout, a reset
// or any other error is not one: a slow upstream answer must not flip the proxy to DoH for ten minutes.
// A certificate for another name, or an expired or self-signed one, means the lookup led to the wrong host: the same
// hijack (this Mac's ISP serves its block page with one), not a slow node.
const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NODATA', 'EAI_NONAME', 'EAI_FAIL', 'ERR_NAME_NOT_RESOLVED', 'ECONNREFUSED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_NOT_YET_VALID']);
function errorCodes(e) {
  const out = [];
  for (let x = e, i = 0; x && i < 4; x = x.cause, i++) {
    if (x.code) out.push(String(x.code));
    if (Array.isArray(x.errors)) for (const y of x.errors) if (y && y.code) out.push(String(y.code)); // AggregateError (happy eyeballs)
  }
  return out;
}
export const isDnsFailure = (e) => errorCodes(e).some((c) => DNS_CODES.has(c));
export const isTimeout = (e) => {
  const names = [];
  for (let x = e, i = 0; x && i < 4; x = x.cause, i++) names.push(String(x.name || ''), String(x.code || ''));
  return names.some((n) => /^(TimeoutError|AbortError|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/.test(n));
};

let dohUntil = 0;
async function plainPost(text) {
  const r = await fetch(UPSTREAM, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: text,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: r.status, text: await r.text() };
}
async function forwardOnce(text) {
  if (Date.now() < dohUntil) return postJson(UPSTREAM, text, { accept: 'application/json' }, TIMEOUT_MS);
  let first;
  try {
    return await plainPost(text);
  } catch (e) {
    first = e;
  }
  if (isDnsFailure(first)) {
    dohUntil = Date.now() + 10 * 60 * 1000;
    return postJson(UPSTREAM, text, { accept: 'application/json' }, TIMEOUT_MS);
  }
  if (isTimeout(first)) {
    // one slow answer: try once more on the same path, and leave the DoH switch alone
    try {
      return await plainPost(text);
    } catch (e) {
      if (isDnsFailure(e)) {
        dohUntil = Date.now() + 10 * 60 * 1000;
        return postJson(UPSTREAM, text, { accept: 'application/json' }, TIMEOUT_MS);
      }
      throw e;
    }
  }
  throw first;
}

/** POST a JSON-RPC body (string) to the node. Resolves { status, text }; throws only when nothing answered. */
export async function forward(text) {
  let last = null;
  let lastErr = null;
  const t0 = Date.now();
  for (const wait of [0, 350, 900, 1800]) {
    // the last, longer pause only when the earlier answers came back fast (a short 429 or 5xx burst)
    if (wait && Date.now() - t0 + wait > 4000) break;
    if (wait) await sleep(wait);
    try {
      last = await forwardOnce(text);
      if (last.status === 200) return last;
    } catch (e) {
      lastErr = e;
    }
  }
  if (last) return last;
  throw lastErr || new Error('upstream failed');
}

// ---------------------------------------------------------------- Multicall3.aggregate3, by hand

const strip = (h) => String(h || '').replace(/^0x/i, '');
const word = (hex) => strip(hex).padStart(64, '0');
export const addrWord = (a) => word(strip(a).toLowerCase());

/** calldata for aggregate3(calls) with allowFailure true on every call. calls: [{ target, data }] */
function encodeAggregate3(calls) {
  const n = calls.length;
  const tuples = calls.map((c) => {
    const d = strip(c.data);
    const len = d.length / 2;
    const padded = d.padEnd(Math.ceil(len / 32) * 64, '0');
    return addrWord(c.target) + word('1') + word((0x60).toString(16)) + word(len.toString(16)) + padded;
  });
  let offsets = '';
  let at = n * 32;
  for (const t of tuples) { offsets += word(at.toString(16)); at += t.length / 2; }
  return '0x82ad56cb' + word('20') + word(n.toString(16)) + offsets + tuples.join('');
}

/** aggregate3 return data -> [{ ok, data }] */
function decodeAggregate3(hex) {
  const h = strip(hex);
  const at = (byte) => parseInt(h.slice(byte * 2, byte * 2 + 64), 16);
  const arr = at(0);
  const n = at(arr);
  const base = arr + 32;
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = base + at(base + i * 32);
    const ok = at(t) === 1;
    const off = t + at(t + 32);
    const len = at(off);
    out.push({ ok: ok && len > 0, data: '0x' + h.slice((off + 32) * 2, (off + 32 + len) * 2) });
  }
  return out;
}

/**
 * Many view calls through Multicall3.aggregate3: `chunk` calls per eth_call, at most 5 eth_calls per HTTP request.
 * calls: [{ target, data }] -> [{ ok, data }] in order. A failed read is { ok: false }, never a zero.
 */
export async function multicall(calls, { chunk = 80 } = {}) {
  const groups = [];
  for (let i = 0; i < calls.length; i += chunk) groups.push(calls.slice(i, i + chunk));
  const out = [];
  for (let g = 0; g < groups.length; g += 5) {
    const batch = groups.slice(g, g + 5).map((grp, j) => ({
      jsonrpc: '2.0', id: g + j + 1, method: 'eth_call',
      params: [{ to: MULTICALL3, data: encodeAggregate3(grp) }, 'latest'],
    }));
    const r = await forward(JSON.stringify(batch));
    if (r.status !== 200) throw new Error(`node answered HTTP ${r.status}`);
    const parsed = JSON.parse(r.text);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const byId = new Map(list.map((x) => [x && x.id, x]));
    batch.forEach((b, j) => {
      const item = byId.get(b.id);
      const grp = groups[g + j];
      if (!item || item.error || typeof item.result !== 'string') {
        for (let k = 0; k < grp.length; k++) out.push({ ok: false, data: '0x' });
        return;
      }
      const rows = decodeAggregate3(item.result);
      for (let k = 0; k < grp.length; k++) out.push(rows[k] || { ok: false, data: '0x' });
    });
  }
  return out;
}

/** The n-th 32-byte word of return data as a bigint (unsigned), or null. */
export function wordAt(data, n) {
  const h = strip(data);
  const s = h.slice(n * 64, n * 64 + 64);
  return s.length === 64 ? BigInt('0x' + s) : null;
}
