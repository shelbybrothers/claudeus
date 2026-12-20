#!/usr/bin/env python3
"""
tools/recolor-ts.py: moves the reused dither art in img/ts/ from the old pink/teal/magenta palette into the
Claudeus orange palette, in place. Every image is a palette (P) image, so only palette entries change: the
dither pattern, transparency and file size stay as they were. Run once on a fresh clone (python3, Pillow).

Each file gets a duotone (dark, light) or the warm ramp; a colour's place between them is its luminance
inside that image, so a two-colour dither keeps its contrast.
"""
import pathlib
from PIL import Image, ImageSequence

TS = pathlib.Path(__file__).resolve().parent.parent / 'img' / 'ts'
RAMP = ['#141413', '#6e2a0f', '#c45f16', '#f38020', '#fbad41', '#faf3e8']
DUO = {
    'dither-bayer-green-vermilion.png': ('#c45f16', '#fbad41'),
    'dither-bayer-vermilion-blue.png': ('#141413', '#f38020'),
    'dither-bold-dots-dandelion-plum.png': ('#3a1d0e', '#fbad41'),
    'dither-bold-waves-magenta-ice.png': ('#d97757', '#faf3e8'),
    'dither-diagonal-green-beige.png': ('#a93f14', '#f3ece2'),
    'dither-diagonal-pink-beige.png': ('#f38020', '#f3ece2'),
    'dither-dot-matrix-teal-cream.png': ('#c45f16', '#f3ece2'),
    'dither-dots-green-beige.png': ('#141413', '#efe9df'),
    'dither-horizontal-vermilion-pink.png': ('#ff5a1f', '#fbd3b0'),
    'dither-scanlines-apricot-coral.png': ('#d97757', '#fbad41'),
    'dither-waves-navy-blue.png': ('#141413', '#d97757'),
    'dither-weave-mint-twilight.png': ('#2a160c', '#f38020'),
    'bento-dither-pink.png': ('#a93f14', '#f38020'),
    'bento-dots.png': ('#141413', '#f38020'),
    'dot-grid.png': ('#141413', '#f38020'),
    'dot-strip.png': ('#141413', '#f38020'),
}
RAMPED = {'blog-cover-punchcard.png', 'manifesto-punchcard-cube.png'}
CLOUDS = ['#c45f16', '#f38020', '#fbad41', '#ffe6cc', '#faf3e8']  # no ink: clouds stay light
RAMPED_CLOUDS = {'hero-clouds.gif', 'hero-clouds-still.png'}

rgb = lambda h: tuple(int(h[i:i + 2], 16) for i in (1, 3, 5))
lum = lambda c: 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
mix = lambda a, b, t: tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))

def ramp_at(stops, t):
    t = min(1, max(0, t)) * (len(stops) - 1)
    i = min(int(t), len(stops) - 2)
    return mix(rgb(stops[i]), rgb(stops[i + 1]), t - i)

def remap_palette(frame, stops):
    pal = frame.getpalette() or []
    used = [i for _, i in (frame.getcolors(256) or [])]
    cols = [tuple(pal[i * 3:i * 3 + 3]) for i in used if i * 3 + 2 < len(pal)]
    if not cols: return frame
    ls = [lum(c) for c in cols]; lo, hi = min(ls), max(ls)
    span = (hi - lo) or 1
    for i in range(len(pal) // 3):
        c = tuple(pal[i * 3:i * 3 + 3])
        t = (lum(c) - lo) / span if hi > lo else 0.5
        pal[i * 3:i * 3 + 3] = ramp_at(stops, t)
    frame.putpalette(pal)
    return frame

for f in sorted(TS.iterdir()):
    name = f.name
    stops = list(DUO[name]) if name in DUO else RAMP if name in RAMPED else CLOUDS if name in RAMPED_CLOUDS else None
    if not stops: continue
    im = Image.open(f)
    if name.endswith('.gif'):
        frames, durs = [], []
        for fr in ImageSequence.Iterator(im):
            durs.append(fr.info.get('duration', 50))
            frames.append(remap_palette(fr.convert('P') if fr.mode != 'P' else fr.copy(), stops))
        frames[0].save(f, save_all=True, append_images=frames[1:], duration=durs, loop=im.info.get('loop', 0), disposal=2, optimize=False)
    elif im.mode == 'P':
        info = {k: v for k, v in im.info.items() if k == 'transparency'}
        out = remap_palette(im, stops)
        out.save(f, **info)  # no optimize: it may reorder the palette and drop the transparency table
    else:  # RGBA still: map luminance through the ramp, keep alpha
        im = im.convert('RGBA'); px = im.load()
        lo, hi = 255, 0
        for y in range(0, im.height, 4):
            for x in range(0, im.width, 4):
                l = lum(px[x, y]); lo = min(lo, l); hi = max(hi, l)
        span = (hi - lo) or 1
        lut = {}
        for y in range(im.height):
            for x in range(im.width):
                r, g, b, a = px[x, y]
                k = (r, g, b)
                if k not in lut: lut[k] = ramp_at(stops, (lum(k) - lo) / span)
                px[x, y] = lut[k] + (a,)
        im.save(f, optimize=True)
    print('recoloured', name)
