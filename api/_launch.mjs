/*
 * api/_launch.mjs: launches a coin on Pons (Robinhood Chain) for a reply on X. Private: never routed.
 *
 *   launcher()                         the wallet that sends launches (LAUNCHER_KEY), or null: launches are off
 *   launchParams({ name, ticker, logo, user, postId, feeTo })   the factory's argument
 *   launchCoin(params, { dry, budgetMs }) -> { status, token, curve, tx, why }
 *        status: 'launched' | 'pending' (sent, not mined inside the budget) | 'dry' (simulated only)
 *                | 'paused' (no launcher, or it cannot pay) | 'failed'
 *   settle(tx)                         -> { status, token, curve } for a launch left pending
 *   launcherStatus()                   -> { address, eth, funded, launchesAfforded } | null
 *   findLaunch({ ticker, postId }), saveLaunch(row), recentLaunches(n), pendingLaunches()
 *
 * The launcher pays Pons's launch fee and the gas, and is the on-chain deployer. It is never the coin's fee
 * recipient: the 2% creator fee on trades goes to the wallet the person who asked has linked. The key is read from
 * the environment and never logged. The factory, its launchToken call and the TokenLaunched log are the ones the
 * owner's Teak Tree agent launches through in production.
 */
import { encodeFunctionData, decodeFunctionResult, parseAbi, keccak256, stringToHex, getAddress, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { forward } from './_lchain.mjs';
import { readJson, updateJson } from './_store.mjs';
import { PONS, CHAIN } from './_lcfg.mjs';

export const FACTORY = PONS.factory.toLowerCase();
export const FACTORY_ABI = parseAbi([
  'function launchFee() view returns (uint256)',
  'function launchToken((string name, string symbol, string logo, string description, (string, string, string, string, string) socials, address creatorFeeRecipient, uint16 creatorTaxBps, bool buybackEnabled, bytes32 expectedEconomics, bytes32 salt) params, uint256 launchConfigId, address pairToken) payable returns (address token, address curve)',
]);
export const LAUNCHED_TOPIC = keccak256(stringToHex('TokenLaunched(address,address,address,address,uint256,uint256)'));
export const TAX_BPS = 200; // 2% of every trade, to the wallet that asked for the launch
const GAS_MARGIN_WEI = 5n * 10n ** 14n; // kept above the launch fee for gas
const ORIGIN = 'https://www.claudeus.app';
const ZERO32 = '0x' + '00'.repeat(32);
const INDEX = 'launches/index.json';

let forced = null; // tests: { address, launch(params, opts) -> result, settle(tx) -> result }
export function setLauncherForTests(v) { forced = v; }

export function launcher() {
  if (forced) return { address: forced.address };
  const k = String(process.env.LAUNCHER_KEY || '').trim().replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{64}$/.test(k)) return null;
  try { return privateKeyToAccount('0x' + k); } catch { return null; }
}

export const saltOf = (postId) => keccak256(stringToHex(`claudeus-x:${postId}`));

export function launchParams({ name, ticker, logo, user, postId, feeTo }) {
  const who = String(user || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 15);
  return {
    name,
    symbol: ticker,
    logo: logo || `${ORIGIN}/art/${ticker}.png`,
    description: `${name} (${ticker}): a coin launched by reply through @claudeusApp${who ? ` for @${who}` : ''}. 10,000 CLAUDEUS was burned to launch it. Its creator fee goes to the wallet that asked.`.slice(0, 300),
    socials: [who ? `https://x.com/${who}` : '', '', '', ORIGIN, ''],
    creatorFeeRecipient: getAddress(feeTo),
    creatorTaxBps: TAX_BPS,
    buybackEnabled: false,
    expectedEconomics: ZERO32,
    salt: saltOf(postId),
  };
}

const callData = (params) => encodeFunctionData({ abi: FACTORY_ABI, functionName: 'launchToken', args: [params, 0n, zeroAddress] });

async function rpc(method, params = []) {
  const r = await forward(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  if (r.status !== 200) throw new Error(`the node answered ${r.status}`);
  const out = JSON.parse(r.text);
  if (out.error) { const e = new Error(out.error.message || 'rpc error'); e.rpc = true; throw e; }
  return out.result;
}
const hex = (n) => '0x' + BigInt(n).toString(16);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launchFee() {
  return BigInt(await rpc('eth_call', [{ to: FACTORY, data: encodeFunctionData({ abi: FACTORY_ABI, functionName: 'launchFee' }) }, 'latest']));
}

export function launchedFromReceipt(rc) {
  for (const l of (rc && rc.logs) || []) {
    if (String(l.address || '').toLowerCase() !== FACTORY || !Array.isArray(l.topics) || String(l.topics[0]).toLowerCase() !== LAUNCHED_TOPIC) continue;
    return { token: getAddress('0x' + l.topics[1].slice(26)), curve: getAddress('0x' + l.topics[2].slice(26)) };
  }
  return null;
}

/** Simulates, and unless `dry` signs and sends, one launch. Never throws for a launch that cannot go: it says why. */
export async function launchCoin(params, { dry = false, budgetMs = 20_000 } = {}) {
  if (forced) return forced.launch(params, { dry, budgetMs });
  const acct = launcher();
  if (!acct) return { status: 'paused', why: 'no launcher' };
  const data = callData(params);
  let fee, predicted;
  try {
    fee = await launchFee();
    const out = await rpc('eth_call', [{ from: acct.address, to: FACTORY, data, value: hex(fee) }, 'latest']);
    const [token, curve] = decodeFunctionResult({ abi: FACTORY_ABI, functionName: 'launchToken', data: out });
    predicted = { token: getAddress(token), curve: getAddress(curve) };
  } catch (e) {
    // a launcher without the fee fails here too: tell the two apart by its balance
    try {
      const bal = BigInt(await rpc('eth_getBalance', [acct.address, 'latest']));
      if (fee === undefined || bal < fee + GAS_MARGIN_WEI) return { status: 'paused', why: 'the launcher is out of gas money' };
    } catch { /* fall through */ }
    return { status: 'failed', why: String(e.message || e).slice(0, 140) };
  }
  if (dry) return { status: 'dry', ...predicted };

  let raw, hash;
  try {
    const [nonce, gasPrice, est, bal] = await Promise.all([
      rpc('eth_getTransactionCount', [acct.address, 'pending']),
      rpc('eth_gasPrice'),
      rpc('eth_estimateGas', [{ from: acct.address, to: FACTORY, data, value: hex(fee) }]),
      rpc('eth_getBalance', [acct.address, 'latest']),
    ]);
    const gas = (BigInt(est) * 12n) / 10n, maxFeePerGas = BigInt(gasPrice) * 2n;
    if (BigInt(bal) < fee + gas * maxFeePerGas) return { status: 'paused', why: 'the launcher is out of gas money' };
    raw = await acct.signTransaction({ chainId: CHAIN.id, type: 'eip1559', to: FACTORY, data, value: fee, gas, nonce: Number(BigInt(nonce)), maxFeePerGas, maxPriorityFeePerGas: 0n });
    hash = keccak256(raw);
    try { await rpc('eth_sendRawTransaction', [raw]); }
    catch (e) { if (!/already known|nonce too low/i.test(String(e.message))) throw e; }
  } catch (e) {
    return { status: 'failed', why: String(e.message || e).slice(0, 140) };
  }
  const end = Date.now() + Math.max(2000, budgetMs);
  while (Date.now() < end) {
    await sleep(700);
    const got = await settle(hash).catch(() => null);
    if (got && got.status !== 'pending') return { ...got, tx: hash, token: got.token || predicted.token, curve: got.curve || predicted.curve };
  }
  return { status: 'pending', tx: hash, ...predicted };
}

/** Where a sent launch stands: 'pending' until it is mined, then 'launched' with its addresses, or 'failed'. */
export async function settle(tx) {
  if (forced) return forced.settle(tx);
  const rc = await rpc('eth_getTransactionReceipt', [tx]);
  if (!rc) return { status: 'pending' };
  if (rc.status !== '0x1') return { status: 'failed', why: 'the launch transaction reverted' };
  return { status: 'launched', ...(launchedFromReceipt(rc) || {}) };
}

/** The launcher's address and what it holds, for the status the site shows. Never the key. */
export async function launcherStatus() {
  const acct = launcher();
  if (!acct) return null;
  if (forced) return { address: forced.address, eth: 1, funded: true, launchesAfforded: 100 };
  try {
    const [bal, fee] = await Promise.all([rpc('eth_getBalance', [acct.address, 'latest']), launchFee()]);
    const wei = BigInt(bal);
    return { address: acct.address, eth: Number(wei / 10n ** 12n) / 1e6, funded: wei >= fee + GAS_MARGIN_WEI, launchesAfforded: Number(wei / (fee + GAS_MARGIN_WEI / 5n)) };
  } catch {
    return { address: acct.address, eth: null, funded: null, launchesAfforded: null };
  }
}

// ------------------------------------------------------------------ records

const tidyIndex = (v) => ({ items: Array.isArray(v && v.items) ? v.items : [] });

/** One row per reply that asked for a launch, newest first. Keyed by the reply's id. */
export async function saveLaunch(row) {
  return updateJson(INDEX, (cur) => {
    const items = tidyIndex(cur).items.filter((x) => x.postId !== row.postId);
    return { items: [row, ...items].slice(0, 2000) };
  }, { init: { items: [] } });
}

export async function findLaunch({ ticker = null, postId = null } = {}) {
  const cur = await readJson(INDEX);
  const items = tidyIndex(cur && cur.value).items;
  if (postId) return items.find((x) => x.postId === String(postId)) || null;
  // a ticker launches through this account once; a launch that failed frees it
  return items.find((x) => x.ticker === String(ticker).toUpperCase() && x.status !== 'failed' && x.status !== 'dry') || null;
}

export async function recentLaunches(n = 20) {
  const cur = await readJson(INDEX);
  return tidyIndex(cur && cur.value).items.filter((x) => x.status === 'launched').slice(0, n)
    .map((x) => ({ ticker: x.ticker, name: x.name, user: x.user, token: x.token, tx: x.tx, at: x.at }));
}

export async function pendingLaunches() {
  const cur = await readJson(INDEX);
  return tidyIndex(cur && cur.value).items.filter((x) => x.status === 'pending' && x.tx);
}
