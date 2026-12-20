// tools/lib/site.mjs: what the qa tools know about the site (widths, pages, owners) plus argv parsing.
//
//   parseArgs(process.argv.slice(2))    // --a=b --flag positional -> { a: 'b', flag: true, _: ['positional'] }
//   sitemapPaths()                      // ['/', '/app', ...] from sitemap.xml
//   ownerOf(pagePath) / ownerOfFile(url) // SPEC section 2 owners
//   viewportFor(width)                  // { width, height, mobile } device-like sizes

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Other projects' names the brand gates refuse: tools/brand-deny.json, kept out of git, as
 *  { "text": "<regex source>", "hosts": "<regex source>" }. Without the file the brand gates check nothing. */
export const BRAND_DENY = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'brand-deny.json'), 'utf8')); } catch { return {}; }
})();

// SPEC section 1, rule 9
export const WIDTHS = [320, 375, 390, 430, 768, 1024, 1280, 1440, 1920];
const HEIGHTS = { 320: 568, 360: 740, 375: 812, 390: 844, 414: 896, 430: 932, 768: 1024, 810: 1080, 1024: 768, 1200: 800, 1280: 800, 1440: 900, 1920: 1080 };
export function viewportFor(width) {
  return { width, height: HEIGHTS[width] || (width < 500 ? 812 : width < 900 ? 1024 : 900), mobile: width < 768 };
}

// A nested path that exists nowhere: checks that 404.html renders (status 404) under a subfolder too.
export const MISSING_PATH = '/notes/qa-missing-page';

export function parseArgs(argv) {
  const out = { _: [] };
  for (const a of argv) {
    const m = /^--([a-z0-9-]+)(?:=(.*))?$/i.exec(a);
    if (!m) { out._.push(a); continue; }
    out[m[1]] = m[2] === undefined ? true : m[2];
  }
  return out;
}

export const list = (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);

export function sitemapPaths(file = path.join(ROOT, 'sitemap.xml')) {
  const xml = fs.readFileSync(file, 'utf8');
  const out = [];
  for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
    try { out.push(new URL(m[1]).pathname.replace(/\/+$/, '') || '/'); } catch { /* skip */ }
  }
  return [...new Set(out)];
}

// Which HTML file serves a clean path (tools/dev.mjs rules), or null.
export function fileForPath(p) {
  const clean = p.split('#')[0].split('?')[0];
  const f = clean === '/' ? 'index.html' : `${clean.replace(/^\//, '')}.html`;
  return fs.existsSync(path.join(ROOT, f)) ? f : null;
}

// SPEC section 2
const PAGE_OWNERS = [
  [/^\/$/, 'landing'],
  [/^\/(manifesto|desk|404)$|^\/notes\/|^\/legal\//, 'pages'],
  [/^\/(app|oracle)$/, 'app'],
  [/^\/(docs|deck|security)$/, 'docs'],
];
export function ownerOf(pagePath) {
  for (const [re, who] of PAGE_OWNERS) if (re.test(pagePath)) return who;
  return 'lead';
}

const FILE_OWNERS = [
  [/^\/(css\/base\.css|js\/shell\.js|fonts\/|img\/ts\/|media\/|vercel\.json|site\.webmanifest|robots\.txt|sitemap\.xml)/, 'shell'],
  [/^\/(index\.html|css\/home\.css|js\/home(-[^/]*)?\.js)/, 'landing'],
  [/^\/(manifesto|desk|404)\.html|^\/notes\/|^\/legal\/|^\/css\/pages\.css|^\/js\/pages\.js/, 'pages'],
  [/^\/js\/(rpc|chain|engine|wallet|format)\.js|^\/api\//, 'chain'],
  [/^\/js\/(abi|engine-code)\.js/, 'contracts'],
  [/^\/(app|oracle)\.html|^\/css\/app\.css|^\/js\/(app|oracle)\.js/, 'app'],
  [/^\/(docs|deck|security)\.html|^\/css\/docs\.css|^\/js\/(docs|deck)\.js/, 'docs'],
  [/^\/(og\.png)/, 'qa'],
  [/^\/(js\/config\.js|img\/brand\/|img\/stocks\/|favicon|apple-touch-icon|icon-|data\/|vendor\/)/, 'lead'],
];
export function ownerOfFile(url) {
  let p = url;
  try { p = new URL(url, 'http://x').pathname; } catch { /* keep */ }
  for (const [re, who] of FILE_OWNERS) if (re.test(p)) return who;
  return null;
}

// Headless Chrome follows the OS appearance: pin light mode (and full motion) so every run sees the same page.
export async function lightMedia(tab, touch) {
  await tab.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'no-preference' },
      { name: 'pointer', value: touch ? 'coarse' : 'fine' }, { name: 'hover', value: touch ? 'none' : 'hover' },
      { name: 'any-pointer', value: touch ? 'coarse' : 'fine' }, { name: 'any-hover', value: touch ? 'none' : 'hover' },
    ],
  }).catch(() => {});
}

export const pageSlug = (p) => (p === '/' ? 'home' : p.replace(/^\//, '').replace(/[^a-z0-9]+/gi, '-'));
