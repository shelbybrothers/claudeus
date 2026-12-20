/*
 * GET|POST /api/x-run: coins launched by reply on X. Vercel Cron calls it every minute with
 * Authorization: Bearer <CRON_SECRET>; by hand: header x-admin: <ADMIN_SECRET>, body { dry?: true, fixture?: X's
 * mentions answer } (a fixture never touches X and stores nothing).
 *
 * 1. Off ({ off }) unless the four X keys and X_HANDLE are set. X_DRY=1: read and compose, never post, never launch,
 *    store nothing.
 * 2. Mentions of @X_HANDLE since the stored since_id (first run: the last 3 minutes), oldest first.
 * 3. Each one is claimed in the store (x/log/<day>/<id>.json, create only) before anything is done, so two runs never
 *    answer the same post. Skipped: own posts, retweets, posts that do not summon the account in their own text.
 * 4. "link CODE" (a code from /api/link, made for that username in the last 30 minutes) links the author's X account
 *    to the wallet that made it.
 * 5. "launch Night Owl $OWL" from a linked account launches that coin on Pons (api/_launch.mjs). It costs one launch
 *    credit: 10,000 CLAUDEUS burned by the linked wallet beforehand (api/_credits.mjs). The coin's creator fee goes to
 *    the linked wallet. A launch that does not happen gives its credit back. A ticker launches here once.
 * 6. Anything else that names the account, and anyone not linked, gets one short notice a day, then silence. A
 *    comment under one of our posts that is not a command and does not name us is left alone.
 * 7. Limits: X_PER_ACCOUNT_DAY (3) launches per account a day, LAUNCH_PER_DAY (50) launches a day, X_PER_DAY (200)
 *    replies of every kind a day.
 * 8. Replies are one post, plain, no cashtag, short addresses. Only a launch that happened carries a link (the coin
 *    on Pons); if X refuses it, the reply goes out again without it.
 * 9. Launches left unmined by an earlier run are settled first, and answered then.
 */
import { timingSafeEqual } from 'node:crypto';
import { linkOf, linkRequest, takeLinkCode, saveLink } from './_gate.mjs';
import { burnRule, creditsOf, useCredit, returnCredit } from './_credits.mjs';
import { isLaunch, parseLaunch, FORMAT } from './_launchcmd.mjs';
import { launcher, launchParams, launchCoin, settle, findLaunch, saveLaunch, pendingLaunches } from './_launch.mjs';
import { draw } from './art.js';
import { xKeys, myId, mentions, shape, summons, reply as postReply, uploadImage, uploadVideo, XError } from './_x.mjs';
import { readJson, createJson, writeJson, updateJson, removeJson, dayOf } from './_store.mjs';
import { send, fail, readBody, short } from './_util.mjs';
import { PONS, CLIPS } from './_lcfg.mjs';

export const config = { maxDuration: 60 };
const PER_PASS = 12;
const BUDGET_MS = 50_000; // the function has 60 s
const START_BY_MS = 26_000; // no new mention starts closer than this to the end of the budget: a launch needs the time
const FIRST_WINDOW = 3 * 60 * 1000;
const concurrency = () => Math.min(8, Math.max(1, Number(process.env.X_CONCURRENCY) || 4));
const perAccountDay = () => Math.max(1, Number(process.env.X_PER_ACCOUNT_DAY) || 3);
const launchesPerDay = () => Math.max(1, Number(process.env.LAUNCH_PER_DAY) || 50);
const perDay = () => Math.max(1, Number(process.env.X_PER_DAY) || 200);
const handle = () => String(process.env.X_HANDLE || '').replace(/^@/, '').trim();
const cardsOn = () => process.env.X_CARDS !== '0';

// ------------------------------------------------------------------ reply clips (a short video with the reply)
// X_VIDEOS=0 turns them off. A clip needs time: the upload, then X processing it. So a reply only gets one while
// VIDEO_NEEDS_MS of the run is left; otherwise, or when anything about the clip fails, the reply goes out with the
// drawn card (launches) or as plain text. A reply is never held back for its video.
const videosOn = () => process.env.X_VIDEOS !== '0';
const VIDEO_NEEDS_MS = 18_000;
let videoUntil = 0; // set at the start of each run: the moment after which no clip is waited for
const clipMemo = new Map();
export const forgetClipsForTests = () => clipMemo.clear();
const pick = (list, key) => (list && list.length ? list[[...String(key)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % list.length] : null);
/** Which clip fits a reply, or null: a launch that happened, a wallet link that worked, and the how-to notices. */
export function clipFor(row) {
  if (!row) return null;
  if (row.status === 'launched') return pick(CLIPS.launched, row.id || row.ticker || '');
  if (row.status === 'link' && row.linked) return pick(CLIPS.linked, row.id || '');
  if (row.status === 'notice' && (row.reason === 'not a command' || row.reason === 'not linked')) return pick(CLIPS.howto, row.id || '');
  if (row.status === 'refuse' && row.reason === 'no credit') return pick(CLIPS.howto, row.id || '');
  return null;
}
async function clipBytes(name) {
  if (clipMemo.has(name)) return clipMemo.get(name);
  const base = String(process.env.X_CLIP_BASE || CLIPS.base).replace(/\/+$/, '');
  const r = await fetch(`${base}/${name}.mp4`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`clip ${name}: HTTP ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length < 1000 || bytes.length > 14 * 1024 * 1024) throw new Error(`clip ${name}: ${bytes.length} bytes`);
  clipMemo.set(name, bytes);
  return bytes;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const eq = (a, b) => {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};
function who(req) {
  const h = req.headers || {};
  const cron = process.env.CRON_SECRET && process.env.CRON_SECRET.length >= 8 && eq(h.authorization, `Bearer ${process.env.CRON_SECRET}`);
  const admin = process.env.ADMIN_SECRET && process.env.ADMIN_SECRET.length >= 8 && eq(h['x-admin'], process.env.ADMIN_SECRET);
  return { cron: !!cron, admin: !!admin };
}

// ------------------------------------------------------------------ the reply text
/** One X post: no markdown, no links or domains, no cashtag, short addresses, at most `max` characters. */
export function forX(text, max = 280) {
  let t = String(text || '')
    .replace(/\*\*|__|`/g, '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\bwww\.\S+/gi, '')
    .replace(/\b[a-z0-9-]+\.(com|xyz|io|ai|org|net|app|so|chat|cloud|bar|me|land|bot|cash)\b(\/\S*)?/gi, 'the Claudeus site')
    .replace(/\b(0x[0-9a-fA-F]{4})[0-9a-fA-F]{32}([0-9a-fA-F]{4})\b/g, '$1...$2')
    .replace(/\$([A-Za-z][A-Za-z0-9]{1,11})\b/g, '$1');
  t = t.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (t.length > max) {
    const cut = t.slice(0, max - 1);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('\n'));
    t = (end > max * 0.55 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '')).trim();
    if (!/[.!?]$/.test(t)) t += '…';
  }
  return t;
}
/** The reply for a launch that happened: the plain text, then the coin's page on Pons (X counts a link as 23). */
const withLink = (text, url) => `${forX(text, 280 - 25)}\n${url}`;

const LEAD = /^(\s*@[A-Za-z0-9_]{1,15}\b)+/;
/** What the author wrote, without the handles X put in front. */
const askedIn = (text) => String(text || '').replace(LEAD, '').replace(/\s+/g, ' ').trim();
const num = (n) => Number(n).toLocaleString('en-US');

// one launch at a time: the launcher's nonces must not race
let chain = Promise.resolve();
const oneAtATime = (fn) => { const next = chain.then(fn, fn); chain = next.catch(() => {}); return next; };

const launchedText = (row) => `Launched ${row.name} (${row.ticker}) on Pons for @${row.user}. ${num(burnRule().per)} ${burnRule().ticker} was burned for it, and its creator fee goes to wallet ${short(row.wallet)}. CA ${row.token}`;

// ------------------------------------------------------------------ one mention
async function answer(m, ctx) {
  const row = { id: m.id, user: m.user, at: new Date().toISOString() };
  const asked = askedIn(m.text);
  const today = ctx.state.today;
  const rule = burnRule();
  const per = num(rule.per);

  // link CODE
  const code = linkRequest(asked);
  if (code) {
    const c = await takeLinkCode(code, Date.now(), { peek: ctx.fixture || ctx.dry });
    const mine = !!(c && c.handle === String(m.user || '').toLowerCase());
    let text;
    if (!c) text = 'That link code is unknown or expired. Make a new one on the Claudeus site (it lasts 30 minutes) and post it from the same account.';
    else if (!mine) text = `That code was made for @${c.handle}. Post it from that account.`;
    else {
      if (ctx.live) await saveLink({ authorId: m.authorId, user: m.user, address: c.address });
      text = `Linked: replies from this account now launch for wallet ${short(c.address)}. Each launch burns ${per} ${rule.ticker}. Order one like this: ${FORMAT}`;
    }
    return { ...row, status: 'link', text: forX(text), linked: mine };
  }

  // one notice a day per account; after that, quiet
  const notice = (text, why, key = m.authorId) => {
    if (today.notices[key]) return { ...row, status: 'skip', reason: `${why}, notice already sent today` };
    today.notices[key] = 1;
    return { ...row, status: 'notice', reason: why, text: forX(text) };
  };

  if (!isLaunch(asked)) {
    // a comment under one of our posts that is not a command and does not name us is left alone
    // (X puts the handles of a thread in front of a reply by itself, so only a reply that names us again counts;
    // a post that is not a reply and starts with our handle is a direct question and gets the how-to)
    if (m.replyTo && !new RegExp(`@${ctx.handle}\\b`, 'i').test(asked)) return { ...row, status: 'skip', reason: 'a comment under our post, not a command' };
    return notice(`To launch a coin by reply: ${FORMAT}. Link this X account to your wallet on the Claudeus site first; each launch burns ${per} ${rule.ticker}.`, 'not a command');
  }

  // closed until the token exists and a launcher is funded: say so plainly, once a day, rather than stay silent
  if (!rule.on) return notice(`Launching by reply is not open yet: ${rule.ticker} has no contract address yet. Nothing was launched and nothing was burned. We will post here when it opens.`, 'launch not open', `L${m.authorId}`);
  if (!launcher()) return notice('Launching by reply is not switched on yet. Nothing was launched and no launch credit was used. We will post here when it opens.', 'no launcher', `L${m.authorId}`);

  const link = await linkOf(m.authorId);
  if (!link) return notice('To launch by reply, link this X account to your wallet first: open Launch on the Claudeus site. It takes one signature and moves no funds.', 'not linked');

  const p = parseLaunch(asked);
  if (!p.ok) return { ...row, status: 'hint', text: forX(`That launch cannot be read: ${p.why}. Write it like this: ${FORMAT}`) };
  const { name, ticker } = p.coin;

  if (await findLaunch({ ticker })) return { ...row, status: 'refuse', text: forX(`${ticker} has already been launched through this account. Pick another ticker. No launch credit was used.`) };

  const used = Number(today.accounts[m.authorId] || 0);
  if (used >= perAccountDay()) return notice(`That is ${perAccountDay()} launches by reply today, the daily limit for one account. No launch credit was used.`, 'account cap', `C${m.authorId}`);
  if (Number(today.launches || 0) >= launchesPerDay()) return notice('Today\'s launches by reply are used up. Try again tomorrow (UTC). No launch credit was used.', 'day cap', `D${m.authorId}`);

  let credits;
  try { credits = await creditsOf(link.address); }
  catch { return { ...row, status: 'requeue', reason: 'the store could not be read' }; }
  if (credits.left < 1) return { ...row, status: 'refuse', reason: 'no credit', text: forX(`Each launch burns ${per} ${rule.ticker}. Wallet ${short(link.address)} has no launch credit: burn ${per} ${rule.ticker} under Launch on the Claudeus site, then reply again. Nothing was launched.`) };

  today.accounts[m.authorId] = used + 1; // taken now, before any wait, so launches running side by side cannot overrun it
  today.launches = Number(today.launches || 0) + 1;
  const giveBack = () => { today.accounts[m.authorId] = used; today.launches = Math.max(0, Number(today.launches || 1) - 1); };

  if (ctx.live && !(await useCredit(link.address, m.id))) { giveBack(); return { ...row, status: 'refuse', reason: 'no credit', text: forX(`Wallet ${short(link.address)} has no launch credit left. Burn ${per} ${rule.ticker} on the Claudeus site, then reply again. Nothing was launched.`) }; }

  // the post's own picture becomes the coin's logo; otherwise one is drawn for the ticker
  const photo = /^https:\/\/pbs\.twimg\.com\/media\//.test(String(m.logo || '')) ? m.logo : null;
  const params = launchParams({ name, ticker, logo: photo, user: m.user, postId: m.id, feeTo: link.address });
  const base = { postId: String(m.id), ticker, name, user: m.user, authorId: m.authorId, wallet: link.address, logo: params.logo, at: row.at };
  let r;
  try { r = await oneAtATime(() => launchCoin(params, { dry: !ctx.live, budgetMs: Math.max(3000, Math.min(20_000, ctx.runEnd - Date.now() - 6000)) })); }
  catch (e) { r = { status: 'failed', why: String((e && e.message) || e).slice(0, 140) }; }

  if (r.status === 'dry') { giveBack(); return { ...row, status: 'dry-launch', coin: p.coin, wallet: link.address, predicted: r.token, text: forX(`Dry run: ${name} (${ticker}) would launch now for wallet ${short(link.address)} and use one launch credit. Nothing was launched.`) }; }
  if (r.status === 'launched' || r.status === 'pending') {
    const saved = { ...base, status: r.status, tx: r.tx, token: r.token || null, curve: r.curve || null, replied: false };
    await saveLaunch(saved).catch(() => {});
    if (r.status === 'pending') return { ...row, status: 'pending', coin: p.coin, wallet: link.address, tx: r.tx }; // answered when it is mined
    return { ...row, status: 'launched', coin: p.coin, wallet: link.address, token: r.token, tx: r.tx, text: withLink(launchedText(saved), PONS.coin(r.token)), plain: forX(`${launchedText(saved)}. Find it on Pons.`), card: ticker, launch: saved };
  }
  // paused or failed: nothing launched, the credit goes back
  giveBack();
  if (ctx.live) await returnCredit(link.address, m.id).catch(() => {});
  return { ...row, status: r.status === 'paused' ? 'paused' : 'failed', reason: r.why, coin: p.coin, wallet: link.address, text: forX(`${name} (${ticker}) could not be launched just now, so nothing was launched and your launch credit is back. Try again in a little while.`) };
}

// ------------------------------------------------------------------ posting one reply
async function post(keys, toId, row, live) {
  if (!live) { row.dry = true; return; }
  let media = null;
  const clip = videosOn() ? clipFor(row) : null;
  if (clip && Date.now() < videoUntil - VIDEO_NEEDS_MS) {
    try { media = await uploadVideo(keys, await clipBytes(clip), { until: videoUntil }); row.clip = clip; }
    catch (e) { row.clipError = String((e && e.message) || e).slice(0, 120); }
  }
  if (!media && row.card && cardsOn()) {
    try { media = await uploadImage(keys, draw(row.card)); } catch (e) { row.cardError = String((e && e.message) || e).slice(0, 120); }
  }
  delete row.card;
  try { row.reply = (await postReply(keys, toId, row.text, media)).id; }
  catch (e) {
    // a young X app is refused posts that carry a full contract address or its link: say it without them
    if (row.plain && e instanceof XError && (e.status === 403 || e.status === 400)) {
      try { row.reply = (await postReply(keys, toId, row.plain, media)).id; row.sentPlain = true; return; } catch (e2) { e = e2; }
    }
    row.status = row.status === 'launched' ? 'launched' : 'error';
    row.replyError = e instanceof XError ? e.message : String(e.message || e).slice(0, 160);
  }
}

// ------------------------------------------------------------------ launches an earlier run left unmined
async function settlePending(keys, live, rows) {
  if (!live) return;
  let list;
  try { list = await pendingLaunches(); } catch { return; }
  for (const l of list.slice(0, 5)) {
    let r;
    try { r = await settle(l.tx); } catch { continue; }
    if (r.status === 'pending') {
      if (Date.now() - Date.parse(l.at) < 30 * 60 * 1000) continue;
      r = { status: 'failed', why: 'never mined' };
    }
    const row = { id: l.postId, user: l.user, at: new Date().toISOString(), settled: true };
    if (r.status === 'launched') {
      const saved = { ...l, status: 'launched', token: r.token || l.token, curve: r.curve || l.curve };
      Object.assign(row, { status: 'launched', token: saved.token, tx: l.tx, text: withLink(launchedText(saved), PONS.coin(saved.token)), plain: forX(`${launchedText(saved)}. Find it on Pons.`), card: l.ticker });
      await post(keys, l.postId, row, true);
      await saveLaunch({ ...saved, replied: !!row.reply }).catch(() => {});
    } else {
      await returnCredit(l.wallet, l.postId).catch(() => {});
      Object.assign(row, { status: 'failed', reason: r.why, text: forX(`${l.name} (${l.ticker}) could not be launched: the transaction did not go through. Nothing was launched and your launch credit is back.`) });
      await post(keys, l.postId, row, true);
      await saveLaunch({ ...l, status: 'failed', replied: !!row.reply }).catch(() => {});
    }
    rows.push(row);
  }
}

// ------------------------------------------------------------------ the run
function normState(s) {
  const st = s && typeof s === 'object' ? { ...s } : {};
  st.since_id = /^\d{1,25}$/.test(String(st.since_id || '')) ? String(st.since_id) : null;
  const d = dayOf();
  if (st.day !== d || !st.today) { st.day = d; st.today = { replies: 0, launches: 0, accounts: {}, notices: {} }; }
  st.today = { replies: Number(st.today.replies) || 0, launches: Number(st.today.launches) || 0, accounts: { ...(st.today.accounts || {}) }, notices: { ...(st.today.notices || {}) } };
  return st;
}

export async function run({ dry = false, fixture = null } = {}) {
  const keys = xKeys();
  const h = handle();
  if (!fixture && (!keys || !h)) return { off: true, reason: !keys ? 'X keys are not set' : 'X_HANDLE is not set' };
  const started = Date.now();
  const meId = fixture ? '0' : await myId(keys);
  const rows = [];
  let read = 0, polls = 0;
  const live = !dry && !fixture;

  await settlePending(keys, live, rows);

  // one look at the mentions: read since the stored since_id, answer side by side, store the new since_id
  async function pass() {
    polls++;
    const cur = fixture ? null : await readJson('x/state.json');
    const state = normState(cur && cur.value);
    let list, newest = null;
    if (fixture) list = shape(fixture);
    else {
      const got = await mentions(keys, meId, state.since_id ? { sinceId: state.since_id } : { startTime: new Date(Date.now() - FIRST_WINDOW).toISOString() });
      list = got.mentions;
      newest = got.newestId;
    }
    read += list.length;
    const ctx = { state, meId, handle: h, fixture: !!fixture, dry: !!dry, live, runEnd: started + BUDGET_MS };
    videoUntil = ctx.runEnd - 3000;
    const mine = [];
    let done = 0;
    async function one(m) {
      if (done >= PER_PASS || Date.now() > ctx.runEnd - START_BY_MS) { mine.push({ id: m.id, status: 'later' }); return; }
      const sm = summons(m, { meId, handle: h || "" });
      if (!sm.ok) { mine.push({ id: m.id, status: 'skip', reason: sm.reason }); return; }
      if (state.today.replies >= perDay()) { mine.push({ id: m.id, status: 'skip', reason: 'day cap' }); return; }
      if (!fixture && !(await createJson(`x/log/${dayOf()}/${m.id}.json`, { id: m.id, user: m.user, at: new Date().toISOString(), status: 'claimed' }))) {
        mine.push({ id: m.id, status: 'skip', reason: 'already handled' });
        return;
      }
      done++;
      let row;
      const t0 = Date.now();
      try { row = await answer(m, ctx); }
      catch (e) { row = { id: m.id, status: 'error', reason: String(e.message || e).slice(0, 160) }; }
      if (row.status === 'requeue') {
        // something could not be read: let the post go, a later run reads it again
        if (!fixture) await removeJson(`x/log/${dayOf()}/${m.id}.json`).catch(() => {});
        mine.push({ ...row, status: 'later' });
        return;
      }
      if (row.text) {
        state.today.replies++;
        await post(keys, m.id, row, live);
        if (row.launch && row.reply) await saveLaunch({ ...row.launch, replied: true }).catch(() => {});
      }
      delete row.launch; delete row.plain;
      row.ms = Date.now() - t0;
      mine.push(row);
      if (!fixture) await writeJson(`x/log/${dayOf()}/${m.id}.json`, row).catch(() => {});
    }
    // oldest first, a few at a time
    const queue = [...list];
    await Promise.all(Array.from({ length: Math.min(concurrency(), queue.length || 1) }, async () => {
      while (queue.length) await one(queue.shift());
    }));
    if (!fixture) {
      // since_id moves past everything read except mentions left for a later run
      const later = mine.filter((r) => r.status === 'later').map((r) => BigInt(r.id));
      const oldest = later.length ? later.reduce((a, b) => (b < a ? b : a)) : null;
      const keep = oldest != null ? (oldest - 1n).toString() : newest || state.since_id;
      await updateJson('x/state.json', (cur2) => {
        const n = normState(cur2);
        n.since_id = keep;
        if (live) n.today = state.today; // a dry run counts nothing
        n.lastRun = new Date().toISOString();
        return n;
      });
    }
    const tally = {};
    for (const r of mine) tally[r.status] = (tally[r.status] || 0) + 1;
    if (list.length || mine.length) console.log(`[claudeus] x-run pass ${polls}: read ${list.length}, ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    rows.push(...mine);
  }

  await pass();
  // a second look half a minute later, so a reply waits about 30 s, not a minute (X_SECOND_POLL=0 turns it off)
  if (!fixture && process.env.X_SECOND_POLL !== '0' && Date.now() - started < 22_000) {
    await sleep(Math.max(0, started + 30_000 - Date.now()));
    await pass();
  }
  rows.sort((a, b) => { const x = BigInt(String(a.id).replace(/\D/g, '') || 0), y = BigInt(String(b.id).replace(/\D/g, '') || 0); return x < y ? -1 : x > y ? 1 : 0; });
  return { ok: true, dry: dry || !!fixture, open: burnRule().on && !!launcher(), read, polls, rows };
}

export default async function handler(req, res) {
  const w = who(req);
  if (!w.cron && !w.admin) return fail(res, 401, 'unauthorized', 'This runs from the cron only.');
  try {
    const body = req.method === 'POST' ? await readBody(req, 512 * 1024) : {};
    const dry = process.env.X_DRY === '1' || (w.admin && body.dry === true);
    send(res, 200, await run({ dry, fixture: w.admin ? body.fixture || null : null }));
  } catch (e) {
    console.error('[claudeus] x-run', e && e.message);
    fail(res, 502, 'x_run', String((e && e.message) || e).slice(0, 200));
  }
}
