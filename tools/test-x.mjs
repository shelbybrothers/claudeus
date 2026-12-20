#!/usr/bin/env node
/*
 * tools/test-x.mjs: launching agents by reply on X, end to end, without X, without the chain and without spending
 * anything. Not shipped.
 *
 *   node tools/test-x.mjs            PASS/FAIL per check, exit 1 on any FAIL
 *
 * A fake X runs on a local port (mentions in, replies out), the store is a temp folder, burn receipts and the
 * launcher are stand-ins, so the real worker (api/x-run.js), sign-in (api/auth.js), link (api/link.js), credits
 * (api/burn.js) and the launch list (api/launches.js) run exactly as they do live.
 */
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';

process.env.CLAUDEUS_DATA_DIR = mkdtempSync(join(tmpdir(), 'claudeus-x-'));
process.env.X_SECOND_POLL = '0';
process.env.X_VIDEOS = '0'; // reply clips are switched on for their own checks at the end
process.env.X_HANDLE = 'agdesk';
process.env.X_USER_ID = '900';
process.env.CRON_SECRET = 'cron-secret-for-tests';
process.env.ADMIN_SECRET = 'admin-secret-for-tests';
process.env.CLAUDEUS_SECRET = 'a-test-secret-long-enough';
for (const k of ['X_API_KEY', 'X_API_SECRET', 'X_ACCESS_TOKEN', 'X_ACCESS_SECRET']) process.env[k] = 'test';
delete process.env.BLOB_READ_WRITE_TOKEN; delete process.env.X_DRY; delete process.env.LAUNCHER_KEY;
process.env.CLAUDEUS_CA = 'none'; // the first checks run as if the token had no address yet

// ---------- the fake X ----------
const posts = [], replies = [], inits = [];
let clipsServed = 0, videoStatusAsked = 0;
let nextId = 1000n, refuseLinks = false;
const fake = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const done = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  // the site's reply clips (no X auth: the worker fetches them from the site)
  const clip = /^\/clips\/([a-z-]+)\.mp4$/.exec(url.pathname);
  if (req.method === 'GET' && clip) {
    if (!['launched-a', 'launched-b', 'howto', 'linked'].includes(clip[1])) { res.writeHead(404); return res.end('no'); }
    clipsServed++; res.writeHead(200, { 'content-type': 'video/mp4' }); return res.end(Buffer.alloc(4096, 7));
  }
  if (!/^OAuth /.test(req.headers.authorization || '')) return done(401, { title: 'Unauthorized' });
  if (req.method === 'GET' && /^\/2\/users\/900\/mentions$/.test(url.pathname)) {
    const since = url.searchParams.get('since_id');
    const data = posts.filter((p) => !since || BigInt(p.id) > BigInt(since));
    const users = [...new Map(data.map((p) => [p.author_id, { id: p.author_id, username: p._user }])).values()];
    return done(200, { data: data.map(({ _user, ...p }) => p), includes: { users }, meta: data.length ? { newest_id: data[data.length - 1].id } : {} });
  }
  if (req.method === 'POST' && url.pathname === '/2/tweets') {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
      const j = JSON.parse(b);
      if (refuseLinks && /https?:\/\//.test(j.text)) return done(403, { detail: 'Crypto addresses are prohibited' });
      const id = String(++nextId); replies.push({ id, to: j.reply.in_reply_to_tweet_id, text: j.text, media: (j.media && j.media.media_ids) || [] }); done(201, { data: { id } });
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/2/media/upload/initialize') {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const j = JSON.parse(b || '{}'); const id = String(++nextId); inits.push({ id, ...j }); done(200, { data: { id } }); });
    return;
  }
  const up = /^\/2\/media\/upload\/(\d+)\/(append|finalize)$/.exec(url.pathname);
  if (req.method === 'POST' && up) {
    req.on('data', () => {});
    req.on('end', () => {
      const video = (inits.find((x) => x.id === up[1]) || {}).media_type === 'video/mp4';
      // X processes a video after the upload: the first answer says "in progress", the status call says done
      done(200, { data: up[2] === 'finalize' && video ? { id: up[1], processing_info: { state: 'in_progress', check_after_secs: 1 } } : { id: up[1] } });
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/2/media/upload' && url.searchParams.get('command') === 'STATUS') { videoStatusAsked++; return done(200, { data: { processing_info: { state: 'succeeded' } } }); }
  done(404, { title: 'Not Found' });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
process.env.X_API_BASE = `http://127.0.0.1:${fake.address().port}`;
const mention = (user, authorId, text) => { const id = String(++nextId); posts.push({ id, text, author_id: String(authorId), _user: user, created_at: new Date().toISOString() }); return id; };
const replyTo = (id) => replies.find((r) => r.to === id) || null;

const { run, forX, clipFor, forgetClipsForTests, default: xRun } = await import('../api/x-run.js');
const { parseLaunch, isLaunch } = await import('../api/_launchcmd.mjs');
const { newLinkCode, linkOf, makeKey } = await import('../api/_gate.mjs');
const credits = await import('../api/_credits.mjs');
const launch = await import('../api/_launch.mjs');
const { default: burnApi } = await import('../api/burn.js');
const { default: launchesApi } = await import('../api/launches.js');
const { default: authApi } = await import('../api/auth.js');
const { default: artApi } = await import('../api/art.js');

const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + String(detail).slice(0, 150) : ''}`); };
function call(handler, { method = 'GET', url = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    const res = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { resolve({ status: this.statusCode, headers: this.headers, body: b, json: (() => { try { return JSON.parse(String(b)); } catch { return null; } })() }); } };
    const req = { method, url, headers: { host: '127.0.0.1:6890', ...headers }, on(ev, fn) { if (ev === 'data' && body) fn(Buffer.from(JSON.stringify(body))); if (ev === 'end') fn(); return this; } };
    void chunks;
    handler(req, res);
  });
}

const alice = privateKeyToAccount(generatePrivateKey()), bob = privateKeyToAccount(generatePrivateKey());
const TOKEN = '0x00000000000000000000000000000000000A6E70';
const topic = (a) => '0x' + '0'.repeat(24) + a.slice(2).toLowerCase();
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const burnTx = (n) => '0x' + n.toString(16).padStart(64, '0');
const receipts = new Map();
const burnOf = (n, from, tokens, { to = credits.DEAD, token = TOKEN, status = '0x1' } = {}) => receipts.set(burnTx(n), { status, blockNumber: '0x10', logs: [{ address: token, topics: [TRANSFER, topic(from), topic(to)], data: '0x' + (BigInt(tokens) * 10n ** 18n).toString(16) }] });
credits.setChainForTests({ receipt: async (tx) => receipts.get(tx) || null });
const sent = [];
let launcherSays = 'launched';
launch.setLauncherForTests({
  address: '0x00000000000000000000000000000000000000AA',
  launch: async (params, opts) => { sent.push({ params, opts }); const n = sent.length; const token = '0x' + n.toString(16).padStart(40, '1'), curve = '0x' + n.toString(16).padStart(40, '2'); if (opts.dry) return { status: 'dry', token, curve }; if (launcherSays === 'failed') return { status: 'failed', why: 'reverted' }; return { status: launcherSays, tx: burnTx(9000 + n), token, curve }; },
  settle: async () => ({ status: 'launched' }),
});

// ---------- pieces ----------
check('the command reader takes the usual ways of writing a launch', parseLaunch('launch Night Owl $OWL').coin.ticker === 'OWL' && parseLaunch('deploy name Night Owl ticker owl').coin.name === 'Night Owl' && isLaunch('please launch x $y') && !isLaunch('gm'));
check('and refuses reserved tickers and names that pass off', !parseLaunch('launch Nvidia $NVDA').ok && !parseLaunch('launch Robinhood Official $RH').ok && !parseLaunch('launch Night Owl').ok);
check('the way the replies show it is read too', parseLaunch('launch Night Owl (OWL)').coin.ticker === 'OWL' && parseLaunch('launch Night Owl OWL').coin.name === 'Night Owl');
check('a reply is plain: no link, no cashtag, short addresses, 280 at most', (() => { const t = forX(`Buy $OWL at https://x.io/a now, wallet ${alice.address} ` + 'word '.repeat(80)); return !/https?:|\$OWL/.test(t) && !t.includes(alice.address) && t.length <= 280; })());

// ---------- closed until the token has an address ----------
let id = mention('alice', 11, '@agdesk launch Night Owl $OWL');
let out = await run();
check('while the token has no address, a launch order gets one plain notice and nothing launches', /not open yet/i.test((replyTo(id) || {}).text || '') && sent.length === 0, (replyTo(id) || {}).text);
id = mention('alice', 11, '@agdesk launch Night Owl $OWL');
out = await run();
check('and only one such notice a day', !replyTo(id) && out.rows.some((r) => r.id === id && r.status === 'skip'));

process.env.CLAUDEUS_CA = TOKEN;

// ---------- link ----------
id = mention('bob', 22, '@agdesk launch Fox Den $FOX');
await run();
check('an account that is not linked is told to link first', /link this X account/i.test((replyTo(id) || {}).text || ''), (replyTo(id) || {}).text);
const code = await newLinkCode(alice.address, 'alice');
id = mention('mallory', 33, `@agdesk link ${code.code}`);
await run();
check('a link code posted from another account links nothing', /made for @alice/i.test((replyTo(id) || {}).text || '') && !(await linkOf('33')));
const code2 = await newLinkCode(alice.address, 'alice');
id = mention('alice', 11, `@agdesk link ${code2.code}`);
await run();
const link = await linkOf('11');
check('the right account posting its code is linked to the wallet', !!link && link.address === alice.address && /Linked/.test((replyTo(id) || {}).text || ''), (replyTo(id) || {}).text);

// ---------- credits ----------
id = mention('alice', 11, '@agdesk launch Night Owl $OWL');
await run();
check('a linked wallet with no burn has no credit: nothing launches', /no launch credit/i.test((replyTo(id) || {}).text || '') && sent.length === 0, (replyTo(id) || {}).text);
burnOf(1, alice.address, 10000);
burnOf(2, bob.address, 10000);
burnOf(3, alice.address, 4000);
burnOf(4, alice.address, 10000, { to: bob.address });
burnOf(5, alice.address, 10000, { token: '0x00000000000000000000000000000000000B0B00' });
burnOf(6, alice.address, 10000, { status: '0x0' });
burnOf(7, alice.address, 25000, { to: '0x0000000000000000000000000000000000000000' });
const key = makeKey(alice.address).key, auth = { authorization: `Bearer ${key}`, origin: 'http://127.0.0.1:6890' };
let r = await call(burnApi, { method: 'POST', headers: auth, body: { tx: burnTx(1) } });
check('a burn of 10,000 by the signed-in wallet is one launch credit', r.status === 200 && r.json.credits.left === 1 && r.json.tokens === 10000, JSON.stringify(r.json));
r = await call(burnApi, { method: 'POST', headers: auth, body: { tx: burnTx(1) } });
check('the same burn counts once', r.status === 409, r.json && r.json.error);
r = await call(burnApi, { method: 'POST', headers: auth, body: { tx: burnTx(2) } });
check('another wallet\'s burn is refused', r.status === 403, r.json && r.json.error);
const bad = [];
for (const n of [4, 5, 6, 99]) bad.push((await call(burnApi, { method: 'POST', headers: auth, body: { tx: burnTx(n) } })).status);
check('a transfer to someone, another token, a reverted or an unknown transaction burn nothing', bad.join() === '400,400,400,404', bad.join());
r = await call(burnApi, { method: 'POST', headers: auth, body: { tx: burnTx(3) } });
check('a smaller burn is kept and adds up', r.status === 200 && r.json.credits.burned === 14000 && r.json.credits.left === 1, JSON.stringify(r.json && r.json.credits));
r = await call(burnApi, { method: 'POST', body: { tx: burnTx(7) }, headers: { origin: 'http://127.0.0.1:6890' } });
check('counting a burn needs a signed-in wallet', r.status === 401);
r = await call(burnApi, { headers: auth });
check('the wallet reads its credits and its linked account', r.status === 200 && r.json.credits.left === 1 && r.json.link && r.json.link.user === 'alice' && r.json.rule.per === 10000, JSON.stringify(r.json));

// ---------- launch ----------
id = mention('alice', 11, '@agdesk launch Night Owl $OWL');
await run();
const lr = replyTo(id) || {};
check('a linked wallet with a credit launches: the reply names the coin and links it on Pons', /Launched Night Owl \(OWL\)/.test(lr.text || '') && /ponsfamily\.com\/launchpad\/0x/.test(lr.text || '') && (lr.media || []).length === 1, lr.text);
check('the coin\'s creator fee goes to the wallet that asked, at 2%', sent.length === 1 && sent[0].params.creatorFeeRecipient === alice.address && sent[0].params.creatorTaxBps === 200 && sent[0].params.symbol === 'OWL' && /a coin launched by reply/.test(sent[0].params.description));
check('the credit is used', (await credits.creditsOf(alice.address)).left === 0);
r = await call(launchesApi);
check('the launch is listed', r.status === 200 && r.json.launches.length === 1 && r.json.launches[0].ticker === 'OWL' && r.json.open === true, JSON.stringify(r.json && r.json.launches));
id = mention('alice', 11, '@agdesk launch Night Owl Two $OWL');
await run();
check('a ticker launches here once', /already been launched/i.test((replyTo(id) || {}).text || '') && sent.length === 1);
id = mention('alice', 11, '@agdesk launch Barn Cat $CAT');
await run();
check('with the credit spent, nothing more launches', /no launch credit/i.test((replyTo(id) || {}).text || '') && sent.length === 1, (replyTo(id) || {}).text);

r = await call(burnApi, { method: 'POST', headers: auth, body: { tx: burnTx(7) } });
check('a burn through the token\'s own burn (to the zero address) counts too: 25,000 on top is three credits', r.status === 200 && r.json.credits.left === 2, JSON.stringify(r.json && r.json.credits));
launcherSays = 'failed';
id = mention('alice', 11, '@agdesk launch Barn Cat $CAT');
await run();
check('a launch that fails says so and gives the credit back', /could not be launched/i.test((replyTo(id) || {}).text || '') && (await credits.creditsOf(alice.address)).left === 2, (replyTo(id) || {}).text);
launcherSays = 'pending';
id = mention('alice', 11, '@agdesk launch Barn Cat $CAT');
await run();
check('a launch not mined in time is not answered yet, and its credit is held', !replyTo(id) && (await credits.creditsOf(alice.address)).left === 1);
launcherSays = 'launched';
await run();
check('the next run settles it and answers then', /Launched Barn Cat \(CAT\)/.test((replyTo(id) || {}).text || ''), (replyTo(id) || {}).text);
refuseLinks = true;
id = mention('alice', 11, '@agdesk launch Pine Marten $PINE');
await run();
check('when X refuses the link, the reply goes out without it', /Launched Pine Marten \(PINE\)/.test((replyTo(id) || {}).text || '') && !/https?:/.test((replyTo(id) || {}).text || ''), (replyTo(id) || {}).text);
refuseLinks = false;
id = mention('alice', 11, '@agdesk launch $Q');
await run();
check('an order that cannot be read gets a hint, and costs nothing', /cannot be read/i.test((replyTo(id) || {}).text || ''), (replyTo(id) || {}).text);
burnOf(8, alice.address, 30000);
await call(burnApi, { method: 'POST', headers: auth, body: { tx: burnTx(8) } });
id = mention('alice', 11, '@agdesk launch Stone Hare $HARE');
await run();
check('three launches a day per account, then a notice', /daily limit/i.test((replyTo(id) || {}).text || ''), (replyTo(id) || {}).text);

// ---------- the rest ----------
id = mention('carol', 44, 'what does @agdesk do?');
await run();
check('anything else that names the account gets the how-to once', /To launch a coin by reply/.test((replyTo(id) || {}).text || ''));
process.env.X_DRY = '1';
const before = replies.length;
id = mention('alice', 11, '@agdesk launch Dry Run $DRY');
out = await run({ dry: true });
check('a dry run composes and posts nothing', replies.length === before && out.dry === true);
delete process.env.X_DRY;
r = await call(xRun, { method: 'POST' });
check('the worker answers only the cron or the admin', r.status === 401);
r = await call(xRun, { method: 'POST', headers: { authorization: 'Bearer cron-secret-for-tests' } });
check('and runs for the cron', r.status === 200 && r.json.ok === true);
r = await call(authApi, { url: `/api/auth?address=${alice.address}`, headers: { origin: 'http://127.0.0.1:6890' } });
check('sign-in hands out a message to sign', r.status === 200 && /claudeus\.com|127\.0\.0\.1/.test(r.json.message) && /Chain ID: 4663/.test(r.json.message));
r = await call(artApi, { url: '/api/art?t=OWL.png' });
check('a coin without a picture gets a drawn logo', r.status === 200 && r.headers['content-type'] === 'image/png' && Buffer.from(r.body).subarray(1, 4).toString() === 'PNG');

// ---------- reply clips: a short video with the reply ----------
delete process.env.X_DRY;
process.env.X_VIDEOS = '1';
process.env.X_CLIP_BASE = `${process.env.X_API_BASE}/clips`;
check('a launch that happened, a link that worked and the how-to each have a clip; a hint or a failure has none',
  /^launched-[ab]$/.test(clipFor({ status: 'launched', id: '1' }) || '') && clipFor({ status: 'link', linked: true, id: '2' }) === 'linked'
  && clipFor({ status: 'notice', reason: 'not linked', id: '3' }) === 'howto' && clipFor({ status: 'refuse', reason: 'no credit', id: '4' }) === 'howto'
  && clipFor({ status: 'hint', id: '5' }) === null && clipFor({ status: 'failed', id: '6' }) === null && clipFor({ status: 'link', linked: false, id: '7' }) === null);
check('launch replies do not all carry the same clip', new Set(['1', '2', '3', '4', '5', '6', '7', '8'].map((k) => clipFor({ status: 'launched', id: k }))).size === 2);
id = mention('dave', 55, 'hey @agdesk how does this work?');
await run();
{
  const rp = replyTo(id) || {};
  const init = inits.find((x) => rp.media && x.id === rp.media[0]) || {};
  check('the how-to reply carries a video, uploaded as tweet_video and waited for', (rp.media || []).length === 1 && init.media_type === 'video/mp4' && init.media_category === 'tweet_video' && init.total_bytes === 4096 && clipsServed >= 1 && videoStatusAsked >= 1, JSON.stringify({ media: rp.media, init }));
}
process.env.X_CLIP_BASE = `${process.env.X_API_BASE}/nowhere`;
forgetClipsForTests();
id = mention('erin', 66, 'so what does @agdesk do then?');
await run();
check('when the clip cannot be had, the reply still goes out, without it', /To launch a coin by reply/.test((replyTo(id) || {}).text || '') && ((replyTo(id) || {}).media || []).length === 0);

forgetClipsForTests(); process.env.X_VIDEOS = '0';
id = mention('fay', 77, '@agdesk what is this?');
await run();
check('a direct question that starts with the handle gets the how-to too', /To launch a coin by reply/.test((replyTo(id) || {}).text || ''));

fake.close();
const failed = results.filter((x) => !x).length;
console.log(`${results.length - failed} of ${results.length} passed.`);
process.exit(failed ? 1 : 0);
