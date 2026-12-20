#!/usr/bin/env node
/*
 * CLAUDEUS capture toolkit (tools/shot.mjs).
 *
 * As a command: stitched full-page screenshots, one PNG per page and width.
 *   node tools/shot.mjs http://127.0.0.1:6071 [--pages=/,/send] [--widths=390,1440] [--chrome-port=9502] [--out=dir]
 *
 * As a module (tools/verify.mjs imports it): a headless Chrome launcher that owns its own port and a fresh
 * user-data-dir, a small CDP client, a network and console tracker, page settling, viewport capture with
 * stitching, and a dependency-free PNG decoder and encoder.
 *
 * Why stitched: Chrome's captureBeyondViewport output wraps past 16384px, and a tall device metrics override
 * changes every 100vh layout. So the page is scrolled one viewport at a time (behavior 'instant', because the
 * site sets scroll-behavior: smooth) and the captures are joined below the sticky header.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

export const CHROME_BIN = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const DEFAULT_WIDTHS = [320, 360, 375, 390, 414, 768, 1024, 1280, 1440];
export const MISSING_PATH = '/claudeus-verify-missing-page';
export const DEFAULT_PAGES = ['/', '/send', '/g', '/gifts', '/docs', MISSING_PATH];
// Device-like viewport heights, so 100vh layouts and sticky bars measure as they do on hardware.
const HEIGHTS = { 320: 568, 360: 740, 375: 812, 390: 844, 414: 896, 768: 1024, 1024: 768, 1280: 800, 1440: 900 };
export const viewportHeight = (w) => HEIGHTS[w] || (w < 500 ? 812 : w < 900 ? 1024 : 900);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseArgs(argv) {
  const out = { _: [] };
  for (const a of argv) {
    const m = /^--([a-z0-9-]+)(?:=(.*))?$/i.exec(a);
    if (!m) { out._.push(a); continue; }
    out[m[1]] = m[2] === undefined ? true : m[2];
  }
  return out;
}
export const listArg = (v, fallback) => (typeof v === 'string' && v.trim() ? v.split(',').map((s) => s.trim()).filter(Boolean) : fallback);

async function fetchJson(url, timeoutMs = 1500, init = {}) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r.json();
}

/* ------------------------------------------------------------------ Chrome */

/**
 * Start headless Chrome on `port` with a throwaway profile. Refuses a port that already answers, because
 * other agents run their own Chrome on this machine. close() kills only the process started here.
 */
export async function launchChrome({ port }) {
  port = Number(port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`bad --chrome-port ${port}`);
  const busy = await fetchJson(`http://127.0.0.1:${port}/json/version`, 800).catch(() => null);
  if (busy) throw new Error(`127.0.0.1:${port} already answers (${busy.Browser || 'something'}). Pass a free --chrome-port.`);
  const dir = mkdtempSync(join(tmpdir(), `claudeus-verify-chrome-${port}-`));
  const args = [
    '--headless=new', `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${dir}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', '--disable-extensions',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--disable-features=Translate,MediaRouter,OptimizationHints', '--window-size=1440,900', 'about:blank',
  ];
  const proc = spawn(CHROME_BIN, args, { stdio: 'ignore' });
  let exited = false;
  proc.on('exit', () => { exited = true; });
  proc.on('error', () => { exited = true; });
  let version = null;
  for (let i = 0; i < 120 && !version; i++) {
    if (exited) break;
    version = await fetchJson(`http://127.0.0.1:${port}/json/version`, 800).catch(() => null);
    if (!version) await sleep(150);
  }
  const close = async () => {
    if (!exited) {
      try { proc.kill('SIGTERM'); } catch { /* already gone */ }
      for (let i = 0; i < 40 && !exited; i++) await sleep(100);
      if (!exited) { try { proc.kill('SIGKILL'); } catch { /* already gone */ } }
    }
    for (let i = 0; i < 5; i++) {
      try { rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(200); }
    }
  };
  if (!version) { await close(); throw new Error(`Chrome did not come up on port ${port}`); }
  return { port, pid: proc.pid, dir, version: version.Browser, close };
}

/* --------------------------------------------------------------------- CDP */

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    ws.addEventListener('message', (m) => this.onMessage(m));
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error('CDP socket closed'));
      this.pending.clear();
    });
  }

  static async connect(url, timeoutMs = 10000) {
    const ws = new WebSocket(url);
    await new Promise((ok, fail) => {
      const t = setTimeout(() => fail(new Error('CDP connect timed out')), timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(t); ok(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(t); fail(new Error('CDP connect failed')); }, { once: true });
    });
    return new CDP(ws);
  }

  onMessage(m) {
    let d;
    try { d = JSON.parse(typeof m.data === 'string' ? m.data : Buffer.from(m.data).toString('utf8')); } catch { return; }
    if (d.id !== undefined) {
      const p = this.pending.get(d.id);
      if (!p) return;
      this.pending.delete(d.id);
      if (d.error) p.reject(new Error(`${p.method}: ${d.error.message}${d.error.data ? ` (${d.error.data})` : ''}`));
      else p.resolve(d.result);
      return;
    }
    if (!d.method) return;
    for (const fn of this.handlers.get(d.method) || []) { try { fn(d.params || {}); } catch (e) { console.error(`handler for ${d.method} threw`, e); } }
  }

  send(method, params = {}, timeoutMs = 60000) {
    if (this.closed) return Promise.reject(new Error('CDP socket closed'));
    return new Promise((resolveP, rejectP) => {
      const id = ++this.seq;
      const timer = setTimeout(() => { this.pending.delete(id); rejectP(new Error(`CDP ${method} timed out after ${timeoutMs}ms`)); }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolveP(v); },
        reject: (e) => { clearTimeout(timer); rejectP(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method).add(fn);
    return () => this.handlers.get(method).delete(fn);
  }

  waitFor(method, predicate = () => true, timeoutMs = 30000) {
    return new Promise((ok, fail) => {
      const off = this.on(method, (p) => { if (predicate(p)) { clearTimeout(t); off(); ok(p); } });
      const t = setTimeout(() => { off(); fail(new Error(`waited ${timeoutMs}ms for ${method}`)); }, timeoutMs);
    });
  }

  async eval(expression, { timeoutMs = 60000, awaitPromise = true } = {}) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, allowUnsafeEvalBlockedByCSP: true }, timeoutMs);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`page threw: ${(d.exception && (d.exception.description || d.exception.value)) || d.text}`);
    }
    return r.result ? r.result.value : undefined;
  }

  /** Run a self-contained function in the page: fn is serialised with toString, args go through JSON. */
  call(fn, ...args) {
    const opts = typeof args[args.length - 1] === 'object' && args[args.length - 1] && args[args.length - 1].__cdpOpts ? args.pop() : {};
    return this.eval(`(${fn.toString()})(...${JSON.stringify(args)})`, opts);
  }

  close() { try { this.ws.close(); } catch { /* closed */ } }
}
export const cdpOpts = (o) => ({ ...o, __cdpOpts: true });

/** Open a fresh tab with the domains the tools rely on. */
export async function openTab(port) {
  const t = await fetchJson(`http://127.0.0.1:${port}/json/new?about:blank`, 5000, { method: 'PUT' });
  const page = await CDP.connect(t.webSocketDebuggerUrl);
  page.targetId = t.id;
  page.port = port;
  for (const m of ['Page.enable', 'Runtime.enable', 'Network.enable', 'Log.enable']) await page.send(m);
  await page.send('Page.bringToFront').catch(() => {});
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await page.send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => {});
  const tree = await page.send('Page.getFrameTree').catch(() => null);
  page.mainFrame = tree && tree.frameTree ? tree.frameTree.frame.id : null;
  // A dialog would block every later evaluate. Dismiss it and keep the text for the report.
  page.dialogs = [];
  page.on('Page.javascriptDialogOpening', (p) => {
    page.dialogs.push(`${p.type}: ${p.message}`);
    page.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
  });
  return page;
}

export async function closeTab(page) {
  try { page.close(); } catch { /* closed */ }
  await fetch(`http://127.0.0.1:${page.port}/json/close/${page.targetId}`).catch(() => {});
}

/* ----------------------------------------------------------------- tracker */

const IGNORE_INFLIGHT = new Set(['Media', 'WebSocket', 'EventSource', 'Ping', 'Manifest']);

/**
 * Console errors, failed requests and in-flight requests for the current document. reset() before each
 * navigation. `origin` decides what counts as same-origin.
 */
export class Tracker {
  constructor(page) {
    this.page = page;
    this.mainFrame = page.mainFrame || null; // stable for the life of the tab; set by openTab
    this.reset('about:blank');
    page.on('Network.requestWillBeSent', (p) => {
      const url = p.request.url;
      // the verifier's own fetches (page re-reads, link probes, API probes) are not the page's requests
      if (Object.keys(p.request.headers || {}).some((k) => k.toLowerCase() === 'x-claudeus-verify')) { this.own.add(p.requestId); return; }
      if (p.redirectResponse && p.type === 'Document' && p.frameId === this.mainFrame) this.docRedirects.push({ from: url, status: p.redirectResponse.status });
      this.requests.set(p.requestId, { url, type: p.type, method: p.request.method });
      if (!IGNORE_INFLIGHT.has(p.type) && !url.startsWith('data:')) this.inflight.add(p.requestId);
      this.touch();
    });
    page.on('Network.responseReceived', (p) => {
      if (this.own.has(p.requestId)) return;
      const r = this.requests.get(p.requestId) || { url: p.response.url, type: p.type };
      r.status = p.response.status;
      r.url = p.response.url;
      if (p.type === 'Document' && (!this.mainFrame || p.frameId === this.mainFrame)) {
        this.document = { status: p.response.status, url: p.response.url, requestId: p.requestId, frameId: p.frameId };
        return;
      }
      if (p.response.status >= 400 && this.same(p.response.url)) this.failed.push({ url: p.response.url, status: p.response.status, type: p.type });
      // an error answer whose body the page never reads may never report loadingFinished: it is done loading
      if (p.response.status >= 400) this.inflight.delete(p.requestId);
      this.touch();
    });
    page.on('Network.loadingFinished', (p) => { this.inflight.delete(p.requestId); this.touch(); });
    page.on('Network.loadingFailed', (p) => {
      this.inflight.delete(p.requestId);
      if (this.own.has(p.requestId)) return;
      this.touch();
      const r = this.requests.get(p.requestId);
      if (!r || !this.same(r.url)) return;
      if (r.type === 'Document' && this.document && this.document.requestId === p.requestId) return;
      // Chrome cancels media requests to re-issue them as byte ranges, and on every source switch.
      if (p.type === 'Media' && (p.canceled || p.errorText === 'net::ERR_ABORTED')) return;
      if (r.status >= 400) return; // already recorded from the response
      this.failed.push({ url: r.url, status: 0, type: p.type, error: p.errorText + (p.blockedReason ? ` (blocked: ${p.blockedReason})` : '') });
    });
    page.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails || {};
      const text = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'exception';
      this.console.push({ kind: 'exception', text: String(text).split('\n').slice(0, 3).join(' | '), url: d.url || '' });
    });
    page.on('Runtime.consoleAPICalled', (p) => {
      if (p.type !== 'error' && p.type !== 'assert') return;
      const text = (p.args || []).map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type)).join(' ');
      const frame = p.stackTrace && p.stackTrace.callFrames && p.stackTrace.callFrames[0];
      this.console.push({ kind: `console.${p.type}`, text, url: frame ? `${frame.url}:${frame.lineNumber + 1}` : '' });
    });
    page.on('Log.entryAdded', (p) => {
      const e = p.entry;
      if (e.level !== 'error') return;
      // console-API errors arrive through Runtime.consoleAPICalled already
      if (e.source === 'console-api') return;
      this.log.push({ source: e.source, text: e.text, url: e.url || '' });
    });
  }

  reset(origin) {
    this.origin = origin;
    this.own = new Set();
    this.requests = new Map();
    this.inflight = new Set();
    this.failed = [];
    this.console = [];
    this.log = [];
    this.document = null;
    this.docRedirects = [];
    this.last = Date.now();
  }

  touch() { this.last = Date.now(); }

  same(url) {
    try { return new URL(url).origin === this.origin; } catch { return false; }
  }

  async idle({ quietMs = 700, maxMs = 20000 } = {}) {
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      if (this.inflight.size === 0 && Date.now() - this.last >= quietMs) return true;
      await sleep(100);
    }
    return false;
  }

  /** Console errors not already explained by a failed same-origin request (Chrome logs those too). */
  consoleErrors({ ignoreDocument = true } = {}) {
    const failedUrls = new Set(this.failed.map((f) => f.url));
    const docUrl = this.document && this.document.url;
    const out = [...this.console];
    for (const l of this.log) {
      if (l.source === 'network' && l.url && failedUrls.has(l.url)) continue;
      if (ignoreDocument && l.source === 'network' && docUrl && l.url === docUrl) continue;
      out.push({ kind: `log.${l.source}`, text: l.text, url: l.url });
    }
    return out;
  }
}

/* -------------------------------------------------------------- navigation */

export async function gotoPage(page, tracker, url, { width, height, reducedMotion = false, timeoutMs = 45000 } = {}) {
  height = height || viewportHeight(width);
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 760, screenWidth: width, screenHeight: height });
  await page.send('Emulation.setEmulatedMedia', { media: '', features: [{ name: 'prefers-reduced-motion', value: reducedMotion ? 'reduce' : 'no-preference' }] });
  // Blank first, so late events and requests from the previous document never land on this one.
  const blank = page.waitFor('Page.loadEventFired', () => true, 10000).catch(() => null);
  await page.send('Page.navigate', { url: 'about:blank' });
  await blank;
  await sleep(50);
  tracker.reset(new URL(url).origin);
  page.dialogs.length = 0;
  const loaded = page.waitFor('Page.loadEventFired', () => true, timeoutMs);
  const nav = await page.send('Page.navigate', { url });
  if (nav.frameId && nav.frameId !== tracker.mainFrame) {
    tracker.mainFrame = nav.frameId;
    if (tracker.document && tracker.document.frameId !== nav.frameId) tracker.document = null;
  }
  if (nav.errorText) { loaded.catch(() => {}); throw new Error(`navigation to ${url} failed: ${nav.errorText}`); }
  await loaded;
}

/** Fonts ready, network quiet, two frames painted, background media ready (when the shell mounted one). */
export async function settle(page, tracker, { quietMs = 700, maxMs = 20000 } = {}) {
  await page.eval('document.fonts ? document.fonts.ready.then(() => true) : true', { timeoutMs: 15000 }).catch(() => {});
  const quiet = await tracker.idle({ quietMs, maxMs });
  await page.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))', { timeoutMs: 4000 }).catch(() => {});
  await page.eval(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < 4000) {
      const m = document.querySelector('.bg .bg-media');
      if (!m || m.classList.contains('is-ready')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  })()`, { timeoutMs: 8000 }).catch(() => {});
  return quiet;
}

export const DOC_HEIGHT_JS = 'Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)';

/** Walk the page once so IntersectionObserver reveals and lazy content run, then return to the top. */
export async function prescroll(page, { stepWaitMs = 90 } = {}) {
  await page.eval(`(async () => {
    const H = () => ${DOC_HEIGHT_JS};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const step = Math.max(200, Math.floor(innerHeight * 0.8));
    for (let y = 0; y < H() && y < 80000; y += step) { scrollTo({ top: y, left: 0, behavior: 'instant' }); await sleep(${stepWaitMs}); }
    scrollTo({ top: H(), left: 0, behavior: 'instant' }); await sleep(${stepWaitMs});
    scrollTo({ top: 0, left: 0, behavior: 'instant' }); await sleep(400);
    return true;
  })()`, { timeoutMs: 180000 });
}

export async function scrollToY(page, y, waitMs = 250) {
  const got = await page.eval(`(async () => {
    scrollTo({ top: ${Math.max(0, Math.round(y))}, left: 0, behavior: 'instant' });
    await new Promise((r) => setTimeout(r, ${waitMs}));
    await new Promise((r) => { let done = false; const f = () => { if (!done) { done = true; r(); } }; requestAnimationFrame(() => requestAnimationFrame(f)); setTimeout(f, 200); });
    return scrollY;
  })()`, { timeoutMs: 20000 });
  return got;
}

/**
 * Height of the sticky or fixed bars that stay on top of the content while scrolled (the nav). Measured while
 * scrolled, so bars that only stick after scrolling count too. Full-screen fixed layers are not bars.
 */
export async function topCover(page) {
  return page.eval(`(() => {
    const vh = innerHeight;
    let b = 0;
    for (const el of document.querySelectorAll('body *')) {
      const s = getComputedStyle(el);
      if (s.position !== 'sticky' && s.position !== 'fixed') continue;
      const r = el.getBoundingClientRect();
      if (r.height <= 0 || r.height > vh * 0.4 || r.top > vh * 0.3 || r.bottom <= 0 || r.width < innerWidth * 0.5) continue;
      if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      b = Math.max(b, r.bottom);
    }
    return Math.ceil(b);
  })()`);
}

export async function captureViewport(page) {
  const { data } = await page.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false, optimizeForSpeed: true }, 30000);
  return decodePng(Buffer.from(data, 'base64'));
}

/** One image of the whole document, joined from viewport captures below the sticky header. */
export async function captureStitched(page, { waitMs = 260, maxHeight = 60000 } = {}) {
  const vh = await page.eval('innerHeight');
  let docH = Math.min(maxHeight, await page.eval(DOC_HEIGHT_JS));
  await scrollToY(page, Math.min(vh, Math.max(0, docH - vh)), waitMs);
  const cover = docH > vh ? await topCover(page) : 0;
  await scrollToY(page, 0, waitMs);
  const first = await captureViewport(page);
  const W = first.width;
  let img = { width: W, height: docH, data: new Uint8Array(W * docH * 4) };
  const blit = (src, srcY, dstY, rows) => {
    for (let r = 0; r < rows; r++) {
      const sy = srcY + r;
      const dy = dstY + r;
      if (sy < 0 || sy >= src.height || dy < 0 || dy >= img.height) continue;
      img.data.set(src.data.subarray(sy * W * 4, (sy + 1) * W * 4), dy * W * 4);
    }
  };
  blit(first, 0, 0, Math.min(vh, docH));
  let filled = Math.min(vh, docH);
  let lastScroll = 0;
  for (let i = 0; i < 400 && filled < docH; i++) {
    const want = Math.max(0, Math.min(filled - cover, docH - vh));
    const at = await scrollToY(page, want, waitMs);
    if (at <= lastScroll && i > 0) break;
    lastScroll = at;
    const shot = await captureViewport(page);
    const from = filled - at;
    blit(shot, from, filled, vh - from);
    filled = at + vh;
    const h = Math.min(maxHeight, await page.eval(DOC_HEIGHT_JS));
    if (h > docH) {
      const grown = new Uint8Array(W * h * 4);
      grown.set(img.data);
      img = { width: W, height: h, data: grown };
      docH = h;
    }
  }
  if (filled < img.height) img = { width: W, height: filled, data: img.data.subarray(0, W * filled * 4) };
  await scrollToY(page, 0, 120);
  return { image: img, cover };
}

/* --------------------------------------------------------------------- PNG */

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Decode an 8-bit, non-interlaced RGB or RGBA PNG (what Chrome writes) into { width, height, data: RGBA }. */
export function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('not a PNG');
  let pos = 8;
  let width = 0, height = 0, depth = 0, ctype = 0, interlace = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]; ctype = body[9]; interlace = body[12]; }
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (depth !== 8 || interlace !== 0 || (ctype !== 2 && ctype !== 6)) throw new Error(`unsupported PNG (depth ${depth}, colour type ${ctype}, interlace ${interlace})`);
  const bpp = ctype === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[p++];
    const line = raw.subarray(p, p + stride);
    p += stride;
    if (f === 0) cur.set(line);
    else if (f === 1) { for (let x = 0; x < stride; x++) cur[x] = (line[x] + (x >= bpp ? cur[x - bpp] : 0)) & 255; }
    else if (f === 2) { for (let x = 0; x < stride; x++) cur[x] = (line[x] + prev[x]) & 255; }
    else if (f === 3) { for (let x = 0; x < stride; x++) cur[x] = (line[x] + (((x >= bpp ? cur[x - bpp] : 0) + prev[x]) >> 1)) & 255; }
    else if (f === 4) {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? cur[x - bpp] : 0;
        const b = prev[x];
        const c = x >= bpp ? prev[x - bpp] : 0;
        const pp = a + b - c;
        const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        cur[x] = (line[x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
    } else throw new Error(`bad PNG filter ${f}`);
    const o = y * width * 4;
    if (bpp === 4) out.set(cur, o);
    else for (let x = 0, i = 0, k = o; x < width; x++, i += 3, k += 4) { out[k] = cur[i]; out[k + 1] = cur[i + 1]; out[k + 2] = cur[i + 2]; out[k + 3] = 255; }
    const t = prev; prev = cur; cur = t;
  }
  return { width, height, data: out };
}

export function encodePng({ width, height, data }) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    raw[row] = 0;
    raw.set(data.subarray(y * stride, (y + 1) * stride), row + 1);
  }
  const chunk = (type, body) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    const tb = Buffer.concat([Buffer.from(type, 'latin1'), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(tb) >>> 0);
    return Buffer.concat([len, tb, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

export const slug = (path) => (path === '/' ? 'home' : path.replace(/^\//, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'page');

/** Kill our Chrome on Ctrl+C or a crash, never anyone else's. */
export function closeOnExit(chrome) {
  let closing = false;
  const bail = (code) => async () => {
    if (closing) return;
    closing = true;
    await chrome.close().catch(() => {});
    process.exit(code);
  };
  process.on('SIGINT', bail(130));
  process.on('SIGTERM', bail(143));
}

/* --------------------------------------------------------------------- CLI */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = String(args._[0] || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) {
    console.log('usage: node tools/shot.mjs <baseUrl> [--pages=/,/send] [--widths=390,1440] [--chrome-port=9502] [--out=dir]');
    process.exit(2);
  }
  const pages = listArg(args.pages, DEFAULT_PAGES.filter((p) => p !== MISSING_PATH));
  const widths = listArg(args.widths, [390, 1440]).map(Number);
  const out = resolve(typeof args.out === 'string' ? args.out : join(tmpdir(), `claudeus-shots-${Date.now()}`));
  mkdirSync(out, { recursive: true });
  const chrome = await launchChrome({ port: Number(args['chrome-port'] || 9502) });
  closeOnExit(chrome);
  let code = 0;
  try {
    const page = await openTab(chrome.port);
    const tracker = new Tracker(page);
    for (const path of pages) {
      for (const width of widths) {
        const url = base + path;
        try {
          await gotoPage(page, tracker, url, { width });
          await settle(page, tracker);
          await prescroll(page);
          await settle(page, tracker, { maxMs: 8000 });
          // side rails that stick (the docs table of contents) would repeat in every stitched capture: pin them where they sit
          // in the flow. position: relative keeps their box, so the layout does not move. The top bar stays sticky.
          await page.eval(`(() => {
            let n = 0;
            for (const el of document.querySelectorAll('body *')) {
              if (getComputedStyle(el).position !== 'sticky') continue;
              if (el.getBoundingClientRect().width >= innerWidth * 0.5) continue;
              el.style.setProperty('position', 'relative', 'important');
              el.style.setProperty('top', 'auto', 'important');
              n++;
            }
            return n;
          })()`);
          const { image } = await captureStitched(page);
          const file = join(out, `${slug(path)}_${width}.png`);
          writeFileSync(file, encodePng(image));
          console.log(`${file}  ${image.width}x${image.height}`);
        } catch (e) {
          code = 1;
          console.log(`FAILED ${path} @${width}: ${e.message}`);
        }
      }
    }
    await closeTab(page);
  } finally {
    await chrome.close();
  }
  process.exit(code);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
