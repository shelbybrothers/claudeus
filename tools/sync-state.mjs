#!/usr/bin/env node
/*
 * tools/sync-state.mjs: keep the static HTML that a crawler reads in step with the deploy state in js/config.js.
 *
 *   node tools/sync-state.mjs           rewrite the spots below from ENGINE / TOKEN
 *   node tools/sync-state.mjs --check   fail if any of them is stale (used by the gates)
 *
 * The pages hydrate these from config at runtime, so a browser always shows the truth. A reader without
 * JavaScript, and every crawler and answer engine, sees the markup instead. On 2026-09-20 that markup still
 * said the engine deploys soon hours after it was deployed, and a post went around calling the project a larp.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');
const { ENGINE, TOKEN, TOKEN_CA_BLANK } = await import('../js/config.js');
const live = !!ENGINE.address;
const block = ENGINE.block ? ENGINE.block.toLocaleString('en-US') : '';

const coin = !!(TOKEN.ca && TOKEN.buyUrl);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const buyHtml = coin
  ? `<a class="btn" data-token="buy" href="${esc(TOKEN.buyUrl)}" target="_blank" rel="noopener noreferrer" aria-label="Buy $${esc(TOKEN.symbol)}">Buy $${esc(TOKEN.symbol)}</a>`
  : `<a class="btn" data-token="buy" role="link" aria-disabled="true" aria-label="$${esc(TOKEN.symbol)}, launching soon">$${esc(TOKEN.symbol)}<span class="ts-soon" aria-hidden="true">SOON</span></a>`;
const caHtml = coin
  ? '<button class="btn btn--light" data-token="ca" type="button">Copy CA</button>'
  : '<button class="btn btn--light" data-token="ca" type="button" disabled aria-label="Copy CA, available at launch">Copy CA<span class="ts-soon" aria-hidden="true">SOON</span></button>';

const spots = [
  ['app.html', /(<span data-app="engine-state">)[^<]*(<\/span>)/, live ? 'Engine live' : 'Engine preview'],
  ['app.html', /(<span class="os-window__meta" data-app="engine-meta">)[^<]*(<\/span>)/, live ? 'live' : 'preview'],
  ['app.html', /(<div><dt>Status<\/dt><dd data-eng="status">)[^<]*(<\/dd><\/div>)/, live ? 'Live' : 'Deploys soon'],
  ['app.html', /(<button class="btn btn--lg btn--block app-run" type="button" data-app="run" disabled>)[^<]*(<\/button>)/, live ? 'Reading The Board' : 'Engine Deploys Soon'],
  ['app.html', /(<p class="app-action__note" data-app="run-note">)[^<]*(<\/p>)/, live ? 'Reading the board. Quotes come from the live engine.' : 'The engine is not deployed yet. Quotes are real; cycles start once it is live.'],
  ['app.html', /(<p class="app-empty">)[^<]*(Every cycle anyone runs lands here\.<\/p>)/, live ? 'Reading the tape. ' : 'The engine deploys soon. '],
  ['security.html', /(<span class="chip )chip--[a-z]+(" data-engine="chip">)[^<]*(<\/span>)/, null],
  ['deck.html', /<a class="btn" data-token="buy"[\s\S]*?<\/a>/, buyHtml, 'whole'],
  ['deck.html', /<button class="btn btn--light" data-token="ca"[\s\S]*?<\/button>/, caHtml, 'whole'],
  ['deck.html', /(<p class="slide__note" data-token-note>)[^<]*(<\/p>)/, coin ? `$${TOKEN.symbol} is live. Copy CA copies its contract address.` : `${TOKEN_CA_BLANK}.`],
  ['security.html', /(<td data-engine="status">)[^<]*(<\/td>)/, live ? (block ? `Deployed, block ${block}` : 'Deployed') : 'Not deployed yet. The app quotes in preview.'],
];

let stale = [];
for (const [file, re, value, whole] of spots) {
  const path = join(ROOT, file);
  let src = readFileSync(path, 'utf8');
  const m = src.match(re);
  if (!m) { stale.push(`${file}: pattern not found ${re}`); continue; }
  const next = whole ? value : value === null
    ? `${m[1]}${live ? 'chip--ok' : 'chip--pink'}${m[2]}${live ? 'LIVE' : 'PREVIEW'}${m[3]}`
    : `${m[1]}${value}${m[2]}`;
  if (m[0] === next) continue;
  if (check) { stale.push(`${file}: ${m[0].slice(0, 90)}`); continue; }
  writeFileSync(path, src.replace(re, next));
  console.log(`sync-state: rewrote ${file}`);
}

if (stale.length) {
  console.error(check ? 'sync-state: stale markup, run node tools/sync-state.mjs' : 'sync-state: problems');
  for (const s of stale) console.error('  ' + s);
  process.exit(1);
}
console.log(`sync-state: static markup matches ENGINE ${live ? ENGINE.address : '(not deployed)'}`);
