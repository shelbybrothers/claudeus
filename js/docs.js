/*
 * js/docs.js (owner: docs): behaviour of the reading pages /docs and /security.
 *
 *  - [data-cfg="..."]   protocol constants and snapshot facts from js/config.js (so copy never drifts from config)
 *  - [data-live="..."]  live universe numbers from js/chain.js readUniverse (quiet "reading" state, then the value;
 *                       on RPC failure the data/pools.json snapshot with a "snapshot <date>" note)
 *  - [data-live-gaps]   the widest gaps table on /docs
 *  - [data-toc]         sidebar: highlights the section in view, progress bar, drop-down under 810 px
 *  - [data-copy]        copy buttons on code windows
 *  - [data-abi-list]    the full engine ABI, read from js/abi.js
 *  - [data-engine]      engine deploy status on /security (never an address)
 *
 * CSP is strict: no inline styles in HTML strings; styles are set through the CSSOM only.
 */
import { shellReady, whenVisible, copyText, toast } from './shell.js';
import { UNIVERSE, POOLS_NOTE, PROTOCOL, ENGINE } from './config.js';
import * as fmt from './format.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ------------------------------------------------------------------ config facts

function configFacts() {
  let pools = 0, usdg = 0, weth = 0;
  for (const s of UNIVERSE) for (const p of s.pools) { pools++; if (p.quote === 'USDG') usdg++; else weth++; }
  const pctOf = (b) => `${Number((b / 100).toFixed(2))}%`;
  return {
    stocks: String(UNIVERSE.length),
    pools: String(pools),
    usdgPools: String(usdg),
    wethPools: String(weth),
    scanDate: fmt.date(POOLS_NOTE.scannedAt),
    feeBps: String(PROTOCOL.feeBps),
    feePct: pctOf(PROTOCOL.feeBps),
    keepPct: pctOf(10000 - PROTOCOL.feeBps),
    maxFeeBps: String(PROTOCOL.maxFeeBps),
    maxFeePct: pctOf(PROTOCOL.maxFeeBps),
    maxHops: String(PROTOCOL.maxHops),
    refreshSec: String(Math.round(PROTOCOL.refreshMs / 1000)),
  };
}

function fillConfig() {
  const f = configFacts();
  for (const el of $$('[data-cfg]')) {
    const v = f[el.dataset.cfg];
    if (v && v !== fmt.EMPTY) el.textContent = v;
  }
}

// ------------------------------------------------------------------ engine status (/security)

function fillEngine() {
  for (const el of $$('[data-engine]')) {
    const live = !!ENGINE.address;
    if (el.dataset.engine === 'status') {
      el.textContent = live
        ? (ENGINE.block ? `Deployed, block ${fmt.block(ENGINE.block)}` : 'Deployed')
        : 'Not deployed yet. The app quotes in preview.';
    }
    if (el.dataset.engine === 'chip') {
      el.textContent = live ? 'LIVE' : 'PREVIEW';
      el.classList.toggle('chip--ok', live);
      el.classList.toggle('chip--pink', !live);
    }
  }
}

// ------------------------------------------------------------------ live universe

function setLive(key, text) {
  for (const el of $$(`[data-live="${key}"]`)) {
    el.textContent = text;
    el.classList.remove('is-loading');
  }
}

function snapshotNote(u) {
  if (u.source === 'snapshot') return `snapshot ${u.snapshotDate || POOLS_NOTE.scannedAt}`;
  if (u.stale) return `last live read ${fmt.ago(u.fetchedAt)}`;
  return '';
}

function renderUniverse(u) {
  const note = snapshotNote(u);
  setLive('stocks', fmt.num(u.stocks.length));
  setLive('pools', fmt.num(u.source === 'live' ? u.livePoolCount : u.poolCount));
  setLive('open', `${fmt.num(u.openCount)} / ${fmt.num(u.stocks.length)}`);
  setLive('block', u.source === 'live' && u.block ? fmt.block(u.block) : 'snapshot');
  for (const el of $$('[data-live-note]')) el.textContent = note ? note : 'live from Robinhood Chain';

  const body = $('[data-live-gaps]');
  if (body) {
    const rows = u.stocks
      .filter((s) => s.best && Number.isFinite(s.best.midEdgeBps))
      .sort((a, b) => b.best.midEdgeBps - a.best.midEdgeBps)
      .slice(0, 6);
    body.innerHTML = rows.length
      ? rows.map((s) => {
        const logo = s.logo ? `<img src="${esc(s.logo)}" width="22" height="22" alt="" loading="lazy">` : '';
        const edge = s.best.midEdgeBps;
        return `<tr>
          <td><span class="stock">${logo}${esc(s.symbol)}</span><span class="sub show-sm">${esc(s.best.label || '')}</span></td>
          <td class="num hide-sm">${esc(fmt.num(s.livePools))}</td>
          <td class="num">${esc(fmt.bps(s.spreadBps, { sign: false }))}</td>
          <td class="muted hide-sm">${esc(s.best.label || '')}</td>
          <td class="num"><span class="chip ${edge > 0 ? 'chip--ok' : 'chip--grey'}">${esc(fmt.bps(edge))}</span></td>
        </tr>`;
      }).join('')
      : '<tr><td colspan="5">No stock has two live pools right now.</td></tr>';
    setLive('gapsMeta', `${fmt.num(u.openCount)} / ${fmt.num(u.stocks.length)} open`);
    const gn = $('[data-live-gaps-note]');
    if (gn) {
      const when = u.source === 'live' && u.block ? `Read at block ${fmt.block(u.block)}.` : `From the pool snapshot of ${fmt.date(u.snapshotDate || POOLS_NOTE.scannedAt)}: the live read did not answer.`;
      gn.textContent = `${when} Spread is the widest price difference between a stock's live pools. The app has every stock and every route.`;
    }
  }
}

async function startLive() {
  if (!$('[data-live]') && !$('[data-live-gaps]')) return;
  let chain;
  try {
    chain = await import('./chain.js');
  } catch {
    chain = null;
  }
  const readOnce = async () => {
    if (!chain) return renderFallback();
    try {
      const u = await chain.readUniverse();
      if (u && Array.isArray(u.stocks)) renderUniverse(u);
      else renderFallback();
    } catch {
      renderFallback();
    }
  };
  await readOnce();
  // keep the band ticking while it is on screen and the tab is visible
  const band = $('.win-live') || $('[data-live]');
  let timer = 0;
  const every = Math.max(6000, (PROTOCOL.refreshMs || 6000) * 2);
  whenVisible(band, (on) => {
    clearInterval(timer);
    if (on) timer = setInterval(readOnce, every);
  });
}

// config-only fallback (chain.js could not even load): the snapshot facts, labelled as such
function renderFallback() {
  const f = configFacts();
  setLive('stocks', f.stocks);
  setLive('pools', f.pools);
  setLive('open', 'snapshot');
  setLive('block', 'snapshot');
  setLive('gapsMeta', `snapshot ${POOLS_NOTE.scannedAt}`);
  for (const el of $$('[data-live-note]')) el.textContent = `snapshot ${POOLS_NOTE.scannedAt}`;
  const body = $('[data-live-gaps]');
  if (body) body.innerHTML = '<tr><td colspan="5">The live read did not answer. The app retries on its own.</td></tr>';
}

// ------------------------------------------------------------------ table of contents

function startToc() {
  const toc = $('[data-toc]');
  if (!toc) return;
  const links = $$('.doc-toc__link', toc);
  const sections = links.map((a) => document.getElementById(a.getAttribute('href').slice(1))).filter(Boolean);
  if (!sections.length) return;
  const toggle = $('[data-toc-toggle]', toc);
  const numEl = $('[data-toc-num]', toc);
  const labelEl = $('[data-toc-label]', toc);
  const countEl = $('[data-toc-count]', toc);
  const bar = $('[data-toc-progress]', toc);
  const body = $('.doc-body') || document.body;
  const total = String(sections.length).padStart(2, '0');
  let current = -1;

  const setOpen = (open) => {
    toc.classList.toggle('is-open', open);
    if (toggle) toggle.setAttribute('aria-expanded', String(open));
  };
  toggle?.addEventListener('click', () => setOpen(!toc.classList.contains('is-open')));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && toc.classList.contains('is-open')) { setOpen(false); toggle?.focus(); } });
  document.addEventListener('click', (e) => { if (toc.classList.contains('is-open') && !toc.contains(e.target)) setOpen(false); });

  for (const a of links) {
    a.addEventListener('click', () => {
      setOpen(false);
      const id = a.getAttribute('href').slice(1);
      const i = sections.findIndex((s) => s.id === id);
      if (i >= 0) mark(i);
    });
  }

  function mark(i) {
    if (i === current) return;
    current = i;
    links.forEach((a, j) => { if (j === i) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current'); });
    const n = String(i + 1).padStart(2, '0');
    const label = links[i].textContent.replace(/^\d+/, '').trim();
    if (numEl) numEl.textContent = n;
    if (labelEl) labelEl.textContent = label;
    if (countEl) countEl.textContent = `${n}/${total}`;
  }

  let raf = 0;
  const update = () => {
    raf = 0;
    const vh = window.innerHeight || 800;
    const line = Math.min(vh * 0.35, 320);
    let idx = 0;
    for (let i = 0; i < sections.length; i++) {
      if (sections[i].getBoundingClientRect().top - line <= 0) idx = i;
      else break;
    }
    // at the very bottom, the last section counts as read even if it is short
    const doc = document.documentElement;
    if (window.scrollY + vh >= doc.scrollHeight - 4) {
      const last = sections[sections.length - 1].getBoundingClientRect();
      if (last.top < vh) idx = sections.length - 1;
    }
    mark(idx);
    if (bar) {
      const r = body.getBoundingClientRect();
      const span = Math.max(1, r.height - vh * 0.6);
      const p = Math.min(1, Math.max(0, (line - r.top) / span));
      bar.style.width = `${(p * 100).toFixed(1)}%`;
    }
  };
  const onScroll = () => { if (!raf) raf = requestAnimationFrame(update); };
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll, { passive: true });
  window.addEventListener('hashchange', onScroll);
  update();
  // hidden tabs never run rAF: run once more when the page becomes visible
  document.addEventListener('visibilitychange', () => { if (!document.hidden) update(); });
}

// ------------------------------------------------------------------ code windows

function startCopy() {
  for (const btn of $$('[data-copy]')) {
    btn.addEventListener('click', async () => {
      const win = btn.closest('.os-window');
      const code = win && $('pre code', win);
      if (!code) return;
      const ok = await copyText(code.textContent);
      toast(ok ? 'Copied' : 'Could not copy. Select the text instead.', { kind: ok ? 'info' : 'error' });
    });
  }
}

async function fillAbi() {
  const el = $('[data-abi-list]');
  if (!el) return;
  try {
    const { ENGINE_ABI } = await import('./abi.js');
    const kind = (line) => line.split(' ')[0];
    const order = { function: 0, event: 1, error: 2 };
    const lines = [...ENGINE_ABI].sort((a, b) => (order[kind(a)] ?? 3) - (order[kind(b)] ?? 3));
    el.innerHTML = lines.map((l) => {
      const k = kind(l);
      return `<span class="k">${esc(k)}</span>${esc(l.slice(k.length))}`;
    }).join('\n');
  } catch {
    el.textContent = 'The full ABI lives in /js/abi.js (export ENGINE_ABI).';
  }
}

// ------------------------------------------------------------------ boot

fillConfig();
fillEngine();
shellReady.then(() => {
  startToc();
  startCopy();
  fillAbi();
  startLive();
});

