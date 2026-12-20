// /api/mcp: Claudeus as a remote MCP server, so an AI agent (Claude first of all) can read the market and quote
// the engine. Streamable HTTP, stateless: every POST carries one JSON-RPC message (or a batch) and gets its answer
// as JSON. There is no session and no server-sent stream, so GET answers 405, as the transport allows.
//
// Add it as a custom connector with the URL https://claudeus.app/api/mcp (no sign-in: every tool only reads public
// chain data). The tools live in api/_tools.mjs; build_arb_transaction returns an unsigned transaction and never
// touches a key.
import { TOOLS, callTool, ToolError } from './_tools.mjs';
import { readBody, HttpError } from './_util.mjs';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER = { name: 'claudeus', title: 'Claudeus', version: '1.0.0', websiteUrl: 'https://claudeus.app' };
const INSTRUCTIONS = [
  'Claudeus reads Robinhood stock tokens across Uniswap v3 pools on Robinhood Chain (chain id 4663) and quotes flash arbitrage cycles against its own engine contract.',
  'Start with market_overview or find_opportunities; use stock_detail for one ticker and quote_route for one route at one size.',
  'All numbers come from the chain at call time; quote again before acting, because gaps usually close within blocks.',
  'build_arb_transaction returns an UNSIGNED transaction: show it to the user and let them review and sign it in their own wallet. Never ask anyone for a private key or seed phrase.',
  'This is public market data, not financial advice, and profit is never guaranteed.',
].join(' ');

// a light per-address limit per instance, to keep one client from flooding the chain node
const WINDOW_MS = 60_000;
const PER_WINDOW = 90;
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now - h.start > WINDOW_MS) { hits.set(ip, { start: now, n: 1 }); return false; }
  h.n++;
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v.start > WINDOW_MS) hits.delete(k);
  return h.n > PER_WINDOW;
}

function cors(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'POST, GET, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type, accept, authorization, mcp-session-id, mcp-protocol-version, last-event-id');
  res.setHeader('access-control-expose-headers', 'mcp-session-id, mcp-protocol-version');
  res.setHeader('access-control-max-age', '86400');
}

function reply(res, status, body) {
  res.statusCode = status;
  res.setHeader('cache-control', 'no-store');
  if (body === undefined) return res.end();
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });

async function answer(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return rpcError(msg && msg.id, -32600, 'Invalid request: send a JSON-RPC 2.0 message.');
  if (typeof msg.method !== 'string') return null; // a response from the client: nothing to answer
  if (!('id' in msg)) return null;                  // a notification (initialized, cancelled): accepted, no answer
  const { id, method } = msg;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  switch (method) {
    case 'initialize': {
      const want = params.protocolVersion;
      return ok(id, {
        protocolVersion: VERSIONS.includes(want) ? want : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, { tools: TOOLS });
    case 'tools/call': {
      const name = String(params.name || '');
      if (!TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, `Unknown tool: ${name || '(none)'}`);
      try {
        const out = await callTool(name, params.arguments || {});
        return ok(id, {
          content: [{ type: 'text', text: `${out.text}\n\n${JSON.stringify(out.data, null, 1)}` }],
          structuredContent: out.data,
          isError: false,
        });
      } catch (e) {
        const text = e instanceof ToolError
          ? e.message
          : `The chain read failed (${String((e && e.message) || e).slice(0, 160)}). Try again in a few seconds.`;
        if (!(e instanceof ToolError)) console.error('[claudeus mcp]', name, e && (e.stack || e.message));
        return ok(id, { content: [{ type: 'text', text }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return reply(res, 204);
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST, OPTIONS');
    return reply(res, 405, rpcError(null, -32000, 'This MCP server answers JSON-RPC over POST (streamable HTTP, no SSE stream). How to connect: https://claudeus.app/connect'));
  }
  const pv = req.headers['mcp-protocol-version'];
  if (pv && !VERSIONS.includes(String(pv))) return reply(res, 400, rpcError(null, -32600, `Unsupported MCP-Protocol-Version: ${pv}`));
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  if (limited(ip)) {
    res.setHeader('retry-after', '30');
    return reply(res, 429, rpcError(null, -32000, 'Too many requests. Wait half a minute.'));
  }
  let body;
  try {
    body = await readBody(req, 64 * 1024);
  } catch (e) {
    return reply(res, e instanceof HttpError && e.status === 413 ? 413 : 400, rpcError(null, -32700, 'Parse error: send a JSON-RPC message as JSON.'));
  }
  if (Array.isArray(body)) {
    if (!body.length || body.length > 10) return reply(res, 400, rpcError(null, -32600, 'Send between 1 and 10 messages in a batch.'));
    const out = (await Promise.all(body.map(answer))).filter(Boolean);
    return out.length ? reply(res, 200, out) : reply(res, 202);
  }
  const out = await answer(body);
  return out ? reply(res, 200, out) : reply(res, 202);
}
