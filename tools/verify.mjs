#!/usr/bin/env node
/*
 * tools/verify.mjs: the Claudeus gate suite (SPEC section 7). Headless Chrome over tools/lib/cdp.mjs, one
 * Chrome, parallel tabs, every page at every SPEC width.
 *
 *   node tools/verify.mjs [baseUrl] [--pages=/,/app] [--widths=390,1440] [--only=overflow,dash] [--chrome-port=9486]
 *                         [--jobs=6] [--settle=900] [--query=rpc=http://127.0.0.1:8675] [--json=out.json]
 *                         [--contrast-widths=1440,390] [--strict-rpc] [--rpc-down] [--no-404] [--no-live-token] [--quiet]
 *
 * baseUrl defaults to http://127.0.0.1:6075 (qa's port); when nothing answers there it starts tools/dev.mjs on
 * 6075 and stops it at the end. Pages default to sitemap.xml plus a missing nested path (the 404 page must answer
 * 404 and render). Exit code 1 when any gate fails, 2 when the tool itself cannot run.
 * --rpc-down answers every /api/rpc call with a 503 (CDP request interception): live figures must fall back to
 * the snapshot with its note, never NaN or an empty box, and nothing may throw (SPEC rule 6).
 *
 * Gates (--only takes any of these):
 *   errors    console errors, uncaught exceptions, failed same-origin requests, any third-party request
 *   overflow  page scrolls sideways (scrollWidth > innerWidth) or text is cut at the viewport edge (nav row exempt)
 *   address   0x + 40 hex in text or any attribute, outside [data-user-address] and [data-shell="ca"]
 *   dash      em / en dashes (and figure dash, horizontal bar) in text, title, meta, aria-label, alt, placeholder
 *   emoji     emoji in visible text (a few text symbols are allowed: see EMOJI_ALLOW)
 *   brand     other projects' brand words (list in tools/brand-deny.json, kept out of git) in text, titles, meta, or links to their hosts
 *   junk      NaN, undefined, Infinity, [object Object] in text, attributes or form values (while loading too)
 *   links     every internal href / src / srcset / og:image answers 200, no .html links, #anchors exist,
 *             images load, no mailto / Discord / LinkedIn / javascript: links
 *   alt       img without alt, role="img" without a name
 *   token     $CLAUDEUS buy link and Copy CA in the blank state while TOKEN is blank (clicks do nothing);
 *             plus one run with a simulated live TOKEN: the same controls become a link and a working copy
 *   meta      <title> "Claudeus · <Page>", description, canonical, og / twitter tags, lang, viewport, shell
 *             nav + footer mounted, <main>; og.png exists at 1200 x 630
 *   contrast  text contrast under 4.5:1 (3:1 for large text), sampled over flat grounds (spot checks)
 *   fonts     @font-face failures, text set in a family that has no self-hosted face or did not load
 *   logo      favicon links in <head>, nav and footer planet images from img/brand, and every favicon / brand
 *             file equal to the owner's ~/Experimental/claudeus.png (tools/lib/logo.mjs)
 */
import fs from 'node:fs';
import path from 'node:path';
import { launchChrome, openPage, pool, sleep } from './lib/cdp.mjs';
import { ROOT, BRAND_DENY, WIDTHS, MISSING_PATH, viewportFor, parseArgs, list, sitemapPaths, ownerOf, ownerOfFile, fileForPath, lightMedia } from './lib/site.mjs';
import { ensureDevServer, answers } from './lib/server.mjs';
import { installQa, qaText, qaLayout, qaToken, qaContrast } from './lib/inpage.mjs';
import { checkLogoFiles } from './lib/logo.mjs';
import { pngSize } from './lib/png.mjs';

// 'logo' (the old planet pipeline, tools/brand.mjs) is not in the default run: the Claudeus mark is drawn by
// tools/brand-mark.py from js/mark.js. Add 'logo' back to this list to run that check.
export const GATES = ['errors', 'overflow', 'address', 'dash', 'emoji', 'brand', 'junk', 'links', 'alt', 'token', 'meta', 'contrast', 'fonts'];
// Text symbols that are Extended_Pictographic but render as plain glyphs (SPEC's own "Read The Docs" arrow,
// the footer copyright): (c) (R) TM, play / reverse triangles, arrows, small squares, check marks, diamond.
export const EMOJI_ALLOW = String.fromCodePoint(
  0x00a9, 0x00ae, 0x2122, 0x25b6, 0x25c0, 0x2194, 0x2195, 0x2196, 0x2197, 0x2198, 0x2199,
  0x25aa, 0x25ab, 0x25fb, 0x25fc, 0x2611, 0x2714, 0x2666, 0x2b05, 0x2b06, 0x2b07, 0x27a1,
);

const args = parseArgs(process.argv.slice(2));
const t0 = Date.now();
const only = list(args.only);
for (const g of only) if (!GATES.includes(g)) { console.error(`unknown gate "${g}". Gates: ${GATES.join(', ')}`); process.exit(2); }
const gates = Object.fromEntries(GATES.map((g) => [g, !only.length || only.includes(g)]));
const widths = list(args.widths).map(Number).filter(Boolean);
if (!widths.length) widths.push(...WIDTHS);
const primary = widths.includes(1440) ? 1440 : widths[widths.length - 1];
const contrastWidths = list(args['contrast-widths']).map(Number).filter((w) => widths.includes(w));
if (!contrastWidths.length) contrastWidths.push(...[1440, 390].filter((w) => widths.includes(w)));
if (!contrastWidths.length) contrastWidths.push(primary);
const port = Number(args['chrome-port'] || 9486);
const jobsN = Math.max(1, Number(args.jobs || 6));
const settleMs = Number(args.settle ?? 900);
const query = typeof args.query === 'string' ? args.query.replace(/^\?/, '') : '';
const pages = list(args.pages).map((p) => (p.startsWith('/') ? p : `/${p}`));
if (!pages.length) {
  pages.push(...sitemapPaths());
  if (!args['no-404']) pages.push(MISSING_PATH);
}

let dev = null;
let base = args._[0] || args.base;
if (base && typeof base === 'string') {
  base = base.replace(/\/+$/, '');
  if (!(await answers(`${base}/robots.txt`, 4000))) { console.error(`nothing answers at ${base}`); process.exit(2); }
} else {
  dev = await ensureDevServer(6075);
  base = dev.base;
}
const origin = new URL(base).origin;
const urlFor = (p) => `${base}${p}${query ? `${p.includes('?') ? '&' : '?'}${query}` : ''}`;

const findings = [];        // { page, width, gate, msg, detail, sel, zone, owner, hidden, phase }
const addF = (page, width, f) => {
  const zoneOwner = f.zone === 'nav' || f.zone === 'footer' ? 'shell' : null;
  findings.push({ page, width, owner: f.owner || zoneOwner || ownerOf(page === MISSING_PATH ? '/404' : page), ...f });
};

// ------------------------------------------------------------------ pages that do not exist yet
const livePages = [];
for (const p of pages) {
  const missing = p === MISSING_PATH;
  let status = 0, type = '';
  try {
    const res = await fetch(urlFor(p), { redirect: 'manual' });
    status = res.status;
    type = res.headers.get('content-type') || '';
    await res.arrayBuffer();
  } catch (e) { status = 0; }
  if (missing) {
    if (status !== 404) addF(p, 'all', { gate: 'errors', msg: `a missing path answers ${status}, want 404` });
    if (!/text\/html/.test(type)) addF(p, 'all', { gate: 'errors', msg: `a missing path answers plain "${type.split(';')[0]}": 404.html is not built yet` });
    else livePages.push(p);
  } else if (status !== 200) {
    const file = fileForPath(p);
    if (status === 404 && file) addF(p, 'all', { gate: 'errors', msg: `page answers 404 although ${file} exists (the dev server hides it: a .vercelignore rule matches the URL ${p}; tools/dev.mjs)`, owner: 'lead' });
    else addF(p, 'all', { gate: 'errors', msg: `page answers ${status || 'nothing'}${status === 404 ? ' (not built yet?)' : ''}` });
  } else livePages.push(p);
}

console.log(`verify ${base}  pages ${livePages.length}/${pages.length}  widths ${widths.join(',')}  gates ${only.length ? only.join(',') : 'all'}  chrome :${port}  jobs ${jobsN}`);

const chrome = await launchChrome({ port });
const urlRecords = [];      // { page, width, raw, abs, attr, tag, sel, zone }
const idsByPage = new Map();
const cfgText = (phase) => ({ gates: { address: gates.address, dash: gates.dash, emoji: gates.emoji, brand: gates.brand, junk: gates.junk }, emojiAllow: EMOJI_ALLOW, phase, brandText: BRAND_DENY.text, brandHosts: BRAND_DENY.hosts });
const anyText = gates.address || gates.dash || gates.emoji || gates.brand || gates.junk;
const needLayout = gates.overflow || gates.alt || gates.meta || gates.logo || gates.fonts || gates.links;
let contrastSampled = 0;

async function rpcDown(tab) {
  await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/rpc*', requestStage: 'Request' }] });
  tab.on('Fetch.requestPaused', (ev) => {
    tab.send('Fetch.fulfillRequest', {
      requestId: ev.requestId, responseCode: 503,
      responseHeaders: [{ name: 'content-type', value: 'application/json' }],
      body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'qa: rpc down' } })).toString('base64'),
    }).catch(() => {});
  });
}

function pageErrors(p, w, tab, docStatus) {
  const missing = p === MISSING_PATH;
  for (const r of tab.requests.values()) {
    let u;
    try { u = new URL(r.url); } catch { continue; }
    if (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'about:' || u.protocol === 'chrome-extension:') continue;
    const rel = `${u.pathname}${u.search}`;
    if (u.origin !== origin) {
      addF(p, w, { gate: 'errors', msg: `third-party request ${u.host}${u.pathname}${r.blocked ? ` (blocked: ${r.blocked})` : ''}`, owner: ownerOf(p) });
      continue;
    }
    if (r.type === 'Document' && missing && r.status === 404) continue;
    const isRpc = u.pathname.startsWith('/api/');
    const bad = (r.failed && !r.canceled && r.errorText !== 'net::ERR_ABORTED') || (r.status && r.status >= 400);
    if (!bad) continue;
    const what = r.status && r.status >= 400 ? `${r.status}` : r.errorText || 'failed';
    if (isRpc && !args['strict-rpc'] && (!r.status || r.status === 400 || r.status === 429 || r.status >= 500)) {
      addF(p, w, { gate: 'errors-warn', msg: `${what} from ${u.pathname} (RPC retries are expected; --strict-rpc fails on these)` , owner: 'chain' });
      continue;
    }
    addF(p, w, { gate: 'errors', msg: `request ${what}: ${rel}`, owner: ownerOf(p) });
  }
  for (const e of tab.errors) {
    if (e.kind === 'log.network') continue;   // same event as the failed request above, which names the URL
    const text = String(e.text || '').replace(/\s+/g, ' ').slice(0, 220);
    if (/Failed to load resource/.test(text)) continue;
    const src = e.url ? (() => { try { const u = new URL(e.url); return u.origin === origin ? u.pathname : u.href; } catch { return e.url; } })() : '';
    addF(p, w, { gate: 'errors', msg: `${e.kind}: ${text}${src ? ` (${src})` : ''}`, owner: (src && ownerOfFile(src)) || ownerOf(p) });
  }
  if (!missing && docStatus && docStatus !== 200) addF(p, w, { gate: 'errors', msg: `document status ${docStatus}` });
}

async function runJob([p, w]) {
  const vp = viewportFor(w);
  const missing = p === MISSING_PATH;
  let tab;
  try {
    tab = await openPage({ port, width: w, height: vp.height, mobile: vp.mobile, touch: w <= 768 });
    await lightMedia(tab, w <= 768);
    if (args['rpc-down']) await rpcDown(tab);
    const nav = await tab.goto(urlFor(p), { settle: 200 });
    await tab.eval(installQa);
    const merge = (list2) => { for (const f of list2) addF(p, w, f); };
    const early = anyText ? await tab.eval(qaText, cfgText('load')) : [];
    await tab.scrollThrough({ pause: 60, end: 250 });
    await tab.waitForImages(5000);
    await sleep(settleMs);
    await tab.eval(installQa);
    if (anyText) {
      const late = await tab.eval(qaText, cfgText('settled'));
      const seen = new Set(late.map((f) => `${f.gate}|${f.msg}`));
      merge(late);
      merge(early.filter((f) => !seen.has(`${f.gate}|${f.msg}`)).map((f) => ({ ...f, detail: `${f.detail ? `${f.detail}; ` : ''}while loading` })));
    }
    if (needLayout) {
      const { findings: lf, info } = await tab.eval(qaLayout, { W: w, gates, path: missing ? '/404' : p, missing, first: w === primary });
      merge(lf);
      if (info.urls) for (const u of info.urls) urlRecords.push({ page: p, width: w, ...u });
      if (info.ids) idsByPage.set(p, new Set([...(idsByPage.get(p) || []), ...info.ids]));
    }
    if (args['rpc-down'] && gates.junk && [...tab.requests.values()].some((r) => /\/api\/rpc/.test(r.url))) {
      const waited = await tab.eval(async () => {
        const t = performance.now();
        while (!/snapshot/i.test(document.body.innerText) && performance.now() - t < 15000) await new Promise((r) => setTimeout(r, 250));
        return /snapshot/i.test(document.body.innerText) ? Math.round(performance.now() - t) : -1;
      });
      if (waited < 0) addF(p, w, { gate: 'junk', msg: 'RPC is down but no "snapshot <date>" note shows within 15 s of settling (SPEC rule 6)' });
      else {
        if (waited > 5000) addF(p, w, { gate: 'junk-warn', msg: `with RPC down the snapshot fallback shows only after ${(waited / 1000 + settleMs / 1000).toFixed(0)} s or more ("reading" until then)`, owner: 'chain' });
        const late = await tab.eval(qaText, cfgText('rpc-down'));
        merge(late.map((f) => ({ ...f, detail: `${f.detail ? `${f.detail}; ` : ''}with RPC down` })));
      }
    }
    if (gates.token) merge(await tab.eval(qaToken, {}));
    if (gates.contrast && contrastWidths.includes(w)) {
      const c = await tab.eval(qaContrast, { max: 500, pause: 90 });
      contrastSampled += c.sampled;
      merge(c.findings);
    }
    if (gates.errors) pageErrors(p, w, tab, nav.status);
  } catch (e) {
    addF(p, w, { gate: 'errors', msg: `verify could not check the page: ${String(e.message || e).slice(0, 200)}` });
  } finally {
    if (tab) await tab.close().catch(() => {});
  }
  process.stdout.write('.');
}

// A second look at one page with TOKEN filled in (config.js rewritten in flight): the controls must go live.
// Once the real TOKEN carries a CA and a buy link there is nothing to simulate: every page's own token gate
// already checks the live controls, so this one steps aside.
async function liveTokenCheck() {
  const p = livePages.includes('/') ? '/' : livePages.find((x) => x !== MISSING_PATH);
  if (!p) return;
  const { TOKEN } = await import(new URL('../js/config.js', import.meta.url));
  if (TOKEN.ca && TOKEN.buyUrl) return;
  const vp = viewportFor(primary);
  const tab = await openPage({ port, width: primary, height: vp.height, mobile: vp.mobile });
  await lightMedia(tab, primary <= 768);
  const FAKE_CA = `0x${'a1'.repeat(20)}`;
  const FAKE_BUY = 'https://example.com/qa-buy';
  let rewrote = false;
  try {
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/js/config.js*', requestStage: 'Response' }] });
    tab.on('Fetch.requestPaused', async (ev) => {
      try {
        const body = await tab.send('Fetch.getResponseBody', { requestId: ev.requestId });
        let src = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
        const re = /(export const TOKEN = Object\.freeze\(\{[^}]*?)\bca:\s*''([^}]*?)\bbuyUrl:\s*''/;
        if (re.test(src)) { src = src.replace(re, `$1ca: '${FAKE_CA}'$2buyUrl: '${FAKE_BUY}'`); rewrote = true; }
        const headers = (ev.responseHeaders || []).filter((h) => !/^(content-length|content-encoding|etag)$/i.test(h.name));
        await tab.send('Fetch.fulfillRequest', { requestId: ev.requestId, responseCode: ev.responseStatusCode || 200, responseHeaders: headers, body: Buffer.from(src).toString('base64') });
      } catch { await tab.send('Fetch.continueRequest', { requestId: ev.requestId }).catch(() => {}); }
    });
    await tab.goto(urlFor(p), { settle: 400 });
    await tab.eval(installQa);
    if (!rewrote) { addF(p, primary, { gate: 'token', msg: 'could not simulate a live TOKEN (the TOKEN line in js/config.js changed shape)', owner: 'qa' }); return; }
    const live = await tab.eval(qaToken, {});
    for (const f of live) addF(p, primary, { ...f, msg: `[live TOKEN] ${f.msg}` });
    if (gates.address) {
      const t = await tab.eval(qaText, { gates: { address: true }, emojiAllow: EMOJI_ALLOW, phase: 'live' });
      // only the CA itself matters here (it may show inside the Copy CA control and nowhere else)
      for (const f of t.filter((x) => x.msg.includes(FAKE_CA.slice(2, 14)))) addF(p, primary, { ...f, msg: `[live TOKEN] the CA shows outside the Copy CA control: ${f.msg}` });
    }
  } catch (e) {
    addF(p, primary, { gate: 'token', msg: `[live TOKEN] check failed to run: ${String(e.message || e).slice(0, 160)}`, owner: 'qa' });
  } finally {
    await tab.close().catch(() => {});
  }
}

// ------------------------------------------------------------------ run
const jobs = [];
for (const p of livePages) for (const w of widths) jobs.push([p, w]);
try {
  await pool(jobs, jobsN, runJob);
  if (gates.token && !args['no-live-token']) await liveTokenCheck();
} finally {
  process.stdout.write('\n');
  await chrome.close();
}

// ------------------------------------------------------------------ links (checked once per unique URL)
if (gates.links) {
  const cache = new Map();
  const fetchStatus = async (u) => {
    if (!cache.has(u)) {
      cache.set(u, (async () => {
        try {
          const res = await fetch(u, { redirect: 'manual' });
          const text = /text\/html/.test(res.headers.get('content-type') || '') ? await res.text() : (await res.arrayBuffer(), '');
          return { status: res.status, location: res.headers.get('location') || '', text };
        } catch (e) { return { status: 0, location: '', text: '', error: e.message }; }
      })());
    }
    return cache.get(u);
  };
  const seen = new Set();
  // A dead target is reported once, with every page that links to it; its owner is the target's owner
  // (a page that is not built yet, or the dev server hiding it), not the nav that links there.
  const dead = new Map();   // msg -> { msg, owner, sources: Map<page, sel> }
  for (const r of urlRecords) {
    const key = `${r.page}|${r.raw}|${r.attr}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const f = (msg) => addF(r.page, 'all', { gate: 'links', msg, sel: r.sel, zone: r.zone });
    const deadTarget = (msg, owner) => {
      if (!dead.has(msg)) dead.set(msg, { msg, owner, sources: new Map() });
      const d = dead.get(msg);
      if (!d.sources.has(r.page)) d.sources.set(r.page, r);
    };
    const raw = r.raw;
    if (/^javascript:/i.test(raw)) { f(`javascript: link (${raw.slice(0, 40)})`); continue; }
    if (/^(mailto|tel|sms):/i.test(raw)) { f(`${raw.split(':')[0]}: link (the site has no email or phone): ${raw}`); continue; }
    let u;
    try { u = new URL(r.abs); } catch { f(`unparseable URL "${raw}"`); continue; }
    if (/(^|\.)(discord\.(gg|com)|linkedin\.com)$/i.test(u.hostname)) { f(`link to ${u.hostname} (SPEC: no Discord, no LinkedIn)`); continue; }
    const internal = u.origin === origin || /^(www\.)?claudeus\.com$/i.test(u.hostname);
    if (!internal) continue;
    if (/^(www\.)?claudeus\.com$/i.test(u.hostname) && r.tag === 'a' && r.attr === 'href') addF(r.page, 'all', { gate: 'links-warn', msg: `absolute link to ${u.href} (leaves a local or preview build for production)`, sel: r.sel, zone: r.zone });
    // a fragment of the page itself (skip link, table of contents): only the id has to exist
    const self = new URL(urlFor(r.page));
    if (r.tag === 'a' && u.hash && u.origin === self.origin && u.pathname === self.pathname) {
      const id = decodeURIComponent(u.hash.slice(1));
      if (id && !(idsByPage.get(r.page) || new Set()).has(id)) f(`anchor #${id} not found on this page`);
      continue;
    }
    const local = `${base}${u.pathname}${u.search}`;
    if (r.tag === 'a' && /\.html$/i.test(u.pathname)) f(`link to ${u.pathname}: use the clean URL ${u.pathname.replace(/(index)?\.html$/i, '')}`);
    if (r.attr === 'href' && r.tag === 'a' && u.pathname.length > 1 && u.pathname.endsWith('/')) f(`link to ${u.pathname} has a trailing slash`);
    const st = await fetchStatus(local);
    if (st.status >= 300 && st.status < 400) { if (!(r.tag === 'a' && /\.html$|\/$/.test(u.pathname))) f(`${u.pathname} redirects (${st.status}) to ${st.location}`); }
    else if (st.status !== 200 && st.status !== 206) {
      const isPage = !/\.[a-z0-9]+$/i.test(u.pathname);
      const file = st.status === 404 && isPage ? fileForPath(u.pathname) : null;
      const owner = file ? 'lead' : isPage ? ownerOf(u.pathname) : null;
      deadTarget(`${u.pathname}${u.search} answers ${st.status || st.error}${file ? ` although ${file} exists (tools/dev.mjs hides it)` : isPage && st.status === 404 ? ' (page not built yet?)' : ''}`, owner);
      continue;
    }
    if (u.hash && u.hash.length > 1 && r.tag === 'a') {
      const id = decodeURIComponent(u.hash.slice(1));
      const targetPage = u.pathname.replace(/\/+$/, '') || '/';
      const ids = idsByPage.get(targetPage);
      let ok;
      if (ids) ok = ids.has(id);
      else ok = new RegExp(`\\s(id|name)=["']?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'\\s>]`).test(st.text || '');
      if (!ok) f(`anchor #${id} not found on ${targetPage}`);
    }
  }
  for (const d of dead.values()) {
    const srcs = [...d.sources.values()].sort((x, y) => pages.indexOf(x.page) - pages.indexOf(y.page));
    if (srcs.length === 1) {
      const r = srcs[0];
      addF(r.page, 'all', { gate: 'links', msg: d.msg, sel: r.sel, zone: r.zone, ...(d.owner ? { owner: d.owner } : {}) });
    } else {
      const zones = [...new Set(srcs.map((r) => r.zone))].join('/');
      addF('(site)', 'all', { gate: 'links', msg: `${d.msg}, linked from ${srcs.length} pages (${zones}): ${srcs.map((r) => r.page).join(' ')}`, zone: 'files', owner: d.owner || ownerOf(srcs[0].page) });
    }
  }
  // manifest icons
  try {
    const man = JSON.parse(fs.readFileSync(path.join(ROOT, 'site.webmanifest'), 'utf8'));
    for (const ic of man.icons || []) {
      const st = await fetchStatus(`${base}${ic.src}`);
      if (st.status !== 200) addF('(site)', 'all', { gate: 'links', msg: `site.webmanifest icon ${ic.src} answers ${st.status}`, owner: 'shell', zone: 'files' });
    }
  } catch (e) { addF('(site)', 'all', { gate: 'links', msg: `site.webmanifest unreadable: ${e.message}`, owner: 'shell', zone: 'files' }); }
}

// ------------------------------------------------------------------ files
if (gates.meta) {
  const og = path.join(ROOT, 'og.png');
  if (!fs.existsSync(og)) addF('(site)', 'all', { gate: 'meta', msg: 'og.png is missing (node tools/og.mjs)', owner: 'qa', zone: 'files' });
  else {
    const s = pngSize(fs.readFileSync(og));
    if (s.width !== 1200 || s.height !== 630) addF('(site)', 'all', { gate: 'meta', msg: `og.png is ${s.width}x${s.height}, want 1200x630`, owner: 'qa', zone: 'files' });
  }
}
if (gates.logo) for (const f of await checkLogoFiles()) addF('(site)', 'all', { ...f, owner: 'lead' });

if (dev) await dev.stop();

// ------------------------------------------------------------------ report
const isWarn = (g) => g.endsWith('-warn');
const gateOrder = (g) => { const i = GATES.indexOf(g.replace(/-warn$/, '')); return i < 0 ? 99 : i; };
const byPage = new Map();
for (const f of findings) {
  if (!byPage.has(f.page)) byPage.set(f.page, new Map());
  const key = `${f.gate}|${f.msg}|${f.sel || ''}`;
  const m = byPage.get(f.page);
  if (!m.has(key)) m.set(key, { ...f, widths: new Set() });
  const g = m.get(key);
  g.widths.add(f.width);
  if (!g.detail && f.detail) g.detail = f.detail;
  if (f.hidden === false) g.hidden = false;
}
const pageOrder = [...pages, '(site)'];
let fails = 0, warns = 0;
const gateCount = new Map(), ownerCount = new Map();
const fmtW = (set) => {
  const ws = [...set];
  if (ws.includes('all')) return 'all';
  if (ws.length === widths.length && widths.length > 1) return 'all widths';
  return `@${ws.sort((a, b) => a - b).join(',')}`;
};
const lines = [];
for (const p of [...byPage.keys()].sort((a, b) => pageOrder.indexOf(a) - pageOrder.indexOf(b))) {
  const items = [...byPage.get(p).values()].filter((f) => !(args.quiet && isWarn(f.gate))).sort((a, b) => isWarn(a.gate) - isWarn(b.gate) || gateOrder(a.gate) - gateOrder(b.gate));
  if (!items.length) continue;
  lines.push('');
  lines.push(`${p === MISSING_PATH ? `${p} (404 page)` : p}  [${ownerOf(p === MISSING_PATH ? '/404' : p)}]`);
  for (const f of items) {
    const warn = isWarn(f.gate);
    if (warn) warns++; else {
      fails++;
      const g = f.gate;
      gateCount.set(g, (gateCount.get(g) || 0) + 1);
      if (!ownerCount.has(f.owner)) ownerCount.set(f.owner, new Map());
      ownerCount.get(f.owner).set(g, (ownerCount.get(f.owner).get(g) || 0) + 1);
    }
    lines.push(`  ${warn ? 'warn' : 'FAIL'} ${f.gate.replace(/-warn$/, '').padEnd(8)} ${fmtW(f.widths).padEnd(10)} ${f.msg}${f.owner !== ownerOf(p === MISSING_PATH ? '/404' : p) ? `  [${f.owner}]` : ''}`);
    const where = [f.sel, f.detail, f.hidden ? 'currently hidden' : ''].filter(Boolean).join('  |  ');
    if (where) lines.push(`${' '.repeat(26)}${where}`);
  }
}
console.log(lines.join('\n'));
const secs = ((Date.now() - t0) / 1000).toFixed(1);
console.log('');
if (fails) {
  console.log(`FAIL ${fails} problem${fails === 1 ? '' : 's'} (${[...gateCount].sort((a, b) => gateOrder(a[0]) - gateOrder(b[0])).map(([g, n]) => `${g} ${n}`).join(', ')})${warns ? `, ${warns} warning${warns === 1 ? '' : 's'}` : ''}  in ${secs}s`);
  console.log('by owner:');
  for (const [o, m] of [...ownerCount].sort((a, b) => [...b[1].values()].reduce((x, y) => x + y) - [...a[1].values()].reduce((x, y) => x + y))) {
    console.log(`  ${o.padEnd(10)} ${String([...m.values()].reduce((x, y) => x + y)).padStart(3)}  (${[...m].map(([g, n]) => `${g} ${n}`).join(', ')})`);
  }
} else {
  console.log(`PASS ${livePages.length} page${livePages.length === 1 ? '' : 's'} x ${widths.length} width${widths.length === 1 ? '' : 's'}, gates ${only.length ? only.join(',') : 'all'}${warns ? `, ${warns} warning${warns === 1 ? '' : 's'}` : ''}${gates.contrast ? `, ${contrastSampled} contrast samples` : ''}  in ${secs}s`);
}
if (typeof args.json === 'string') {
  fs.writeFileSync(path.resolve(args.json), JSON.stringify({ base, widths, pages, gates: only.length ? only : GATES, fails, warns, findings }, null, 1));
}
process.exit(fails ? 1 : 0);
