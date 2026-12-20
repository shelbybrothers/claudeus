/*
 * GET|POST /api/x-post: posts the launch posts in api/_xqueue.mjs from @claudeusApp, one at a time. Vercel Cron calls
 * it every minute (Authorization: Bearer <CRON_SECRET>); by hand: header x-admin: <ADMIN_SECRET>, ?list=1 shows the
 * queue and what went out without posting anything.
 *
 * - A post goes out when its time has come, at most once (claimed in the store first), and never closer than GAP_MS
 *   to the one before. A post more than LATE_MS late is marked skipped, except the ones that wait for launching to
 *   open: those go out in order once it is open.
 * - Media is fetched from the site and uploaded first. If that fails the claim is released and the next run tries
 *   again; after three tries the post goes out as text.
 * - X_SCHEDULE=0 turns it off. X_DRY (the reply bot's dry run) does not: these posts were asked for by the owner.
 */
import { timingSafeEqual } from 'node:crypto';
import { QUEUE } from './_xqueue.mjs';
import { xKeys, x, XError, uploadImage, uploadVideo } from './_x.mjs';
import { readJson, createJson, writeJson, removeJson } from './_store.mjs';
import { send, fail } from './_util.mjs';

export const config = { maxDuration: 60 };
const GAP_MS = 35 * 60 * 1000;
const LATE_MS = 3 * 3600 * 1000;
const SITE = 'https://www.claudeus.app';
const key = (p) => `x/posts/${p.id}.json`;
const eq = (a, b) => {
  const p = Buffer.from(String(a || '')), q = Buffer.from(String(b || ''));
  return p.length === q.length && p.length > 0 && timingSafeEqual(p, q);
};

async function launchOpen() {
  try {
    const r = await fetch(`${SITE}/api/launches`, { signal: AbortSignal.timeout(8000), headers: { 'cache-control': 'no-cache' } });
    return r.ok ? !!(await r.json()).open : false;
  } catch { return false; }
}

async function media(keys, p, until) {
  const r = await fetch(`${SITE}${p.media}`, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`media ${p.media}: HTTP ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  return p.kind === 'video' ? uploadVideo(keys, bytes, { until }) : uploadImage(keys, bytes, 'image/jpeg');
}

export async function runQueue({ now = Date.now(), list = false } = {}) {
  const keys = xKeys();
  if (!keys || process.env.X_SCHEDULE === '0') return { off: true };
  const done = await Promise.all(QUEUE.map((p) => readJson(key(p)).then((r) => (r && r.value) || null).catch(() => null)));
  const last = Math.max(0, ...done.filter(Boolean).filter((d) => d.status === 'posted').map((d) => Date.parse(d.at) || 0));
  const open = await launchOpen();
  const rows = QUEUE.map((p, i) => ({ id: p.id, at: p.at, needs: p.needs || null, status: done[i] ? done[i].status : 'queued', post: done[i] && done[i].post }));
  if (list) return { open, last: last ? new Date(last).toISOString() : null, rows };
  if (now - last < GAP_MS) return { waiting: 'gap', rows };

  for (let i = 0; i < QUEUE.length; i++) {
    const p = QUEUE[i], due = Date.parse(p.at);
    if (done[i] || now < due) continue;
    if (p.needs === 'launch-open' && !open) continue;
    if (!p.needs && now - due > LATE_MS) { await createJson(key(p), { status: 'skipped', at: new Date(now).toISOString(), why: 'too late' }).catch(() => {}); continue; }
    if (!(await createJson(key(p), { status: 'claimed', at: new Date(now).toISOString() }))) continue;
    const tries = ((await readJson(`x/posts/${p.id}.tries.json`).catch(() => null))?.value?.n || 0) + 1;
    let mediaId = null, mediaError = null;
    if (p.media) {
      try { mediaId = await media(keys, p, now + 50_000); }
      catch (e) {
        mediaError = String((e && e.message) || e).slice(0, 160);
        if (tries < 3) {
          await writeJson(`x/posts/${p.id}.tries.json`, { n: tries, error: mediaError }).catch(() => {});
          await removeJson(key(p)).catch(() => {});
          return { retry: p.id, tries, error: mediaError };
        }
      }
    }
    try {
      const body = { text: p.text };
      if (mediaId) body.media = { media_ids: [String(mediaId)] };
      const j = await x(keys, 'POST', '/2/tweets', { body });
      const post = j && j.data && j.data.id;
      await writeJson(key(p), { status: 'posted', at: new Date().toISOString(), post, media: !!mediaId, mediaError });
      return { posted: p.id, post, media: !!mediaId };
    } catch (e) {
      const why = e instanceof XError ? e.message : String((e && e.message) || e).slice(0, 160);
      await writeJson(key(p), { status: 'error', at: new Date().toISOString(), why });
      return { error: p.id, why };
    }
  }
  return { nothing: true };
}

export default async function handler(req, res) {
  const auth = String(req.headers.authorization || ''), admin = req.headers['x-admin'];
  const cron = process.env.CRON_SECRET && eq(auth, `Bearer ${process.env.CRON_SECRET}`);
  const byHand = process.env.ADMIN_SECRET && eq(admin, process.env.ADMIN_SECRET);
  if (!cron && !byHand) return fail(res, 401, 'unauthorized', 'This runs from the cron only.');
  try {
    const list = byHand && /[?&]list=1\b/.test(String(req.url || ''));
    send(res, 200, { ok: true, ...(await runQueue({ list })) });
  } catch (e) {
    console.error('[claudeus] x-post', e && e.message);
    fail(res, 500, 'failed', String((e && e.message) || e).slice(0, 200));
  }
}
