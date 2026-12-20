/*
 * js/pulse.js (owner: app): the Market.Pulse window on /app, under Market.Live.
 *
 *   mountPulse({ onSelect })   once; returns update({ u, sym, routeId, fresh })
 *       u: the universe js/chain.js read; sym / routeId: what the desk has selected; fresh: true on a new read
 *       onSelect(sym): a tap on the heat strip picks that stock in the desk
 *
 * Four views, all from the page's own live reads (nothing invented, nothing extra fetched):
 *   gauge   the selected route's edge after pool fees, -60..+60 bps, with the zero line where a gap opens
 *   flow    the selected route hop by hop: token, pool and fee tier, with the buy and sell prices
 *   sparks  open gaps and the best edge at each read since the page opened (kept in memory, 60 reads)
 *   heat    every stock's spread across its pools, hottest first; open gaps marked; a tap selects it
 * SVG is built with createElementNS and attributes only (CSP: no style attributes); colours come from css/app.css.
 */
const NS = 'http://www.w3.org/2000/svg';
const KEEP = 60;
const GAUGE_RANGE = 60; // bps either side of zero

const P = (name, root = document) => root.querySelector(`[data-pulse="${name}"]`);
const svgEl = (tag, attrs = {}, parent = null) => {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (parent) parent.append(el);
  return el;
};
const clear = (el) => { while (el.firstChild) el.firstChild.remove(); };
const bps = (n, signed = true) => (Number.isFinite(n) ? `${signed && n > 0 ? '+' : ''}${Math.abs(n) >= 10 ? n.toFixed(0) : n.toFixed(1)} bps` : '--');
const usd = (n) => (Number.isFinite(n) ? `$${n >= 1000 ? n.toLocaleString('en-US', { maximumFractionDigits: 0 }) : n.toFixed(2)}` : '--');
const feePct = (key) => {
  const n = Number(String(key || '').replace(/^\D+/, ''));
  return Number.isFinite(n) && n > 0 ? `${(n / 10000).toLocaleString('en-US', { maximumFractionDigits: 2 })}%` : '';
};

export function mountPulse({ onSelect } = {}) {
  const root = document.querySelector('[data-pulse]');
  if (!root) return () => {};
  const history = [];
  let lastBlock = null;

  // ------------------------------------------------------------------ gauge
  const gauge = P('gauge', root);
  const polar = (deg, r) => [100 + r * Math.cos((deg * Math.PI) / 180), 100 + r * Math.sin((deg * Math.PI) / 180)];
  const arc = (from, to, r) => {
    const [x1, y1] = polar(from, r);
    const [x2, y2] = polar(to, r);
    return `M${x1.toFixed(2)} ${y1.toFixed(2)} A${r} ${r} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
  };
  svgEl('path', { d: arc(180, 270, 78), class: 'pg-arc pg-arc--neg' }, gauge);
  svgEl('path', { d: arc(270, 360, 78), class: 'pg-arc pg-arc--pos' }, gauge);
  for (let i = 0; i <= 12; i++) {
    const deg = 180 + i * 15;
    const [x1, y1] = polar(deg, 64);
    const [x2, y2] = polar(deg, i % 3 ? 68 : 71);
    svgEl('line', { x1, y1, x2, y2, class: i === 6 ? 'pg-tick pg-tick--zero' : 'pg-tick' }, gauge);
  }
  const needle = svgEl('line', { x1: 100, y1: 100, x2: 100, y2: 30, class: 'pg-needle' }, gauge);
  svgEl('circle', { cx: 100, cy: 100, r: 5, class: 'pg-hub' }, gauge);
  const gVal = svgEl('text', { x: 100, y: 132, class: 'pg-value', 'text-anchor': 'middle' }, gauge);
  const lo = svgEl('text', { x: 18, y: 116, class: 'pg-end', 'text-anchor': 'start' }, gauge);
  lo.textContent = `-${GAUGE_RANGE}`;
  const hi = svgEl('text', { x: 182, y: 116, class: 'pg-end', 'text-anchor': 'end' }, gauge);
  hi.textContent = `+${GAUGE_RANGE}`;

  function paintGauge(route) {
    const v = route ? route.midEdgeBps : NaN;
    const deg = Number.isFinite(v) ? 270 + (Math.max(-GAUGE_RANGE, Math.min(GAUGE_RANGE, v)) / GAUGE_RANGE) * 90 : 270;
    needle.setAttribute('transform', `rotate(${(deg - 270).toFixed(2)} 100 100)`);
    gauge.classList.toggle('is-open', Number.isFinite(v) && v > 0);
    gVal.textContent = bps(v);
    gauge.setAttribute('aria-label', route ? `Edge after pool fees: ${bps(v)}` : 'No route selected');
    P('gauge-cap', root).textContent = route ? (v > 0 ? 'Gap wider than its pool fees' : 'Inside its pool fees') : 'No route';
  }

  // ------------------------------------------------------------------ flow
  const flow = P('flow', root);
  function walk(route, stock) {
    const keys = route.keys || [];
    const tokens = [route.start];
    let cur = route.start;
    for (const key of keys) {
      let next;
      if (key[0] === 'E') next = cur === 'USDG' ? 'WETH' : 'USDG';
      else if (cur === stock.symbol) next = key[0] === 'U' ? 'USDG' : 'WETH';
      else next = stock.symbol;
      tokens.push(next);
      cur = next;
    }
    return tokens;
  }
  function paintFlow(route, stock) {
    clear(flow);
    if (!route || !stock) {
      P('flow-cap', root).textContent = 'Pick a stock with a route to see its path.';
      return;
    }
    const tokens = walk(route, stock);
    const n = tokens.length;
    const W = 440;
    const boxW = 74;
    const gap = (W - boxW * n) / (n - 1);
    const y = 62;
    const xs = tokens.map((_, i) => i * (boxW + gap));
    // edges first, under the nodes
    for (let i = 0; i < n - 1; i++) {
      const key = route.keys[i];
      const x1 = xs[i] + boxW;
      const x2 = xs[i + 1];
      svgEl('line', { x1, y1: y, x2: x2 - 6, y2: y, class: 'pf-edge' }, flow);
      svgEl('path', { d: `M${x2 - 8} ${y - 5} L${x2} ${y} L${x2 - 8} ${y + 5} Z`, class: 'pf-arrow' }, flow);
      const mid = (x1 + x2) / 2;
      const t = svgEl('text', { x: mid, y: y - 12, class: 'pf-key', 'text-anchor': 'middle' }, flow);
      t.textContent = `${key} ${feePct(key)}`;
      const side = route.buy && route.buy.key === key ? `buy ${usd(route.buy.priceUsd)}` : route.sell && route.sell.key === key ? `sell ${usd(route.sell.priceUsd)}` : 'convert';
      const s = svgEl('text', { x: mid, y: y + 22, class: `pf-side${side.startsWith('buy') ? ' pf-side--buy' : side.startsWith('sell') ? ' pf-side--sell' : ''}`, 'text-anchor': 'middle' }, flow);
      s.textContent = side;
    }
    tokens.forEach((tok, i) => {
      const isStock = tok === stock.symbol;
      svgEl('rect', { x: xs[i], y: y - 15, width: boxW, height: 30, rx: 4, class: isStock ? 'pf-node pf-node--stock' : 'pf-node' }, flow);
      const t = svgEl('text', { x: xs[i] + boxW / 2, y: y + 5, class: isStock ? 'pf-label pf-label--stock' : 'pf-label', 'text-anchor': 'middle' }, flow);
      t.textContent = tok;
    });
    flow.setAttribute('aria-label', `Route: ${tokens.join(' to ')}, through ${route.keys.join(', ')}`);
    P('flow-cap', root).textContent = `${route.hops} hops · gross gap ${bps(route.grossBps, false)} · pool fees ${bps(route.feeBps, false)} · room about ${usd(route.capacityUsd)}`;
  }

  // ------------------------------------------------------------------ sparklines
  function spark(svg, values, { zero = false } = {}) {
    clear(svg);
    const pts = values.filter(Number.isFinite);
    if (!pts.length) return;
    let lo = Math.min(...pts);
    let hi = Math.max(...pts);
    if (zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
    if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
    const X = (i) => (values.length === 1 ? 80 : (i / (values.length - 1)) * 156 + 2);
    const Y = (v) => 36 - ((v - lo) / (hi - lo)) * 32;
    if (zero && lo < 0 && hi > 0) svgEl('line', { x1: 0, y1: Y(0), x2: 160, y2: Y(0), class: 'ps-zero' }, svg);
    const d = values.map((v, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(v).toFixed(1)}`).join(' ');
    if (values.length > 1) {
      svgEl('path', { d: `${d} L${X(values.length - 1).toFixed(1)} 40 L${X(0).toFixed(1)} 40 Z`, class: 'ps-fill' }, svg);
      svgEl('path', { d, class: 'ps-line' }, svg);
    }
    const last = values.length - 1;
    svgEl('circle', { cx: X(last), cy: Y(values[last]), r: 2.6, class: 'ps-dot' }, svg);
  }
  function paintSparks() {
    const open = history.map((h) => h.open);
    const edge = history.map((h) => h.best);
    spark(P('open-line', root), open);
    spark(P('edge-line', root), edge, { zero: true });
    const now = history[history.length - 1];
    P('open-v', root).textContent = now ? String(now.open) : '--';
    P('edge-v', root).textContent = now ? bps(now.best) : '--';
    P('meta', root).textContent = `${history.length} read${history.length === 1 ? '' : 's'} since you opened this page`;
  }

  // ------------------------------------------------------------------ heat strip
  const heat = P('heat', root);
  heat.addEventListener('click', (e) => {
    const b = e.target.closest('[data-sym]');
    if (b && onSelect) onSelect(b.dataset.sym);
  });
  function paintHeat(u, sym) {
    const stocks = u.stocks.filter((s) => Number.isFinite(s.spreadBps)).sort((a, b) => b.spreadBps - a.spreadBps);
    const top = Math.max(60, ...stocks.map((s) => s.spreadBps));
    const have = new Map([...heat.children].map((c) => [c.dataset.sym, c]));
    stocks.forEach((s, i) => {
      let b = have.get(s.symbol);
      if (!b) {
        b = document.createElement('button');
        b.type = 'button';
        b.className = 'ph-cell';
        b.dataset.sym = s.symbol;
        b.innerHTML = '<span class="ph-cell__sym"></span><span class="ph-cell__v t-num"></span>';
      }
      const level = Math.min(5, Math.floor((s.spreadBps / top) * 6));
      b.className = `ph-cell ph-cell--${level}${s.best && s.best.midEdgeBps > 0 ? ' is-open' : ''}${s.symbol === sym ? ' is-on' : ''}`;
      b.children[0].textContent = s.symbol;
      b.children[1].textContent = s.spreadBps >= 10 ? s.spreadBps.toFixed(0) : s.spreadBps.toFixed(1);
      b.setAttribute('aria-label', `${s.symbol}: spread ${bps(s.spreadBps, false)}${s.best && s.best.midEdgeBps > 0 ? ', gap open' : ''}`);
      b.setAttribute('aria-pressed', String(s.symbol === sym));
      if (heat.children[i] !== b) heat.insertBefore(b, heat.children[i] || null);
    });
    for (const [k, el] of have) if (!stocks.some((s) => s.symbol === k)) el.remove();
  }

  return function update({ u, sym, routeId }) {
    if (!u || !Array.isArray(u.stocks)) return;
    if (u.block !== lastBlock && u.source === 'live') {
      lastBlock = u.block;
      const edges = u.stocks.flatMap((s) => (s.routes || []).map((r) => r.midEdgeBps)).filter(Number.isFinite);
      history.push({ open: u.stocks.filter((s) => s.best && s.best.midEdgeBps > 0).length, best: edges.length ? Math.max(...edges) : NaN });
      if (history.length > KEEP) history.shift();
    }
    const stock = u.stocks.find((s) => s.symbol === sym) || null;
    // the desk's route, else the stock's widest one (shown even when it is inside its fees)
    const widest = stock ? (stock.routes || []).slice().sort((a, b) => b.midEdgeBps - a.midEdgeBps)[0] : null;
    const route = stock ? (stock.routes || []).find((r) => r.id === routeId) || stock.best || widest || null : null;
    paintGauge(route);
    paintFlow(route, stock);
    paintSparks();
    paintHeat(u, sym);
  };
}
