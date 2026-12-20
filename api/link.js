// /api/link: link an X account to the signed-in wallet, so a reply from that account can launch a coin for that wallet.
// Needs Authorization: Bearer ab_... (from /api/auth).
//   POST { handle }        -> { code, handle, exp, text, intent }   post `text` from that X account within 30 minutes;
//                             the X worker (api/x-run.js) reads it, checks the author is @handle and links the account
//   POST { unlink: true }  -> { ok: true, removed }
//   GET                    -> { link: { user, at } | null, handle }
import { sessionOf, newLinkCode, linkOfWallet, removeLink, HANDLE_RE } from './_gate.mjs';
import { send, fail, failWith, guardOrigin, readBody } from './_util.mjs';

const codes = new Map(); // wallet -> [ms]  (at most 6 codes an hour per wallet, per instance)
export const xHandle = () => String(process.env.X_HANDLE || '').replace(/^@/, '').trim() || null;

export default async function handler(req, res) {
  try {
    if (req.method !== 'GET' && req.method !== 'POST') return fail(res, 405, 'method', 'Use GET or POST.');
    guardOrigin(req);
    const s = sessionOf(req);
    if (!s) return fail(res, 401, 'no_session', 'Connect your wallet and sign in first.');
    if (req.method === 'GET') {
      const l = await linkOfWallet(s.address);
      return send(res, 200, { link: l ? { user: l.user || null, at: l.at || null } : null, handle: xHandle() });
    }
    const body = await readBody(req);
    if (body.unlink === true) return send(res, 200, { ok: true, removed: await removeLink(s.address) });
    const handle = String(body.handle || '').trim().replace(/^@/, '');
    if (!HANDLE_RE.test(handle)) return fail(res, 400, 'bad_handle', 'Write your X username: letters, numbers and _ only, at most 15 characters.');
    const bot = xHandle();
    if (!bot || process.env.X_DRY === '1') return fail(res, 503, 'x_off', 'Launching by reply is not switched on yet.');
    const k = s.address.toLowerCase();
    const recent = (codes.get(k) || []).filter((t) => Date.now() - t < 3600_000);
    if (recent.length >= 6) return fail(res, 429, 'rate_limited', 'Too many link codes this hour. Try again later.');
    recent.push(Date.now());
    codes.set(k, recent);
    const c = await newLinkCode(s.address, handle);
    const text = `@${bot} link ${c.code}`;
    send(res, 200, { code: c.code, handle: c.handle, exp: c.exp, text, intent: `https://x.com/intent/post?text=${encodeURIComponent(text)}` });
  } catch (e) {
    failWith(res, e);
  }
}
