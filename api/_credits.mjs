/*
 * api/_credits.mjs: launch credits. Private: never routed.
 *
 * A launch by reply costs BURN whole tokens of the house token, burned by the wallet that launches. The wallet burns
 * first (a plain transfer to the dead address, or the token's own burn to the zero address), then shows the
 * transaction here; the chain is read to confirm it, and every BURN tokens burned is one launch credit. Burned
 * tokens are gone whatever happens next, so a credit never expires, and a launch that fails gives its credit back.
 *
 *   burnRule()                     -> { on, ticker, token, per, dead }       on false: the token has no address yet
 *   readBurn(txHash)               -> { from, tokens, block } | throws HttpError   what one transaction burned
 *   claimBurn(txHash, wallet)      -> { tokens, credits }                    credits it; a transaction counts once
 *   creditsOf(wallet)              -> { burned, granted, used, left }
 *   useCredit(wallet, ref)         -> true | false                           false: none left
 *   returnCredit(wallet, ref)
 *
 * Store: burns/<tx>.json (create only: the claim), credits/<wallet>.json { burned, used, refs: [...] }.
 */
import { forward } from './_lchain.mjs';
import { token } from './_gate.mjs';
import { readJson, createJson, updateJson } from './_store.mjs';
import { HttpError, isAddress, checksum } from './_util.mjs';
import { TOKEN } from './_lcfg.mjs';

export const DEAD = '0x000000000000000000000000000000000000dEaD';
const ZERO = '0x0000000000000000000000000000000000000000';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const TX_RE = /^0x[0-9a-fA-F]{64}$/;
const topicOf = (a) => '0x' + '0'.repeat(24) + a.slice(2).toLowerCase();

let forced = null; // tests: { receipt(txHash) -> receipt | null }
export function setChainForTests(v) { forced = v; }

export function burnRule() {
  const t = token();
  return { on: isAddress(t.address || ''), ticker: t.ticker, token: t.address || null, per: TOKEN.burnPerLaunch, decimals: t.decimals, dead: DEAD };
}

async function rpc(method, params) {
  const r = await forward(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  if (r.status !== 200) throw new Error(`the node answered ${r.status}`);
  const out = JSON.parse(r.text);
  if (out.error) throw new Error(out.error.message || 'rpc error');
  return out.result;
}

/** What one transaction burned: the sum of the token's Transfer logs from one wallet to the dead or zero address. */
export async function readBurn(txHash) {
  const rule = burnRule();
  if (!rule.on) throw new HttpError(503, 'burn_off', `${rule.ticker} has no address yet, so nothing can be burned for a launch.`);
  if (!TX_RE.test(String(txHash || ''))) throw new HttpError(400, 'bad_tx', 'Send the burn transaction hash: 0x followed by 64 hex characters.');
  let rc;
  try { rc = forced ? await forced.receipt(txHash) : await rpc('eth_getTransactionReceipt', [txHash]); }
  catch { throw new HttpError(502, 'chain', 'The chain could not be read just now. Try again in a minute.'); }
  if (!rc) throw new HttpError(404, 'no_receipt', 'That transaction is not on Robinhood Chain yet. If you just sent it, try again in a moment.');
  if (rc.status !== '0x1') throw new HttpError(400, 'reverted', 'That transaction reverted, so it burned nothing.');
  const tokenAddr = rule.token.toLowerCase();
  const sinks = new Set([topicOf(DEAD), topicOf(ZERO)]);
  let from = null, raw = 0n;
  for (const l of rc.logs || []) {
    if (String(l.address || '').toLowerCase() !== tokenAddr) continue;
    const t = l.topics || [];
    if (t.length !== 3 || String(t[0]).toLowerCase() !== TRANSFER || !sinks.has(String(t[2]).toLowerCase())) continue;
    const who = '0x' + String(t[1]).slice(26).toLowerCase();
    // one transaction, one burner: a transaction that burns for several wallets is not a launch burn
    if (from && from !== who) throw new HttpError(400, 'mixed_burn', 'That transaction burns from more than one wallet.');
    from = who;
    raw += BigInt(l.data && l.data !== '0x' ? l.data : '0x0');
  }
  if (!from || raw === 0n) throw new HttpError(400, 'no_burn', `That transaction did not send ${rule.ticker} to the burn address.`);
  return { from: checksum(from), tokens: raw / 10n ** BigInt(rule.decimals), raw, block: Number(BigInt(rc.blockNumber || '0x0')) };
}

const path = (wallet) => `credits/${String(wallet).toLowerCase()}.json`;
const shape = (v, per) => {
  const burned = Math.max(0, Math.floor(Number(v && v.burned) || 0)), used = Math.max(0, Math.floor(Number(v && v.used) || 0));
  const granted = Math.floor(burned / per);
  return { burned, granted, used: Math.min(used, granted), left: Math.max(0, granted - used) };
};

export async function creditsOf(wallet) {
  if (!isAddress(wallet || '')) return shape(null, TOKEN.burnPerLaunch);
  const cur = await readJson(path(wallet));
  return shape(cur && cur.value, TOKEN.burnPerLaunch);
}

/** Credits a burn to the wallet that made it. A transaction counts once, for the wallet it burned from only. */
export async function claimBurn(txHash, wallet) {
  if (!isAddress(wallet || '')) throw new HttpError(400, 'bad_address', 'address must be 0x followed by 40 hex characters.');
  const b = await readBurn(txHash);
  if (b.from.toLowerCase() !== wallet.toLowerCase()) throw new HttpError(403, 'not_yours', 'That burn was made by another wallet. A burn counts for the wallet that made it.');
  const tokens = Number(b.tokens);
  if (!(tokens >= 1)) throw new HttpError(400, 'no_burn', 'That transaction burned less than one whole token.');
  const hash = String(txHash).toLowerCase();
  const fresh = await createJson(`burns/${hash}.json`, { tx: hash, wallet: checksum(wallet), tokens, block: b.block, at: new Date().toISOString() });
  if (!fresh) throw new HttpError(409, 'already_counted', 'That burn has already been counted.');
  const v = await updateJson(path(wallet), (cur) => ({ ...cur, burned: Math.floor(Number(cur.burned) || 0) + tokens, used: Math.floor(Number(cur.used) || 0), refs: cur.refs || [] }), { init: { burned: 0, used: 0, refs: [] } });
  return { tokens, credits: shape(v, TOKEN.burnPerLaunch) };
}

/** Takes one credit for a launch (ref = the reply's id). False when the wallet has none left; a ref is taken once. */
export async function useCredit(wallet, ref) {
  let took = false;
  await updateJson(path(wallet), (cur) => {
    const c = shape(cur, TOKEN.burnPerLaunch), refs = Array.isArray(cur.refs) ? cur.refs : [];
    if (refs.includes(String(ref))) { took = true; return cur; }
    if (c.left < 1) { took = false; return cur; }
    took = true;
    return { ...cur, used: c.used + 1, refs: [...refs.slice(-199), String(ref)] };
  }, { init: { burned: 0, used: 0, refs: [] } });
  return took;
}

/** Gives a credit back when the launch it paid for did not happen. */
export async function returnCredit(wallet, ref) {
  await updateJson(path(wallet), (cur) => {
    const refs = Array.isArray(cur.refs) ? cur.refs : [];
    if (!refs.includes(String(ref))) return cur;
    return { ...cur, used: Math.max(0, Math.floor(Number(cur.used) || 0) - 1), refs: refs.filter((r) => r !== String(ref)) };
  }, { init: { burned: 0, used: 0, refs: [] } });
}
