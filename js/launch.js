// js/launch.js: the page for launching a coin by reply (/launch). Link an X account to the wallet, burn the house
// token for a launch credit, see what has been launched. The launch itself happens on X: this page never sends one.
// (Ported from the owner's Agentum Cash page; the server side is api/auth.js, link.js, burn.js and launches.js.)
// Rule 3 holds here too: no contract address is printed. The wallet's own address shows inside [data-user-address],
// and a launched coin links to its launch transaction on the explorer.
import { TOKEN, BRAND, CHAIN } from './config.js';
import { rpc, encodeCall, parseFragment } from './rpc.js';
import * as W from './wallet.js';
import { shellReady } from './shell.js';

const $ = (s, r = document) => r.querySelector(s);
const num = (n, dp = 0) => Number(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
const short = (a) => `${a.slice(0, 6)}...${a.slice(-4)}`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const txUrl = (hash) => `${CHAIN.explorer}/tx/${hash}`;
const DEAD = '0x000000000000000000000000000000000000dEaD';
const BALANCE_OF = parseFragment('function balanceOf(address owner) view returns (uint256)');
const BURN = parseFragment('function burn(uint256 amount)');
const TRANSFER = parseFragment('function transfer(address to, uint256 amount) returns (bool)');
const KEY = 'claudeus.signin', PENDING = 'claudeus.burn';
const PER = 10000; // shown until the server says the rule

const state = { account: null, session: null, rule: null, credits: null, link: null, handle: BRAND.xHandle, bal: null, busy: false, open: false, listed: null };
let walletBtn = null;

const say = (id, html, tone = '') => { const el = $(id); el.innerHTML = html; el.className = `lb-say${tone ? ` is-${tone}` : ''}`; };
const store = (k, v) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } };
const load = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const plain = (e) => String((e && e.message) || 'Something went wrong. Try again.');

/* ---------- the session: one free signature, kept for a week in this browser ---------- */
function loadSession() {
  try {
    const s = JSON.parse(load(KEY) || 'null');
    if (s && s.key && s.address && Date.parse(s.exp) > Date.now() + 60000) return s;
  } catch { /* none */ }
  return null;
}
async function api(path, { method = 'GET', body = null } = {}) {
  const headers = {};
  if (state.session) headers.authorization = `Bearer ${state.session.key}`;
  if (body) headers['content-type'] = 'application/json';
  const r = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || `The server answered ${r.status}.`); e.status = r.status; e.code = j.code; throw e; }
  return j;
}

async function connect() {
  try { W.listWallets(); await W.connect(); }
  catch (e) { say('#link-say', esc(plain(e)), 'bad'); }
}

async function signIn() {
  if (state.busy) return;
  if (!state.account) { await connect(); return; }
  state.busy = true;
  try {
    say('#link-say', 'Sign the message in your wallet. It is free.');
    const m = await api(`/api/auth?address=${state.account}`);
    const signature = await W.signMessage(m.message);
    const k = await api('/api/auth', { method: 'POST', body: { address: state.account, signature } });
    state.session = { key: k.key, address: k.address, exp: k.exp };
    store(KEY, JSON.stringify(state.session));
    say('#link-say', '');
    await refresh();
  } catch (e) {
    say('#link-say', esc(plain(e)), 'bad');
  }
  state.busy = false;
  paint();
}

/* ---------- reading ---------- */
async function balanceOf(token, owner) {
  const hex = await rpc('eth_call', [{ to: token, data: encodeCall(BALANCE_OF, [owner]) }, 'latest']);
  return typeof hex === 'string' && /^0x[0-9a-fA-F]+$/.test(hex) ? BigInt(hex) : null;
}
async function refresh() {
  try { const l = await api('/api/launches'); state.open = !!l.open; state.handle = l.handle || BRAND.xHandle; state.rule = l.rule; state.listed = (l.launches || []).length; paintLaunches(l.launches || []); } catch { /* the page still works */ }
  if (state.session) {
    try { const b = await api('/api/burn'); state.rule = b.rule; state.credits = b.credits || null; state.link = b.link || null; }
    catch (e) { if (e.status === 401) { state.session = null; store(KEY, null); } }
  }
  const token = state.rule && state.rule.token;
  if (token && state.account) { try { state.bal = await balanceOf(token, state.account); } catch { state.bal = null; } } else state.bal = null;
  paint();
}

/* ---------- linking ---------- */
async function getCode() {
  const h = $('#handle').value.trim().replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{1,15}$/.test(h)) return say('#link-say', 'Write your X username: letters, numbers and _ only.', 'bad');
  try {
    const c = await api('/api/link', { method: 'POST', body: { handle: h } });
    $('#code-text').textContent = c.text;
    $('#code-post').href = c.intent;
    $('#code-box').hidden = false;
    say('#link-say', `Post that from @${esc(c.handle)}. The account reads it within a minute and links you.`);
  } catch (e) { say('#link-say', esc(plain(e)), 'bad'); }
  return null;
}
async function checkLink() {
  await refresh();
  say('#link-say', state.link ? `Linked as @${esc(state.link.user || 'your account')}.` : 'Not linked yet. It can take a minute after you post.', state.link ? 'good' : '');
}

/* ---------- burning ---------- */
async function claim(tx) {
  const r = await api('/api/burn', { method: 'POST', body: { tx } });
  store(PENDING, null);
  state.credits = r.credits;
  return r;
}
async function burn() {
  if (state.busy || !state.open || !state.rule || !state.rule.on || !state.session || !state.account) return;
  const rule = state.rule, unit = 10n ** BigInt(rule.decimals), amount = BigInt(rule.per) * unit;
  if (state.bal !== null && state.bal < amount) { say('#burn-say', `This wallet holds ${num(Number(state.bal / unit))} $${esc(rule.ticker)}; a launch credit takes ${num(rule.per)}.`, 'bad'); return; }
  state.busy = true; paint();
  try {
    // the token's own burn where it has one (the supply goes down); otherwise a transfer to the burn address
    let data = encodeCall(BURN, [amount]);
    try { await rpc('eth_call', [{ from: state.account, to: rule.token, data }, 'latest']); } catch { data = encodeCall(TRANSFER, [DEAD, amount]); }
    say('#burn-say', `Confirm the burn of ${num(rule.per)} $${esc(rule.ticker)} in your wallet. It cannot be undone.`);
    const tx = await W.sendCall({ to: rule.token, data });
    store(PENDING, tx.hash);
    say('#burn-say', `Burning. <a href="${txUrl(tx.hash)}" target="_blank" rel="noopener noreferrer">See the transaction</a>`);
    const rc = await tx.wait();
    if (rc.status !== 'success') throw new Error(rc.error || 'The burn reverted. Nothing was burned.');
    const r = await claim(tx.hash);
    say('#burn-say', `Burned ${num(r.tokens)} $${esc(rule.ticker)}. You have ${r.credits.left} launch ${r.credits.left === 1 ? 'credit' : 'credits'}.`, 'good');
  } catch (e) {
    say('#burn-say', esc(plain(e)), 'bad');
  }
  state.busy = false;
  await refresh();
}
// a burn that was sent but not yet counted (the tab closed, the chain was slow) is counted on the next visit
async function resume() {
  const tx = load(PENDING);
  if (!tx || !state.session) return;
  try { const r = await claim(tx); say('#burn-say', `Your earlier burn of ${num(r.tokens)} $${esc(state.rule ? state.rule.ticker : TOKEN.symbol)} is counted.`, 'good'); }
  catch (e) { if (e.status === 409 || e.status === 403 || e.status === 400) store(PENDING, null); }
}

/* ---------- painting ---------- */
function paintLaunches(list) {
  $('#l-count').textContent = String(list.length);
  $('#launch-list').innerHTML = list.length
    ? list.map((l) => {
      const label = `${esc(l.name)} (${esc(l.ticker)})`;
      const head = /^0x[0-9a-fA-F]{64}$/.test(String(l.tx || '')) ? `<a href="${txUrl(l.tx)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label;
      return `<li>${head} for @${esc(l.user || 'someone')}, ${esc(String(l.at || '').slice(0, 10))}</li>`;
    }).join('')
    : '<li>Nothing has been launched by reply yet.</li>';
}

function paintWalletBtn() {
  if (!walletBtn) return;
  if (state.account) { walletBtn.textContent = short(state.account); walletBtn.setAttribute('data-user-address', ''); walletBtn.setAttribute('aria-label', 'Disconnect wallet'); }
  else { walletBtn.textContent = 'Connect'; walletBtn.removeAttribute('data-user-address'); walletBtn.removeAttribute('aria-label'); }
}

function paint() {
  const rule = state.rule, signed = Boolean(state.session), per = rule ? rule.per : PER, ticker = rule ? rule.ticker : TOKEN.symbol;
  const unit = rule ? 10n ** BigInt(rule.decimals) : 1n;
  paintWalletBtn();
  $('#mode').textContent = state.open ? 'Open' : 'Not open yet';
  $('#closed').hidden = state.open;
  $('#closed-why').textContent = rule && rule.on
    ? 'The token is live. Burning for launch credits opens together with the launcher, so no burn happens before a credit can be kept and spent. You can link your X account already.'
    : `Launching by reply opens when $${ticker} has a contract address and the launcher is switched on. You can link your X account already.`;
  const signin = $('#signin');
  signin.textContent = !state.account ? 'Connect Wallet' : signed ? 'Signed In' : 'Sign In';
  signin.disabled = signed && Boolean(state.account);
  $('#getcode').disabled = !signed;
  $('#link-state').textContent = state.link ? `linked as @${state.link.user || 'you'}` : 'not linked';
  for (const id of ['#reply-handle', '#r-handle', '#lead-handle']) $(id).textContent = `@${state.handle}`;
  $('#reply-post').href = `https://x.com/intent/post?text=${encodeURIComponent(`@${state.handle} launch Ant Tropic (TROPIC)`)}`;
  $('#b-per').textContent = num(per);
  $('#b-bal').textContent = state.bal !== null && rule ? `${num(Number(state.bal / unit))} $${ticker}` : state.account && rule && rule.on ? 'reading' : 'not read yet';
  $('#b-burned').textContent = state.credits ? `${num(state.credits.burned)} $${ticker}` : 'not read yet';
  $('#b-left').textContent = state.credits ? String(state.credits.left) : 'not read yet';
  $('#credit-state').textContent = state.credits ? `${state.credits.left} ${state.credits.left === 1 ? 'credit' : 'credits'}` : 'no credits';
  const b = $('#burn-act');
  b.textContent = state.busy ? 'Waiting For The Wallet' : `Burn ${num(per)} $${ticker}`;
  // burning waits for the launcher: until it is open the server has no lasting place to keep a credit
  b.disabled = state.busy || !signed || !rule || !rule.on || !state.open;
  paintPipe();
  if (!$('#burn-say').textContent) say('#burn-say', !rule || !rule.on ? `$${esc(ticker)} has no contract address yet, so there is nothing to burn.` : !state.open ? 'Burning opens when the launcher is switched on. Nothing can be burned before then.' : !signed ? 'Sign in above to burn and to see your credits.' : '');
}

/* the pipeline: each step lit from what this page has read; the first one not done yet pulses */
function paintPipe() {
  const rule = state.rule, signed = Boolean(state.session), ticker = rule ? rule.ticker : TOKEN.symbol;
  const left = state.credits ? Number(state.credits.left) || 0 : 0;
  const steps = [
    ['wallet', Boolean(state.account), state.account ? 'connected' : 'not connected'],
    ['signin', signed, signed ? 'signed in' : 'not signed in'],
    ['link', Boolean(state.link), state.link ? `@${state.link.user || 'you'}` : 'not linked'],
    ['credit', left > 0, state.credits ? `${left} ${left === 1 ? 'credit' : 'credits'}` : 'none yet'],
    ['launcher', Boolean(state.open), state.open ? 'open' : rule && rule.on ? 'token live, launcher off' : 'not open yet'],
  ];
  let now = false, done = 0;
  for (const [key, ok, text] of steps) {
    const li = $(`[data-pipe="${key}"]`);
    const isNow = !ok && !now;
    if (isNow) now = true;
    if (ok) done++;
    li.classList.toggle('is-done', ok);
    li.classList.toggle('is-now', isNow);
    li.querySelector('.pipe__state').textContent = text;
    li.setAttribute('aria-label', `${li.querySelector('.pipe__name').textContent}: ${text}`);
  }
  $('#pipe-meta').textContent = `${done} of ${steps.length} ready`;
  $('#pipe-fill').style.width = `${(done / steps.length) * 100}%`;
  $('#m-credits').textContent = state.credits ? String(left) : '--';
  $('#m-burned').textContent = state.credits ? `${num(state.credits.burned)} $${ticker}` : '--';
  $('#m-launches').textContent = state.listed === null ? '--' : String(state.listed);
}

/* ---------- start ---------- */
state.session = loadSession();
paint();
$('#signin').addEventListener('click', signIn);
$('#getcode').addEventListener('click', getCode);
$('#code-check').addEventListener('click', checkLink);
$('#burn-act').addEventListener('click', burn);
W.onChange(({ account }) => {
  const next = account || null;
  if (next === state.account) return;
  state.account = next;
  // a sign-in belongs to one wallet
  if (state.session && (!next || state.session.address.toLowerCase() !== next.toLowerCase())) { state.session = null; state.credits = null; state.link = null; }
  if (!state.session) { const s = loadSession(); if (s && next && s.address.toLowerCase() === next.toLowerCase()) state.session = s; }
  paint();
  refresh().then(resume).then(paint);
});
shellReady.then(() => {
  walletBtn = document.querySelector('[data-shell="wallet"]');
  if (walletBtn) walletBtn.addEventListener('click', () => { if (state.account) W.disconnect(); else connect(); });
  paintWalletBtn();
});
W.listWallets();
W.reconnect().catch(() => {});
refresh();
setInterval(() => { if (!document.hidden && !state.busy) refresh(); }, 30000);
