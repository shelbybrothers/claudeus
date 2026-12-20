// tools/lib/inpage.mjs: the checks that run inside the page (serialised through page.eval, so every function
// here is self-contained: no imports, no closures over module scope). tools/verify.mjs calls them in order:
//
//   await page.eval(installQa)                 // window.__qa helpers (selector, zone, text groups, ...)
//   await page.eval(qaText, cfg)               // text gates: address, dash, emoji, brand, junk
//   await page.eval(qaLayout, cfg)             // overflow, alt, meta, logo, fonts, links (collection)
//   await page.eval(qaToken, cfg)              // buy / Copy CA controls vs TOKEN
//   await page.eval(qaContrast, cfg)           // scrolls the page and samples text contrast
//
// Every finding is { gate, msg, detail?, sel?, zone, hidden? }. `msg` is stable across widths (verify.mjs
// groups identical findings), `detail` carries per-width numbers. `zone` is nav | footer | head | main, so
// verify.mjs can tell a shell problem (nav/footer) from a page problem.

export function installQa() {
  if (window.__qa) return true;
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
  const csCache = new WeakMap();
  const cs = (el) => { let s = csCache.get(el); if (!s) { s = getComputedStyle(el); csCache.set(el, s); } return s; };
  const sel = (el) => {
    if (!el || el.nodeType !== 1) return '';
    const parts = [];
    let e = el;
    for (let i = 0; e && e.nodeType === 1 && i < 4; i++) {
      let s = e.tagName.toLowerCase();
      if (e.id) { parts.unshift(`${s}#${e.id}`); break; }
      const cls = [...e.classList].filter((c) => !/^(is-|js-)/.test(c)).slice(0, 2);
      if (cls.length) s += `.${cls.join('.')}`;
      for (const a of ['data-shell', 'data-page', 'data-tab', 'data-reveal']) {
        const v = e.getAttribute(a);
        if (v !== null && a !== 'data-reveal') { s += `[${a}=${v}]`; break; }
      }
      parts.unshift(s);
      if (e === document.body || e === document.documentElement) break;
      e = e.parentElement;
    }
    return parts.join(' > ');
  };
  const zone = (el) => {
    if (!el || el.nodeType !== 1) return 'main';
    if (el.closest('head')) return 'head';
    if (el.closest('.ts-nav, header[data-shell="nav"]')) return 'nav';
    if (el.closest('.ts-footer, footer[data-shell="footer"]')) return 'footer';
    return 'main';
  };
  const shown = (el) => {
    if (!el || !el.isConnected) return false;
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true, contentVisibilityAuto: true });
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && cs(el).visibility !== 'hidden';
  };
  const opacity = (el) => {
    let o = 1;
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) o *= parseFloat(cs(e).opacity || '1');
    return o;
  };
  const clip = (s, n = 80) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
  const around = (s, i, len, n = 34) => clip(`${i > n ? '…' : ''}${s.slice(Math.max(0, i - n), i + len + n)}${i + len + n < s.length ? '…' : ''}`, 2 * n + len + 4);
  // Text grouped by its nearest non-inline ancestor, so "Type<b>Safe</b>" reads as one string.
  const blockOf = (el) => {
    let e = el;
    while (e && e !== document.body) {
      const d = cs(e).display;
      if (d !== 'inline' && d !== 'contents') return e;
      e = e.parentElement;
    }
    return e || document.body;
  };
  const textGroups = () => {
    const groups = new Map();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const p = n.parentElement;
      if (!p || SKIP.has(p.tagName) || p.closest('script,style,noscript,template')) continue;
      if (!n.nodeValue || !n.nodeValue.trim()) {
        if (n.nodeValue && groups.size) { const b = blockOf(p); if (groups.has(b)) groups.get(b).push(n); }
        continue;
      }
      const b = blockOf(p);
      if (!groups.has(b)) groups.set(b, []);
      groups.get(b).push(n);
    }
    const join = (nodes) => nodes.map((x) => x.nodeValue).join('').replace(/\s+/g, ' ').trim();
    return [...groups].map(([el, nodes]) => ({ el, nodes, text: join(nodes), textWithout: (q) => join(nodes.filter((x) => !x.parentElement.closest(q))) })).filter((g) => g.text);
  };
  // Everything a visitor can read that is not a text node: attributes, form values, CSS generated content.
  const TEXT_ATTRS = ['title', 'alt', 'aria-label', 'aria-description', 'aria-roledescription', 'aria-valuetext', 'placeholder', 'data-tooltip', 'data-title'];
  const attrTexts = () => {
    const out = [];
    for (const el of document.body.querySelectorAll('*')) {
      if (SKIP.has(el.tagName)) continue;
      for (const a of TEXT_ATTRS) {
        const v = el.getAttribute(a);
        if (v && v.trim()) out.push({ el, text: v, where: `[${a}]` });
      }
      if ((el.tagName === 'INPUT' && !/^(hidden|password|checkbox|radio|file|range|color)$/i.test(el.type)) || el.tagName === 'TEXTAREA') {
        if (el.value) out.push({ el, text: el.value, where: 'value' });
      }
    }
    return out;
  };
  const pseudoTexts = () => {
    const out = [];
    for (const el of document.body.querySelectorAll('*')) {
      if (SKIP.has(el.tagName)) continue;
      for (const pe of ['::before', '::after']) {
        const c = getComputedStyle(el, pe).content;
        if (!c || c === 'none' || c === 'normal' || c === '""' || c === "''") continue;
        const strs = [...c.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\([0-9a-f]{1,6})\s?/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/\\(.)/g, '$1'));
        const t = strs.join('');
        if (t.trim()) out.push({ el, text: t, where: pe });
      }
    }
    return out;
  };
  const headTexts = () => {
    const out = [{ el: document.head, text: document.title || '', where: '<title>' }];
    for (const m of document.querySelectorAll('meta[name], meta[property]')) {
      const k = m.getAttribute('name') || m.getAttribute('property');
      if (/^(description|og:|twitter:|application-name|apple-mobile-web-app-title)/i.test(k)) out.push({ el: m, text: m.getAttribute('content') || '', where: `meta ${k}` });
    }
    return out;
  };
  window.__qa = { cs, sel, zone, shown, opacity, clip, around, textGroups, attrTexts, pseudoTexts, headTexts, SKIP };
  return true;
}

// Text gates. cfg: { gates: { address, dash, emoji, brand, junk }, emojiAllow: string, phase, brandText, brandHosts }
// brandText / brandHosts: regex sources from tools/brand-deny.json (kept out of git); without them brand checks nothing.
export function qaText(cfg) {
  const Q = window.__qa;
  const out = [];
  const G = cfg.gates;
  const ADDR = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
  const DASH = /[\u2012\u2013\u2014\u2015\u2E3A\u2E3B]/;
  const SPACED_HYPHEN = /\S\s(-{1,2})\s\S/;
  const BRAND = cfg.brandText ? new RegExp(cfg.brandText, 'i') : null;
  const BRAND_HOSTS = cfg.brandHosts ? new RegExp(cfg.brandHosts, 'i') : null;
  const JUNK = /\bNaN\b|\bundefined\b|(?<![A-Za-z])-?Infinity\b|\[object Object\]/;
  const allow = new Set([...(cfg.emojiAllow || '')]);
  const emojiAt = (s) => {
    const chars = [...s];
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i];
      const next = chars[i + 1] || '';
      const cp = c.codePointAt(0);
      if (/\p{Emoji_Presentation}/u.test(c)) return c;
      if (/\p{Extended_Pictographic}/u.test(c)) {
        if (next === '\uFE0F') return c + next;
        if (cp > 0xffff) return c;
        if (!allow.has(c)) return c;
      }
      if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return c;          // regional indicators (flags)
      if (c === '\u20E3') return c;                            // keycap
    }
    return null;
  };
  const cpName = (s) => [...s].map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`).join(' ');
  const push = (gate, msg, item, detail) => {
    const el = item.el;
    const hidden = el && el.nodeType === 1 && el !== document.head && !el.closest('head') ? !Q.shown(el) : false;
    out.push({ gate, msg, detail, sel: Q.sel(el), zone: Q.zone(el), hidden, phase: cfg.phase });
  };
  const items = [
    ...Q.textGroups().map((g) => ({ ...g, where: 'text' })),
    ...Q.attrTexts(),
    ...Q.pseudoTexts(),
    ...Q.headTexts(),
  ];
  const ALLOWED = '[data-user-address], [data-shell="ca"], [data-token="ca"]';
  // the coin's buy link carries its CA inside the URL, which is the one address allowed in an attribute;
  // the button's own words must still never show one, so text items are checked as strictly as anywhere else.
  const BUY = '[data-shell="buy"], [data-token="buy"]';
  const allowAddr = (el, where) => el && el.nodeType === 1
    && (!!el.closest(ALLOWED) || (where === '[href]' && !!el.closest(BUY)));
  for (const it of items) {
    const s = it.text;
    const where = it.where === 'text' ? '' : ` in ${it.where}`;
    if (G.address && !allowAddr(it.el, it.where)) {
      const a = it.textWithout ? it.textWithout(ALLOWED) : s;
      const m = ADDR.exec(a);
      if (m) push('address', `address${where}: "${Q.around(a, m.index, m[0].length, 16)}"`, it);
    }
    if (G.dash) {
      const m = DASH.exec(s);
      if (m) push('dash', `${m[0] === '\u2014' ? 'em dash' : m[0] === '\u2013' ? 'en dash' : `dash ${cpName(m[0])}`}${where}: "${Q.around(s, m.index, 1)}"`, it);
      else {
        const h = SPACED_HYPHEN.exec(s);
        const code = it.el && it.el.nodeType === 1 && it.el.closest('pre, code, kbd, samp');
        if (h && !code && it.where !== 'value' && !/\d\s-{1,2}\s\d/.test(h[0])) push('dash-warn', `spaced hyphen used as a dash${where}: "${Q.around(s, h.index, h[0].length)}"`, it);
      }
    }
    if (G.emoji) {
      const e = emojiAt(s);
      if (e) push('emoji', `emoji ${e} (${cpName(e)})${where}: "${Q.around(s, s.indexOf(e), e.length, 24)}"`, it);
    }
    if (G.brand && BRAND) {
      const m = BRAND.exec(s);
      if (m) push('brand', `brand word "${m[0]}"${where}: "${Q.around(s, m.index, m[0].length)}"`, it);
    }
    if (G.junk) {
      const m = JUNK.exec(s);
      if (m) push('junk', `"${m[0]}"${where}: "${Q.around(s, m.index, m[0].length)}"`, it);
    }
  }
  // addresses and brand hosts in any attribute (links, data-*, meta), not only readable ones
  if (G.address || G.brand) {
    for (const el of document.querySelectorAll('*')) {
      if (el.tagName === 'SCRIPT' && !el.hasAttribute('src')) continue;
      for (const a of el.attributes) {
        const v = a.value;
        if (!v || v.length < 6) continue;
        if (G.address && !allowAddr(el, `[${a.name}]`)) {
          const m = ADDR.exec(v);
          if (m) push('address', `address in attribute ${a.name}: "${Q.around(v, m.index, m[0].length, 16)}"`, { el });
        }
        if (G.brand && /^(href|src|action|content|srcset|poster|data)$/.test(a.name) && BRAND_HOSTS && BRAND_HOSTS.test(v)) {
          push('brand', `link or asset points at a denied host (${a.name}="${Q.clip(v, 60)}")`, { el });
        }
      }
    }
  }
  return out;
}

// Layout and structure gates. cfg: { W, gates, path, missing, first }
export async function qaLayout(cfg) {
  const Q = window.__qa;
  const G = cfg.gates;
  const out = [];
  const info = {};
  const W = cfg.W;
  const push = (gate, msg, el, detail, extra = {}) => out.push({ gate, msg, detail, sel: el ? Q.sel(el) : '', zone: el ? Q.zone(el) : 'main', ...extra });
  const inNav = (el) => !!el.closest('.ts-nav__row, .ts-nav, header[data-shell="nav"]');
  const clips = (el) => {
    const s = Q.cs(el);
    return s.overflowX !== 'visible' || (s.clipPath && s.clipPath !== 'none') || /paint|strict|content/.test(s.contain || '');
  };

  if (G.overflow) {
    const de = document.documentElement;
    const sw = Math.max(de.scrollWidth, document.body ? document.body.scrollWidth : 0);
    const vv = window.visualViewport;
    info.metrics = { W, innerWidth, clientWidth: de.clientWidth, scrollWidth: sw, scale: vv ? +vv.scale.toFixed(3) : 1 };
    const limit = Math.min(innerWidth, W);
    if (sw > innerWidth || innerWidth > W + 1 || (vv && vv.scale < 0.99)) {
      // the outermost elements that stick out past the right edge and that nothing but html/body clips
      const offenders = new Set();
      for (const el of document.body.querySelectorAll('*')) {
        if (Q.SKIP.has(el.tagName) || inNav(el)) continue;
        const r = el.getBoundingClientRect();
        if (!r.width || r.right <= limit + 1) continue;
        let clipped = false;
        for (let a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) if (clips(a)) { clipped = true; break; }
        if (!clipped) offenders.add(el);
      }
      const top = [...offenders].filter((el) => !offenders.has(el.parentElement)).slice(0, 4);
      const who = top.map((el) => `${Q.sel(el)} (right ${Math.round(el.getBoundingClientRect().right)})`).join('; ');
      push('overflow', `page scrolls sideways${who ? `: ${top.map((el) => Q.sel(el)).join('; ')}` : ''}`, top[0] || null,
        `scrollWidth ${sw} > ${W}${innerWidth > W + 1 ? `, layout viewport grew to ${innerWidth}` : ''}${who ? `; ${who}` : ''}`);
    }
    // text that the body's overflow-x: clip cuts at the viewport edge (no scroll, but unreadable)
    const range = document.createRange();
    const seen = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n = 0;
    for (let t = walker.nextNode(); t && n < 12000; t = walker.nextNode(), n++) {
      const p = t.parentElement;
      if (!p || !t.nodeValue.trim() || Q.SKIP.has(p.tagName) || inNav(p) || seen.has(p)) continue;
      range.selectNodeContents(t);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
      if (!rects.length) continue;
      let L = Math.min(...rects.map((r) => r.left)), R = Math.max(...rects.map((r) => r.right));
      if (L >= -1 && R <= W + 1) continue;
      // intersect with every clipping ancestor below body
      let T = Math.min(...rects.map((r) => r.top)), B = Math.max(...rects.map((r) => r.bottom));
      for (let a = p; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
        if (!clips(a)) continue;
        const ar = a.getBoundingClientRect();
        L = Math.max(L, ar.left); R = Math.min(R, ar.right); T = Math.max(T, ar.top); B = Math.min(B, ar.bottom);
      }
      if (R - L < 1 || B - T < 1) continue;           // fully hidden inside its own container (marquee, scroller)
      if (L >= -1 && R <= W + 1) continue;
      if (!Q.shown(p) || Q.opacity(p) < 0.05) continue;
      seen.add(p);
      const deco = !!p.closest('[aria-hidden="true"]');
      push(deco ? 'overflow-warn' : 'overflow', `text cut at the ${R > W + 1 ? 'right' : 'left'} edge: "${Q.clip(t.nodeValue, 40)}"`, p,
        `${R > W + 1 ? `right ${Math.round(R)} > ${W}` : `left ${Math.round(L)} < 0`}`);
      if (seen.size > 12) break;
    }
  }

  if (G.alt) {
    for (const el of document.querySelectorAll('img:not([alt]), input[type="image"]:not([alt]), area[href]:not([alt])')) {
      push('alt', `${el.tagName.toLowerCase()} without alt (${Q.clip(el.getAttribute('src') || el.getAttribute('href') || '', 60)})`, el);
    }
    for (const el of document.querySelectorAll('[role="img"]')) {
      const named = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.getAttribute('title') || (el.tagName.toLowerCase() === 'svg' && el.querySelector(':scope > title'));
      if (!named) push('alt', `role="img" without a name (aria-label)`, el);
    }
  }

  if (G.meta && cfg.first) {
    const head = document.head;
    const meta = (k) => document.querySelector(`meta[name="${k}"], meta[property="${k}"]`)?.getAttribute('content')?.trim() || '';
    const title = (document.title || '').trim();
    if (!title) push('meta', 'no <title>', head);
    else if (!/^Claudeus · \S/.test(title)) push('meta', `title "${title}" is not "Claudeus · <Page>"`, head);
    if (cfg.path === '/' && title && title !== 'Claudeus · Every Stock, One Price') push('meta', `home title "${title}" is not "Claudeus · Every Stock, One Price"`, head);
    if (cfg.missing && !/not found/i.test(title)) push('meta', `404 page title "${title}" does not say Page Not Found`, head);
    if (!meta('description')) push('meta', 'no meta description', head);
    if (document.documentElement.getAttribute('lang') !== 'en') push('meta', '<html lang="en"> missing', head);
    if (!/width=device-width/.test(meta('viewport'))) push('meta', 'meta viewport without width=device-width', head);
    if (!cfg.missing) {
      const want = `https://claudeus.app${cfg.path === '/' ? '/' : cfg.path}`;
      const canon = document.querySelector('link[rel="canonical"]')?.getAttribute('href') || '';
      if (canon !== want) push('meta', `canonical is "${canon}", want "${want}"`, head);
      if (meta('og:url') && meta('og:url') !== want) push('meta', `og:url is "${meta('og:url')}", want "${want}"`, head);
    }
    for (const k of ['og:title', 'og:description', 'og:image', 'twitter:card', 'twitter:image']) if (!meta(k)) push('meta', `no ${k}`, head);
    if (meta('og:image') && meta('og:image') !== 'https://claudeus.app/og.png') push('meta', `og:image is "${meta('og:image')}", want https://claudeus.app/og.png`, head);
    if (meta('twitter:card') && meta('twitter:card') !== 'summary_large_image') push('meta', `twitter:card is "${meta('twitter:card')}"`, head);
    if (!document.querySelector('header[data-shell="nav"]')) push('meta', 'no <header data-shell="nav"> (shell nav not mounted)', document.body);
    else if (!document.querySelector('header[data-shell="nav"] a, header[data-shell="nav"] button')) push('meta', 'shell nav is empty (js/shell.js did not run)', document.body);
    if (!document.querySelector('footer[data-shell="footer"]')) push('meta', 'no <footer data-shell="footer">', document.body);
    if (!document.querySelector('main')) push('meta', 'no <main> element', document.body);
    const h1 = document.querySelectorAll('h1').length;
    if (h1 !== 1) push('meta-warn', `${h1} <h1> elements (one expected)`, document.body);
  }

  if (G.logo && cfg.first) {
    const head = document.head;
    const hrefOf = (q) => [...document.querySelectorAll(q)].map((l) => new URL(l.getAttribute('href'), location.href)).filter((u) => u.origin === location.origin).map((u) => u.pathname);
    const icons = hrefOf('link[rel~="icon"]');
    if (!icons.includes('/favicon.ico')) push('logo', 'no <link rel="icon" href="/favicon.ico">', head);
    if (!icons.includes('/favicon-32.png')) push('logo', 'no <link rel="icon" href="/favicon-32.png">', head);
    if (!hrefOf('link[rel="apple-touch-icon"]').includes('/apple-touch-icon.png')) push('logo', 'no <link rel="apple-touch-icon" href="/apple-touch-icon.png">', head);
    if (!hrefOf('link[rel="manifest"]').includes('/site.webmanifest')) push('logo', 'no <link rel="manifest" href="/site.webmanifest">', head);
    const brand = document.querySelector('header[data-shell="nav"] a[href="/"]');
    const mark = brand && brand.querySelector('img');
    if (!brand) push('logo', 'nav has no home brand link', document.body);
    else if (!mark) push('logo', 'nav brand has no planet image', brand);
    else {
      const p = new URL(mark.currentSrc || mark.src, location.href).pathname;
      if (!/^\/img\/brand\/planet-black-\d+\.png$/.test(p)) push('logo', `nav brand image is ${p}, want /img/brand/planet-black-*.png (from claudeus.png)`, mark);
      if (!(mark.complete && mark.naturalWidth > 0)) push('logo', `nav brand image ${p} did not load`, mark);
      if (!/Claudeus/.test(brand.textContent)) push('logo', 'nav brand does not read Claudeus', brand);
    }
    const foot = document.querySelector('footer[data-shell="footer"] img[src*="/img/brand/"]');
    if (document.querySelector('footer[data-shell="footer"]')) {
      if (!foot) push('logo', 'footer lockup has no /img/brand planet image', document.querySelector('footer[data-shell="footer"]'));
      else if (!(foot.complete && foot.naturalWidth > 0)) push('logo', 'footer lockup image did not load', foot);
    }
  }

  if (G.fonts) {
    try { await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 4000))]); } catch { /* ignore */ }
    const faces = [...document.fonts];
    const unq = (f) => f.trim().replace(/^["']|["']$/g, '');
    for (const f of faces) if (f.status === 'error') push('fonts', `@font-face "${unq(f.family)}" ${f.weight} failed to load`, document.head);
    const GENERIC = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-[a-z-]+|-apple-system|blinkmacsystemfont|emoji|math|inherit|initial)$/i;
    const used = new Map();
    for (const g of Q.textGroups()) {
      if (!Q.shown(g.el)) continue;
      const s = Q.cs(g.el);
      const fam = unq(s.fontFamily.split(',')[0] || '');
      if (!fam || GENERIC.test(fam)) continue;
      if (!used.has(fam)) used.set(fam, { el: g.el, weight: s.fontWeight, style: s.fontStyle, sample: g.text.slice(0, 20) });
    }
    info.fontsUsed = [...used.keys()];
    for (const [fam, u] of used) {
      const mine = faces.filter((f) => unq(f.family) === fam);
      if (!mine.length) { push('fonts', `font-family "${fam}" has no self-hosted @font-face`, u.el); continue; }
      try { await Promise.race([document.fonts.load(`${u.style === 'italic' ? 'italic ' : ''}${u.weight} 16px "${fam}"`, u.sample), new Promise((r) => setTimeout(r, 4000))]); } catch { /* status says */ }
      if (!mine.some((f) => f.status === 'loaded')) push('fonts', `font-family "${fam}" did not load (${mine.map((f) => f.status).join(', ')})`, u.el);
    }
  }

  if (G.links) {
    const urls = [];
    const add = (raw, attr, el) => {
      if (raw == null) return;
      const v = String(raw).trim();
      if (!v) return;
      let abs = '';
      try { abs = new URL(v, location.href).href; } catch { abs = ''; }
      urls.push({ raw: v, abs, attr, tag: el.tagName.toLowerCase(), sel: Q.sel(el), zone: Q.zone(el), rel: el.getAttribute('rel') || '' });
    };
    for (const el of document.querySelectorAll('[href]')) add(el.getAttribute('href'), 'href', el);
    for (const el of document.querySelectorAll('[src]')) add(el.getAttribute('src'), 'src', el);
    for (const el of document.querySelectorAll('[srcset]')) for (const part of el.getAttribute('srcset').split(',')) add(part.trim().split(/\s+/)[0], 'srcset', el);
    for (const el of document.querySelectorAll('[poster]')) add(el.getAttribute('poster'), 'poster', el);
    for (const el of document.querySelectorAll('object[data]')) add(el.getAttribute('data'), 'data', el);
    for (const el of document.querySelectorAll('form[action]')) add(el.getAttribute('action'), 'action', el);
    for (const el of document.querySelectorAll('[*|href]:not([href])')) add(el.getAttributeNS('http://www.w3.org/1999/xlink', 'href'), 'xlink:href', el);
    for (const el of document.querySelectorAll('meta[property="og:image"], meta[name="twitter:image"], meta[property="og:url"]')) add(el.getAttribute('content'), 'content', el);
    info.urls = urls;
    info.ids = [...new Set([...document.querySelectorAll('[id]')].map((e) => e.id).concat([...document.querySelectorAll('a[name]')].map((e) => e.getAttribute('name'))))];
    for (const img of document.images) {
      if (img.getAttribute('src') && img.complete && img.naturalWidth === 0 && img.loading !== 'lazy') push('links', `image did not load: ${Q.clip(img.getAttribute('src'), 70)}`, img);
    }
  }
  return { findings: out, info };
}

// The $CLAUDEUS buy link and Copy CA vs TOKEN (SPEC rule 4). cfg: { live: bool (expect the live state) }
export async function qaToken(cfg) {
  const Q = window.__qa;
  const out = [];
  const push = (msg, el, detail) => out.push({ gate: 'token', msg, detail, sel: el ? Q.sel(el) : '', zone: el ? Q.zone(el) : 'main' });
  let TOKEN;
  try { ({ TOKEN } = await import('/js/config.js')); } catch (e) { push(`cannot import /js/config.js: ${e.message}`); return out; }
  const blank = !TOKEN.ca && !TOKEN.buyUrl;
  const buys = [...document.querySelectorAll('[data-shell="buy"]')];
  const cas = [...document.querySelectorAll('[data-shell="ca"]')];
  if (!document.querySelector('header[data-shell="nav"]')) { push('no shell nav, so no buy / Copy CA controls', document.body); return out; }
  if (!buys.length) push('no [data-shell="buy"] control on the page', document.querySelector('header[data-shell="nav"]'));
  if (!cas.length) push('no [data-shell="ca"] control on the page', document.querySelector('header[data-shell="nav"]'));
  // copies and look-alikes outside the shell controls ("Buy $CLAUDEUS", "Copy CA") must follow the same state
  const lookalikes = [...document.querySelectorAll('a, button, [role="button"], [role="link"]')].filter((el) => !el.closest('[data-shell="buy"], [data-shell="ca"]') && /copy\s*ca\b|buy\s+\$?claudeus/i.test(el.textContent || ''));
  const spy = { copies: [], opens: [], navs: [] };
  const stopNav = (e) => {
    const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (a) { spy.navs.push(a.href); e.preventDefault(); }
  };
  const origWrite = navigator.clipboard && navigator.clipboard.writeText;
  const origExec = document.execCommand;
  const origOpen = window.open;
  try {
    if (navigator.clipboard) navigator.clipboard.writeText = async (t) => { spy.copies.push(String(t)); };
    document.execCommand = function (cmd) { if (/copy/i.test(cmd)) spy.copies.push('(execCommand copy)'); return true; };
    window.open = (u) => { spy.opens.push(String(u)); return null; };
    document.addEventListener('click', stopNav, true);
    const before = location.href;
    if (blank) {
      for (const b of buys) {
        if (b.getAttribute('aria-disabled') !== 'true') push('buy control is not aria-disabled="true" while TOKEN.buyUrl is blank', b);
        if (b.hasAttribute('href')) push(`buy control has href="${b.getAttribute('href')}" while TOKEN.buyUrl is blank`, b);
        if (!/\$CLAUDEUS/.test(b.textContent)) push(`buy control reads "${Q.clip(b.textContent, 30)}", want $CLAUDEUS`, b);
        if (!/SOON/.test(b.textContent)) push('buy control has no SOON tag', b);
      }
      for (const c of cas) {
        const off = c.disabled === true || c.getAttribute('aria-disabled') === 'true';
        if (!off) push('Copy CA is not disabled while TOKEN.ca is blank', c);
        if (!/Copy CA/i.test(c.textContent)) push(`CA control reads "${Q.clip(c.textContent, 30)}", want Copy CA`, c);
        if (!/SOON/.test(c.textContent)) push('Copy CA has no SOON tag', c);
      }
      for (const el of lookalikes) {
        const off = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
        if (!off || (el.tagName === 'A' && el.hasAttribute('href'))) push(`"${Q.clip(el.textContent, 30)}" is clickable while TOKEN is blank (render it from TOKEN in js/shell.js)`, el);
      }
      // click each one (also a synthetic event, which reaches disabled look-alikes that only look disabled)
      for (const el of [...buys, ...cas, ...lookalikes]) {
        spy.copies.length = 0; spy.opens.length = 0; spy.navs.length = 0;
        el.click();
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 40));
        const name = `"${Q.clip(el.textContent, 24)}"`;
        if (spy.copies.length) push(`clicking ${name} wrote to the clipboard while TOKEN is blank (${Q.clip(spy.copies[0], 40)})`, el);
        if (spy.opens.length) push(`clicking ${name} opened ${Q.clip(spy.opens[0], 60)} while TOKEN is blank`, el);
        if (spy.navs.length) push(`clicking ${name} follows a link (${Q.clip(spy.navs[0], 60)}) while TOKEN is blank`, el);
        if (location.href !== before) { push(`clicking ${name} navigated to ${location.href}`, el); break; }
      }
    } else {
      for (const b of buys) {
        if (b.getAttribute('aria-disabled') === 'true') push('buy control still aria-disabled while TOKEN.buyUrl is set', b);
        if (TOKEN.buyUrl && b.getAttribute('href') !== TOKEN.buyUrl) push(`buy control href "${b.getAttribute('href')}" is not TOKEN.buyUrl`, b);
        if (/SOON/.test(b.textContent)) push('buy control still shows SOON while TOKEN.buyUrl is set', b);
      }
      for (const c of cas) {
        if (c.disabled || c.getAttribute('aria-disabled') === 'true') { push('Copy CA still disabled while TOKEN.ca is set', c); continue; }
        if (/SOON/.test(c.textContent)) push('Copy CA still shows SOON while TOKEN.ca is set', c);
        spy.copies.length = 0;
        c.click();
        await new Promise((r) => setTimeout(r, 250));
        if (!spy.copies.includes(TOKEN.ca)) push(`clicking Copy CA did not copy TOKEN.ca (copied: ${Q.clip(spy.copies.join(', ') || 'nothing', 60)})`, c);
        const toast = [...document.querySelectorAll('[role="status"], [aria-live]')].map((e) => e.textContent).join(' ');
        if (!/\$CLAUDEUS CA copied/.test(toast)) push(`no "$CLAUDEUS CA copied" toast after Copy CA (live regions read "${Q.clip(toast, 50)}")`, c);
        break;
      }
    }
  } finally {
    document.removeEventListener('click', stopNav, true);
    if (navigator.clipboard && origWrite) navigator.clipboard.writeText = origWrite;
    document.execCommand = origExec;
    window.open = origOpen;
  }
  return out;
}

// Contrast spot checks: walks the page one viewport at a time and samples text over flat colour.
// cfg: { max: number of elements, textureRe: regex source for background images that count as flat texture }
export async function qaContrast(cfg) {
  const Q = window.__qa;
  const out = [];
  const tex = new RegExp(cfg.textureRe || 'dot-grid|dot-strip|bento-dots|data:image/svg\\+xml', 'i');
  const parse = (c) => {
    const m = /rgba?\(([^)]+)\)/.exec(c || '');
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  };
  const over = (top, under) => {
    const a = top[3];
    return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1];
  };
  const lum = (c) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const hex = (c) => `#${c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
  const checked = new Set();
  const reported = new Map();
  let skipped = 0, sampled = 0;
  const pauseFor = (ms) => new Promise((r) => setTimeout(r, ms));
  const H = innerHeight;
  const maxY = document.documentElement.scrollHeight - H;
  const range = document.createRange();
  const sample = () => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      const el = t.parentElement;
      if (!el || checked.has(el) || !t.nodeValue.trim() || Q.SKIP.has(el.tagName)) continue;
      if (el.closest('svg, [aria-hidden="true"], button:disabled, [aria-disabled="true"], input:disabled, .sr-only, canvas')) { checked.add(el); continue; }
      range.selectNodeContents(t);
      const r = [...range.getClientRects()].find((x) => x.width > 2 && x.height > 2);
      if (!r) continue;
      // near the left end of the text: the right 16 px of the viewport can be an overlay scrollbar
      const cx = r.left + Math.min(r.width / 2, 4), cy = r.top + r.height / 2;
      if (cy < 0 || cy > H || cx < 0 || cx > innerWidth) continue;
      checked.add(el);
      if (sampled >= cfg.max) return;
      const s = Q.cs(el);
      if (Q.opacity(el) < 0.98 || s.visibility === 'hidden') { skipped++; continue; }
      if ((s.webkitTextFillColor && s.webkitTextFillColor !== s.color && parse(s.webkitTextFillColor)?.[3] === 0) || s.mixBlendMode !== 'normal') { skipped++; continue; }
      const fg = parse(s.color);
      if (!fg || fg[3] === 0) { skipped++; continue; }
      const stack = document.elementsFromPoint(cx, cy);
      // the text itself (or a child of its element) must be what the point hits; anything else covers it,
      // or it does not take hits (pointer-events: none), and the stack below says nothing about its ground
      if (!stack.length || !(stack[0] === el || el.contains(stack[0])) || !stack.includes(el)) { skipped++; continue; }
      const layers = [];
      let unknown = false;
      let groundFrom = 'no background: white assumed';
      for (const e of stack.slice(stack.indexOf(el) >= 0 ? stack.indexOf(el) : 0)) {
        // art under the text (images, canvases, video, svg drawings): the ground is not one colour
        if (/^(IMG|CANVAS|VIDEO|IFRAME|PICTURE|OBJECT|EMBED)$/.test(e.tagName)) { unknown = true; break; }
        if (e.namespaceURI === 'http://www.w3.org/2000/svg' && !e.contains(el)) { unknown = true; break; }
        const es = Q.cs(e);
        if (es.filter !== 'none' || (es.backdropFilter && es.backdropFilter !== 'none') || es.mixBlendMode !== 'normal') { unknown = true; break; }
        for (const pe of ['::before', '::after']) {
          const ps = getComputedStyle(e, pe);
          if (ps.content === 'none' || ps.content === 'normal') continue;
          const pbg = parse(ps.backgroundColor);
          if ((ps.backgroundImage !== 'none' && !tex.test(ps.backgroundImage)) || (pbg && pbg[3] > 0)) { unknown = true; break; }
        }
        if (unknown) break;
        if (es.backgroundImage && es.backgroundImage !== 'none' && !tex.test(es.backgroundImage)) { unknown = true; break; }
        const bg = parse(es.backgroundColor);
        const o = parseFloat(es.opacity || '1');
        if (bg && bg[3] * o > 0) { layers.push([bg[0], bg[1], bg[2], bg[3] * o]); if (bg[3] * o >= 0.999) { groundFrom = `ground from ${Q.sel(e)}`; break; } }
      }
      if (unknown) { skipped++; continue; }
      let ground = [255, 255, 255, 1];
      for (let i = layers.length - 1; i >= 0; i--) ground = over(layers[i], ground);
      const ink = over(fg, ground);
      const cr = ratio(ink, ground);
      const size = parseFloat(s.fontSize);
      const bold = parseInt(s.fontWeight, 10) >= 700;
      const large = size >= 24 || (size >= 18.66 && bold);
      const need = large ? 3 : 4.5;
      sampled++;
      if (cr + 0.005 < need) {
        const key = `${hex(ink)} on ${hex(ground)} ${Math.round(size)}px`;
        const prev = reported.get(key);
        if (prev) { prev.count++; continue; }
        const item = { gate: 'contrast', msg: `contrast ${cr.toFixed(2)}:1 < ${need}:1, ${hex(fg)}${fg[3] < 1 ? `@${fg[3]}` : ''} on ${hex(ground)} at ${Math.round(size)}px: "${Q.clip(t.nodeValue, 40)}"`, sel: Q.sel(el), zone: Q.zone(el), count: 1, from: `${groundFrom}, point ${Math.round(cx)},${Math.round(cy)} of ${innerWidth}x${H}, scrollY ${Math.round(scrollY)}` };
        reported.set(key, item);
        out.push(item);
      }
    }
  };
  const start = scrollY;
  for (let y = 0; ; y += Math.round(H * 0.9)) {
    window.scrollTo({ top: Math.min(y, maxY), left: 0, behavior: 'instant' });
    await pauseFor(cfg.pause || 120);
    sample();
    if (y >= maxY || sampled >= cfg.max) break;
  }
  window.scrollTo({ top: start, left: 0, behavior: 'instant' });
  for (const item of out) { item.detail = `${item.count > 1 ? `${item.count} elements; ` : ''}${item.from}`; delete item.from; }
  return { findings: out, sampled, skipped };
}
