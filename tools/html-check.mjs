#!/usr/bin/env node
/*
 * tools/html-check.mjs: structural checks on every shipped HTML page, run by tools/ship.sh before a deploy.
 *
 *   node tools/html-check.mjs        exit 1 and list every problem
 *
 * Browsers repair broken markup silently, so the visual gates in verify.mjs pass a page whose source says the same
 * paragraph twice. On 2026-09-20 an automated copy sweep applied overlapping fixes and left four pages with a
 * paragraph nested inside a copy of itself; readers saw sentences twice and nothing failed. This catches that shape:
 *
 *   nested     a <p>, <li> or <dd> opened again before the first one closed, on the same line
 *   doubled    </p></p>, </li></li>, </dd></dd>
 *   repeated   the same sentence of 70 characters or more appearing twice in a page's visible text
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', 'reference', 'contracts', 'tools', 'docs', '.git', '.vercel', 'lib']);

function pages(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name) || name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...pages(full));
    else if (name.endsWith('.html')) out.push(full);
  }
  return out;
}

const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'");

const problems = [];
for (const file of pages(ROOT)) {
  const rel = relative(ROOT, file);
  const src = readFileSync(file, 'utf8');
  src.split('\n').forEach((line, i) => {
    for (const tag of ['p', 'li', 'dd']) {
      const open = new RegExp(`<${tag}[\\s>]`, 'g');
      const close = new RegExp(`</${tag}>`, 'g');
      let depth = 0;
      const events = [];
      for (const m of line.matchAll(open)) events.push([m.index, 1]);
      for (const m of line.matchAll(close)) events.push([m.index, -1]);
      events.sort((a, b) => a[0] - b[0]);
      for (const [, d] of events) {
        depth += d;
        if (depth > 1) { problems.push(`${rel}:${i + 1} nested <${tag}> inside <${tag}>`); break; }
      }
      if (line.includes(`</${tag}></${tag}>`)) problems.push(`${rel}:${i + 1} doubled </${tag}>`);
    }
  });
  const body = src.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<head[\s\S]*?<\/head>/, ' ');
  const text = decode(body.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
  const seen = new Map();
  for (const sentence of text.split(/(?<=[.!?:])\s/)) {
    const s = sentence.trim();
    if (s.length < 70) continue;
    seen.set(s, (seen.get(s) || 0) + 1);
  }
  for (const [s, n] of seen) if (n > 1) problems.push(`${rel} repeated x${n}: "${s.slice(0, 90)}..."`);
}

if (problems.length) {
  console.error(`html-check: ${problems.length} problem(s)`);
  for (const p of problems) console.error('  ' + p);
  process.exit(1);
}
console.log('html-check: every shipped page is structurally clean');
