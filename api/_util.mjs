/*
 * api/_util.mjs: small shared pieces for the Claudeus launch-by-reply functions. Private: never routed.
 */
import { getAddress } from 'viem';

export class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(payload));
}
export const fail = (res, status, code, message) => send(res, status, { error: message, code });
export function failWith(res, e) {
  if (e instanceof HttpError) return fail(res, e.status, e.code, e.message);
  console.error('[claudeus]', e && (e.stack || e.message));
  return fail(res, 500, 'server', 'Something went wrong on our side. Try again.');
}

// Pages that may call the functions from a browser: the site, www, this project's Vercel URLs, local dev.
export const ORIGIN_OK = /^(https:\/\/(www\.)?claudeus\.app|https:\/\/claudeus(-[a-z0-9]+-shelbybrothers-projects)?\.vercel\.app|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/i;
export function guardOrigin(req) {
  const o = req.headers && req.headers.origin;
  if (o && !ORIGIN_OK.test(o)) throw new HttpError(403, 'bad_origin', 'This answers on claudeus.app.');
}

export function readBody(req, max = 32 * 1024) {
  return new Promise((ok, no) => {
    const parse = (t) => { try { ok(t ? JSON.parse(t) : {}); } catch { no(new HttpError(400, 'bad_json', 'Send a JSON body.')); } };
    if (req.body != null) {
      if (typeof req.body === 'string') return parse(req.body);
      if (Buffer.isBuffer(req.body)) return parse(req.body.toString('utf8'));
      return ok(req.body);
    }
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > max) { no(new HttpError(413, 'too_big', 'That is too long.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => parse(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => no(new HttpError(400, 'bad_body', 'The request could not be read.')));
  });
}

export const query = (req) => Object.fromEntries(new URL(req.url || '/', 'http://x').searchParams);
export const isAddress = (a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a.trim());
export const checksum = (a) => getAddress(String(a).trim());
export const short = (a) => (isAddress(a) ? `${a.slice(0, 6)}...${a.slice(-4)}` : String(a || ''));
