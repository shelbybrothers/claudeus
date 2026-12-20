/*
 * api/_store.mjs: small JSON state for wallet links, drafts and the X worker, in Vercel Blob. Private: never routed.
 * (The store of the owner's other agents, which runs in production.)
 *
 *   readJson(path) -> { value, etag } | null
 *   writeJson(path, value, { etag }) -> { etag }      etag given: only if the blob still has it (else StoreConflict)
 *   createJson(path, value) -> true | false           false when the path already exists (a claim, atomically)
 *   updateJson(path, fn, { init, tries }) -> value    read, fn(current), write with ifMatch; retried on a conflict
 *   removeJson(path)
 *   storeMode() -> 'blob' | 'local'
 *
 * Paths: links/x/<X user id>.json, links/w/<wallet>.json, links/code/<CODE>.json (wallet links);
 * burns/<tx>.json and credits/<wallet>.json (launch credits bought by burning the token);
 * x/state.json (since_id, today's counts), x/log/<yyyy-mm-dd>/<mentionId>.json (one per mention, claim first).
 *
 * With BLOB_READ_WRITE_TOKEN: @vercel/blob (private store). Without it: JSON files under .data/ (CLAUDEUS_DATA_DIR to
 * move them), which is what local dev and the tests use.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

export class StoreConflict extends Error {
  constructor(path) { super(`${path} changed while it was being written.`); this.code = 'conflict'; }
}

const SAFE = /^[a-z0-9][a-z0-9._/-]{0,200}\.json$/i;
function check(path) {
  if (!SAFE.test(path) || path.includes('..') || path.includes('//')) throw new Error(`bad store path: ${path}`);
  return path;
}

export const storeMode = () => (process.env.BLOB_READ_WRITE_TOKEN ? 'blob' : 'local');

// ------------------------------------------------------------------ Vercel Blob

let blobLib = null;
const lib = async () => (blobLib ||= await import('@vercel/blob'));
const access = () => (process.env.BLOB_ACCESS === 'public' ? 'public' : 'private');
const PREFIX = () => (process.env.BLOB_PREFIX || 'claudeus/').replace(/^\/+/, '');

async function blobRead(path) {
  const { get } = await lib();
  const r = await get(PREFIX() + path, { access: access(), useCache: false, abortSignal: AbortSignal.timeout(8000) });
  if (!r || r.statusCode !== 200 || !r.stream) return null;
  const text = await new Response(r.stream).text();
  // a weak ETag (W/"...") never matches ifMatch, so every conditional write of that file would fail: use the tag itself
  return { value: JSON.parse(text), etag: String(r.blob.etag || "").replace(/^W\//, "") };
}

async function blobPut(path, value, opts) {
  const { put } = await lib();
  return put(PREFIX() + path, JSON.stringify(value), {
    access: access(),
    addRandomSuffix: false,
    contentType: 'application/json',
    cacheControlMaxAge: 60,
    abortSignal: AbortSignal.timeout(10000),
    ...opts,
  });
}

async function blobWrite(path, value, { etag } = {}) {
  const { BlobPreconditionFailedError } = await lib();
  try {
    const r = await blobPut(path, value, etag ? { allowOverwrite: true, ifMatch: etag } : { allowOverwrite: true });
    return { etag: r.etag };
  } catch (e) {
    if (e instanceof BlobPreconditionFailedError) throw new StoreConflict(path);
    // two writers at once: the store answers a plain BlobError ("The conditional request cannot succeed due to a
    // conflicting operation against this resource"), which is a conflict too and must be retried, not thrown
    if (/conditional request|conflicting operation|precondition/i.test(String(e && e.message))) throw new StoreConflict(path);
    throw e;
  }
}

async function blobCreate(path, value) {
  try {
    await blobPut(path, value, { allowOverwrite: false });
    return true;
  } catch (e) {
    // the blob exists (or the write failed for another reason): look before deciding
    const { head, BlobNotFoundError } = await lib();
    try {
      await head(PREFIX() + path);
      return false;
    } catch (h) {
      if (h instanceof BlobNotFoundError) throw e;
      throw h;
    }
  }
}

async function blobRemove(path) {
  const { del } = await lib();
  await del(PREFIX() + path).catch(() => {});
}

// ------------------------------------------------------------------ local files

const ROOT = resolvePath(fileURLToPath(new URL('..', import.meta.url)));
const dataDir = () => resolvePath(process.env.CLAUDEUS_DATA_DIR || (process.env.VERCEL ? '/tmp/claudeus-data' : join(ROOT, '.data')));
const fileOf = (path) => join(dataDir(), check(path));
const tagOf = (text) => `"${createHash('sha1').update(text).digest('hex')}"`;

async function localRead(path) {
  let text;
  try { text = await readFile(fileOf(path), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  return { value: JSON.parse(text), etag: tagOf(text) };
}

// a conditional local write reads, compares and renames: one at a time per file, so it is as atomic as Blob's ifMatch
const writing = new Map();
function localWrite(path, value, opts = {}) {
  const run = (writing.get(path) || Promise.resolve()).then(() => localWrite_(path, value, opts));
  const tail = run.catch(() => {});
  writing.set(path, tail);
  tail.then(() => { if (writing.get(path) === tail) writing.delete(path); });
  return run;
}

async function localWrite_(path, value, { etag } = {}) {
  const file = fileOf(path);
  await mkdir(dirname(file), { recursive: true });
  if (etag) {
    const cur = await localRead(path);
    if (!cur || cur.etag !== etag) throw new StoreConflict(path);
  }
  const text = JSON.stringify(value);
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, file);
  return { etag: tagOf(text) };
}

async function localCreate(path, value) {
  const file = fileOf(path);
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(file, JSON.stringify(value), { flag: 'wx' });
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
}

async function localRemove(path) {
  await unlink(fileOf(path)).catch(() => {});
}

// ------------------------------------------------------------------ the interface

export async function readJson(path) {
  check(path);
  return storeMode() === 'blob' ? blobRead(path) : localRead(path);
}

export async function writeJson(path, value, opts = {}) {
  check(path);
  return storeMode() === 'blob' ? blobWrite(path, value, opts) : localWrite(path, value, opts);
}

export async function createJson(path, value) {
  check(path);
  return storeMode() === 'blob' ? blobCreate(path, value) : localCreate(path, value);
}

export async function removeJson(path) {
  check(path);
  return storeMode() === 'blob' ? blobRemove(path) : localRemove(path);
}

/** Read-modify-write. fn gets a copy of the current value (or init) and returns the new one. */
export async function updateJson(path, fn, { init = {}, tries = 5 } = {}) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    const cur = await readJson(path);
    const next = await fn(cur ? cur.value : structuredClone(init));
    try {
      if (cur) await writeJson(path, next, { etag: cur.etag });
      else if (!(await createJson(path, next))) throw new StoreConflict(path);
      return next;
    } catch (e) {
      if (!(e instanceof StoreConflict)) throw e;
      last = e;
      await new Promise((r) => setTimeout(r, 120 + Math.random() * 380));
    }
  }
  throw last || new StoreConflict(path);
}

// ------------------------------------------------------------------ days

export const dayOf = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
