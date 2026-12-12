"""Lay out text with a stroke font into pages of pen strokes (millimetres, y down).

    from typetoink import Font, Style, layout_text
    pages = layout_text("Hello\\nworld", Font.load("script"), Style(size=5), seed=1)

Each page is a list of :class:`Stroke`. A line starting with ``# `` is written larger (a heading).
"""
from __future__ import annotations

import math
import random
from dataclasses import dataclass, field

from .fonts import Font


@dataclass
class Style:
    size: float = 5.0             # capital-letter height in mm
    letter_spacing: float | None = None   # extra gap between letters, fraction of the cap height (None: font default)
    word_spacing: float = 0.55    # gap between words, fraction of the cap height
    line_height: float = 2.1      # baseline distance, multiple of the cap height
    margin: float = 20.0          # page margins in mm
    page_w: float = 210.0         # A4 portrait
    page_h: float = 297.0
    color: str = "#1a1a1a"
    heading_color: str | None = None
    pen: float = 0.45             # pen width in mm
    jitter: float = 0.5           # 0 = perfectly regular, 1 = loose handwriting
    slant: float = 0.0            # degrees, positive leans right
    heading_scale: float = 1.4
    ruling: tuple | None = None   # (first baseline mm, line pitch mm): write on ruled paper, see paper_ruling()


def paper_ruling(paper: str, page_w: float = 210.0):
    """(first line, pitch) in mm of Samsung Notes ruled or grid paper ('lines', 'grid' and their '-narrow' and
    '-wide' kinds), or None for other papers. Pitch = size * 1.35 * (page width / 360), size 12, 17 or 28.
    Grid rows sit exactly where ruled lines do."""
    sizes = {"lines-narrow": 12.0, "lines": 17.0, "lines-wide": 28.0,
             "grid-narrow": 12.0, "grid": 17.0, "grid-wide": 28.0}
    if paper not in sizes:
        return None
    density = 1440 / 360.0
    pitch = sizes[paper] * 1.35 * density
    first = 10.0 * density * pitch / math.ceil(pitch)
    mm = 1440 / page_w
    return first / mm, pitch / mm


@dataclass
class Stroke:
    points: list
    color: str
    width: float


@dataclass
class _Word:
    strokes: list = field(default_factory=list)     # (points, color, width) relative to word origin
    width: float = 0.0


def _shape_word(word, font: Font, st: Style, scale, color, rng, missing):
    k = st.size * scale / font.cap
    gap_default = font.data.get("spacing", 0.0)
    gap = (gap_default if st.letter_spacing is None else st.letter_spacing) * st.size * scale
    j = st.jitter
    shear = math.tan(math.radians(st.slant))
    w = _Word()
    x = 0.0
    first = True
    for ch in word:
        g = font.glyph(ch, rng)
        if g is None:
            missing.add(ch)
            continue
        adv, strokes = g
        if not first:
            x += gap * (1 + rng.uniform(-0.4, 0.4) * j)
        first = False
        s = k * (1 + rng.gauss(0, 0.03) * j)
        rot = math.radians(rng.gauss(0, 1.2) * j)
        dy = rng.gauss(0, 0.012) * st.size * scale * j
        cs, sn = math.cos(rot), math.sin(rot)
        for stroke in strokes:
            pts = []
            for px, py in stroke:
                gx, gy = px * s, py * s
                rx, ry = gx * cs - gy * sn, gx * sn + gy * cs
                pts.append((x + rx - ry * shear, dy + ry))
            w.strokes.append((pts, color))
        x += adv * s
    w.width = x
    return w


def layout_text(text: str, font: Font, style: Style | None = None, seed=None):
    """-> (pages, missing): pages is a list of lists of Stroke, missing the set of characters
    the font could not draw"""
    st = style or Style()
    rng = random.Random(seed)
    missing: set = set()
    width = st.page_w - 2 * st.margin
    lines = []      # (words with x offsets, scale) or None for an empty line
    for raw in text.replace("\r\n", "\n").split("\n"):
        heading = raw.startswith("# ")
        body = raw[2:] if heading else raw
        scale = st.heading_scale if heading else 1.0
        color = (st.heading_color or st.color) if heading else st.color
        if not body.strip():
            lines.append(None)
            continue
        cur, cur_w = [], 0.0
        space = st.word_spacing * st.size * scale
        lead = len(body) - len(body.lstrip(" "))
        pending = lead * space
        for token in body.strip(" ").split(" "):
            if token == "":
                pending += space
                continue
            wd = _shape_word(token, font, st, scale, color, rng, missing)
            gap = space * (1 + rng.uniform(-0.15, 0.2) * st.jitter) if cur else 0.0
            if cur and cur_w + gap + wd.width > width:
                lines.append((cur, scale)); cur, cur_w = [], 0.0; gap = 0.0; pending = 0.0
            ox = cur_w + gap + pending
            pending = 0.0
            cur.append((wd, ox))
            cur_w = ox + wd.width
        lines.append((cur, scale))
    pages, page = [], []
    y = st.margin
    if st.ruling:
        first, pitch = st.ruling
        top_row = math.ceil((st.margin + st.size * 1.2 - first) / pitch)
        y = first + (top_row - 1) * pitch
    for ln in lines:
        lh = st.size * st.line_height * (ln[1] if ln else 1.0)
        if st.ruling:
            lh = max(1, round(lh / pitch)) * pitch
        if y + lh > st.page_h - st.margin and page:
            pages.append(page); page = []
            y = first + (top_row - 1) * pitch if st.ruling else st.margin
        y += lh
        if ln is None:
            continue
        words, scale = ln
        drift = rng.gauss(0, 0.04) * st.size * st.jitter
        slope = rng.gauss(0, 0.004) * st.jitter
        for wd, ox in words:
            for pts, color in wd.strokes:
                page.append(Stroke([(st.margin + ox + px, y + drift + py + slope * (ox + px)) for px, py in pts],
                                   color, st.pen * min(1.0, 0.8 + 0.2 * scale)))
    pages.append(page)
    return pages, missing
