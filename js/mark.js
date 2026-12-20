/*
 * js/mark.js: the Claudeus mark, a pixel centurion helmet (transverse crest, open face, two lit eyes).
 * One source for every use: the nav, the footer, the hero mascot, the scroll rail, and tools/brand-mark.py
 * (favicons, app icons, og image), which reads ROWS from this file.
 *
 * No DOM access at import time. markSVG() returns an <svg> string with presentation attributes only, so it
 * is safe to inject under the strict CSP (no style attributes).
 */

// 20 x 18 cells. c/C crest, h/H helmet (H body, h shade), L highlight, b brow band, V face, E eye.
export const ROWS = Object.freeze([
  '....CccCccCccCcc....',
  '..ccCccCccCccCccCc..',
  '.CccCccCccCccCccCcc.',
  '..ccCccCccCccCccCc..',
  '........hhhh........',
  '......HHHHHHhh......',
  '....HLLHHHHHHHhh....',
  '...HLHHHHHHHHHHhh...',
  '...HLHHHHHHHHHHhh...',
  '..HHHHHHHHHHHHHHhh..',
  '..bbbbbbbbbbbbbbbb..',
  '..HHHVVVVVVVVVVHhh..',
  '..HHHVEEVVVVEEVHhh..',
  '..HHHVEEVVVVEEVHhh..',
  '..HHHVVVVVVVVVVHhh..',
  '...HHHVVVVVVVVHhh...',
  '...HHH.VVVVVV.Hhh...',
  '....HH........hh....',
]);

export const MARK_W = 20;
export const MARK_H = 18;

// Full colour: Cloudflare-style orange body, Anthropic clay brow, ember crest, warm void face, lit eyes.
export const PALETTE = Object.freeze({
  c: '#ff6a2b', C: '#c8431b', H: '#f38020', h: '#c45f16', L: '#ffb86e', b: '#d97757', V: '#141413', E: '#ffd9a0',
});

/**
 * markSVG({ tone, eyes, title, cls }) -> '<svg ...>'
 *   tone: 'color' (default) | 'ink' | 'light' | 'current' (one colour, currentColor; the face is cut out)
 *   eyes: colour of the eyes in a one-colour tone (default: cut out with the face, so the ground shows)
 *   eyeClass: class put on the eye rects (css/home.css blinks `.eye`)
 */
export function markSVG({ tone = 'color', eyes = '', title = '', cls = '', eyeClass = '' } = {}) {
  const one = { ink: '#141413', light: '#f3ece2', current: 'currentColor' }[tone];
  const rects = [];
  for (let y = 0; y < ROWS.length; y++) {
    const row = ROWS[y];
    let x = 0;
    while (x < row.length) {
      const ch = row[x];
      let fill = null;
      if (ch !== '.') {
        if (!one) fill = PALETTE[ch];
        else if (ch === 'E') fill = eyes || null;
        else if (ch !== 'V') fill = one;
      }
      // merge runs of the same fill into one rect
      let end = x + 1;
      while (end < row.length && fill && sameFill(row[end], ch, one, eyes)) end++;
      const c = eyeClass && ch === 'E' ? ` class="${eyeClass}"` : '';
      if (fill) rects.push(`<rect${c} x="${x}" y="${y}" width="${end - x}" height="1" fill="${fill}"/>`);
      x = end;
    }
  }
  const label = title ? `<title>${title.replace(/[<&]/g, '')}</title>` : '';
  const aria = title ? 'role="img"' : 'aria-hidden="true" focusable="false"';
  return `<svg class="${cls}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${MARK_W} ${MARK_H}" shape-rendering="crispEdges" ${aria}>${label}${rects.join('')}</svg>`;
}

function sameFill(a, b, one, eyes) {
  if (!one) return a === b;
  const kind = (ch) => (ch === '.' || ch === 'V' ? 'none' : ch === 'E' ? (eyes ? 'eye' : 'none') : 'body');
  return kind(a) === kind(b) && kind(a) !== 'none';
}
