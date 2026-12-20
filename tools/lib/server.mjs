// tools/lib/server.mjs: the servers the qa tools need.
//
//   const dev = await ensureDevServer(6075)   // reuses one already listening on the port, else starts tools/dev.mjs
//   await dev.stop()                          // stops it only when this process started it
//   const s = await staticServer(ROOT)        // plain file server on a free port (for tools/og.html)
//   s.url; await s.close()

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './site.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function answers(url, ms = 2500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'manual' });
    await res.arrayBuffer().catch(() => {});
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

export async function ensureDevServer(port, { quiet = true } = {}) {
  const base = `http://127.0.0.1:${port}`;
  if (await answers(`${base}/robots.txt`)) return { base, started: false, async stop() {} };
  const proc = spawn(process.execPath, [path.join(ROOT, 'tools', 'dev.mjs')], {
    cwd: ROOT, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' }, stdio: ['ignore', quiet ? 'ignore' : 'inherit', 'inherit'],
  });
  let exited = false;
  proc.on('exit', () => { exited = true; });
  process.once('exit', () => { if (!exited) try { proc.kill('SIGKILL'); } catch { /* gone */ } });
  for (let i = 0; i < 80; i++) {
    if (await answers(`${base}/robots.txt`, 800)) {
      return {
        base, started: true, proc,
        async stop() {
          if (exited) return;
          proc.kill('SIGTERM');
          for (let j = 0; j < 30 && !exited; j++) await sleep(100);
          if (!exited) proc.kill('SIGKILL');
        },
      };
    }
    if (exited) break;
    await sleep(150);
  }
  try { proc.kill('SIGKILL'); } catch { /* gone */ }
  throw new Error(`dev server did not start on port ${port}`);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};

// Read-only file server for tool pages (127.0.0.1, a port the OS picks, so it never takes a builder's port).
export function staticServer(root = ROOT) {
  const server = createServer((req, res) => {
    let p;
    try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.statusCode = 400; return res.end(); }
    const file = path.join(root, p === '/' ? 'index.html' : p);
    if (!file.startsWith(root + path.sep) || p.split('/').some((s) => s.startsWith('.'))) { res.statusCode = 404; return res.end(); }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { res.statusCode = 404; return res.end('not found'); }
      res.setHeader('content-type', TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream');
      res.setHeader('cache-control', 'no-store');
      fs.createReadStream(file).pipe(res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}`, port, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}
