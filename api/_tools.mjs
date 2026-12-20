/*
 * api/_tools.mjs: the read-only tools an AI agent can use on Claudeus. Private helper (never routed): api/mcp.js
 * serves them over MCP, and api/chat.js lets the site's companion call them.
 *
 *   TOOLS                      MCP tool definitions (name, title, description, inputSchema, annotations)
 *   callTool(name, args)    -> { data, text } on success; throws ToolError (a message for the agent) on bad input
 *
 * Every number comes from the chain at call time, through the same modules the site uses (js/chain.js for pools and
 * routes, js/engine.js for quotes against the live engine). Nothing here signs or sends: build_arb_transaction returns
 * an unsigned transaction for the user to check and sign in their own wallet.
 */
import { Interface, formatUnits } from 'ethers';
import { CHAIN, ENGINE, PERIPHERY, PROTOCOL, BRAND } from '../js/config.js';
import { ENGINE_ABI } from '../js/abi.js';
import * as rpcMod from '../js/rpc.js';
import * as chain from '../js/chain.js';
import * as engine from '../js/engine.js';

rpcMod.configure({ rpc: process.env.RH_RPC_URL || CHAIN.rpc, base: process.env.SITE_URL || 'https://claudeus.app' });

export class ToolError extends Error {}

const SITE = 'https://claudeus.app';
const NOT_ADVICE = 'Public chain data, not financial advice. Pool prices move every block; a quote is a snapshot, not a promise.';
const r2 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Number(n.toFixed(2)) : null);
const r4 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Number(n.toPrecision(6)) : null);
const plain = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x)));

async function universe() {
  const u = await chain.readUniverse({ maxAgeMs: 15000 });
  if (!u || !Array.isArray(u.stocks)) throw new Error('The market read failed. Try again in a few seconds.');
  return u;
}

function header(u) {
  return { chain: `${CHAIN.name} (${CHAIN.id})`, block: u.block ?? null, source: u.source, stale: !!u.stale, ethUsd: r2(u.ethUsd) };
}

function routeRow(r) {
  return {
    route_id: r.id,
    label: r.label,
    path: r.keys ? r.keys.join(' > ') : null,
    hops: r.hops,
    start: r.start,
    buy_usd: r4(r.buy && r.buy.priceUsd),
    sell_usd: r4(r.sell && r.sell.priceUsd),
    gross_gap_bps: r2(r.grossBps),
    pool_fees_bps: r2(r.feeBps),
    edge_after_fees_bps: r2(r.midEdgeBps),
    capacity_usd: r2(r.capacityUsd),
  };
}

function findStock(u, symbol) {
  const want = String(symbol || '').trim().toUpperCase().replace(/^\$/, '');
  if (!want) throw new ToolError('symbol is required, for example "NVDA".');
  const s = u.stocks.find((x) => x.symbol.toUpperCase() === want);
  if (!s) throw new ToolError(`No stock token "${want}" on Claudeus. Known symbols: ${u.stocks.map((x) => x.symbol).join(', ')}.`);
  return s;
}

function findRoute(u, id) {
  const want = String(id || '').trim();
  if (!want) throw new ToolError('route_id is required. Get one from find_opportunities or stock_detail.');
  for (const s of u.stocks) {
    const r = (s.routes || []).find((x) => x.id === want);
    if (r) return r;
  }
  throw new ToolError(`No route "${want}" right now. Route ids look like "NVDA.U500.W500.E100"; get fresh ones from find_opportunities or stock_detail.`);
}

function sizeOf(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 1e6) throw new ToolError('size_usd must be a number between 1 and 1,000,000.');
  return n;
}

async function gasCost(route, amountIn, from, opts) {
  try {
    const g = await engine.estimateGas(route, amountIn, from, opts);
    return { gas: g.gas !== null ? Number(g.gas) : null, gas_usd: r4(g.costUsd), gas_source: g.source };
  } catch {
    return { gas: null, gas_usd: null, gas_source: 'unknown' };
  }
}

function quoteRow(route, q, u) {
  const j = engine.quoteJson(route, q, { ethUsd: u.ethUsd, block: u.block ?? null });
  return {
    ok: j.ok,
    size_usd: j.sizeUsd,
    amount_in: j.amountIn,
    amount_out: j.amountOut,
    profit: j.profit,
    profit_usd: j.profitUsd,
    to_caller_usd: j.toYouUsd,
    protocol_fee_share: `${PROTOCOL.feeBps / 100}% of profit`,
    start_token: j.start,
    error: j.error,
  };
}

// ---------------------------------------------------------------------------------------------- definitions

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

export const TOOLS = [
  {
    name: 'market_overview',
    title: 'Market overview',
    description: 'Every Robinhood stock token Claudeus tracks on Robinhood Chain, read live: USD price, the spread between its Uniswap v3 pools, pool depth, and the best arbitrage route with its edge after pool fees. Start here.',
    inputSchema: {
      type: 'object',
      properties: {
        symbols: { type: 'array', items: { type: 'string' }, description: 'Only these tickers, for example ["NVDA", "TSLA"]. Leave out for all.' },
        sort: { type: 'string', enum: ['edge', 'spread', 'depth', 'symbol'], description: 'Order of the list. Default: edge (best route first).' },
        limit: { type: 'integer', minimum: 1, maximum: 60, description: 'Most rows to return. Default 60.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Market overview', ...READ },
  },
  {
    name: 'stock_detail',
    title: 'Stock detail',
    description: 'One stock token in depth: each of its pools (fee tier, quote token, price, depth) and the arbitrage routes between them, best edge first.',
    inputSchema: {
      type: 'object',
      properties: { symbol: { type: 'string', description: 'Ticker, for example "NVDA".' } },
      required: ['symbol'],
      additionalProperties: false,
    },
    annotations: { title: 'Stock detail', ...READ },
  },
  {
    name: 'find_opportunities',
    title: 'Find opportunities',
    description: 'Routes whose price gap is wider than their pool fees right now, each quoted by the live Claudeus engine at its best size: profit, the caller\'s 90% share, and typical gas. Most gaps close within blocks and many do not survive price impact, so expect few or none.',
    inputSchema: {
      type: 'object',
      properties: {
        min_edge_bps: { type: 'number', description: 'Least edge after pool fees, in basis points. Default 0.' },
        limit: { type: 'integer', minimum: 1, maximum: 8, description: 'Routes to quote. Default 5.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Find opportunities', ...READ },
  },
  {
    name: 'quote_route',
    title: 'Quote a route',
    description: 'Ask the live Claudeus engine what one flash cycle on a route returns at a given size, through an eth_call (nothing is sent). Returns profit, the caller\'s share and typical gas.',
    inputSchema: {
      type: 'object',
      properties: {
        route_id: { type: 'string', description: 'Route id from find_opportunities or stock_detail, for example "NVDA.U500.W500.E100".' },
        size_usd: { type: 'number', minimum: 1, maximum: 1000000, description: 'Cycle size in US dollars.' },
      },
      required: ['route_id', 'size_usd'],
      additionalProperties: false,
    },
    annotations: { title: 'Quote a route', ...READ },
  },
  {
    name: 'build_arb_transaction',
    title: 'Build an unsigned cycle',
    description: 'Build an UNSIGNED transaction that runs one flash cycle on the Claudeus engine, for the user to review and sign in their own wallet. It re-quotes first and refuses when the cycle does not pay. Nothing is signed or sent here, and no key is ever needed. The cycle borrows its capital inside the transaction: it either ends with profit or reverts, and a revert costs only gas.',
    inputSchema: {
      type: 'object',
      properties: {
        route_id: { type: 'string', description: 'Route id from find_opportunities.' },
        size_usd: { type: 'number', minimum: 1, maximum: 1000000, description: 'Cycle size in US dollars (use the best size find_opportunities reported).' },
        recipient: { type: 'string', description: 'Wallet that receives the profit and signs the transaction (0x...).' },
        guard_pct: { type: 'number', minimum: 0, maximum: 100, description: 'Revert unless at least this share of the quoted profit arrives. Default 50.' },
        deadline_seconds: { type: 'integer', minimum: 30, maximum: 900, description: 'Seconds until the cycle expires. Default 120.' },
      },
      required: ['route_id', 'size_usd', 'recipient'],
      additionalProperties: false,
    },
    annotations: { title: 'Build an unsigned cycle', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'recent_cycles',
    title: 'Recent cycles',
    description: 'The latest flash cycles the Claudeus engine ran on chain (its Arb events): when, which stock, size, profit and the fee share.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Cycles to return. Default 10.' } },
      additionalProperties: false,
    },
    annotations: { title: 'Recent cycles', ...READ },
  },
  {
    name: 'engine_info',
    title: 'Engine facts',
    description: 'How Claudeus works and where it lives: the engine and periphery contract addresses on Robinhood Chain, the fee split, verified source, and links.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Engine facts', ...READ },
  },
];

// ---------------------------------------------------------------------------------------------- handlers

const handlers = {
  async market_overview({ symbols, sort = 'edge', limit = 60 } = {}) {
    const u = await universe();
    const want = Array.isArray(symbols) && symbols.length ? new Set(symbols.map((s) => String(s).toUpperCase().replace(/^\$/, ''))) : null;
    let rows = u.stocks
      .filter((s) => !want || want.has(s.symbol.toUpperCase()))
      .map((s) => ({
        symbol: s.symbol,
        name: s.label || s.name,
        price_usd: r4(s.priceUsd),
        spread_bps: r2(s.spreadBps),
        depth_usd: r2(s.depthUsd),
        live_pools: s.livePools,
        best_route: s.best ? { route_id: s.best.id, label: s.best.label, edge_after_fees_bps: r2(s.best.midEdgeBps), capacity_usd: r2(s.best.capacityUsd) } : null,
      }));
    const by = {
      edge: (a, b) => ((b.best_route ? b.best_route.edge_after_fees_bps : -1e9) - (a.best_route ? a.best_route.edge_after_fees_bps : -1e9)),
      spread: (a, b) => (b.spread_bps ?? -1) - (a.spread_bps ?? -1),
      depth: (a, b) => (b.depth_usd ?? -1) - (a.depth_usd ?? -1),
      symbol: (a, b) => a.symbol.localeCompare(b.symbol),
    }[sort] || ((a, b) => 0);
    rows = rows.sort(by).slice(0, Math.max(1, Math.min(60, Number(limit) || 60)));
    const open = rows.filter((r) => r.best_route && r.best_route.edge_after_fees_bps > 0).length;
    return {
      data: { ...header(u), stocks: rows, note: NOT_ADVICE },
      text: `${rows.length} stock tokens at block ${u.block ?? 'n/a'}${u.stale ? ' (stale read)' : ''}; ${open} with a route wider than its pool fees.`,
    };
  },

  async stock_detail({ symbol } = {}) {
    const u = await universe();
    const s = findStock(u, symbol);
    const pools = (s.pools || []).map((p) => ({
      pool: p.address,
      key: p.key,
      quote: p.quote,
      fee_tier_bps: p.fee / 100,
      price_usd: r4(p.priceUsd),
      depth_usd: r2(p.depthUsd),
      deviation_bps: r2(p.devBps),
      live: !!p.live,
    }));
    const routes = (s.routes || []).slice().sort((a, b) => b.midEdgeBps - a.midEdgeBps).slice(0, 15).map(routeRow);
    return {
      data: { ...header(u), symbol: s.symbol, name: s.label || s.name, token: s.address, price_usd: r4(s.priceUsd), spread_bps: r2(s.spreadBps), pools, routes, note: NOT_ADVICE },
      text: `${s.symbol}: ${pools.length} pools, best route edge ${routes[0] ? routes[0].edge_after_fees_bps : 'n/a'} bps after fees.`,
    };
  },

  async find_opportunities({ min_edge_bps = 0, limit = 5 } = {}) {
    const u = await universe();
    const min = Number(min_edge_bps) || 0;
    const n = Math.max(1, Math.min(8, Number(limit) || 5));
    const cands = u.stocks
      .flatMap((s) => s.routes || [])
      .filter((r) => r.midEdgeBps > min)
      .sort((a, b) => b.midEdgeBps - a.midEdgeBps)
      .slice(0, n);
    const out = [];
    for (const r of cands) {
      const b = await engine.bestSize(r, u.ethUsd).catch((e) => ({ ok: false, error: String(e.message || e) }));
      const gas = b.ok ? await gasCost(r, b.amountIn, null, { ethUsd: u.ethUsd }) : { gas: null, gas_usd: null };
      const toYouUsd = b.ok ? r4(b.toYouUsd) : null;
      out.push({
        ...routeRow(r),
        quoted: !!b.ok,
        best_size_usd: b.ok ? r2(b.sizeUsd) : null,
        profit_usd: b.ok ? r4(b.profitUsd) : null,
        to_caller_usd: toYouUsd,
        typical_gas_usd: gas.gas_usd,
        net_after_gas_usd: toYouUsd !== null && gas.gas_usd !== null ? r4(toYouUsd - gas.gas_usd) : null,
        pays_now: !!(b.ok && b.profitable && (gas.gas_usd === null || toYouUsd > gas.gas_usd)),
        error: b.ok ? null : b.error || 'no quote',
      });
    }
    const paying = out.filter((o) => o.pays_now).length;
    return {
      data: { ...header(u), routes_checked: out.length, opportunities: out, note: NOT_ADVICE },
      text: out.length
        ? `${out.length} routes wider than their fees; ${paying} pay after price impact and gas at block ${u.block ?? 'n/a'}.`
        : `No route is wider than its pool fees at block ${u.block ?? 'n/a'}. The market is in line.`,
    };
  },

  async quote_route({ route_id, size_usd } = {}) {
    const u = await universe();
    const route = findRoute(u, route_id);
    const size = sizeOf(size_usd);
    const amountIn = engine.toStartUnits(size, route, u.ethUsd);
    const q = await engine.quote(route, amountIn);
    const gas = await gasCost(route, amountIn, null, { ethUsd: u.ethUsd });
    const row = quoteRow(route, q, u);
    return {
      data: { ...header(u), route: routeRow(route), quote: row, typical_gas_usd: gas.gas_usd, note: NOT_ADVICE },
      text: row.ok ? `${route.id} at $${size}: profit ${row.profit_usd} USD before gas (caller keeps ${row.to_caller_usd}).` : `${route.id} at $${size} does not quote: ${row.error}`,
    };
  },

  async build_arb_transaction({ route_id, size_usd, recipient, guard_pct = 50, deadline_seconds = 120 } = {}) {
    if (!rpcMod.isAddress(String(recipient || ''))) throw new ToolError('recipient must be a 0x wallet address (40 hex characters).');
    const to = rpcMod.getAddress(String(recipient));
    if (!ENGINE.address) throw new ToolError('The engine is not deployed, so there is nothing to build yet.');
    const u = await universe();
    const route = findRoute(u, route_id);
    const size = sizeOf(size_usd);
    const amountIn = engine.toStartUnits(size, route, u.ethUsd);
    const q = await engine.quote(route, amountIn);
    const row = quoteRow(route, q, u);
    if (!q.ok || !(q.profit > 0n)) {
      throw new ToolError(`This cycle does not pay at $${size} right now (${row.ok ? `profit ${row.profit_usd} USD` : row.error}), so there is nothing worth signing. Check find_opportunities again.`);
    }
    const guard = Math.max(0, Math.min(100, Number(guard_pct)));
    const minProfit = engine.minProfitFor(q.profit, Number.isFinite(guard) ? guard : 50);
    const secs = Math.max(30, Math.min(900, Number(deadline_seconds) || 120));
    const deadline = BigInt(Math.floor(Date.now() / 1000) + secs);
    const used = q.amountInUsed && q.amountInUsed > 0n ? q.amountInUsed : amountIn;
    const data = new Interface(ENGINE_ABI).encodeFunctionData('arb', [route.pools, route.startAddress, used, minProfit, to, deadline]);
    const gas = await gasCost(route, used, to, { minProfit, ethUsd: u.ethUsd, deadlineSec: secs });
    return {
      data: {
        ...header(u),
        unsigned_transaction: { chainId: CHAIN.id, to: ENGINE.address, from: to, data, value: '0x0', gas: gas.gas !== null ? `0x${Math.ceil(gas.gas * 1.25).toString(16)}` : null },
        decoded: { function: 'arb', pools: route.pools, start: route.startAddress, amountIn: used.toString(), minProfit: minProfit.toString(), to, deadline: deadline.toString() },
        quote: row,
        typical_gas_usd: gas.gas_usd,
        expires_at: new Date(Number(deadline) * 1000).toISOString(),
        how_to_use: 'Unsigned. Show it to the user, then they review and sign it in their own wallet on Robinhood Chain (chain id 4663). Nobody here holds keys. If the gap closes before it lands, the cycle reverts and only gas is spent. The same cycle runs from the site at https://claudeus.app/app.',
        note: NOT_ADVICE,
      },
      text: `Unsigned cycle on ${route.id} at $${size}: quoted profit ${row.profit_usd} USD, reverts unless ${guard}% of it arrives, expires in ${secs} s. Sign it in your own wallet.`,
    };
  },

  async recent_cycles({ limit = 10 } = {}) {
    const n = Math.max(1, Math.min(25, Number(limit) || 10));
    const logs = await chain.arbLogs({ limit: n, withTime: true });
    const rows = logs.map((d) => plain({
      at: d.at ? new Date(d.at).toISOString() : null,
      block: d.block,
      tx: d.hash,
      symbol: d.symbol || null,
      caller: d.caller || null,
      to: d.to || null,
      start_token: d.start,
      amount_in: d.amountIn !== undefined ? formatUnits(d.amountIn, d.startDecimals) : null,
      profit: d.profit !== undefined ? formatUnits(d.profit, d.startDecimals) : null,
      fee: d.fee !== undefined ? formatUnits(d.fee, d.startDecimals) : null,
      to_caller: d.toYou !== undefined ? formatUnits(d.toYou, d.startDecimals) : null,
      explorer: `${CHAIN.explorer}/tx/${d.hash}`,
    }));
    return {
      data: { chain: `${CHAIN.name} (${CHAIN.id})`, engine: ENGINE.address, cycles: rows },
      text: rows.length ? `${rows.length} recent cycles; the latest at block ${rows[0].block}.` : 'No cycles on chain yet: the engine is live and waiting for its first one.',
    };
  },

  async engine_info() {
    const sourcify = (a) => `https://repo.sourcify.dev/${CHAIN.id}/${a}`;
    return {
      data: {
        name: BRAND && BRAND.name ? BRAND.name : 'Claudeus',
        what: 'A flash arbitrage engine for Robinhood stock tokens across Uniswap v3 pools on Robinhood Chain. One transaction borrows the capital, buys where the token is cheap, sells where it is dear, repays, and keeps the gap. It ends with profit or it reverts; a revert costs only gas.',
        chain: { id: CHAIN.id, name: CHAIN.name, explorer: CHAIN.explorer },
        engine: { address: ENGINE.address, deployed_block: ENGINE.block, source: ENGINE.address ? sourcify(ENGINE.address) : null },
        periphery: { runner: PERIPHERY.runner, desk: PERIPHERY.desk, source: [sourcify(PERIPHERY.runner), sourcify(PERIPHERY.desk)] },
        fee: `${PROTOCOL.feeBps / 100}% of each cycle's profit goes to the treasury; the caller keeps the rest. Nothing is charged on a cycle that does not pay.`,
        max_hops: PROTOCOL.maxHops,
        links: { site: SITE, app: `${SITE}/app`, docs: `${SITE}/docs`, security: `${SITE}/security`, x: BRAND && BRAND.x ? BRAND.x : null },
        note: 'Claudeus is an independent project. ' + NOT_ADVICE,
      },
      text: `Claudeus engine ${ENGINE.address} on ${CHAIN.name} (${CHAIN.id}); ${PROTOCOL.feeBps / 100}% of profit to the treasury.`,
    };
  },
};

export async function callTool(name, args = {}) {
  const fn = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : null;
  if (!fn) throw new ToolError(`Unknown tool "${name}". Tools: ${TOOLS.map((t) => t.name).join(', ')}.`);
  if (args !== null && typeof args !== 'object') throw new ToolError('Tool arguments must be an object.');
  const out = await fn(args || {});
  return { data: plain(out.data), text: out.text };
}
