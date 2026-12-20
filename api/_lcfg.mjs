/*
 * api/_lcfg.mjs: what the launch-by-reply engine needs to know, in the shape it was written for. Private: never routed.
 *
 * The engine (api/x-run.js and the modules it imports) came from the owner's Agentum Cash build, where these values
 * live in js/chain/config.js. Here they are read from js/config.js, so the house token, the X account and the chain
 * have one home: fill TOKEN.ca and TOKEN.buyUrl there and the gate, the burn rule and the /launch page open together.
 */
import { CHAIN as SITE_CHAIN, TOKEN as SITE_TOKEN, BRAND } from '../js/config.js';

export const CHAIN = SITE_CHAIN;

// A launch by reply costs 10,000 whole $CLAUDEUS, burned by the wallet that launches (owner, 2026-11-21).
export const TOKEN = Object.freeze({
  ticker: SITE_TOKEN.symbol,
  address: SITE_TOKEN.ca || '',
  decimals: 18,
  minHold: 10000,
  burnPerLaunch: 10000,
  buy: SITE_TOKEN.buyUrl || '',
});

// The account on X that takes launch orders by reply.
export const X = Object.freeze({ handle: BRAND.xHandle, url: BRAND.x });

// Replies carry a short video (owner, 2026-11-21). Each kind of reply has its own clips, served by the site from
// /media/reply/<name>.mp4; a kind with several clips rotates through them so two replies in a row do not look alike.
// A kind with no clip, or a clip X does not take in time, falls back to the drawn card or to plain text.
export const CLIPS = Object.freeze({
  base: 'https://www.claudeus.app/media/reply',
  launched: Object.freeze(['launched-a', 'launched-b']),
  howto: Object.freeze(['howto']),
  linked: Object.freeze(['linked']),
});

// Pons, the launchpad on Robinhood Chain that launches by reply go through.
export const PONS = Object.freeze({
  factory: '0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e',
  coin: (token) => `https://ponsfamily.com/launchpad/${String(token).toLowerCase()}`,
});
