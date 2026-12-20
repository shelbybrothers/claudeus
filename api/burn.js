// /api/burn: launch credits. Burning the house token buys launches by reply: every 10,000 burned is one launch.
//   GET                                      -> { rule }                       the token, the amount, the burn address
//   GET  with Authorization: Bearer ab_...   -> { rule, credits, link }        this wallet's burns and credits
//   POST { tx } with the same header         -> { tokens, credits }            counts one burn transaction, once
// The wallet burns by itself (a transfer to the burn address); this only reads the chain to confirm it.
import { sessionOf, linkOfWallet } from './_gate.mjs';
import { burnRule, claimBurn, creditsOf } from './_credits.mjs';
import { send, fail, failWith, guardOrigin, readBody } from './_util.mjs';

const tries = new Map(); // wallet -> [ms]  (at most 20 claims an hour per wallet, per instance)

export default async function handler(req, res) {
  try {
    if (req.method !== 'GET' && req.method !== 'POST') return fail(res, 405, 'method', 'Use GET or POST.');
    guardOrigin(req);
    const s = sessionOf(req);
    const rule = burnRule();
    if (req.method === 'GET') {
      if (!s) return send(res, 200, { rule });
      const [credits, l] = await Promise.all([creditsOf(s.address), linkOfWallet(s.address).catch(() => null)]);
      return send(res, 200, { rule, credits, link: l ? { user: l.user || null, at: l.at || null } : null });
    }
    if (!s) return fail(res, 401, 'no_session', 'Connect your wallet and sign in first.');
    const k = s.address.toLowerCase();
    const recent = (tries.get(k) || []).filter((t) => Date.now() - t < 3600_000);
    if (recent.length >= 20) return fail(res, 429, 'rate_limited', 'Too many tries this hour. Try again later.');
    recent.push(Date.now());
    tries.set(k, recent);
    const body = await readBody(req);
    send(res, 200, await claimBurn(String(body.tx || '').trim(), s.address));
  } catch (e) {
    failWith(res, e);
  }
}
