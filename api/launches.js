// /api/launches: the coins launched by reply so far, newest first, and whether launching is open. Public, read-only.
//   GET -> { open, rule, handle, format, launcher: { address, eth, funded } | null, launches: [{ ticker, name, user, token, tx, at }] }
import { recentLaunches, launcherStatus } from './_launch.mjs';
import { burnRule } from './_credits.mjs';
import { FORMAT } from './_launchcmd.mjs';
import { send, fail } from './_util.mjs';

export default async function handler(req, res) {
  if (req.method !== 'GET') return fail(res, 405, 'method', 'Use GET.');
  const rule = burnRule();
  const handle = String(process.env.X_HANDLE || '').replace(/^@/, '').trim() || null;
  let launches = [];
  try { launches = await recentLaunches(24); } catch { /* an empty list is the honest answer when the store is down */ }
  const l = await launcherStatus();
  res.setHeader('cache-control', 'public, s-maxage=30, stale-while-revalidate=120');
  send(res, 200, { open: rule.on && !!l && l.funded !== false && !!handle && process.env.X_DRY !== '1', rule, handle, format: FORMAT, launcher: l, launches });
}
