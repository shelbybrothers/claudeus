// /api/auth: wallet sign-in for launches by reply (linking an X account, burning for launch credits). Nothing is stored.
//   GET  ?address=0x...                      -> { address, message, exp, holder }   the message to personal_sign
//   POST { address, signature }              -> { address, key, exp, holder, link }  key = ab_..., good for 7 days
//   GET  with Authorization: Bearer ab_...   -> { address, exp, holder, link }       who this tab is signed in as
// holder = { on, ok, tokens, min, ticker, unknown } (on false: the token has not launched, every linked wallet passes).
import { signInMessage, verifySignIn, makeKey, sessionOf, holderCheck, linkOfWallet } from './_gate.mjs';
import { send, fail, failWith, guardOrigin, readBody, query, isAddress, checksum } from './_util.mjs';

const linkOut = async (address) => {
  const l = await linkOfWallet(address).catch(() => null);
  return l ? { user: l.user || null, at: l.at || null } : null;
};

export default async function handler(req, res) {
  try {
    if (req.method !== 'GET' && req.method !== 'POST') return fail(res, 405, 'method', 'Use GET or POST.');
    guardOrigin(req);
    const host = req.headers && req.headers.host;
    if (req.method === 'GET') {
      const s = sessionOf(req);
      if (s) {
        const [holder, link] = await Promise.all([holderCheck(s.address), linkOut(s.address)]);
        return send(res, 200, { address: s.address, exp: s.exp, holder, link });
      }
      const a = String(query(req).address || '').trim();
      if (!isAddress(a)) return fail(res, 400, 'bad_address', 'Send ?address=0x... (40 hex characters).');
      const m = signInMessage(a, host);
      return send(res, 200, { address: checksum(a), message: m.message, exp: m.exp, holder: await holderCheck(a) });
    }
    const body = await readBody(req);
    const address = await verifySignIn(String(body.address || '').trim(), String(body.signature || '').trim(), host);
    const { key, exp } = makeKey(address);
    const [holder, link] = await Promise.all([holderCheck(address), linkOut(address)]);
    send(res, 200, { address, key, exp, holder, link });
  } catch (e) {
    failWith(res, e);
  }
}
