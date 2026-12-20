#!/usr/bin/env node
/*
 * fork-e2e.mjs: the Claudeus engine against REAL Robinhood Chain pools on a local anvil fork.
 * Run it through script/fork-e2e.sh, which starts the forwarder and anvil and stops them afterwards.
 *
 *   RPC=http://127.0.0.1:8671 node script/fork-e2e.mjs
 *
 * Every transaction goes to that anvil node (the script refuses anything that is not anvil on chain 4663). anvil only
 * READS mainnet state. Nothing here signs for, or sends anything to, Robinhood Chain itself.
 *
 * For each scenario it: pushes one real pool out of line with a large swap from a funded account, finds the best
 * cycle size with the engine's own quotes, runs arb from a FRESH EOA that holds no tokens at all (just gas), and
 * checks on the node: profit to `to`, fee to the treasury, exactly the quoted amounts, engine balance zero, pools
 * converged. It also checks the deployed runtime equals js/engine-code.js and that a state-override quote (the app's
 * pre-deploy path) returns the same numbers as the deployed engine. On success it writes contracts/gas.json.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

const C = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(C, '..');
const RPC = process.env.RPC || 'http://127.0.0.1:8671';
const { ENGINE_ABI } = await import(join(ROOT, 'js/abi.js'));
const { ENGINE_RUNTIME } = await import(join(ROOT, 'js/engine-code.js'));
const cfg = await import(join(ROOT, 'js/config.js'));

// ------------------------------------------------------------------ constants
const USDG = cfg.USDG.address;
const WETH = cfg.WETH.address;
const ROUTER = cfg.UNI.swapRouter02;
const WETH_USDG = cfg.UNI.wethUsdgPool;
const OWNER = '0xe7Cf57cAeE65C644218ddeE6c225d8E5D851A64c'; // Claudeus owner = treasury (script/Mainnet.sol)
const NVDA = cfg.UNIVERSE.find((s) => s.symbol === 'NVDA');
const poolOf = (quote, fee) => NVDA.pools.find((p) => p.quote === quote && p.fee === fee).address;
const U05 = poolOf('USDG', 500);
const U30 = poolOf('USDG', 3000);
const W05 = poolOf('WETH', 500);
const W30 = poolOf('WETH', 3000);
const NAMES = { [U05]: 'NVDA/USDG 0.05%', [U30]: 'NVDA/USDG 0.30%', [W05]: 'NVDA/WETH 0.05%', [W30]: 'NVDA/WETH 0.30%', [WETH_USDG]: 'WETH/USDG 0.01%' };
// anvil's first two default accounts, exactly as anvil prints them (fork-only keys)
const DEPLOYER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const WHALE_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

const ERC20 = ['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function transfer(address,uint256) returns (bool)'];
const WETH_ABI = [...ERC20, 'function deposit() payable'];
const POOL = ['function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)', 'function token0() view returns (address)', 'function token1() view returns (address)'];
const ROUTER_ABI = ['function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)'];

// ---------------------------------------------------------------------- output
const T0 = Date.now();
const secs = () => ((Date.now() - T0) / 1000).toFixed(0);
const say = (s = '') => console.log(s);
const stage = (s) => console.log(`\n\x1b[1m[${secs()}s] ${s}\x1b[0m`);
let fails = 0;
function check(ok, what) {
  if (ok) console.log(`  \x1b[32mPASS\x1b[0m  ${what}`);
  else {
    console.log(`  \x1b[31mFAIL\x1b[0m  ${what}`);
    fails++;
  }
  return ok;
}
function die(msg) {
  console.error(`\x1b[31m${msg}\x1b[0m`);
  process.exit(1);
}

// ---------------------------------------------------------------------- node
const provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: ethers.Network.from(4663), batchMaxCount: 1, polling: true, pollingInterval: 100 });
const send = (m, p = []) => provider.send(m, p);
if ((await send('eth_chainId')) !== '0x1237') die(`${RPC} is not chain 4663`);
if (!/anvil/i.test(await send('web3_clientVersion'))) die(`${RPC} is not an anvil node; refusing to send anything`);
const forkBlock = Number(await send('eth_blockNumber'));
say(`anvil ${RPC}, fork block ${forkBlock}`);

const iface = new ethers.Interface(ENGINE_ABI);
const usdg = new ethers.Contract(USDG, ERC20, provider);
const weth = new ethers.Contract(WETH, WETH_ABI, provider);
const nvda = new ethers.Contract(NVDA.address, ERC20, provider);
const tok = { [USDG]: usdg, [WETH]: weth, [NVDA.address]: nvda };
const sym = { [USDG]: 'USDG', [WETH]: 'WETH', [NVDA.address]: 'NVDA' };
const dec = { [USDG]: 6, [WETH]: 18, [NVDA.address]: 18 };
const fmt = (raw, t) => ethers.formatUnits(raw, dec[t]);

async function prepAccount(pk) {
  const w = new ethers.Wallet(pk, provider);
  // Robinhood Chain has EIP-7702 delegations on anvil's default accounts; the fork inherits them. Clear them.
  if ((await provider.getCode(w.address)) !== '0x') await send('anvil_setCode', [w.address, '0x']);
  await send('anvil_setBalance', [w.address, ethers.toQuantity(ethers.parseEther('100000'))]);
  return new ethers.NonceManager(w);
}

async function mid(pool, tokenIn) {
  const p = new ethers.Contract(pool, POOL, provider);
  const [s0, t0] = await Promise.all([p.slot0(), p.token0()]);
  const x = Number(s0.sqrtPriceX96) / 2 ** 96;
  const px = x * x; // token1 per token0, raw units
  return tokenIn.toLowerCase() === t0.toLowerCase() ? px : 1 / px;
}
/** cycle gross edge in bps: product of the pools' mid rates along the route, minus one (fees ignored). */
async function grossBps(pools, tokens) {
  let r = 1;
  for (let i = 0; i < pools.length; i++) r *= await mid(pools[i], tokens[i]);
  return (r - 1) * 1e4;
}
async function ethUsd() {
  // WETH/USDG pool: token0 is WETH (18 dp), token1 USDG (6 dp)
  return (await mid(WETH_USDG, WETH)) * 1e12;
}

// ------------------------------------------------------------------ 1 deploy
stage('1  deploy the engine with the mainnet constructor arguments');
const deployer = await prepAccount(DEPLOYER_PK);
const whale = await prepAccount(WHALE_PK);
const artifact = JSON.parse(readFileSync(join(C, 'out/Claudeus.sol/Claudeus.json'), 'utf8'));
const factoryC = new ethers.ContractFactory(artifact.abi, artifact.bytecode.object, deployer);
const mainnetSol = readFileSync(join(C, 'script/Mainnet.sol'), 'utf8');
const k = (n) => mainnetSol.match(new RegExp(`constant ${n} = (\\w+)`))[1];
const deployed = await factoryC.deploy(k('FACTORY'), k('USDG'), k('WETH'), k('STOCK_CODEHASH'), k('OWNER'), k('TREASURY'), Number(k('FEE_BPS')));
const deployRcpt = await deployed.deploymentTransaction().wait();
const ENGINE = await deployed.getAddress();
const engine = new ethers.Contract(ENGINE, ENGINE_ABI, provider);
say(`  engine ${ENGINE}  (deploy gas ${deployRcpt.gasUsed})`);
const code = await provider.getCode(ENGINE);
check(code === ENGINE_RUNTIME, `deployed runtime equals js/engine-code.js (${(code.length - 2) / 2} bytes)`);
check((await engine.owner()) === OWNER && (await engine.treasury()) === OWNER, 'owner and treasury are the mainnet owner');
check(Number(await engine.feeBps()) === 1000, 'feeBps is 1000 (10% of profit)');
check(ethers.getAddress(await engine.factory()) === cfg.UNI.factory, 'factory immutable is the Uniswap v3 factory');

// --------------------------------------------------------------- 2 fund whale
stage('2  fund the pushing account: USDG out of the WETH/USDG pool, WETH by wrapping ETH');
const FUND_USDG = 400_000n * 10n ** 6n;
await send('anvil_impersonateAccount', [WETH_USDG]);
await send('anvil_setBalance', [WETH_USDG, ethers.toQuantity(ethers.parseEther('1'))]);
const poolSigner = await provider.getSigner(WETH_USDG);
await (await usdg.connect(poolSigner).transfer(await whale.getAddress(), FUND_USDG)).wait();
await send('anvil_stopImpersonatingAccount', [WETH_USDG]);
await (await weth.connect(whale).deposit({ value: ethers.parseEther('2000') })).wait();
const WHALE = await whale.getAddress();
say(`  whale ${WHALE}: ${fmt(await usdg.balanceOf(WHALE), USDG)} USDG, ${fmt(await weth.balanceOf(WHALE), WETH)} WETH`);
await (await usdg.connect(whale).approve(ROUTER, ethers.MaxUint256)).wait();
await (await weth.connect(whale).approve(ROUTER, ethers.MaxUint256)).wait();
const router = new ethers.Contract(ROUTER, ROUTER_ABI, whale);

const treasuryStart = { [USDG]: await usdg.balanceOf(OWNER), [WETH]: await weth.balanceOf(OWNER) };
const feesPaid = { [USDG]: 0n, [WETH]: 0n };

async function push(tokenIn, fee, amount) {
  const tx = await router.exactInputSingle({ tokenIn, tokenOut: NVDA.address, fee, recipient: WHALE, amountIn: amount, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n });
  await tx.wait();
}

// ------------------------------------------------------------- quote helpers
async function quoteMany(pools, start, amounts) {
  const data = iface.encodeFunctionData('quoteMany', [amounts.map(() => pools), amounts.map(() => start), amounts]);
  const res = await send('eth_call', [{ to: ENGINE, data, gas: '0x5f5e100' }, 'latest']);
  const [used, out, ok] = iface.decodeFunctionResult('quoteMany', res);
  return amounts.map((a, i) => ({ amountIn: a, ok: ok[i], used: used[i], out: out[i], profit: ok[i] ? out[i] - used[i] : null }));
}
async function quoteOne(pools, start, amount, to = ENGINE, override) {
  const data = iface.encodeFunctionData('quote', [pools, start, amount]);
  const params = [{ to, data, gas: '0x5f5e100' }, 'latest'];
  if (override) params.push(override);
  const res = await send('eth_call', params);
  const [used, out] = iface.decodeFunctionResult('quote', res);
  return { used, out, profit: out - used };
}
/** grid in dollars, then golden-section on the best bracket */
async function bestSize(pools, start, ethPrice) {
  const usd = [25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
  const toUnits = (d) => (start === USDG ? BigInt(Math.round(d * 1e6)) : ethers.parseEther((d / ethPrice).toFixed(18)));
  const grid = await quoteMany(pools, start, usd.map(toUnits));
  let bi = -1;
  grid.forEach((g, i) => { if (g.ok && g.profit > 0n && (bi < 0 || g.profit > grid[bi].profit)) bi = i; });
  if (bi < 0) return { grid, best: null };
  let lo = bi > 0 ? usd[bi - 1] : usd[0] / 2;
  let hi = bi < usd.length - 1 ? usd[bi + 1] : usd[bi] * 2;
  const f = async (d) => {
    const [q] = await quoteMany(pools, start, [toUnits(d)]);
    return q.ok ? q.profit : -(10n ** 30n);
  };
  const g = (Math.sqrt(5) - 1) / 2;
  let x1 = hi - g * (hi - lo), x2 = lo + g * (hi - lo);
  let f1 = await f(x1), f2 = await f(x2);
  for (let i = 0; i < 18; i++) {
    if (f1 < f2) { lo = x1; x1 = x2; f1 = f2; x2 = lo + g * (hi - lo); f2 = await f(x2); }
    else { hi = x2; x2 = x1; f2 = f1; x1 = hi - g * (hi - lo); f1 = await f(x1); }
  }
  const d = f1 > f2 ? x1 : x2;
  const amount = toUnits(d);
  const q = await quoteOne(pools, start, amount);
  const best = q.profit > grid[bi].profit ? { usd: d, amountIn: amount, ...q } : { usd: usd[bi], amountIn: grid[bi].amountIn, used: grid[bi].used, out: grid[bi].out, profit: grid[bi].profit };
  return { grid, best };
}

// ---------------------------------------------------------------- scenarios
const runs = [];

async function scenario(name, pools, start, pushes) {
  stage(`${name}: ${pools.map((p) => NAMES[p]).join(' -> ')}, start ${sym[start]}`);
  const tokens = (await engine.path(pools, start)).map((a) => ethers.getAddress(a));
  say(`  path ${tokens.map((t) => sym[t]).join(' -> ')}`);
  const gross0 = await grossBps(pools, tokens);
  const ePx = await ethUsd();

  // push until the engine quotes a real profit (a few dollars at least)
  let best = null;
  let grossPushed = gross0;
  for (const [i, p] of pushes.entries()) {
    await push(p.tokenIn, p.fee, p.amount);
    grossPushed = await grossBps(pools, tokens);
    say(`  push ${i + 1}: ${fmt(p.amount, p.tokenIn)} ${sym[p.tokenIn]} buys NVDA in ${NAMES[p.pool]}; cycle mid edge ${gross0.toFixed(1)} -> ${grossPushed.toFixed(1)} bps`);
    const r = await bestSize(pools, start, ePx);
    best = r.best;
    const minUsd = 2;
    if (best && (start === USDG ? Number(best.profit) / 1e6 : (Number(best.profit) / 1e18) * ePx) >= minUsd) break;
  }
  if (!check(!!best, 'the engine quotes a profitable size after the push')) return;
  const profitUsd = start === USDG ? Number(best.profit) / 1e6 : (Number(best.profit) / 1e18) * ePx;
  say(`  best size ~$${best.usd.toFixed(0)}: amountIn ${fmt(best.amountIn, start)} ${sym[start]}, quote out ${fmt(best.out, start)}, profit ${fmt(best.profit, start)} ${sym[start]} (~$${profitUsd.toFixed(2)})`);

  // the app's pre-deploy path: same runtime at the preview address with empty storage, via state override
  const shadow = await quoteOne(pools, start, best.amountIn, cfg.ENGINE.previewAddress, { [cfg.ENGINE.previewAddress]: { code: ENGINE_RUNTIME } });
  check(shadow.used === best.used && shadow.out === best.out, 'state-override quote at ENGINE.previewAddress returns the identical numbers');

  // a fresh EOA with nothing but gas
  const caller = ethers.Wallet.createRandom().connect(provider);
  const to = ethers.Wallet.createRandom().address;
  await send('anvil_setBalance', [caller.address, ethers.toQuantity(ethers.parseEther('0.01'))]);
  const callerTokens = await Promise.all(tokens.slice(0, -1).map((t) => tok[t].balanceOf(caller.address)));
  check(callerTokens.every((b) => b === 0n), `caller ${caller.address} holds zero ${tokens.slice(0, -1).map((t) => sym[t]).join('/')}`);

  const fee = (best.profit * 1000n) / 10000n;
  const toYou = best.profit - fee;
  const treBefore = await tok[start].balanceOf(OWNER);
  const head = await provider.getBlock('latest');
  const tx = await engine.connect(caller).arb(pools, start, best.amountIn, toYou, to, head.timestamp + 300);
  const rcpt = await tx.wait();
  check(rcpt.status === 1, `arb mined in block ${rcpt.blockNumber}, gas ${rcpt.gasUsed}`);
  const ev = rcpt.logs.map((l) => { try { return iface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === 'Arb');
  check(!!ev, 'Arb event emitted');
  if (ev) {
    check(ev.args.caller === caller.address && ev.args.to === to && ethers.getAddress(ev.args.start) === start, 'event caller / to / start');
    check(ev.args.amountIn === best.used && ev.args.amountOut === best.out, `event amounts equal the quote exactly (in ${best.used}, out ${best.out})`);
    check(ev.args.profit === best.profit && ev.args.fee === fee, `event profit ${best.profit} and fee ${fee} (10%)`);
  }
  const toBal = await tok[start].balanceOf(to);
  check(toBal === toYou, `to received ${fmt(toBal, start)} ${sym[start]} (profit minus fee)`);
  const treDelta = (await tok[start].balanceOf(OWNER)) - treBefore;
  check(treDelta === fee, `treasury received ${fmt(treDelta, start)} ${sym[start]}`);
  feesPaid[start] += fee;
  const eng = await Promise.all([usdg.balanceOf(ENGINE), weth.balanceOf(ENGINE), nvda.balanceOf(ENGINE)]);
  check(eng.every((b) => b === 0n), 'engine holds 0 USDG, 0 WETH, 0 NVDA');
  const callerAfter = await Promise.all(tokens.slice(0, -1).map((t) => tok[t].balanceOf(caller.address)));
  check(callerAfter.every((b) => b === 0n), 'caller still holds zero tokens (it only paid gas)');
  const grossAfter = await grossBps(pools, tokens);
  check(Math.abs(grossAfter) < Math.abs(grossPushed), `pools converged: cycle mid edge ${grossPushed.toFixed(1)} -> ${grossAfter.toFixed(1)} bps`);
  // the gap that is left is inside the fee band: the same cycle no longer pays
  const again = await bestSize(pools, start, ePx);
  check(!again.best || again.best.profit < best.profit / 10n, 'the same cycle no longer pays after the arb');

  runs.push({
    name,
    hops: pools.length,
    route: pools.map((p) => NAMES[p]).join(' -> '),
    start: sym[start],
    amountIn: best.used.toString(),
    amountOut: best.out.toString(),
    profit: best.profit.toString(),
    fee: fee.toString(),
    profitUsd: Number(profitUsd.toFixed(2)),
    gasUsed: Number(rcpt.gasUsed),
    edgeBps: { beforePush: Number(gross0.toFixed(1)), afterPush: Number(grossPushed.toFixed(1)), afterArb: Number(grossAfter.toFixed(1)) },
  });
}

const U = (n) => BigInt(n) * 10n ** 6n;
const E = (n) => ethers.parseEther(String(n));

// ------------------------------------------------------- K the keeper, --send
stage('K  tools/keeper.mjs --send finds and runs the best NVDA cycle from a fresh key');
// --own-reads: js/chain.js reads all 136 pools, which a cold anvil fork fetches slot by slot for minutes; the keeper's
// own reads quote only NVDA's routes. (The js/chain.js path of --send was run on a warm fork by hand.)
{
  await push(USDG, 3000, U(8000));
  const key = ethers.Wallet.createRandom();
  await send('anvil_setBalance', [key.address, ethers.toQuantity(ethers.parseEther('0.01'))]);
  const before = { [USDG]: await usdg.balanceOf(key.address), [WETH]: await weth.balanceOf(key.address) };
  check(before[USDG] === 0n && before[WETH] === 0n, `keeper key ${key.address} holds no tokens`);
  let out = '';
  try {
    out = execFileSync('node', [join(ROOT, 'tools/keeper.mjs'), '--rpc', RPC, '--engine', ENGINE, '--symbols', 'NVDA', '--own-reads', '--send', '--json', '--min-usd', '0.5'], {
      env: { ...process.env, KEEPER_KEY: key.privateKey }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 240000,
    });
  } catch (e) {
    out = String(e.stdout || '') + String(e.stderr || '');
  }
  const line = out.trim().split('\n').filter((l) => l.startsWith('{')).pop() || '{}';
  let r = {};
  try { r = JSON.parse(line); } catch { r = {}; }
  say(`  keeper said: ${line.slice(0, 300)}`);
  if (check(r.sent === true && r.status === 1, `keeper sent ${r.symbol || '?'} ${r.route || ''} and it mined (gas ${r.gasUsed || '?'})`)) {
    const t = r.start === 'WETH' ? WETH : USDG;
    const got = (await tok[t].balanceOf(key.address)) - before[t];
    check(got === BigInt(r.toYou) && got > 0n, `the keeper key received ${fmt(got, t)} ${sym[t]} (profit ${r.profit}, fee ${r.fee})`);
    feesPaid[t] += BigInt(r.fee);
  }
  const eng = await Promise.all([usdg.balanceOf(ENGINE), weth.balanceOf(ENGINE), nvda.balanceOf(ENGINE)]);
  check(eng.every((b) => b === 0n), 'engine holds nothing after the keeper cycle');
}

await scenario('A  same-quote USDG', [U05, U30], USDG, [
  { pool: U30, tokenIn: USDG, fee: 3000, amount: U(3000) },
  { pool: U30, tokenIn: USDG, fee: 3000, amount: U(6000) },
  { pool: U30, tokenIn: USDG, fee: 3000, amount: U(12000) },
]);
await scenario('B  same-quote WETH', [W05, W30], WETH, [
  { pool: W30, tokenIn: WETH, fee: 3000, amount: E(4) },
  { pool: W30, tokenIn: WETH, fee: 3000, amount: E(8) },
  { pool: W30, tokenIn: WETH, fee: 3000, amount: E(16) },
]);
await scenario('C  cross-quote, 3 hops', [U05, W05, WETH_USDG], USDG, [
  { pool: W05, tokenIn: WETH, fee: 500, amount: E(15) },
  { pool: W05, tokenIn: WETH, fee: 500, amount: E(30) },
  { pool: W05, tokenIn: WETH, fee: 500, amount: E(60) },
]);
await scenario('D  4 hops', [U05, W05, W30, U30], USDG, [
  { pool: W05, tokenIn: WETH, fee: 500, amount: E(30) },
  { pool: U30, tokenIn: USDG, fee: 3000, amount: U(8000) },
  { pool: W05, tokenIn: WETH, fee: 500, amount: E(60) },
  { pool: U30, tokenIn: USDG, fee: 3000, amount: U(16000) },
]);

// --------------------------------------------------------------------- totals
stage('totals, read back from the node');
for (const t of [USDG, WETH]) {
  const d = (await tok[t].balanceOf(OWNER)) - treasuryStart[t];
  check(d === feesPaid[t], `treasury gained ${fmt(d, t)} ${sym[t]} = the sum of the fees`);
}
const engineEnd = await Promise.all([usdg.balanceOf(ENGINE), weth.balanceOf(ENGINE), nvda.balanceOf(ENGINE), provider.getBalance(ENGINE)]);
check(engineEnd.every((b) => b === 0n), 'engine ends holding nothing (USDG, WETH, NVDA, ETH)');

say('');
say('  scenario                      hops   gas used   profit');
for (const r of runs) say(`  ${r.name.padEnd(28)} ${String(r.hops).padStart(4)} ${String(r.gasUsed).padStart(10)}   ~$${r.profitUsd}`);

if (fails) die(`\n${fails} check(s) FAILED`);
const byHops = {};
for (const r of runs) byHops[r.hops] = Math.max(byHops[r.hops] || 0, r.gasUsed);
const gas = {
  about: 'Gas used by a successful Claudeus arb() on an anvil fork of Robinhood Chain (L2 execution gas, from the receipt). On the live chain the node adds a small L1 data component to eth_estimateGas; use estimateGas when the engine is live and these figures before it is. Written by contracts/script/fork-e2e.sh.',
  chainId: 4663,
  forkBlock,
  measuredAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  byHops,
  deployGas: Number(deployRcpt.gasUsed),
  runs,
};
writeFileSync(join(C, 'gas.json'), JSON.stringify(gas, null, 2) + '\n');
say(`\n  wrote contracts/gas.json: ${JSON.stringify(byHops)}`);
console.log(`\n\x1b[32mfork end to end passed in ${secs()}s\x1b[0m`);
