/*
 * api/_x.mjs: the X API with OAuth 1.0a user context (the account's own four keys). Private: never routed.
 * (The X client of the owner's other agents, which runs in production; cards and pictures are left out.)
 *
 *   xKeys()                         the four keys from env, or null when any is missing (X is then off)
 *   oauthHeader(method, url, query, keys, fixed?)   the signed Authorization header
 *   x(keys, method, path, { query, body })          one call; throws XError with the status and X's own words
 *   myId(keys)                      the account's user id: X_USER_ID, else /2/users/me once per instance
 *   mentions(keys, userId, { sinceId, startTime })  new mentions with their parent and quoted posts, oldest first
 *   shape(response)                 X's answer -> [{ id, text, user, authorId, createdAt, replyTo, parent, quoted, ... }]
 *   summons(mention, { meId, handle })              did this post summon the account? -> { ok, followUp, reason }
 *   uploadImage(keys, pngBytes)     uploads one reply card -> media id
 *   reply(keys, toId, text, mediaId?)  posts a reply, with the card when given -> { id }
 *
 * Lessons from running X agents before:
 *  - X accepts at most one cashtag per post, so every reply carries at most one $TICKER.
 *  - A post with a link costs $0.20 against $0.015 without, so replies carry no links (and no bare domains).
 *  - X holds posts with crypto addresses from a new app, so addresses are shortened (0x1234...abcd).
 *  - Looking up the account's own id every minute is a paid read: X_USER_ID skips it.
 * X_API_BASE points the client at another server (a fake X in tests).
 */
import crypto from 'node:crypto';

export const xBase = () => (process.env.X_API_BASE || 'https://api.x.com').replace(/\/+$/, '');

export class XError extends Error {
  constructor(status, message, body = null) { super(message); this.status = status; this.body = body; }
  get duplicate() { return this.status === 403 && /duplicate/i.test(this.message); }
  get rateLimited() { return this.status === 429; }
  // a new app may not post a crypto address for its first 7 days: "403 Crypto addresses are prohibited ..."
  get cryptoAddress() { return this.status === 403 && /crypto address/i.test(this.message); }
}

export function xKeys() {
  const k = {
    apiKey: process.env.X_API_KEY,
    apiSecret: process.env.X_API_SECRET,
    accessToken: process.env.X_ACCESS_TOKEN,
    accessSecret: process.env.X_ACCESS_SECRET,
  };
  return Object.values(k).every((v) => typeof v === 'string' && v.trim()) ? k : null;
}

// ------------------------------------------------------------------ OAuth 1.0a, HMAC-SHA1

const pct = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The Authorization header for one request. query: the URL's query parameters (signed); a JSON body is not. */
export function oauthHeader(method, url, query, keys, fixed = {}) {
  const o = {
    oauth_consumer_key: keys.apiKey,
    oauth_nonce: fixed.nonce || crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: fixed.timestamp || String(Math.floor(Date.now() / 1000)),
    oauth_token: keys.accessToken,
    oauth_version: '1.0',
  };
  const all = { ...query, ...o };
  const base = [method.toUpperCase(), pct(url), pct(Object.keys(all).sort().map((k) => `${pct(k)}=${pct(all[k])}`).join('&'))].join('&');
  o.oauth_signature = crypto.createHmac('sha1', `${pct(keys.apiSecret)}&${pct(keys.accessSecret)}`).update(base).digest('base64');
  return 'OAuth ' + Object.keys(o).sort().map((k) => `${pct(k)}="${pct(o[k])}"`).join(', ');
}

export async function x(keys, method, path, { query = {}, body, timeout = 10000 } = {}) {
  const url = `${xBase()}${path}`;
  const qs = new URLSearchParams(query).toString();
  let r;
  try {
    r = await fetch(qs ? `${url}?${qs}` : url, {
      method,
      headers: { authorization: oauthHeader(method, url, query, keys), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    throw new XError(0, `X could not be reached (${String((e && e.message) || e).slice(0, 120)})`);
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const said = (j && (j.detail || j.title || (j.errors && j.errors[0] && (j.errors[0].message || j.errors[0].detail)))) || `HTTP ${r.status}`;
    throw new XError(r.status, `X ${method} ${path.replace(/\/\d{5,}/g, '/:id')}: ${r.status} ${String(said).slice(0, 200)}`, j);
  }
  return j;
}

// ------------------------------------------------------------------ the account

let meMemo = null;
/** The account's own user id. X_USER_ID when set (no paid read); else one /2/users/me per instance. */
export async function myId(keys) {
  const env = String(process.env.X_USER_ID || '').trim();
  if (/^\d{1,25}$/.test(env)) return env;
  if (meMemo) return meMemo;
  const j = await x(keys, 'GET', '/2/users/me');
  if (!j || !j.data || !j.data.id) throw new XError(502, 'X did not say who this account is.');
  meMemo = String(j.data.id);
  console.warn(`[claudeus] Set X_USER_ID=${meMemo} to skip this lookup.`);
  return meMemo;
}

// ------------------------------------------------------------------ mentions

export const MENTION_QUERY = Object.freeze({
  max_results: '100',
  expansions: 'referenced_tweets.id,author_id,referenced_tweets.id.author_id,attachments.media_keys',
  'tweet.fields': 'created_at,conversation_id,referenced_tweets,author_id,note_tweet,text,in_reply_to_user_id,attachments',
  'user.fields': 'username,profile_image_url',
  'media.fields': 'url,type',
});

const fullText = (t) => (t && t.note_tweet && typeof t.note_tweet.text === 'string' && t.note_tweet.text) || (t && t.text) || '';
const byId = (a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0);

/** A post's photo URL, else its author's profile picture at 400x400, else null (when X sent neither). */
function logoOf(t, user, media) {
  const keys = (t && t.attachments && Array.isArray(t.attachments.media_keys)) ? t.attachments.media_keys : [];
  const photo = keys.map((k) => media.get(k)).find((x) => x && x.type === 'photo' && x.url);
  if (photo) return photo.url;
  const pic = String((user && user.profile_image_url) || '');
  return pic ? pic.replace('_normal.', '_400x400.') : null;
}

/** X's mentions answer (data + includes) as plain mention objects, oldest first. */
export function shape(resp) {
  const users = new Map(((resp && resp.includes && resp.includes.users) || []).map((u) => [u.id, u]));
  const tweets = new Map(((resp && resp.includes && resp.includes.tweets) || []).map((t) => [t.id, t]));
  const media = new Map(((resp && resp.includes && resp.includes.media) || []).map((x) => [x.media_key, x]));
  const post = (t) => (t ? { id: t.id, text: fullText(t).slice(0, 4000), authorId: t.author_id || null, user: (users.get(t.author_id) || {}).username || null } : null);
  return ((resp && resp.data) || []).filter((t) => t && /^\d{1,25}$/.test(String(t.id))).map((t) => {
    const refs = Array.isArray(t.referenced_tweets) ? t.referenced_tweets : [];
    const rep = refs.find((r) => r.type === 'replied_to');
    const quo = refs.find((r) => r.type === 'quoted');
    return {
      id: String(t.id),
      text: fullText(t).slice(0, 4000),
      authorId: t.author_id || null,
      user: (users.get(t.author_id) || {}).username || null,
      createdAt: t.created_at || null,
      conversationId: t.conversation_id || null,
      retweet: refs.some((r) => r.type === 'retweeted') || /^RT @\w+:/.test(String(t.text || '')),
      replyTo: rep ? String(rep.id) : null,
      inReplyToUserId: t.in_reply_to_user_id || null,
      parent: rep ? post(tweets.get(rep.id)) : null,
      quoted: quo ? post(tweets.get(quo.id)) : null,
      logo: logoOf(t, users.get(t.author_id), media),
    };
  }).sort(byId);
}

/**
 * Mentions of the account newer than sinceId (or since startTime on the first run), at most `pages` pages of 100.
 * -> { mentions (oldest first), newestId, reads }
 */
export async function mentions(keys, userId, { sinceId = null, startTime = null, pages = 3 } = {}) {
  const query = { ...MENTION_QUERY };
  if (sinceId) query.since_id = String(sinceId);
  else if (startTime) query.start_time = startTime;
  const data = [];
  const includes = { users: [], tweets: [], media: [] };
  let newestId = null;
  let token = null;
  let reads = 0;
  for (let p = 0; p < pages; p++) {
    const j = await x(keys, 'GET', `/2/users/${userId}/mentions`, { query: token ? { ...query, pagination_token: token } : query });
    reads++;
    data.push(...((j && j.data) || []));
    if (j && j.includes) {
      includes.users.push(...(j.includes.users || []));
      includes.tweets.push(...(j.includes.tweets || []));
      includes.media.push(...(j.includes.media || []));
    }
    const meta = (j && j.meta) || {};
    if (p === 0 && meta.newest_id) newestId = String(meta.newest_id);
    token = meta.next_token || null;
    if (!token) break;
  }
  const list = shape({ data, includes });
  if (!newestId && list.length) newestId = list[list.length - 1].id;
  return { mentions: list, newestId, reads };
}

const HANDLE_AT_START = /^\s*@([A-Za-z0-9_]{1,15})\b/;
const handlesIn = (text) => [...String(text || '').matchAll(/(?:^|[^A-Za-z0-9_])@([A-Za-z0-9_]{1,15})\b/g)].map((m) => m[1].toLowerCase());

/**
 * Did this post summon the account in its own text?
 * X puts the people a reply answers in front of its text ("@alice @thehouse ..."), so a handle there may be X's
 * auto prefix, not the writer's. The prefix of a reply is the parent's author plus every handle in the parent, so:
 *  - a reply to one of our own replies is a follow-up and counts;
 *  - @handle after the leading run of handles counts;
 *  - @handle in the leading run counts when the post is not a reply (nothing to prefix), or the parent neither is
 *    by nor names the account (so X did not put it there), or it stands there twice;
 *  - for a reply whose parent X did not send, it counts only when a command word follows the handles.
 */
export function summons(m, { meId, handle }) {
  const h = String(handle).toLowerCase();
  if (meId && m.authorId === meId) return { ok: false, reason: 'own post' };
  if (m.retweet) return { ok: false, reason: 'retweet' };
  const followUp = !!(m.replyTo && ((m.parent && meId && m.parent.authorId === meId) || (!m.parent && meId && m.inReplyToUserId === meId)));
  const lead = [];
  let rest = String(m.text || '');
  for (let k; (k = HANDLE_AT_START.exec(rest));) { lead.push(k[1].toLowerCase()); rest = rest.slice(k[0].length); }
  if (handlesIn(rest).includes(h)) return { ok: true, followUp };
  if (followUp) return { ok: true, followUp };
  if (!lead.includes(h)) return { ok: false, reason: 'not summoned' };
  if (!m.replyTo) return { ok: true, followUp };
  if (m.parent) {
    const prefix = new Set([m.parent.user, ...handlesIn(m.parent.text)].filter(Boolean).map((s) => String(s).toLowerCase()));
    if (!prefix.has(h) || lead.filter((x) => x === h).length > 1) return { ok: true, followUp };
    return { ok: false, reason: 'handle only in the auto reply prefix' };
  }
  return /[A-Za-z0-9]/.test(rest) ? { ok: true, followUp } : { ok: false, reason: 'handle only in the auto reply prefix' };
}

// ------------------------------------------------------------------ posting

/** Upload one PNG (a reply card) and return the media id to attach. */
export async function uploadImage(keys, bytes, type = 'image/png') {
  const id = (await x(keys, 'POST', '/2/media/upload/initialize', { body: { media_type: type, total_bytes: bytes.length, media_category: 'tweet_image' } })).data.id;
  const url = `${xBase()}/2/media/upload/${id}/append`;
  const form = new FormData();
  form.append('segment_index', '0');
  form.append('media', new Blob([bytes], { type }), type === 'image/png' ? 'card.png' : 'image.jpg');
  const r = await fetch(url, { method: 'POST', headers: { authorization: oauthHeader('POST', url, {}, keys) }, body: form, signal: AbortSignal.timeout(20000) }); // a multipart body is not signed
  if (!r.ok) throw new XError(r.status, `X media append: ${(await r.text()).slice(0, 200)}`);
  let info = (await x(keys, 'POST', `/2/media/upload/${id}/finalize`)).data?.processing_info;
  for (let n = 0; info && info.state !== 'succeeded'; n++) {
    if (info.state === 'failed' || n > 10) throw new XError(502, `X could not process the card: ${JSON.stringify(info.error || info.state)}`);
    await new Promise((res) => setTimeout(res, Math.min(5, Math.max(1, info.check_after_secs || 1)) * 1000));
    info = (await x(keys, 'GET', '/2/media/upload', { query: { command: 'STATUS', media_id: id } })).data?.processing_info;
  }
  return String(id);
}

/**
 * Upload one MP4 (a reply clip) and return the media id to attach. Same chunked flow as the card, as a video: X
 * processes a video after the upload, so this waits for it, but never past `until` (the caller's time budget): a
 * clip that is not ready in time throws, and the reply goes out with the drawn card instead.
 */
export async function uploadVideo(keys, bytes, { until = Date.now() + 40_000 } = {}) {
  const CHUNK = 4 * 1024 * 1024; // X takes segments up to 5 MB
  const id = (await x(keys, 'POST', '/2/media/upload/initialize', { body: { media_type: 'video/mp4', total_bytes: bytes.length, media_category: 'tweet_video' } })).data.id;
  const url = `${xBase()}/2/media/upload/${id}/append`;
  for (let at = 0, seg = 0; at < bytes.length; at += CHUNK, seg++) {
    const form = new FormData();
    form.append('segment_index', String(seg));
    form.append('media', new Blob([bytes.subarray(at, at + CHUNK)], { type: 'video/mp4' }), 'clip.mp4');
    const r = await fetch(url, { method: 'POST', headers: { authorization: oauthHeader('POST', url, {}, keys) }, body: form, signal: AbortSignal.timeout(30000) }); // a multipart body is not signed
    if (!r.ok) throw new XError(r.status, `X media append: ${(await r.text()).slice(0, 200)}`);
  }
  let info = (await x(keys, 'POST', `/2/media/upload/${id}/finalize`)).data?.processing_info;
  while (info && info.state !== 'succeeded') {
    if (info.state === 'failed') throw new XError(502, `X could not process the clip: ${JSON.stringify(info.error || info.state)}`);
    const wait = Math.min(5, Math.max(1, info.check_after_secs || 1)) * 1000;
    if (Date.now() + wait > until) throw new XError(504, 'X was still processing the clip when the time for this run ended.');
    await new Promise((res) => setTimeout(res, wait));
    info = (await x(keys, 'GET', '/2/media/upload', { query: { command: 'STATUS', media_id: id } })).data?.processing_info;
  }
  return String(id);
}

/** One reply under a post, with an uploaded card when mediaId is given. -> { id } */
export async function reply(keys, toId, text, mediaId = null) {
  const body = { text, reply: { in_reply_to_tweet_id: String(toId) } };
  if (mediaId) body.media = { media_ids: [String(mediaId)] };
  const j = await x(keys, 'POST', '/2/tweets', { body });
  const id = j && j.data && j.data.id;
  if (!id) throw new XError(502, 'X did not return the new post id.', j);
  return { id: String(id) };
}
