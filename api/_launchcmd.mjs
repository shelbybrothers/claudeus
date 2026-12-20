/*
 * api/_launchcmd.mjs: reads a launch order out of a reply. Private: never routed. Fixed patterns, no model.
 *
 *   isLaunch(text)     true when the text starts like a launch order ("launch ...", "deploy ...")
 *   parseLaunch(text)  -> { ok: true, coin: { name, ticker } } | { ok: false, why }
 *   FORMAT             the one line that shows how to write it
 *
 * Accepted: "launch Night Owl (OWL)", "launch Night Owl $OWL", "launch $OWL Night Owl", "launch Night Owl OWL",
 *           "launch name Night Owl ticker OWL". The ticker is 2 to 10 letters or digits; the name 2 to 32 characters.
 */
export const FORMAT = 'launch Ant Tropic (TROPIC)';

const START = /^(?:please\s+)?(?:launch|deploy)\b[\s:,-]*/i;
// tickers that would pass a coin off as something it is not: the house token, the chain's money, the listed stocks
const RESERVED = new Set(['CLAUDEUS', 'ANT', 'ETH', 'WETH', 'BTC', 'WBTC', 'USD', 'USDG', 'USDC', 'USDT', 'USDE', 'DAI', 'SOL', 'BNB', 'XAU', 'SPY', 'QQQ', 'NVDA', 'TSLA', 'AAPL', 'MSFT', 'AMZN', 'GOOG', 'GOOGL', 'META', 'HOOD', 'PONS']);
const PASSING_OFF = /\b(official|robinhood|claudeus|morpho|uniswap|chainlink|airdrop|presale|giveaway)\b/i;

export const isLaunch = (text) => START.test(String(text || '').trim());

const tidy = (s) => String(s || '').replace(/[​-‍﻿]/g, '').replace(/\s+/g, ' ').trim();

export function parseLaunch(text) {
  let t = tidy(text).replace(START, '');
  if (!t) return { ok: false, why: 'the name and the ticker are missing' };
  let ticker = null, name = null, m;
  if ((m = /^name\s+(.+?)\s+ticker\s+\$?([A-Za-z0-9]{1,16})\b/i.exec(t))) { name = m[1]; ticker = m[2]; }
  else if ((m = /\$([A-Za-z0-9]{1,16})\b/.exec(t))) { ticker = m[1]; name = (t.slice(0, m.index) + ' ' + t.slice(m.index + m[0].length)); }
  else if ((m = /\(\s*([A-Za-z0-9]{1,16})\s*\)/.exec(t))) { ticker = m[1]; name = (t.slice(0, m.index) + ' ' + t.slice(m.index + m[0].length)); }
  // a bare ticker in capitals at the end also counts: "launch Night Owl OWL"
  else if ((m = /^(.+?)\s+([A-Z0-9]{2,10})$/.exec(t)) && /[A-Z]/.test(m[2]) && /[a-z]/.test(m[1])) { name = m[1]; ticker = m[2]; }
  if (!ticker) return { ok: false, why: 'the ticker is missing: write it in brackets after the name, like (OWL)' };
  ticker = ticker.toUpperCase();
  // a name ends at the first sentence break or line of chatter after it
  name = tidy(String(name).split(/[\n.!?;|]| https?:| @/)[0]).replace(/^["'“”‘’]+|["'“”‘’,:-]+$/g, '').trim();
  if (ticker.length < 2 || ticker.length > 10) return { ok: false, why: 'the ticker must be 2 to 10 letters or digits' };
  if (!/[A-Z]/.test(ticker)) return { ok: false, why: 'the ticker needs at least one letter' };
  if (name.length < 2) return { ok: false, why: 'the name is missing: write it before the ticker' };
  if (name.length > 32) return { ok: false, why: 'the name must be 32 characters or fewer' };
  if (!/^[A-Za-z0-9][A-Za-z0-9 .,'&+-]*$/.test(name)) return { ok: false, why: 'the name may use letters, numbers, spaces and . , \' & + - only' };
  if (RESERVED.has(ticker)) return { ok: false, why: `the ticker ${ticker} is reserved` };
  if (PASSING_OFF.test(name)) return { ok: false, why: 'that name would pass the coin off as something it is not' };
  return { ok: true, coin: { name, ticker } };
}
