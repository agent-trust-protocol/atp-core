#!/usr/bin/env python3
"""Build the welcome-screen logo assets in src/assets/ from the ATP hat mark.

  python3 packages/cli/scripts/build-logo-assets.py   (needs Pillow)

Writes:
  atp-mark.png  384 px wide, 64 colours, for iTerm2 inline images and Kitty
  atp-mark.six  184 px wide Sixel, for Windows Terminal, foot, Konsole, xterm

The trademark sign is lightened so it stays readable on dark terminals.
"""
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / 'packages/create-atp-agent/dashboard/atp-hat-mark-transparent.png'
OUT = Path(__file__).resolve().parents[1] / 'src/assets'
TM_BOX = (825, 930, 960, 1000)  # in the cropped source: the TM sign, clear of the shield
TM_COLOUR = (138, 160, 196)


def mark():
    im = Image.open(SOURCE).convert('RGBA')
    im = im.crop(im.getbbox())
    px = im.load()
    x0, y0, x1, y1 = TM_BOX
    for y in range(y0, min(y1, im.height)):
        for x in range(x0, min(x1, im.width)):
            if px[x, y][3]:
                px[x, y] = (*TM_COLOUR, px[x, y][3])
    return im


def sixel(im, colours=63):
    """Encode RGBA as Sixel with a transparent background (P2=1)."""
    w, h = im.size
    opaque = [im.getpixel((x, y))[3] >= 128 for y in range(h) for x in range(w)]
    q = im.convert('RGB').quantize(colors=colours, method=Image.Quantize.MEDIANCUT)
    pal = q.getpalette()[: colours * 3]
    idx = list(q.tobytes())
    out = [f'\x1bP0;1;0q"1;1;{w};{h}']
    for i in range(colours):
        r, g, b = pal[i * 3: i * 3 + 3]
        out.append(f'#{i};2;{round(r * 100 / 255)};{round(g * 100 / 255)};{round(b * 100 / 255)}')
    for top in range(0, h, 6):
        rows = range(top, min(top + 6, h))
        used = sorted({idx[y * w + x] for y in rows for x in range(w) if opaque[y * w + x]})
        for n, c in enumerate(used):
            chars = []
            for x in range(w):
                bits = 0
                for k, y in enumerate(rows):
                    if opaque[y * w + x] and idx[y * w + x] == c:
                        bits |= 1 << k
                chars.append(chr(63 + bits))
            line = ''.join(chars).rstrip('?')
            runs, i = [], 0
            while i < len(line):
                j = i
                while j < len(line) and line[j] == line[i]:
                    j += 1
                n_run = j - i
                runs.append(f'!{n_run}{line[i]}' if n_run > 3 else line[i] * n_run)
                i = j
            out.append(f'#{c}' + ''.join(runs) + ('$' if n < len(used) - 1 else ''))
        if top + 6 < h:
            out.append('-')
    out.append('\x1b\\')
    return ''.join(out)


def main():
    im = mark()
    png = im.copy()
    png.thumbnail((384, 384), Image.LANCZOS)
    png.quantize(colors=64, method=Image.Quantize.FASTOCTREE).save(OUT / 'atp-mark.png', optimize=True)
    six = im.copy()
    six.thumbnail((184, 184), Image.LANCZOS)
    (OUT / 'atp-mark.six').write_text(sixel(six), encoding='ascii')


if __name__ == '__main__':
    main()
