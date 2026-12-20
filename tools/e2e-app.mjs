#!/usr/bin/env node
/*
 * tools/e2e-app.mjs (owner: app): /app and /oracle end to end, in headless Chrome, on an anvil fork of Robinhood Chain.
 *
 *   node tools/e2e-app.mjs                                  everything: dev server 6074, forwarder 8670, fork 8673
 *   node tools/e2e-app.mjs --base http://127.0.0.1:6066     another dev server
 *   node tools/e2e-app.mjs --rpc http://127.0.0.1:8673      reuse a fork that is already running (warm)
 *   node tools/e2e-app.mjs --keep                           leave the fork (and a forwarder this run started) up
 *   node tools/e2e-app.mjs --shots /tmp/e2e                 save screenshots of each state there
 *   node tools/e2e-app.mjs --only preview|live|oracle       one part (comma separated)
 *   env: ANVIL_PORT (8673), FORWARDER (http://127.0.0.1:8670, started when nothing answers), CHROME_PORT (9485)
 *
 * What it proves:
 *   preview   /app?rpc=<fork> served a js/config.js with no engine address (the app as it was before the engine
 *             was deployed): every panel renders, quotes are exact (state override), the button
 *             reads Engine Deploys Soon and stays disabled, the wallet connects and disconnects, Your Cycles and Tape
 *             say the engine deploys soon; with js/engine-code.js answering ENGINE_RUNTIME = null the quote is the
 *             mid estimate, labelled as an estimate. No console errors.
 *   live      the engine deployed on the fork, one pool pushed out of line with a big swap, /app?rpc=&engine= with
 *             tools/mock-wallet.js as the wallet (an anvil account holding zero tokens): connect from the nav, select
 *             the stock in Scan, see the open route, Best size, Run Cycle. A wallet rejection shows in plain words and
 *             sends nothing; then the cycle lands: the success state shows the profit of the receipt's Arb event
 *             (checked against the chain here), the caller's balance grew by exactly that, the tx link is there,
 *             and Your Cycles and Tape list it. A route with no gap reads No Gap Right Now; a gap closed by someone
 *             else between quote and click is caught before the wallet is asked to sign. Disconnect works.
 *   oracle    /oracle on the fork: one row per stock, TWAPs, the pushed stock's dispersion, the heat table, no errors.
 */
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : dflt;
};
const BASE = (arg('--base') || 'http://127.0.0.1:6074').replace(/\/+$/, '');
const FORK_RPC = arg('--rpc');
const KEEP = argv.includes('--keep');
const SHOTS = arg('--shots');
const ONLY = (arg('--only') || 'preview,live,oracle').split(',').map((s) => s.trim()).filter(Boolean);
const ANVIL_PORT = Number(process.env.ANVIL_PORT || 8673);
const CHROME_PORT = Number(process.env.CHROME_PORT || 9485);
let FORWARDER = process.env.FORWARDER || 'http://127.0.0.1:8670';
const t00 = Date.now();
const stamp = () => `${((Date.now() - t00) / 1000).toFixed(0)}s`;

let passed = 0;
let failed = 0;
const pass = (name, detail = '') => { passed++; console.log(`PASS ${name}${detail ? `: ${detail}` : ''}`); };
const fail = (name, detail = '') => { failed++; console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`); };
const check = (cond, name, detail = '') => (cond ? pass(name, detail) : fail(name, detail));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const note = (s) => console.log(`  ${stamp()} ${s}`);

const R = await import('../js/rpc.js');
const C = await import('../js/chain.js');
const E = await import('../js/engine.js');
const F = await import('../js/format.js');
const { UNIVERSE, PROTOCOL, USDG, WETH, UNI, RH_TOKEN_CODEHASH, CHAIN } = await import('../js/config.js');
const N_STOCKS = UNIVERSE.length; // from the scan, so a rescan does not break the gates
const { launchChrome, openPage } = await import('./lib/cdp.mjs');

const procs = [];
const started = (p, name) => { procs.push({ p, name }); return p; };

async function jsonRpc(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data });
  return j.result;
}
const up = async (url) => { try { await jsonRpc(url, 'eth_chainId'); return true; } catch { return false; } };
const httpUp = async (url) => { try { const r = await fetch(url, { method: 'HEAD' }); return r.status > 0; } catch { return false; } };

// ------------------------------------------------------------------------------------------------ infrastructure

async function ensureDev() {
  if (await httpUp(`${BASE}/app`)) return;
  const port = new URL(BASE).port || '80';
  note(`starting tools/dev.mjs on ${port}`);
  started(spawn(process.execPath, [join(ROOT, 'tools', 'dev.mjs')], { env: { ...process.env, PORT: port }, stdio: 'ignore' }), 'dev');
  for (let i = 0; i < 40 && !(await httpUp(`${BASE}/app`)); i++) await sleep(250);
  if (!(await httpUp(`${BASE}/app`))) throw new Error(`no dev server at ${BASE}`);
}

async function ensureFork() {
  if (FORK_RPC) {
    if (!(await up(FORK_RPC))) throw new Error(`nothing answers on ${FORK_RPC}`);
    return FORK_RPC;
  }
  const url = `http://127.0.0.1:${ANVIL_PORT}`;
  if (await up(url)) throw new Error(`something already answers on ${url}; stop it or pass --rpc ${url}`);
  if (!(await up(FORWARDER))) {
    const port = new URL(FORWARDER).port;
    note(`starting the forwarder tools/rpc-local.mjs on ${port}`);
    started(spawn(process.execPath, [join(ROOT, 'tools', 'rpc-local.mjs')], { env: { ...process.env, PORT: port, RPC_PACE_MS: '10', RPC_CONCURRENCY: '12', RPC_QUIET: '1' }, stdio: 'ignore' }), 'forwarder');
    for (let i = 0; i < 60 && !(await up(FORWARDER)); i++) await sleep(500);
    if (!(await up(FORWARDER))) throw new Error(`no forwarder on ${FORWARDER}`);
  }
  note(`starting anvil --fork-url ${FORWARDER} on ${ANVIL_PORT}`);
  const a = started(spawn('anvil', ['--fork-url', FORWARDER, '--port', String(ANVIL_PORT), '--silent', '--no-rate-limit', '--timeout', '60000'], { stdio: ['ignore', 'ignore', 'pipe'] }), 'anvil');
  let err = '';
  a.stderr.on('data', (d) => { err += d; });
  for (let i = 0; i < 120 && !(await up(url)); i++) await sleep(500);
  if (!(await up(url))) throw new Error(`anvil did not start: ${err.slice(0, 200)}`);
  return url;
}

async function cleanup() {
  for (const { p, name } of procs.reverse()) {
    if (KEEP && name !== 'dev') { note(`--keep: ${name} left running (pid ${p.pid})`); continue; }
    try { p.kill('SIGTERM'); } catch { /* gone */ }
  }
  await sleep(300);
}

// ------------------------------------------------------------------------------------------------ chain helpers

let url;
let accounts;
const call = (m, p) => jsonRpc(url, m, p);
const bal = async (token, who) => BigInt(await call('eth_call', [{ to: token, data: R.encodeCall('function balanceOf(address) view returns (uint256)', [who]) }, 'latest']));

async function send(from, tx) {
  const hash = await call('eth_sendTransaction', [{ from, ...tx }]);
  for (let i = 0; i < 1200; i++) {
    const r = await call('eth_getTransactionReceipt', [hash]);
    if (r) { if (r.status !== '0x1') throw new Error(`tx reverted: ${JSON.stringify(tx).slice(0, 120)}`); return r; }
    await sleep(250);
  }
  throw new Error(`no receipt for ${JSON.stringify(tx).slice(0, 160)}`);
}

const EXACT_IN = 'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)';
const APPROVE = 'function approve(address spender, uint256 amount) returns (bool)';

// ------------------------------------------------------------------------------------------------ page helpers

const MOCK = readFileSync(join(ROOT, 'tools', 'mock-wallet.js'), 'utf8');

// js/config.js with the engine address taken out: the preview part (the app before the engine exists) has to be
// reproducible now that one is deployed, so the page is served a config that reads as not deployed yet.
const CONFIG_NO_ENGINE = readFileSync(join(ROOT, 'js', 'config.js'), 'utf8')
  .replace(/(export const ENGINE = Object\.freeze\(\{[^}]*?address:\s*)'0x[0-9a-fA-F]{40}'([^}]*?block:\s*)\d+/,
    '$1null$20');

async function newPage(chromePort, { width = 1440, height = 900, wallet = null, runtimeNull = false, noEngine = false } = {}) {
  const page = await openPage({ port: chromePort, width, height, timeout: 120000 });
  if (wallet) {
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__MOCK_WALLET_CONFIG__ = ${JSON.stringify(wallet)};\n${MOCK}` });
  }
  const rewrites = [];
  if (runtimeNull) rewrites.push({ match: /engine-code\.js/, source: 'export const ENGINE_RUNTIME = null;\n' });
  if (noEngine) rewrites.push({ match: /\/js\/config\.js/, source: CONFIG_NO_ENGINE });
  if (rewrites.length) {
    await page.send('Fetch.enable', { patterns: rewrites.map((r) => ({ urlPattern: r.match.source.includes('config') ? '*js/config.js*' : '*engine-code.js*', requestStage: 'Request' })) });
    page.on('Fetch.requestPaused', (p) => {
      const hit = rewrites.find((r) => r.match.test(p.request.url));
      if (!hit) { page.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {}); return; }
      const body = Buffer.from(hit.source).toString('base64');
      page.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'content-type', value: 'text/javascript; charset=utf-8' }, { name: 'cache-control', value: 'no-store' }], body }).catch(() => {});
    });
  }
  return page;
}

async function waitFor(page, fn, args = [], { timeout = 60000, interval = 250, label = 'condition' } = {}) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeout) {
    try { last = await page.eval(fn, ...args); } catch (e) { last = null; }
    if (last) return last;
    await sleep(interval);
  }
  throw new Error(`timed out after ${timeout} ms waiting for ${label}`);
}

const click = (page, sel) => page.eval((s) => { const el = document.querySelector(s); if (!el) return false; el.click(); return true; }, sel);
const text = (page, sel) => page.eval((s) => { const el = document.querySelector(s); return el ? el.textContent.replace(/\s+/g, ' ').trim() : null; }, sel);
const btn = (page) => page.eval(() => { const b = document.querySelector('[data-app="run"]'); return b ? { text: b.textContent.replace(/\s+/g, ' ').trim(), disabled: b.disabled, state: b.dataset.state } : null; });
async function shot(page, name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot(join(SHOTS, `${name}.png`), { fullPage: true });
}
// visible-text and attribute checks the site gates also run: no contract address, no NaN/undefined, no dashes
async function hygiene(page) {
  return page.eval(() => {
    const out = [];
    const ADDR = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
    const allowed = (el) => el && el.closest && el.closest('[data-user-address], [data-shell="ca"]');
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n.nodeValue;
      if (!t || !t.trim() || n.parentElement.closest('script,style')) continue;
      if (ADDR.test(t) && !allowed(n.parentElement)) out.push(`address in text: ${t.trim().slice(0, 60)}`);
      if (/\b(NaN|undefined|Infinity)\b|\[object Object\]/.test(t)) out.push(`junk: ${t.trim().slice(0, 60)}`);
      if (/[–—]/.test(t)) out.push(`dash: ${t.trim().slice(0, 60)}`);
    }
    for (const el of document.querySelectorAll('*')) {
      for (const a of el.attributes) {
        if (ADDR.test(a.value) && !allowed(el)) out.push(`address in ${el.tagName.toLowerCase()}[${a.name}]`);
        if (/\b(NaN|undefined)\b/.test(a.value) && a.name !== 'd' && a.name !== 'points') out.push(`junk in ${el.tagName.toLowerCase()}[${a.name}]=${a.value.slice(0, 40)}`);
      }
    }
    return out.slice(0, 8);
  });
}
const errorsOf = (page) => page.errors.filter((e) => !/favicon/.test(e.url || ''));

// ------------------------------------------------------------------------------------------------ run

let chrome = null;
try {
  await ensureDev();
  url = await ensureFork();
  const chain = Number(BigInt(await call('eth_chainId')));
  check(chain === CHAIN.id, 'fork chain id', `${chain} at ${url}`);
  accounts = (await call('eth_accounts')).map((a) => R.getAddress(a));
  const [deployer, caller, , treasury] = accounts;
  const nvda = UNIVERSE.find((s) => s.symbol === 'NVDA');
  const zero = [await bal(USDG.address, caller), await bal(WETH.address, caller), await bal(nvda.address, caller)];
  check(zero.every((b) => b === 0n), 'wallet account holds no tokens', `anvil account #1: USDG ${zero[0]}, WETH ${zero[1]}, NVDA ${zero[2]} (it pays only gas)`);

  // warm the fork in Node: a cold fork fetches every slot through the forwarder (minutes); the pages use 15 s timeouts
  R.configure({ base: BASE, href: `${BASE}/app?rpc=${encodeURIComponent(url)}`, timeoutMs: 900000 });
  let t = Date.now();
  const u0 = await C.readUniverse();
  check(u0.source === 'live' && u0.stocks.length === N_STOCKS, 'fork warm: universe', `${u0.stocks.length} stocks, ${u0.livePoolCount}/${u0.poolCount} pools live, block ${u0.block}, ${((Date.now() - t) / 1000).toFixed(0)} s`);
  if (ONLY.includes('oracle')) {
    t = Date.now();
    const tw = await C.twapsUsd(u0.stocks, 1800, { ethUsd: u0.ethUsd });
    note(`fork warm: ${tw.size} TWAPs in ${((Date.now() - t) / 1000).toFixed(0)} s`);
  }
  const nv0 = u0.stocks.find((s) => s.symbol === 'NVDA');
  t = Date.now();
  for (const r of nv0.routes.slice(0, 8)) await E.quoteGrid(r, undefined, u0.ethUsd);
  note(`fork warm: NVDA quote grids in ${((Date.now() - t) / 1000).toFixed(0)} s`);

  chrome = await launchChrome({ port: CHROME_PORT });
  const walletCfg = {
    account: caller, chainId: CHAIN.hex, rpcUrl: url, dry: false, authorized: false, persist: false, latencyMs: 10,
    name: 'Test Wallet', rdns: 'com.claudeus.testwallet', uuid: '0b1a7e57-4663-4663-8663-a4b157000001',
    extraWallets: [{ name: 'Refusing Wallet', rdns: 'com.claudeus.refuse' }],
  };

  // ---------------------------------------------------------------------------------------------- preview
  if (ONLY.includes('preview')) {
    // served a config with no engine address, so this is the app exactly as it was before the engine was deployed
    const page = await newPage(CHROME_PORT, { wallet: walletCfg, noEngine: true });
    await page.goto(`${BASE}/app?rpc=${encodeURIComponent(url)}&stock=NVDA`, { settle: 500 });
    const ready = await waitFor(page, () => document.querySelectorAll('[data-app="scan-body"] tr[data-sym]').length, [], { label: 'the scan', timeout: 90000 });
    const pill = await text(page, '[data-app="engine-state"]');
    check(ready === N_STOCKS&& pill === 'Engine preview', 'preview: scan and engine status', `${ready} rows in Scan (hidden tab, rendered), status "${pill}"`);
    await waitFor(page, () => { const q = window.__arbApp.state.quote; return q && q.kind !== 'error' && !window.__arbApp.state.quoting; }, [], { label: 'the preview quote', timeout: 90000 });
    const pv = await page.eval(() => ({
      tab: document.querySelector('.app-tab[aria-selected="true"]').dataset.tab,
      routes: document.querySelectorAll('[data-app="routes"] .route').length,
      note: document.querySelector('[data-app="q-note"]').textContent,
      kind: document.querySelector('[data-app="quote"]').dataset.kind,
      profit: document.querySelector('[data-app="q-profit"]').textContent,
      gas: document.querySelector('[data-bd="gas"]').textContent,
      chart: !!document.querySelector('[data-app="chart"] svg'),
      pools: document.querySelectorAll('[data-app="pools-body"] tr').length,
      mine: document.querySelector('[data-app="mine"]').textContent,
      tape: document.querySelector('[data-app="tape"]').textContent,
      eng: document.querySelector('[data-eng="status"]').textContent,
    }));
    const b = await btn(page);
    check(pv.tab === 'route' && pv.routes > 0 && pv.kind === 'engine' && /Exact quote/.test(pv.note) && /\$/.test(pv.profit) && pv.chart && pv.pools >= 2,
      'preview: exact quote under state override', `NVDA ${pv.routes} routes, gross ${pv.profit} at $1,000, gas ${pv.gas.replace(/\s+/g, ' ')}, curve drawn, ${pv.pools} pools`);
    check(b.text === 'Engine Deploys Soon' && b.disabled, 'preview: Run is Engine Deploys Soon, disabled', `"${b.text}" disabled=${b.disabled}`);
    check(/deploys soon/i.test(pv.mine) && /deploys soon/i.test(pv.tape) && pv.eng === 'Deploys soon', 'preview: Your Cycles, Tape and Engine say deploys soon', `${pv.mine.trim()} | ${pv.tape.trim()}`);
    await click(page, '[data-app="best"]');
    await waitFor(page, () => document.querySelector('[data-app="best"]').textContent === 'Best Size' && !window.__arbApp.state.quoting, [], { label: 'best size', timeout: 90000 });
    const bestTxt = await text(page, '[data-app="q-profit"]');
    pass('preview: Best Size answers', `best size ${await page.eval(() => document.querySelector('[data-app="size"]').value)} -> gross ${bestTxt}`);
    // wallet: the refusing wallet shows its error, the test wallet connects, the chip carries data-user-address
    await click(page, '[data-shell="wallet"]');
    await waitFor(page, () => !document.querySelector('[data-app="wallet-modal"]').hidden && document.querySelectorAll('[data-wallet]').length >= 2, [], { label: 'the wallet list' });
    const names = await page.eval(() => [...document.querySelectorAll('[data-wallet]')].map((b2) => b2.textContent.trim()));
    await page.eval(() => [...document.querySelectorAll('[data-wallet]')].find((b2) => /Refusing/.test(b2.textContent)).click());
    const refused = await waitFor(page, () => { const m = document.querySelector('[data-app="wallet-msg"]'); return m.classList.contains('is-err') && m.textContent; }, [], { label: 'the refusal message' });
    await page.eval(() => [...document.querySelectorAll('[data-wallet]')].find((b2) => /Test Wallet/.test(b2.textContent)).click());
    const chip = await waitFor(page, () => { const b2 = document.querySelector('[data-shell="wallet"]'); return b2.hasAttribute('data-user-address') && b2.textContent; }, [], { label: 'the wallet chip' });
    check(names.length >= 2 && /rejected/i.test(refused) && chip === F.shortAddr(caller), 'preview: wallet list, refusal, connect', `${names.join(', ')}; refusal "${refused}"; chip ${chip}`);
    const b2 = await btn(page);
    check(b2.text === 'Engine Deploys Soon' && b2.disabled, 'preview: still Engine Deploys Soon with a wallet', b2.text);
    await click(page, '.app-tab[data-tab="run"]');
    await sleep(300);
    await shot(page, 'preview-run');
    await click(page, '.app-tab[data-tab="route"]');
    await sleep(400);
    await shot(page, 'preview-route');
    await click(page, '[data-shell="wallet"]');
    await waitFor(page, () => !document.querySelector('[data-app="wallet-pop"]').hidden, [], { label: 'the wallet menu' });
    const menuAddr = await text(page, '[data-app="wallet-addr"]');
    await click(page, '[data-app="wallet-disconnect"]');
    const gone = await waitFor(page, () => { const b3 = document.querySelector('[data-shell="wallet"]'); return !b3.hasAttribute('data-user-address') && b3.textContent === 'Connect'; }, [], { label: 'disconnect' });
    check(menuAddr === caller && gone, 'preview: wallet menu and Disconnect', 'menu shows the address inside data-user-address, chip back to Connect');
    const hyg = await hygiene(page);
    check(hyg.length === 0, 'preview: no address, junk or dash on the page', hyg.join('; ') || 'clean');
    const errs = errorsOf(page);
    check(errs.length === 0, 'preview: no console errors', errs.slice(0, 3).map((e) => `${e.kind} ${e.text}`).join('; ') || 'clean');
    await page.close();

    // the runtime is missing: the quote is the mid estimate, labelled
    const pe = await newPage(CHROME_PORT, { runtimeNull: true, noEngine: true });
    await pe.goto(`${BASE}/app?rpc=${encodeURIComponent(url)}&stock=NVDA`, { settle: 500 });
    await waitFor(pe, () => { const q = window.__arbApp.state.quote; return q && !window.__arbApp.state.quoting && q.kind; }, [], { label: 'the estimate', timeout: 90000 });
    const est = await pe.eval(() => ({
      kind: document.querySelector('[data-app="quote"]').dataset.kind,
      note: document.querySelector('[data-app="q-note"]').textContent,
      meta: document.querySelector('[data-app="chart-meta"]').textContent,
      bd: document.querySelector('[data-app="bd-kind"]').textContent,
      eng: document.querySelector('[data-eng="quotes"]').textContent,
      btn: document.querySelector('[data-app="run"]').textContent,
    }));
    check(est.kind === 'estimate' && /Estimate at mid, not a quote/.test(est.note) && est.meta === 'estimate at mid' && est.bd === 'estimate at mid' && est.eng === 'Mid estimate' && est.btn === 'Engine Deploys Soon',
      'preview without engine code: labelled mid estimate', `"${est.note.slice(0, 60)}..." chart "${est.meta}", engine "${est.eng}"`);
    await shot(pe, 'preview-estimate');
    const errs2 = errorsOf(pe);
    check(errs2.length === 0, 'preview estimate: no console errors', errs2.slice(0, 3).map((e) => `${e.kind} ${e.text}`).join('; ') || 'clean');
    await pe.close();
  }

  // ---------------------------------------------------------------------------------------------- live
  let pushedStock = 'NVDA';
  if (ONLY.includes('live')) {
    const art = join(ROOT, 'contracts', 'out', 'Claudeus.sol', 'Claudeus.json');
    if (!existsSync(art)) throw new Error('contracts/out/Claudeus.sol/Claudeus.json is missing: build the contracts first');
    const bytecode = JSON.parse(readFileSync(art, 'utf8')).bytecode.object;
    const ctor = R.encodeAbi(['address', 'address', 'address', 'bytes32', 'address', 'address', 'uint16'], [UNI.factory, USDG.address, WETH.address, RH_TOKEN_CODEHASH, deployer, treasury, PROTOCOL.feeBps]).slice(2);
    const dep = await send(deployer, { data: bytecode + ctor, gas: '0x1c9c380' });
    const engine = R.getAddress(dep.contractAddress);
    const depBlock = Number(BigInt(dep.blockNumber));
    pass('live: engine deployed on the fork', `block ${depBlock}, gas ${BigInt(dep.gasUsed)}, fee ${PROTOCOL.feeBps} bps, treasury anvil #3`);
    R.configure({ base: BASE, href: `${BASE}/app?rpc=${encodeURIComponent(url)}&engine=${engine}`, timeoutMs: 900000 });

    // push NVDA's WETH 1.00% pool out of line: buy NVDA there with 0.6 WETH
    const router = UNI.swapRouter02;
    const w10000 = nvda.pools.find((p) => p.quote === 'WETH' && p.fee === 10000);
    await send(deployer, { to: WETH.address, data: R.selector('deposit()'), value: R.toHex(20n * 10n ** 18n) });
    await send(deployer, { to: WETH.address, data: R.encodeCall(APPROVE, [router, (1n << 255n)]) });
    const push = async (amt) => send(deployer, { to: router, data: R.encodeCall(EXACT_IN, [[WETH.address, nvda.address, 10000, deployer, amt, 0n, 0n]]), gas: '0x2dc6c0' });
    await push(6n * 10n ** 17n);
    const u1 = await C.readUniverse();
    const s1 = u1.stocks.find((s) => s.symbol === 'NVDA');
    const cands = s1.routes.filter((r) => r.sell.key === 'W10000' && r.midEdgeBps > 0);
    let target = null;
    let nodeBest = null;
    for (const r of cands) {
      const bs = await E.bestSize(r, u1.ethUsd);
      if (bs.ok && bs.profitable && (!nodeBest || bs.profit > nodeBest.profit)) { target = r; nodeBest = bs; }
    }
    check(!!target, 'live: pushed pool opens a route', target ? `NVDA spread ${F.bps(s1.spreadBps, { sign: false })}, ${target.label} mid ${F.bps(target.midEdgeBps)}, Node best size ${F.usd(nodeBest.sizeUsd)} -> gross ${F.usd(nodeBest.profitUsd)}` : 'no profitable route into WETH 1.00%');
    if (!target) throw new Error('no open route after the push');

    const page = await newPage(CHROME_PORT, { wallet: walletCfg });
    await page.goto(`${BASE}/app?rpc=${encodeURIComponent(url)}&engine=${engine}&from=${depBlock}`, { settle: 500 });
    await waitFor(page, (n) => document.querySelectorAll('[data-app="scan-body"] tr[data-sym]').length === n, [N_STOCKS],{ label: 'the scan', timeout: 90000 });
    const pill = await text(page, '[data-app="engine-state"]');
    const row = await page.eval(() => { const tr = document.querySelector('[data-app="scan-body"] tr[data-sym="NVDA"]'); return tr ? { status: tr.querySelector('.c-status').textContent.trim(), edge: tr.querySelector('.c-edge').textContent.trim() } : null; });
    check(pill === 'Engine live' && row && row.status === 'Open', 'live: Scan shows NVDA open', `status "${pill}", NVDA ${row && row.status} ${row && row.edge}`);
    await shot(page, 'live-scan');

    // connect from the nav
    await click(page, '[data-shell="wallet"]');
    await waitFor(page, () => document.querySelectorAll('[data-wallet]').length >= 1, [], { label: 'the wallet list' });
    await page.eval(() => [...document.querySelectorAll('[data-wallet]')].find((b2) => /Test Wallet/.test(b2.textContent)).click());
    const chip = await waitFor(page, () => { const b2 = document.querySelector('[data-shell="wallet"]'); return b2.hasAttribute('data-user-address') && b2.textContent; }, [], { label: 'the wallet chip' });
    check(chip === F.shortAddr(caller), 'live: wallet connected from the nav', `chip ${chip} in data-user-address`);

    // select NVDA in Scan, then the open route
    await click(page, '[data-app="scan-body"] tr[data-sym="NVDA"] button');
    await waitFor(page, () => document.querySelector('.app-tab[aria-selected="true"]').dataset.tab === 'route', [], { label: 'the Route tab' });
    const hasRoute = await page.eval((id) => !!document.querySelector(`[data-route="${id}"]`), target.id);
    if (!hasRoute) await click(page, '[data-app="routes-more"]');
    await page.eval((id) => document.querySelector(`[data-route="${id}"]`).click(), target.id);
    const routeRow = await waitFor(page, (id) => { const b2 = document.querySelector(`[data-route="${id}"]`); return b2 && b2.getAttribute('aria-checked') === 'true' && b2.querySelector('.route__edge').textContent; }, [target.id], { label: 'the route selected' });
    check(/^\+/.test(routeRow), 'live: the open route is listed with a positive edge', `${target.label}: ${routeRow}`);
    await click(page, '[data-app="best"]');
    await waitFor(page, () => document.querySelector('[data-app="best"]').textContent === 'Best Size' && !window.__arbApp.state.quoting && window.__arbApp.state.quote && window.__arbApp.state.quote.best, [], { label: 'best size', timeout: 120000 });
    const runnable = await waitFor(page, () => { const b2 = document.querySelector('[data-app="run"]'); return !b2.disabled && b2.textContent === 'Run Cycle' && b2.textContent; }, [], { label: 'Run Cycle', timeout: 30000 });
    await waitFor(page, () => /\$/.test(document.querySelector('[data-bd="gas"]').textContent), [], { label: 'the gas estimate in dollars', timeout: 30000 });
    const q = await page.eval(() => ({ size: document.querySelector('[data-app="size"]').value, profit: document.querySelector('[data-app="q-profit"]').textContent, receive: document.querySelector('[data-bd="receive"]').textContent, fee: document.querySelector('[data-bd="fee"]').textContent, gas: document.querySelector('[data-bd="gas"]').textContent }));
    check(runnable === 'Run Cycle' && /^\+\$/.test(q.profit), 'live: Best Size then Run Cycle', `size $${q.size}, gross ${q.profit}, fee ${q.fee}, you receive ${q.receive.replace(/\s+/g, ' ')}, gas ${q.gas.replace(/\s+/g, ' ')}`);
    await shot(page, 'live-route');

    // a wallet that rejects: plain words, nothing sent
    await page.eval(() => { window.__mockWallet.config.dry = true; });
    await click(page, '[data-app="run"]');
    const rej = await waitFor(page, () => { const l = document.querySelector('[data-app="run-log"]'); return l.dataset.phase === 'error' && l.textContent; }, [], { label: 'the rejection', timeout: 60000 });
    const sentRej = await page.eval(() => window.__mockWallet.calls.filter((c) => c.method === 'eth_sendTransaction' && c.ok).length);
    check(/You rejected the request in your wallet\./.test(rej) && sentRej === 0, 'live: wallet rejection in plain words', `"${rej.replace(/\s+/g, ' ').match(/You rejected[^.]*\./)}" and no transaction sent`);
    await shot(page, 'live-rejected');
    await page.eval(() => { window.__mockWallet.config.dry = false; });

    // run the cycle
    await waitFor(page, () => { const b2 = document.querySelector('[data-app="run"]'); return !b2.disabled && b2.textContent === 'Run Cycle'; }, [], { label: 'Run Cycle again', timeout: 30000 });
    const start = target.startAddress;
    const before = await bal(start, caller);
    const tBefore = await bal(start, treasury);
    await click(page, '[data-app="run"]');
    const res = await waitFor(page, () => {
      const el = document.querySelector('[data-app="run-result"]');
      const l = document.querySelector('[data-app="run-log"]');
      if (l.dataset.phase === 'error') return { error: l.textContent };
      return el ? { profit: el.dataset.profit, fee: el.dataset.fee, toYou: el.dataset.toYou, hash: el.dataset.hash, big: el.textContent, log: l.textContent, link: !!l.querySelector('a[href*="/tx/"]') } : null;
    }, [], { label: 'the cycle to land', timeout: 180000 });
    if (res.error) throw new Error(`the cycle did not land: ${res.error}`);
    const receipt = await call('eth_getTransactionReceipt', [res.hash]);
    const ev = (receipt.logs || []).filter((l) => l.address.toLowerCase() === engine.toLowerCase()).map(E.decodeArbLog).find(Boolean);
    const after = await bal(start, caller);
    const tAfter = await bal(start, treasury);
    const okEvent = ev && String(ev.profit) === res.profit && String(ev.fee) === res.fee && String(ev.toYou) === res.toYou && ev.caller === caller && ev.to === caller;
    check(receipt.status === '0x1' && okEvent && after - before === ev.toYou && tAfter - tBefore === ev.fee && ev.profit > 0n,
      'live: Run Cycle lands, page shows the Arb event profit', `tx ${F.shortHash(res.hash)}; page "${res.big}"; event profit ${F.units(ev ? ev.profit : 0n, target.startDecimals, 8)} ${target.start}, fee ${F.units(ev ? ev.fee : 0n, target.startDecimals, 8)}, caller +${F.units(after - before, target.startDecimals, 8)} (= toYou), treasury +${F.units(tAfter - tBefore, target.startDecimals, 8)}`);
    check(res.link && /Landed in block/.test(res.log), 'live: success state has the block and the tx link', res.log.replace(/\s+/g, ' ').slice(0, 160));
    await shot(page, 'live-success');
    const lists = await waitFor(page, (h) => {
      const m = document.querySelector(`[data-app="mine"] .app-item[data-hash="${h}"]`);
      const tp = document.querySelector(`[data-app="tape"] .app-item[data-hash="${h}"]`);
      return m && tp ? { mine: m.textContent.replace(/\s+/g, ' ').trim(), tape: tp.textContent.replace(/\s+/g, ' ').trim() } : null;
    }, [res.hash], { label: 'Your Cycles and Tape', timeout: 60000 });
    check(/NVDA/.test(lists.mine) && /to you/.test(lists.mine) && /NVDA/.test(lists.tape), 'live: Your Cycles and Tape list the cycle', `mine "${lists.mine}" | tape "${lists.tape}"`);

    // a route with no gap
    const neg = s1.routes[s1.routes.length - 1];
    await click(page, '.app-tab[data-tab="route"]');
    await page.eval(() => { const m = document.querySelector('[data-app="routes-more"]'); if (!m.hidden && /Show all/.test(m.textContent)) m.click(); });
    await page.eval((id) => document.querySelector(`[data-route="${id}"]`).click(), neg.id);
    const noGap = await waitFor(page, (id) => {
      const q2 = window.__arbApp.state.quote;
      const b2 = document.querySelector('[data-app="run"]');
      return q2 && q2.routeId === id && !window.__arbApp.state.quoting && b2.textContent === 'No Gap Right Now' && b2.disabled && document.querySelector('[data-app="run-note"]').textContent;
    }, [neg.id], { label: 'No Gap Right Now', timeout: 60000 });
    check(!!noGap, 'live: a route with no gap reads No Gap Right Now', `${neg.label} (${F.bps(neg.midEdgeBps)} at mid): "${noGap}"`);

    // a gap that closes between the quote and the click: caught before the wallet signs
    await push(6n * 10n ** 17n);
    await page.eval(() => window.__arbApp.refresh());
    await page.eval((id) => { const m = document.querySelector('[data-app="routes-more"]'); if (!document.querySelector(`[data-route="${id}"]`) && !m.hidden) m.click(); document.querySelector(`[data-route="${id}"]`).click(); }, target.id);
    await sleep(300);
    await click(page, '[data-app="best"]');
    await waitFor(page, () => { const b2 = document.querySelector('[data-app="run"]'); return document.querySelector('[data-app="best"]').textContent === 'Best Size' && !window.__arbApp.state.quoting && !b2.disabled && b2.textContent === 'Run Cycle'; }, [], { label: 'the reopened gap', timeout: 120000 });
    const sentBefore = await page.eval(() => window.__mockWallet.calls.filter((c) => c.method === 'eth_sendTransaction').length);
    // someone else closes it: sell NVDA back into the pushed pool
    const held = await bal(nvda.address, deployer);
    await send(deployer, { to: nvda.address, data: R.encodeCall(APPROVE, [router, (1n << 255n)]) });
    await send(deployer, { to: router, data: R.encodeCall(EXACT_IN, [[nvda.address, WETH.address, 10000, deployer, held, 0n, 0n]]), gas: '0x2dc6c0' });
    await click(page, '[data-app="run"]');
    const closed = await waitFor(page, () => {
      const l = document.querySelector('[data-app="run-log"]');
      const b2 = document.querySelector('[data-app="run"]');
      if (l.dataset.phase === 'error' && /Nothing was sent/.test(l.textContent)) return `log: ${l.textContent.replace(/\s+/g, ' ').slice(-120)}`;
      if (b2.textContent === 'No Gap Right Now') return 'button: No Gap Right Now (the refresh saw it first)';
      return null;
    }, [], { label: 'the closed gap', timeout: 60000 });
    const sentAfter = await page.eval(() => window.__mockWallet.calls.filter((c) => c.method === 'eth_sendTransaction').length);
    check(sentAfter === sentBefore, 'live: a gap closed before the click sends nothing', closed);
    await shot(page, 'live-closed');

    // disconnect
    await click(page, '[data-shell="wallet"]');
    await waitFor(page, () => !document.querySelector('[data-app="wallet-pop"]').hidden, [], { label: 'the wallet menu' });
    await click(page, '[data-app="wallet-disconnect"]');
    await waitFor(page, () => document.querySelector('[data-shell="wallet"]').textContent === 'Connect', [], { label: 'disconnect' });
    const mineAfter = await text(page, '[data-app="mine"]');
    check(/Connect a wallet/.test(mineAfter), 'live: Disconnect clears Your Cycles', mineAfter);
    const hyg = await hygiene(page);
    check(hyg.length === 0, 'live: no address, junk or dash on the page', hyg.join('; ') || 'clean');
    const errs = errorsOf(page);
    check(errs.length === 0, 'live: no console errors', errs.slice(0, 3).map((e) => `${e.kind} ${e.text}`).join('; ') || 'clean');
    await page.close();
    pushedStock = 'NVDA';
  }

  // ---------------------------------------------------------------------------------------------- oracle
  if (ONLY.includes('oracle')) {
    const page = await newPage(CHROME_PORT, { width: 1440, height: 900 });
    await page.goto(`${BASE}/oracle?rpc=${encodeURIComponent(url)}`, { settle: 500 });
    await waitFor(page, (n) => document.querySelectorAll('[data-or="body"] tr[data-sym]').length === n, [N_STOCKS],{ label: 'the oracle table', timeout: 90000 });
    const tw = await waitFor(page, () => {
      const cells = [...document.querySelectorAll('[data-or="body"] td.c-twap')];
      const n = cells.filter((c) => /\$/.test(c.textContent)).length;
      return n >= 40 ? n : null;
    }, [], { label: 'TWAPs', timeout: 90000 });
    const o = await page.eval((sym) => {
      const tr = document.querySelector(`[data-or="body"] tr[data-sym="${sym}"]`);
      const cells = [...tr.querySelectorAll('td')].map((c) => c.textContent.replace(/\s+/g, ' ').trim());
      return { cells, heatRows: document.querySelectorAll('[data-or="heat-body"] tr').length, heatCols: document.querySelectorAll('[data-or="heat-head"] th').length - 1, stats: [...document.querySelectorAll('[data-stat]')].map((s) => s.textContent.trim()).join(' | ') };
    }, pushedStock);
    check(o.heatRows === N_STOCKS&& o.heatCols >= 6, 'oracle: table, TWAPs and heat table', `${tw} of ${N_STOCKS} TWAPs, heat ${o.heatRows} x ${o.heatCols}; ${pushedStock}: ${o.cells.slice(1, 6).join(' / ')}; stats ${o.stats}`);
    await shot(page, 'oracle');
    const hyg = await hygiene(page);
    check(hyg.length === 0, 'oracle: no address, junk or dash on the page', hyg.join('; ') || 'clean');
    const errs = errorsOf(page);
    check(errs.length === 0, 'oracle: no console errors', errs.slice(0, 3).map((e) => `${e.kind} ${e.text}`).join('; ') || 'clean');
    await page.close();
  }
} catch (e) {
  const msg = String((e && e.stack) || e);
  fail('e2e', msg.split('\n').slice(0, 4).join(' | '));
  // Robinhood Chain keeps state for recent blocks only. A fork pins a block, so a slow run (a slow upstream, a
  // warm-up that takes minutes) can outlive it and then every read of that block fails. It is not a site failure.
  if (/historical state .* is not available/.test(msg)) {
    console.log('  the fork pinned a block that the node has since dropped from its state window.');
    console.log('  start a fresh fork (drop --rpc, or restart anvil) and run again.');
  }
} finally {
  if (chrome) await chrome.close();
  await cleanup();
}

console.log(`\ne2e-app: ${passed} passed, ${failed} failed (${stamp()})`);
process.exit(failed ? 1 : 0);
