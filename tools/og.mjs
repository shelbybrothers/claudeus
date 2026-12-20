#!/usr/bin/env node
/*
 * tools/og.mjs: render the 1200 x 630 social card (og.png) from tools/og.html in headless Chrome.
 *
 *   node tools/og.mjs [--chrome-port=9486] [--page=tools/og.html] [--out=og.png]
 *
 * The template is served from the repo root by a throwaway file server on a port the OS picks (tools/ is not
 * served by tools/dev.mjs, and Chrome refuses web fonts over file://), so /fonts and /img resolve as on the
 * site. The card is checked before it is written: 1200 x 630, every image and font loaded, no dash, emoji or
 * denied brand word (tools/brand-deny.json) in its text.
 */
import fs from 'node:fs';
import path from 'node:path';
import { launchChrome, openPage, sleep } from './lib/cdp.mjs';
import { ROOT, parseArgs, BRAND_DENY } from './lib/site.mjs';
import { staticServer } from './lib/server.mjs';
import { pngSize } from './lib/png.mjs';

const args = parseArgs(process.argv.slice(2));
const port = Number(args['chrome-port'] || 9486);
const page = typeof args.page === 'string' ? args.page : 'tools/og.html';
const out = path.resolve(ROOT, typeof args.out === 'string' ? args.out : 'og.png');

const server = await staticServer(ROOT);
const chrome = await launchChrome({ port });
let tab;
try {
  tab = await openPage({ port, width: 1200, height: 630, dpr: 1 });
  await tab.goto(`${server.url}/${page.replace(/^\//, '')}`, { settle: 300 });
  const check = await tab.eval(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map((i) => (i.complete ? null : new Promise((r) => { i.onload = r; i.onerror = r; }))));
    const faces = [...document.fonts].map((f) => `${f.family.replace(/"/g, '')} ${f.status}`);
    const badImages = [...document.images].filter((i) => !i.naturalWidth).map((i) => i.getAttribute('src'));
    const text = document.body.innerText;
    return { faces, badImages, text, w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight };
  });
  const problems = [];
  if (check.badImages.length) problems.push(`images did not load: ${check.badImages.join(', ')}`);
  for (const f of check.faces) if (!/loaded$/.test(f)) problems.push(`font not loaded: ${f}`);
  if (/[\u2012-\u2015\u2E3A\u2E3B]/.test(check.text)) problems.push('dash in the card text');
  if (/\p{Emoji_Presentation}/u.test(check.text)) problems.push('emoji in the card text');
  if (BRAND_DENY.text && new RegExp(BRAND_DENY.text, 'i').test(check.text)) problems.push('a denied brand word in the card text');
  if (check.w > 1200 || check.h > 630) problems.push(`template is ${check.w} x ${check.h}, bigger than 1200 x 630`);
  if (tab.errors.length) problems.push(...tab.errors.map((e) => `${e.kind}: ${e.text}`));
  if (problems.length) {
    console.error(`og: not written, ${problems.length} problem(s):\n  ${problems.join('\n  ')}`);
    process.exitCode = 1;
  } else {
    await sleep(150);
    await tab.screenshot(out, { format: 'png' });
    const s = pngSize(fs.readFileSync(out));
    console.log(`og: wrote ${path.relative(ROOT, out)} ${s.width}x${s.height} (${(fs.statSync(out).size / 1024).toFixed(0)} KB) from ${page}; fonts ${check.faces.length} loaded`);
    if (s.width !== 1200 || s.height !== 630) { console.error('og: wrong size'); process.exitCode = 1; }
  }
} finally {
  if (tab) await tab.close().catch(() => {});
  await chrome.close();
  await server.close();
}
