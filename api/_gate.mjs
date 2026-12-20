/*
 * api/_gate.mjs: the CLAUDEUS holder gate, wallet sign-in and X account links. Private: never routed.
 * (The sign-in and link flow is the one the owner's other agents run in production.)
 *
 *   token()                           the house token: { ticker, address, decimals, minHold }
 *   gateOn()                          true once the token has an address (tests: setGateForTests)
 *   holderCheck(address)              -> { on, ok, tokens, min, ticker, unknown }   on false: every linked wallet passes
 *   signInMessage(address, host)      -> { message, exp }   EIP-4361 style text, stateless (nonce = HMAC of a 5 min bucket)
 *   verifySignIn(address, sig, host)  -> checksummed address, or throws HttpError
 *   makeKey(address) / readKey(key)   ab_<payload>.<hmac>, good for 7 days; nothing is stored
 *   sessionOf(req)                    the wallet a request is signed in as (Authorization: Bearer ab_...), or null
 *   newLinkCode(address, handle), takeLinkCode(code), linkRequest(text)
 *   saveLink({ authorId, user, address }), linkOf(authorId), linkOfWallet(address), removeLink(address)
 *
 * The secret is CLAUDEUS_SECRET (Vercel, sensitive). Without it, sign-in is refused on Vercel; local dev and the
 * tests use a development string and print a warning.
 * CLAUDEUS_CA overrides the token address from api/_lcfg.mjs (tests, or switching the gate on before a deploy).
 */
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { recoverMessageAddress } from 'viem';
import { TOKEN } from './_lcfg.mjs';
import { multicall, addrWord, wordAt } from './_lchain.mjs';
import { readJson, writeJson, createJson, removeJson } from './_store.mjs';
import { HttpError, checksum, isAddress } from './_util.mjs';

const BUCKET_MS = 5 * 60 * 1000;
const VALID_MS = 10 * 60 * 1000;
const KEY_MS = 7 * 24 * 3600 * 1000;
const RECHECK_MS = 5 * 60 * 1000;
const LOW_RECHECK_MS = 30 * 1000; // a wallet below the line is read again soon: it may have just bought
export const CODE_MS = 30 * 60 * 1000;
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;
export const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

let warned = false;
function secret() {
  const s = process.env.CLAUDEUS_SECRET;
  if (s && s.length >= 16) return s;
  // on Vercel there is no fallback: a sign-in key made with a published development string could be forged
  if (process.env.VERCEL) throw new HttpError(503, 'signin_off', 'Signing in is not switched on yet.');
  if (!warned) { warned = true; console.warn('[claudeus] CLAUDEUS_SECRET is not set: sign-in keys use a development secret. Set it in production.'); }
  return 'claudeus-development-secret-not-for-production';
}
const hmac = (text) => createHmac('sha256', secret()).update(text).digest();
const b64u = (buf) => Buffer.from(buf).toString('base64url');

// ------------------------------------------------------------------ the gate

export function token() {
  const env = String(process.env.CLAUDEUS_CA || '').trim();
  // CLAUDEUS_CA=none stands for "no token yet" (the tests use it)
  return { ticker: TOKEN.ticker, decimals: TOKEN.decimals, minHold: TOKEN.minHold, address: env === 'none' ? null : isAddress(env) ? env : TOKEN.address };
}

let forced = null; // tests: { on, holding(address) -> tokens }
export function setGateForTests(v) { forced = v; memo.clear(); }
export const gateOn = () => (forced ? !!forced.on : isAddress(token().address || ''));
const memo = new Map();

/** Whole tokens a wallet holds, read from the chain: balanceOf on the token. */
async function holding(address) {
  if (forced) return forced.holding(address);
  const t = token();
  const [r] = await multicall([{ target: t.address, data: '0x70a08231' + addrWord(address) }]);
  const raw = r && r.ok ? wordAt(r.data, 0) : null;
  if (raw == null) throw new Error('the token did not answer');
  return Number(raw / 10n ** BigInt(Math.max(0, t.decimals - 4))) / 1e4;
}

/** Whether a wallet holds the line now. With the gate off (no token yet) every wallet passes. */
export async function holderCheck(address) {
  const t = token();
  const base = { on: gateOn(), min: t.minHold, ticker: t.ticker };
  if (!base.on) return { ...base, ok: true, tokens: null, unknown: false };
  if (!isAddress(address || '')) return { ...base, ok: false, tokens: null, unknown: true };
  const k = address.toLowerCase();
  const hit = memo.get(k);
  let n = hit && Date.now() - hit.at < (hit.t >= t.minHold ? RECHECK_MS : LOW_RECHECK_MS) ? hit.t : null;
  if (n == null) {
    try { n = await holding(address); } catch { n = null; }
    if (n != null) {
      if (memo.size > 5000) memo.delete(memo.keys().next().value);
      memo.set(k, { at: Date.now(), t: n });
    } else if (hit && Date.now() - hit.at < 3600_000) n = hit.t;
  }
  if (n == null) return { ...base, ok: false, tokens: null, unknown: true };
  return { ...base, ok: n >= t.minHold, tokens: Math.floor(n * 100) / 100, unknown: false };
}

// ------------------------------------------------------------------ sign-in

function place(host) {
  const h = String(host || '').toLowerCase();
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(h)) return { domain: h, uri: `http://${h}` };
  return { domain: 'www.claudeus.app', uri: 'https://www.claudeus.app' }; // the apex redirects to www
}

export function signInMessage(address, host, bucket = Math.floor(Date.now() / BUCKET_MS)) {
  if (!isAddress(address || '')) throw new HttpError(400, 'bad_address', 'address must be 0x followed by 40 hex characters.');
  const a = checksum(address);
  const issued = bucket * BUCKET_MS;
  const exp = issued + VALID_MS;
  const nonce = hmac(`nonce|${a.toLowerCase()}|${bucket}`).toString('hex').slice(0, 20);
  const { domain, uri } = place(host);
  const message = [
    `${domain} wants you to sign in with your Ethereum account:`,
    a,
    '',
    'Sign in to Claudeus to link an X account for launches by reply. Signing is free: it sends no transaction and moves no funds.',
    '',
    `URI: ${uri}`,
    'Version: 1',
    'Chain ID: 4663',
    `Nonce: ${nonce}`,
    `Issued At: ${new Date(issued).toISOString()}`,
    `Expiration Time: ${new Date(exp).toISOString()}`,
  ].join('\n');
  return { message, exp: new Date(exp).toISOString() };
}

export async function verifySignIn(address, signature, host) {
  if (!isAddress(address || '')) throw new HttpError(400, 'bad_address', 'address must be 0x followed by 40 hex characters.');
  if (!/^(0x)?[0-9a-fA-F]{130}$/.test(String(signature || '').trim())) throw new HttpError(400, 'bad_signature', 'signature must be 65 bytes of hex.');
  const sig = String(signature).trim().replace(/^(?!0x)/, '0x');
  const now = Date.now();
  const bucket = Math.floor(now / BUCKET_MS);
  for (const b of [bucket, bucket - 1]) {
    const m = signInMessage(address, host, b);
    if (Date.parse(m.exp) <= now) continue;
    let signer = null;
    try { signer = await recoverMessageAddress({ message: m.message, signature: sig }); } catch { signer = null; }
    if (signer && signer.toLowerCase() === address.toLowerCase()) return checksum(address);
  }
  throw new HttpError(401, 'bad_signature', 'The signature does not match a current sign-in message for this wallet. Sign in again.');
}

export function makeKey(address, now = Date.now()) {
  const e = now + KEY_MS;
  const payload = b64u(JSON.stringify({ a: checksum(address), e }));
  return { key: `ab_${payload}.${b64u(hmac(`ab_${payload}`))}`, exp: new Date(e).toISOString() };
}

const BAD = { ok: false, code: 'bad_session', message: 'This sign-in is not valid. Sign in with your wallet again.' };
export function readKey(key) {
  const m = /^ab_([A-Za-z0-9_-]{10,400})\.([A-Za-z0-9_-]{20,100})$/.exec(String(key || '').trim());
  if (!m) return BAD;
  const want = hmac(`ab_${m[1]}`);
  const got = Buffer.from(m[2], 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return BAD;
  let p;
  try { p = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { p = null; }
  if (!p || !isAddress(p.a || '') || typeof p.e !== 'number') return BAD;
  if (Date.now() > p.e) return { ok: false, code: 'session_expired', message: 'Your sign-in has expired. Sign in with your wallet again.' };
  return { ok: true, address: checksum(p.a), exp: new Date(p.e).toISOString() };
}

export function sessionOf(req) {
  const raw = String((req.headers && req.headers.authorization) || '').trim();
  if (!raw) return null;
  const m = /^Bearer\s+(ab_\S+)$/i.exec(raw);
  if (!m) throw new HttpError(401, 'bad_session', 'Send the sign-in as Authorization: Bearer ab_...');
  const k = readKey(m[1]);
  if (!k.ok) throw new HttpError(401, k.code, k.message);
  return k;
}

// ------------------------------------------------------------------ X account links

const xPath = (authorId) => `links/x/${String(authorId).replace(/\D/g, '')}.json`;
const wPath = (address) => `links/w/${String(address).toLowerCase()}.json`;
const codePath = (code) => `links/code/${code}.json`;

export async function newLinkCode(address, handle, now = Date.now()) {
  if (!isAddress(address || '')) throw new HttpError(400, 'bad_address', 'address must be 0x followed by 40 hex characters.');
  const h = String(handle || '').trim().replace(/^@/, '');
  if (!HANDLE_RE.test(h)) throw new HttpError(400, 'bad_handle', 'Write your X username: letters, numbers and _ only, at most 15 characters.');
  const exp = now + CODE_MS;
  for (let i = 0; i < 5; i++) {
    let code = '';
    for (let j = 0; j < 8; j++) code += CODE_CHARS[randomInt(CODE_CHARS.length)];
    if (await createJson(codePath(code), { address: checksum(address), handle: h.toLowerCase(), exp, at: new Date(now).toISOString() })) {
      return { code, exp: new Date(exp).toISOString(), handle: h };
    }
  }
  throw new HttpError(503, 'store_busy', 'No link code could be made. Try again in a minute.');
}

/** Reads and removes a link code (peek: leaves it); null when it is unknown or expired. */
export async function takeLinkCode(code, now = Date.now(), { peek = false } = {}) {
  const c = String(code || '').toUpperCase();
  if (!CODE_RE.test(c)) return null;
  const cur = await readJson(codePath(c));
  if (!cur) return null;
  if (!peek) await removeJson(codePath(c));
  const v = cur.value || {};
  if (!isAddress(v.address || '') || !(Number(v.exp) > now)) return null;
  return { address: checksum(v.address), handle: String(v.handle || '').toLowerCase(), exp: Number(v.exp) };
}

export async function linkOf(authorId) {
  if (!/^\d{1,25}$/.test(String(authorId || ''))) return null;
  const cur = await readJson(xPath(authorId));
  return cur && cur.value && isAddress(cur.value.address || '') ? cur.value : null;
}

export async function linkOfWallet(address) {
  if (!isAddress(address || '')) return null;
  const cur = await readJson(wPath(address));
  return cur && cur.value && cur.value.authorId ? cur.value : null;
}

/** Links an X account to a wallet, dropping the account's old wallet and the wallet's old account. */
export async function saveLink({ authorId, user, address }, now = Date.now()) {
  const at = new Date(now).toISOString();
  const [oldX, oldW] = await Promise.all([linkOf(authorId), linkOfWallet(address)]);
  if (oldX && oldX.address.toLowerCase() !== address.toLowerCase()) {
    const w = await linkOfWallet(oldX.address);
    if (w && String(w.authorId) === String(authorId)) await removeJson(wPath(oldX.address));
  }
  if (oldW && String(oldW.authorId) !== String(authorId)) {
    const x = await linkOf(oldW.authorId);
    if (x && x.address.toLowerCase() === address.toLowerCase()) await removeJson(xPath(oldW.authorId));
  }
  await writeJson(xPath(authorId), { authorId: String(authorId), user: user || null, address: checksum(address), at });
  await writeJson(wPath(address), { authorId: String(authorId), user: user || null, at });
  return { authorId: String(authorId), user: user || null, address: checksum(address), at };
}

export async function removeLink(address) {
  const w = await linkOfWallet(address);
  if (!w) return false;
  const x = await linkOf(w.authorId);
  if (x && x.address.toLowerCase() === address.toLowerCase()) await removeJson(xPath(w.authorId));
  await removeJson(wPath(address));
  return true;
}

/** "link ABCD2345" -> the code, else null. */
export function linkRequest(text) {
  const m = /^link\s+([A-Za-z0-9]{8})(?![A-Za-z0-9])/i.exec(String(text || '').trim());
  if (!m) return null;
  const c = m[1].toUpperCase();
  return CODE_RE.test(c) ? c : null;
}
