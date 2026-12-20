#!/usr/bin/env python3
"""
tools/brand-mark.py: draws every Claudeus brand file from the pixel rows in js/mark.js.

  python3 tools/brand-mark.py        (needs Pillow)

Writes img/brand/mark-{color,ink,light}.svg, img/brand/square-{64,128,256,512,1024}.png (the mark on the void
ground), favicon.ico (16/32/48), favicon-32.png, apple-touch-icon.png (180), icon-192.png, icon-512.png.
"""
import re, pathlib
from PIL import Image, ImageDraw

ROOT = pathlib.Path(__file__).resolve().parent.parent
src = (ROOT / 'js' / 'mark.js').read_text()
ROWS = re.findall(r"'([.cChHLbVE]{20})'", src.split('export const ROWS')[1].split(']);')[0])
PAL = dict(re.findall(r"(\w): '(#[0-9a-f]{6})'", src.split('export const PALETTE')[1].split('});')[0]))
VOID = '#0c0a09'
W, H = len(ROWS[0]), len(ROWS)
BRAND = ROOT / 'img' / 'brand'
BRAND.mkdir(parents=True, exist_ok=True)

def fill_of(ch, tone):
    if ch == '.': return None
    if tone == 'color': return PAL[ch]
    if ch in 'VE': return None
    return {'ink': '#141413', 'light': '#f3ece2'}[tone]

for tone in ('color', 'ink', 'light'):
    rects = []
    for y, row in enumerate(ROWS):
        for x, ch in enumerate(row):
            f = fill_of(ch, tone)
            if f: rects.append(f'<rect x="{x}" y="{y}" width="1" height="1" fill="{f}"/>')
    (BRAND / f'mark-{tone}.svg').write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W*16}" height="{H*16}" shape-rendering="crispEdges">'
        + ''.join(rects) + '</svg>\n')

def hexrgb(h): return tuple(int(h[i:i+2], 16) for i in (1, 3, 5))

def square(size, pad=0.16, ground=VOID, tone='color'):
    """The mark centred on a square ground, drawn at an integer cell size, then resampled to size."""
    cell = max(1, int(size * (1 - 2 * pad) / W))
    big = Image.new('RGBA', (W * cell, H * cell), (0, 0, 0, 0))
    d = ImageDraw.Draw(big)
    for y, row in enumerate(ROWS):
        for x, ch in enumerate(row):
            f = fill_of(ch, tone)
            if f: d.rectangle((x * cell, y * cell, (x + 1) * cell - 1, (y + 1) * cell - 1), fill=hexrgb(f) + (255,))
    im = Image.new('RGBA', (size, size), hexrgb(ground) + (255,) if ground else (0, 0, 0, 0))
    im.alpha_composite(big, ((size - big.width) // 2, (size - big.height) // 2 + max(1, cell // 3)))
    return im

for s in (64, 128, 256, 512, 1024):
    square(s).save(BRAND / f'square-{s}.png')
square(32, pad=0.04).save(ROOT / 'favicon-32.png')
square(180, pad=0.14).convert('RGB').save(ROOT / 'apple-touch-icon.png')
square(192, pad=0.2).save(ROOT / 'icon-192.png')
square(512, pad=0.2).save(ROOT / 'icon-512.png')
ico = square(256, pad=0.04)
ico.save(ROOT / 'favicon.ico', sizes=[(16, 16), (32, 32), (48, 48)])
print('brand files written:', W, 'x', H, 'cells')
