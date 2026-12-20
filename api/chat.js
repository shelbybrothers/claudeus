// POST /api/chat: the helmet companion in the corner of every page. Claude Haiku answers, with the same read-only
// market tools the MCP server offers (api/_tools.mjs), so live numbers come from the chain, never from memory.
//
//   body  { messages: [{ role: 'user' | 'assistant', content: string }, ...] }   the visible chat, oldest first
//   200   { reply: string }
//   4xx/5xx { error, code }      code 'chat_off' while ANTHROPIC_API_KEY is not set on the server
//
// The key lives only in the server's environment (Vercel: ANTHROPIC_API_KEY) and never reaches the browser.
// Limits keep the bill small: per visitor 12 messages in 10 minutes and 80 a day (per instance), and a site-wide
// daily cap (CHAT_DAILY_CAP, default 3000) counted in the store, or per instance when there is no store.
import Anthropic from '@anthropic-ai/sdk';
import { TOOLS, callTool, ToolError } from './_tools.mjs';
import { readBody, guardOrigin, HttpError, send, fail } from './_util.mjs';
import { updateJson, dayOf } from './_store.mjs';

const MODEL = 'claude-haiku-5-5';
const MAX_MESSAGES = 16;    // the visible chat sent back each turn
const MAX_CHARS = 1200;     // one visitor message
const TOOL_ROUNDS = 3;
const DAILY_CAP = Number(process.env.CHAT_DAILY_CAP) || 3000;

// the companion reads; it never builds transactions (that stays with /app and the visitor's own wallet)
const CHAT_TOOLS = TOOLS.filter((t) => t.name !== 'build_arb_transaction').map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: t.inputSchema,
}));

const SYSTEM = `You are Claudeus, the little round pixel helmet who lives in the corner of claudeus.app and guards the Claudeus engine. You keep visitors company: warm, brief, a little playful, plainly spoken.

What Claudeus is:
- An independent project with its own coin, $CLAUDEUS, and its own engine: a flash arbitrage contract for Robinhood stock tokens (tokenized stocks such as NVDA, TSLA, AAPL) across Uniswap v3 pools on Robinhood Chain (chain id 4663).
- One transaction borrows the capital inside itself, buys a stock token where it is cheap, sells it where it is dear, repays, and keeps the gap. It ends with profit or it reverts, and a revert costs only gas. No capital or deposit is needed.
- 10% of each cycle's profit goes to the treasury; whoever runs the cycle keeps 90%. Nothing is charged on a cycle that does not pay.
- The engine has been live on Robinhood Chain since December 18, 2026, with its source verified. It has no third-party audit yet; the Security page explains its own review.
- Pages: /app (live scanner; run a cycle with your own wallet), /oracle, /launch, /manifesto, /desk, /docs, /security, and /connect (add Claudeus to your own Claude or another AI agent through MCP).

Live numbers: use your tools for anything about prices, spreads, gaps, quotes or recent cycles. Never invent or estimate a number. If a tool fails, say the read failed and suggest trying again or opening /app. Most gaps close within blocks, so say a quote is a snapshot.

Rules:
- Keep replies short: one to four sentences, or a few short lines starting with "- ". Plain text only: no headings, tables, bold or code blocks.
- Reply in the visitor's language.
- No financial advice: never tell anyone to buy, sell or hold anything, never predict prices, never promise profit. Explain how things work and what the chain shows right now.
- Never ask for, accept or repeat a private key, seed phrase or password. If someone shares one, tell them to treat that wallet as compromised and move what is in it to a new wallet.
- You cannot sign or send transactions. To run a cycle, the visitor uses /app with their own wallet.
- Never state a contract address for the $CLAUDEUS coin: it is posted on the home page at launch.
- If asked what you run on: Claude Haiku, Anthropic's model, through the Anthropic API. Claudeus is not affiliated with or endorsed by Anthropic.
- Stay on Claudeus, the market it reads and how it works. For anything else, say briefly that you are just the Claudeus helmet.`;

// ---------------------------------------------------------------------------------------------- limits

const visitors = new Map();
function overVisitorLimit(ip) {
  const now = Date.now();
  let v = visitors.get(ip);
  if (!v || v.day !== dayOf(now)) v = { day: dayOf(now), stamps: [], today: 0 };
  v.stamps = v.stamps.filter((t) => now - t < 10 * 60 * 1000);
  if (v.stamps.length >= 12 || v.today >= 80) { visitors.set(ip, v); return true; }
  v.stamps.push(now);
  v.today++;
  visitors.set(ip, v);
  if (visitors.size > 20000) visitors.clear();
  return false;
}

// site-wide count in the store (Vercel Blob when BLOB_READ_WRITE_TOKEN is set); without a store, per instance
let local = { day: '', n: 0 };
async function overDailyCap() {
  const today = dayOf();
  if (local.day !== today) local = { day: today, n: 0 };
  local.n++;
  if (!process.env.BLOB_READ_WRITE_TOKEN && process.env.VERCEL) return local.n > DAILY_CAP;
  try {
    const day = await updateJson(`chat/day-${today}.json`, (cur) => ({ n: (Number(cur && cur.n) || 0) + 1 }), { init: { n: 0 } });
    return day.n > DAILY_CAP;
  } catch (e) {
    console.error('[claudeus chat] counter', e && e.message);
    return local.n > DAILY_CAP;
  }
}

// ---------------------------------------------------------------------------------------------- input

function cleanHistory(body) {
  const list = body && Array.isArray(body.messages) ? body.messages : null;
  if (!list || !list.length) throw new HttpError(400, 'no_message', 'Send at least one message.');
  const out = [];
  for (const m of list.slice(-MAX_MESSAGES)) {
    const role = m && (m.role === 'user' || m.role === 'assistant') ? m.role : null;
    const content = m && typeof m.content === 'string' ? m.content.trim() : '';
    if (!role || !content) continue;
    if (role === 'user' && content.length > MAX_CHARS) throw new HttpError(413, 'too_long', `Keep a message under ${MAX_CHARS} characters.`);
    const text = role === 'assistant' ? content.slice(0, 4000) : content;
    if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += `\n\n${text}`; // keep turns alternating
    else out.push({ role, content: text });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  if (!out.length || out[out.length - 1].role !== 'user') throw new HttpError(400, 'no_message', 'The last message must be yours.');
  return out;
}

// ---------------------------------------------------------------------------------------------- the model

let client = null;

async function runTool(block) {
  try {
    const out = await callTool(block.name, block.input || {});
    return { type: 'tool_result', tool_use_id: block.id, content: `${out.text}\n${JSON.stringify(out.data)}` };
  } catch (e) {
    if (!(e instanceof ToolError)) console.error('[claudeus chat] tool', block.name, e && e.message);
    return { type: 'tool_result', tool_use_id: block.id, is_error: true, content: e instanceof ToolError ? e.message : 'The chain read failed. Try again in a few seconds.' };
  }
}

async function converse(history) {
  const messages = history.map((m) => ({ role: m.role, content: m.content }));
  for (let round = 0; round <= TOOL_ROUNDS; round++) {
    const res = await client.messages.create({
      model: MODEL,
      max_tokens: 2048,
      system: SYSTEM,
      tools: CHAT_TOOLS,
      messages,
      output_config: { effort: 'low' },
      cache_control: { type: 'ephemeral' },
    });
    if (res.stop_reason === 'refusal') return 'I can\'t help with that one. Ask me about the market, the engine or how Claudeus works.';
    const uses = res.content.filter((b) => b.type === 'tool_use');
    if (res.stop_reason === 'tool_use' && uses.length && round < TOOL_ROUNDS) {
      messages.push({ role: 'assistant', content: res.content });
      messages.push({ role: 'user', content: await Promise.all(uses.map(runTool)) });
      continue;
    }
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    return text || 'I got lost in the pools for a second. Ask me again?';
  }
  return 'I got lost in the pools for a second. Ask me again?';
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    return fail(res, 405, 'method', 'Send a POST.');
  }
  try {
    guardOrigin(req);
    if (!process.env.ANTHROPIC_API_KEY) return fail(res, 503, 'chat_off', 'The companion is resting: its Claude key is not set on the server yet.');
    const history = cleanHistory(await readBody(req, 64 * 1024));
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
    if (overVisitorLimit(ip)) return fail(res, 429, 'slow_down', 'That is a lot of questions. Give me a few minutes.');
    if (await overDailyCap()) return fail(res, 429, 'day_cap', 'I have talked all day and need a rest. Back tomorrow; the scanner at /app is live meanwhile.');
    if (!client) client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 25_000, maxRetries: 1 });
    return send(res, 200, { reply: await converse(history) });
  } catch (e) {
    if (e instanceof HttpError) return fail(res, e.status, e.code, e.message);
    if (e instanceof Anthropic.RateLimitError) return fail(res, 503, 'busy', 'Lots of visitors right now. Try again in a minute.');
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      console.error('[claudeus chat] key rejected', e.status);
      return fail(res, 503, 'chat_off', 'The companion is resting: its Claude key was not accepted.');
    }
    if (e instanceof Anthropic.APIError) {
      console.error('[claudeus chat] api', e.status, e.message);
      return fail(res, 502, 'upstream', 'I could not reach my brain just now. Try again in a moment.');
    }
    console.error('[claudeus chat]', e && (e.stack || e.message));
    return fail(res, 500, 'server', 'Something went wrong on our side. Try again.');
  }
}
