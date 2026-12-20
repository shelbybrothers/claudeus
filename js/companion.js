/*
 * js/companion.js: the round 3D helmet in the bottom-right corner of every page, and the chat behind it.
 *
 *   mountCompanion()   once per page (js/shell.js calls it when the page is idle)
 *
 * The helmet is the same ray-cast ball as the flight (js/helmet3d.js), drawn small every frame: it looks toward the
 * pointer, sways, glows inside an orbit ring, and spins while it waits for an answer. A tap opens a terminal-style
 * chat; answers come from /api/chat (Claude Haiku with the site's read-only market tools). The chat is kept for the
 * tab's session only (sessionStorage). CSP-safe: markup from strings with no style attributes, styles in
 * css/base.css, positions through CSSOM. Reduced motion: one still frame, no sway.
 */
import { createHelmet } from './helmet3d.js';

const STORE = 'claudeus.companion.v1';
const MAX_KEEP = 30;
const MAX_CHARS = 1200;
const GREETING = 'Hi, I\'m Claudeus, the helmet. Ask me what the pools look like right now, how a flash cycle works, or how to plug your own Claude into Claudeus.';
const SUGGEST = ['Any gaps right now?', 'How does a cycle work?', 'Show me NVDA', 'Connect my Claude'];
const LINKS = /(https:\/\/claudeus\.app(?:\/[\w\-/#]*)?|(?<![\w/])\/(?:app|oracle|launch|manifesto|desk|docs|security|connect|deck)\b)/g;

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

function load() {
  try {
    const v = JSON.parse(sessionStorage.getItem(STORE) || 'null');
    return Array.isArray(v) ? v.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string') : null;
  } catch { return null; }
}
function save(log) {
  try { sessionStorage.setItem(STORE, JSON.stringify(log.slice(-MAX_KEEP))); } catch { /* private mode: the chat just is not kept */ }
}

/* text with the site's own paths turned into links; everything else stays text */
function fill(el, text) {
  el.textContent = '';
  let at = 0;
  for (const m of text.matchAll(LINKS)) {
    if (m.index > at) el.append(text.slice(at, m.index));
    const a = document.createElement('a');
    a.href = m[0];
    a.textContent = m[0];
    el.append(a);
    at = m.index + m[0].length;
  }
  if (at < text.length) el.append(text.slice(at));
}

export function mountCompanion() {
  if (document.querySelector('.cmp') || !document.body) return;
  const root = document.createElement('div');
  root.className = 'cmp';
  root.innerHTML = `
    <section class="cmp__panel" id="cmp-panel" role="dialog" aria-modal="false" aria-labelledby="cmp-title" hidden>
      <header class="cmp__bar">
        <span class="cmp__dot" aria-hidden="true"></span>
        <h2 class="cmp__title" id="cmp-title">claudeus://companion</h2>
        <span class="cmp__state" data-cmp-state>online</span>
        <button class="cmp__close" type="button" aria-label="Close the chat" data-cmp-close>&times;</button>
      </header>
      <div class="cmp__log" role="log" aria-live="polite" data-cmp-log></div>
      <div class="cmp__chips" data-cmp-chips></div>
      <form class="cmp__form" data-cmp-form>
        <label class="cmp__sr" for="cmp-input">Message for Claudeus</label>
        <input class="cmp__input" id="cmp-input" name="q" type="text" maxlength="${MAX_CHARS}" autocomplete="off" enterkeyhint="send" placeholder="ask the helmet...">
        <button class="cmp__send" type="submit">send</button>
      </form>
      <p class="cmp__fine">Answers by Claude Haiku through the Anthropic API. Not financial advice. Claudeus is not affiliated with Anthropic.</p>
    </section>
    <button class="cmp__orb" type="button" aria-label="Chat with Claudeus" aria-expanded="false" aria-controls="cmp-panel" data-cmp-orb>
      <span class="cmp__halo" aria-hidden="true"></span>
      <span class="cmp__ring" aria-hidden="true"><span class="cmp__sat"></span></span>
      <canvas class="cmp__helm" aria-hidden="true"></canvas>
      <span class="cmp__badge" aria-hidden="true" data-cmp-badge>ask me</span>
    </button>`;
  document.body.append(root);

  const $ = (sel) => root.querySelector(sel);
  const panel = $('#cmp-panel');
  const orb = $('[data-cmp-orb]');
  const logEl = $('[data-cmp-log]');
  const chips = $('[data-cmp-chips]');
  const form = $('[data-cmp-form]');
  const input = $('#cmp-input');
  const state = $('[data-cmp-state]');
  const badge = $('[data-cmp-badge]');
  const helm = createHelmet($('.cmp__helm'), { res: 56 });

  // ---------------------------------------------------------------- the helmet
  let thinking = false;
  let spinFrom = 0;          // a quick full turn on hover / open
  let look = { x: 0, y: 0 }; // where the pointer is, -1..1 around the orb
  let ease = { x: 0, y: 0 };
  let spin = 0;
  let last = 0;
  let drawn = 0;
  const still = reduced();
  addEventListener('pointermove', (e) => {
    const r = orb.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    look = { x: Math.max(-1, Math.min(1, (e.clientX - cx) / 500)), y: Math.max(-1, Math.min(1, (e.clientY - cy) / 400)) };
  }, { passive: true });
  orb.addEventListener('pointerenter', () => { spinFrom = performance.now(); });

  const frame = (now) => {
    requestAnimationFrame(frame);
    if (document.hidden || now - drawn < 33) return;
    const dt = Math.min(0.1, (now - (last || now)) / 1000);
    last = now;
    drawn = now;
    const t = now / 1000;
    ease.x += (look.x - ease.x) * Math.min(1, dt * 4);
    ease.y += (look.y - ease.y) * Math.min(1, dt * 4);
    if (thinking) spin += dt * 420;
    else if (spin) { const rest = 360 - (spin % 360); spin = rest < 0.5 || rest <= dt * 420 ? 0 : spin + dt * 420; } // finish the turn, then rest
    const hover = spinFrom ? Math.min(1, (now - spinFrom) / 900) : 1;
    const hoverTurn = hover < 1 ? 360 * (1 - (1 - hover) ** 3) : 0;
    const ry = 22 * Math.sin(t * 0.8) + ease.x * 38 + spin + hoverTurn;
    const rx = -6 + 5 * Math.sin(t * 1.1) - ease.y * 26;
    const rz = 4 * Math.sin(t * 0.6);
    helm.draw(rx, ry, rz);
  };
  if (still) helm.draw(-6, 18, 0);
  else requestAnimationFrame(frame);

  // ---------------------------------------------------------------- the chat
  const saved = load();
  const log = saved && saved.length ? saved : [{ role: 'assistant', content: GREETING, local: true }];
  const bubble = (m) => {
    const p = document.createElement('p');
    p.className = `cmp__msg cmp__msg--${m.role === 'user' ? 'me' : 'bot'}${m.err ? ' cmp__msg--err' : ''}`;
    fill(p, m.content);
    logEl.append(p);
    logEl.scrollTop = logEl.scrollHeight;
    return p;
  };
  log.forEach(bubble);
  for (const s of SUGGEST) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cmp__chip';
    b.textContent = s;
    b.addEventListener('click', () => ask(s));
    chips.append(b);
  }
  if (log.some((m) => m.role === 'user')) chips.hidden = true;

  const open = (yes) => {
    panel.hidden = !yes;
    orb.setAttribute('aria-expanded', String(yes));
    root.classList.toggle('is-open', yes);
    badge.hidden = true;
    if (yes) {
      spinFrom = performance.now();
      logEl.scrollTop = logEl.scrollHeight;
      setTimeout(() => input.focus({ preventScroll: true }), 30);
    }
  };
  orb.addEventListener('click', () => open(panel.hidden));
  $('[data-cmp-close]').addEventListener('click', () => { open(false); orb.focus(); });
  root.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) { open(false); orb.focus(); } });
  setTimeout(() => { if (panel.hidden && !saved) root.classList.add('is-nudge'); }, 2500);

  let busy = false;
  async function ask(text) {
    const q = String(text || '').trim();
    if (!q || busy) return;
    if (q.length > MAX_CHARS) { bubble({ role: 'assistant', content: `Keep it under ${MAX_CHARS} characters, please.`, err: true }); return; }
    busy = true;
    chips.hidden = true;
    input.value = '';
    const mine = { role: 'user', content: q };
    log.push(mine);
    bubble(mine);
    save(log.filter((m) => !m.err));
    const wait = document.createElement('p');
    wait.className = 'cmp__msg cmp__msg--bot cmp__msg--wait';
    wait.setAttribute('aria-label', 'Claudeus is thinking');
    wait.innerHTML = '<span></span><span></span><span></span>';
    logEl.append(wait);
    logEl.scrollTop = logEl.scrollHeight;
    thinking = true;
    root.classList.add('is-thinking');
    state.textContent = 'thinking';
    let reply;
    try {
      const history = log.filter((m) => !m.err && !m.local).map((m) => ({ role: m.role, content: m.content }));
      const r = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: history }),
      });
      const body = await r.json().catch(() => ({}));
      if (r.ok && typeof body.reply === 'string') reply = { role: 'assistant', content: body.reply };
      else if (body.code === 'chat_off') reply = { role: 'assistant', content: 'I\'m resting for now: my Claude key is not switched on yet. The scanner at /app is live meanwhile.', err: true };
      else reply = { role: 'assistant', content: body.error || 'I could not answer just now. Try again in a moment.', err: true };
    } catch {
      reply = { role: 'assistant', content: 'The line dropped. Check your connection and ask again.', err: true };
    }
    wait.remove();
    thinking = false;
    root.classList.remove('is-thinking');
    state.textContent = 'online';
    if (reply.err) log.pop(); // the question did not land: it is not part of the chat the model sees
    log.push(reply);
    bubble(reply);
    save(log.filter((m) => !m.err));
    busy = false;
  }
  form.addEventListener('submit', (e) => { e.preventDefault(); ask(input.value); });
}
