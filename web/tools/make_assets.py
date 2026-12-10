"""Generate the site's drawn assets with TypeToInk's own stroke code.

    python web/tools/make_assets.py

Writes into web/assets/:
    sample-plotter.svg     line art used by the SVG guide (and as a file visitors can try in the app)
    sheet-page.svg         page 1 of the handwriting sample sheet, shown when scripts are off
    og.png                 1200 x 630 social image
    apple-touch-icon.png   180 x 180 home screen icon

Needs Pillow for the two PNG files. Run it again after changing the fonts, the sheet layout or the logo.
"""
import json
import math
import os
import random
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.dirname(HERE)
ASSETS = os.path.join(WEB, "assets")
sys.path.insert(0, os.path.join(os.path.dirname(WEB), "src"))

from typetoink import Font, Style, fit_to_page, layout_text, svg_strokes  # noqa: E402
from typetoink.vector import path_polylines  # noqa: E402

# the site's palette (css/style.css)
PAPER, SHEET, INK, INK_SOFT, HAND, RED, RULED = "#f5f1e8", "#fffdf7", "#1c2740", "#485370", "#22366e", "#b2362c", "#b9c7df"
DARK_HAND, DARK_SOFT, DARK_EDGE, DARK_GUIDE = "#b9c7ec", "#b5ad9b", "#7d7667", "#6f8fce"
EDGE, GUIDE = "#8c8470", "#6f93d4"

NIB = ("M26 3h12l1.5 10c7 6 9 13 8.5 19-3 9-10 17-16 28-6-11-13-19-16-28-.5-6 1.5-13 8.5-19z"
       "M32 26.5a3.5 3.5 0 1 0 .01 0z"
       "M31.1 34h1.8l-.5 24h-.8z")
NIB_LINE = "M11 54.5c5 5 12 4.5 19 2.8s15-2.3 23 .7"


def font(name):
    return Font.load(os.path.join(WEB, "fonts", name + ".json"))


def n(v):
    return ("%.2f" % v).rstrip("0").rstrip(".")


def write(name, text):
    with open(os.path.join(ASSETS, name), "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    print("wrote", name, len(text), "bytes")


# ---------------------------------------------------------------- sample line art: a compass rose
def compass_svg():
    c = 90.0

    def polar(r, deg):
        a = math.radians(deg - 90)
        return c + r * math.cos(a), c + r * math.sin(a)

    out = []
    add = out.append
    add('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180" width="180mm" height="180mm">')
    add("  <title>Compass rose, sample line art for TypeToInk</title>")
    add("  <style>@media (prefers-color-scheme: dark) { #art { stroke: %s; } }</style>" % DARK_HAND)
    add('  <g id="art" fill="none" stroke="%s" stroke-width="0.45" stroke-linecap="round" stroke-linejoin="round">' % HAND)
    add("    <!-- shapes -->")
    add('    <rect x="2" y="2" width="176" height="176"/>')
    for r in (84, 81, 72, 60, 4):
        add('    <circle cx="90" cy="90" r="%d"/>' % r)
    add("    <!-- transforms: one tick, turned around the centre -->")
    for k in range(72):
        long = k % 3 == 0
        add('    <line x1="90" y1="9" x2="90" y2="%s" transform="rotate(%d 90 90)"/>' % ("15.5" if long else "13", k * 5))
    add("    <!-- curves: a wavy band of smooth cubic segments -->")
    lobes, per = 16, 4
    total = lobes * per
    pts = [polar(66 + 3 * math.cos(math.radians(i * 360 / total * lobes)), i * 360 / total) for i in range(total)]

    def cr(i):
        p0, p1, p2, p3 = (pts[(i + k) % total] for k in (-1, 0, 1, 2))
        return ((p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6),
                (p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6), p2)

    c1, c2, end = cr(0)
    d = ["M%s %s" % (n(pts[0][0]), n(pts[0][1])),
         "C%s %s %s %s %s %s" % tuple(n(v) for p in (c1, c2, end) for v in p)]
    for i in range(1, total):
        _, c2, end = cr(i)
        d.append("S%s %s %s %s" % tuple(n(v) for p in (c2, end) for v in p))
    add('    <path d="%sZ"/>' % "".join(d))
    add("    <!-- arcs -->")
    for q in range(4):
        for r in (50, 46):
            a, b = polar(r, q * 90 + 12), polar(r, q * 90 + 78)
            add('    <path d="M%s %s A%d %d 0 0 1 %s %s"/>' % (n(a[0]), n(a[1]), r, r, n(b[0]), n(b[1])))
    add("    <!-- the star: one polygon, spokes as polylines and lines -->")
    star = []
    for k in range(8):
        star.append(polar(56 if k % 2 == 0 else 38, k * 45))
        star.append(polar(12, k * 45 + 22.5))
    add('    <polygon points="%s"/>' % " ".join("%s,%s" % (n(x), n(y)) for x, y in star))
    for k in range(4):
        a, b = star[k * 2], star[k * 2 + 8]
        add('    <polyline points="%s,%s 90,90 %s,%s"/>' % (n(a[0]), n(a[1]), n(b[0]), n(b[1])))
        a, b = star[k * 2 + 1], star[k * 2 + 9]
        add('    <line x1="%s" y1="%s" x2="%s" y2="%s"/>' % (n(a[0]), n(a[1]), n(b[0]), n(b[1])))
    add("    <!-- nested transforms: a rosette in every corner -->")
    for x, y in ((15, 15), (165, 15), (165, 165), (15, 165)):
        add('    <g transform="translate(%d %d)">' % (x, y))
        for rot in (45, 135):
            add('      <ellipse rx="8" ry="2.8" transform="rotate(%d)"/>' % rot)
        add('      <circle r="1.2"/>')
        add("    </g>")
    add("  </g>")
    add("</svg>")
    return "\n".join(out) + "\n"


# ---------------------------------------------------------------- the sample sheet, page 1
def sheet_page_svg():
    with open(os.path.join(ASSETS, "sheet-v1.json"), encoding="utf-8") as f:
        lay = json.load(f)
    sans, hand = font("sans"), font("script")
    cells = [c for c in lay["cells"] if c["page"] == 0]
    head = ("TypeToInk handwriting sheet 1/%d (v%d)\n"
            "Write each character twice, once in each box, sitting on the blue line.\n"
            "Use your normal pen and size. Then export this note as a Samsung Notes file (.sdocx)."
            % (lay["pages"], lay["version"]))
    label, ink = [], []
    for s in layout_text(head, sans, Style(size=2.6, margin=15.0, jitter=0, pen=0.3, line_height=1.9), seed=1)[0][0]:
        label.append(s.points)
    rng = random.Random(7)
    boxes, bases, seen = [], [], set()
    filled = 40     # the first 20 characters are written in, the rest is still empty
    for i, c in enumerate(cells):
        boxes.append('<rect x="%s" y="%s" width="%s" height="%s"/>' % (n(c["x"]), n(c["y"]), n(c["w"]), n(c["h"])))
        bases.append('<line x1="%s" y1="%s" x2="%s" y2="%s"/>' % (n(c["x"] + 1), n(c["baseline"]), n(c["x"] + c["w"] - 1), n(c["baseline"])))
        if c["char"] not in seen:
            seen.add(c["char"])
            adv, strokes = sans.glyph(c["char"], rng)
            k = 4.0 / sans.cap
            ox = c["label_x"] + (7.0 - adv * k) / 2
            label.extend([(ox + x * k, c["baseline"] + y * k) for x, y in s] for s in strokes)
        if i < filled:
            adv, strokes = hand.glyph(c["char"], rng)
            k = 7.2 / hand.cap * (1 + rng.gauss(0, 0.06))
            ox = c["x"] + (c["w"] - adv * k) / 2 + rng.gauss(0, 0.5)
            oy = c["baseline"] + rng.gauss(0, 0.3)
            lean = rng.gauss(0.06, 0.06)
            ink.extend([(ox + x * k - y * k * lean, oy + y * k) for x, y in s] for s in strokes)

    def paths(lines):
        return "".join("M" + "L".join("%s %s" % (n(x), n(y)) for x, y in ln) for ln in lines if len(ln) > 1)

    return "\n".join([
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 210 297" width="210mm" height="297mm">',
        "  <title>Page 1 of the TypeToInk handwriting sample sheet</title>",
        "  <style>",
        "    .box { stroke: %s; } .base { stroke: %s; } .label { stroke: %s; } .ink { stroke: %s; }" % (EDGE, GUIDE, INK_SOFT, HAND),
        "    @media (prefers-color-scheme: dark) { .box { stroke: %s; } .base { stroke: %s; } .label { stroke: %s; } .ink { stroke: %s; } }"
        % (DARK_EDGE, DARK_GUIDE, DARK_SOFT, DARK_HAND),
        "  </style>",
        '  <g fill="none" stroke-linecap="round" stroke-linejoin="round">',
        '    <g class="box" stroke-width="0.25">%s</g>' % "".join(boxes),
        '    <g class="base" stroke-width="0.4">%s</g>' % "".join(bases),
        '    <path class="label" stroke-width="0.3" d="%s"/>' % paths(label),
        '    <path class="ink" stroke-width="0.6" d="%s"/>' % paths(ink),
        "  </g>",
        "</svg>",
    ]) + "\n"


# ---------------------------------------------------------------- PNG drawing
def rgb(h):
    return tuple(int(h[i:i + 2], 16) for i in (1, 3, 5))


def mix(a, b, t):
    return tuple(round(x + (y - x) * t) for x, y in zip(rgb(a), rgb(b)))


class Canvas:
    """a supersampled Pillow image with round-capped polylines"""

    def __init__(self, w, h, bg, ss=3):
        from PIL import Image, ImageDraw
        self.w, self.h, self.ss = w, h, ss
        self.im = Image.new("RGB", (w * ss, h * ss), rgb(bg))
        self.d = ImageDraw.Draw(self.im)

    def line(self, pts, color, width):
        k = self.ss
        col = color if isinstance(color, tuple) else rgb(color)
        p = [(x * k, y * k) for x, y in pts]
        wd = max(1, round(width * k))
        if len(p) > 1:
            self.d.line(p, fill=col, width=wd, joint="curve")
        r = wd / 2
        for x, y in (p[0], p[-1]):
            self.d.ellipse((x - r, y - r, x + r, y + r), fill=col)

    def polygon(self, pts, color):
        self.d.polygon([(x * self.ss, y * self.ss) for x, y in pts], fill=rgb(color))

    def save(self, name):
        from PIL import Image
        path = os.path.join(ASSETS, name)
        self.im.resize((self.w, self.h), Image.LANCZOS).save(path, optimize=True)
        print("wrote", name, os.path.getsize(path), "bytes")


def smooth(pts, rounds=2):
    """round the corners of a polyline (Chaikin), so the coarse font outlines look drawn at large sizes"""
    for _ in range(rounds):
        if len(pts) < 3:
            break
        out = [pts[0]]
        for a, b in zip(pts, pts[1:]):
            out.append((a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25))
            out.append((a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75))
        out.append(pts[-1])
        pts = out
    return pts


def text_lines(text, fnt, size, seed, jitter=0.5):
    """one line of text as polylines: x starts at 0, the baseline is y = 0"""
    st = Style(size=size, margin=0.0, page_w=1e6, page_h=1e7, line_height=2.0, jitter=jitter)
    strokes = layout_text(text, fnt, st, seed=seed)[0][0]
    x0 = min(x for s in strokes for x, _ in s.points)
    return [smooth([(x - x0, y - size * 2.0) for x, y in s.points]) for s in strokes]


def extent(lines):
    xs = [x for ln in lines for x, _ in ln]
    ys = [y for ln in lines for _, y in ln]
    return min(xs), min(ys), max(xs), max(ys)


def place(lines, x, y, angle=0.0):
    cs, sn = math.cos(angle), math.sin(angle)
    return [[(x + px * cs - py * sn, y + px * sn + py * cs) for px, py in ln] for ln in lines]


def draw_mark(cv, x, y, size, ink, paper, red):
    """the logo: a nib and the line it has just drawn (64 unit box at x, y)"""
    k = size / 64.0
    r = math.radians(45)
    cs, sn = math.cos(r), math.sin(r)

    def nib(px, py):
        dx, dy = px - 32, py - 32
        return x + (32 + dx * cs - dy * sn) * k, y + (32 + dx * sn + dy * cs) * k

    body, hole, slit = path_polylines(NIB)
    cv.polygon([nib(*p) for p in body], ink)
    cv.polygon([nib(*p) for p in hole], paper)
    cv.polygon([nib(*p) for p in slit], paper)
    for ln in path_polylines(NIB_LINE):
        cv.line([(x + px * k, y + py * k) for px, py in ln], red, 3.2 * k)


def og_png():
    W, H = 1200, 630
    cv = Canvas(W, H, PAPER)
    pitch, first, left = 78, 96, 168
    for y in range(first, H, pitch):
        cv.line([(0, y), (W, y)], RULED, 1.4)
    cv.line([(124, 0), (124, H)], mix(PAPER, RED, 0.6), 1.6)

    roman, script, sans = font("roman"), font("script"), font("sans")
    draw_mark(cv, left - 6, first - 62, 60, INK, PAPER, RED)
    for ln in place(text_lines("TypeToInk", roman, 30, 3, 0), left + 66, first - 12):
        cv.line(ln, INK, 3.4)

    for ln in place(text_lines("Typed text,", roman, 92, 5, 0), left, first + 2 * pitch - 12):
        cv.line(ln, INK, 7.5)

    real = text_lines("real ink.", script, 116, 12, 0.6)
    base = first + 4 * pitch - 14
    for ln in place(real, left + 6, base):
        cv.line(ln, HAND, 8.5)
    # a quick double underline under the last word, the way a pen underlines
    ink_word = text_lines("ink.", script, 116, 12, 0.6)
    x1 = left + 6 + extent(real)[2]
    x0 = x1 - extent(ink_word)[2] + 6
    rng = random.Random(4)

    def waver(a, b, y, amp):
        steps = max(5, round(abs(b - a) / 16))
        return [(a + (b - a) * i / steps, y - math.sin(i / steps * math.pi) * amp * 0.7 + rng.gauss(0, amp * 0.16))
                for i in range(steps + 1)]

    under = waver(x0 - 6, x1 + 12, base + 32, 8) + waver(x1 + 4, x0 + (x1 - x0) * 0.3, base + 50, 8)[1:]
    cv.line(under, RED, 7)

    note = text_lines("every letter is a pen stroke", script, 32, 54, 0.7)
    w = extent(note)[2]
    for ln in place(note, W - 64 - w, first + 5 * pitch + 22, -0.03):
        cv.line(ln, RED, 3.2)

    sub = text_lines("Typed text as editable pen strokes for Samsung Notes", sans, 21, 2, 0)
    for ln in place(sub, left, first + 6 * pitch - 14):
        cv.line(ln, INK_SOFT, 2.3)
    cv.save("og.png")


def touch_icon_png():
    cv = Canvas(180, 180, PAPER)
    draw_mark(cv, 26, 24, 128, INK, PAPER, RED)
    cv.save("apple-touch-icon.png")


def main():
    svg = compass_svg()
    lines = svg_strokes(svg)
    assert len(lines) > 100 and len(fit_to_page(lines)) == len(lines)
    write("sample-plotter.svg", svg)
    print("  converts to", len(lines), "strokes,", sum(len(ln) for ln in lines), "points")
    write("sheet-page.svg", sheet_page_svg())
    try:
        import PIL  # noqa: F401
    except ImportError:
        print("Pillow is not installed: og.png and apple-touch-icon.png were not rebuilt")
        return
    og_png()
    touch_icon_png()


if __name__ == "__main__":
    main()
