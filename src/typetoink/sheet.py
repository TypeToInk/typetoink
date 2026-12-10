"""Handwriting sample sheet: generate it as a Samsung Notes note, then turn a filled-in export into a font.

    python -m typetoink sheet sheet.sdocx            # open in Samsung Notes, write in the boxes
    python -m typetoink font  filled.sdocx my.json   # export the note as .sdocx, build the font

The sheet's boxes, baselines and labels are pen strokes in reserved colours, so extraction can tell them
apart from the user's writing (any other colour). The cell layout is deterministic (see ``layout``) and is
also written to ``sheet-v1.json`` for the web app.
"""
from __future__ import annotations

import statistics

from .fonts import Font
from .layout import Style, layout_text
from .sdocx import Note, Pen, read_strokes, MM

VERSION = 1
GUIDE = "#b4bccb"        # box outlines
BASE = "#8fb0ea"         # baselines
LABEL = "#7d8799"        # printed characters and instructions
RESERVED = {GUIDE, BASE, LABEL}

MARKS = [("´", "́"), ("ˇ", "̌"), ("¨", "̈"), ("^", "̂"), ("`", "̀"),
         ("˚", "̊")]
CHARS = (list("abcdefghijklmnopqrstuvwxyz") + list("ABCDEFGHIJKLMNOPQRSTUVWXYZ") + list("0123456789") +
         list(".,:;!?'\"-()/+=&@#%*_") + [m for _, m in MARKS])
LABELS = {m: shown for shown, m in MARKS}

PAGE_W, PAGE_H = 210.0, 297.0
MARGIN = 15.0
HEADER = 24.0
BOX_W, BOX_H = 16.0, 20.0
BASELINE = 13.5          # from box top
LABEL_W = 7.0
REPS = 2
GROUPS = 4
GROUP_GAP = 4.0
ROW_GAP = 4.0
INSTRUCTIONS = ["Write each character twice, once in each box, sitting on the blue line.",
                "Use your normal pen and size. Then export this note as a Samsung Notes file (.sdocx)."]


def layout():
    """-> dict with page size and cells [{page, char, rep, x, y, w, h, baseline}] in mm"""
    group_w = LABEL_W + REPS * BOX_W
    x0 = (PAGE_W - (GROUPS * group_w + (GROUPS - 1) * GROUP_GAP)) / 2
    rows = int((PAGE_H - 2 * MARGIN - HEADER + ROW_GAP) // (BOX_H + ROW_GAP))
    per_page = rows * GROUPS
    cells = []
    for i, ch in enumerate(CHARS):
        page, j = divmod(i, per_page)
        r, g = divmod(j, GROUPS)
        gx = x0 + g * (group_w + GROUP_GAP)
        top = MARGIN + HEADER + r * (BOX_H + ROW_GAP)
        for k in range(REPS):
            cells.append(dict(page=page, char=ch, rep=k, x=round(gx + LABEL_W + k * BOX_W, 3), y=round(top, 3),
                              w=BOX_W, h=BOX_H, baseline=round(top + BASELINE, 3), label_x=round(gx, 3)))
    pages = max(c["page"] for c in cells) + 1
    return dict(version=VERSION, page_w=PAGE_W, page_h=PAGE_H, pages=pages, reserved=sorted(RESERVED),
                cells=cells)


def make_sheet(path=None, seed=7):
    """write the sample sheet .sdocx; returns the Note"""
    lay = layout()
    font = Font.load("sans")
    note = Note(paper="plain", unit="mm", seed=seed, pen=Pen.mm("#1a1a1a", 0.45))
    guide, base, label = Pen.mm(GUIDE, 0.25), Pen.mm(BASE, 0.3), Pen.mm(LABEL, 0.3)
    st = Style(size=2.6, margin=MARGIN, jitter=0, color=LABEL, pen=0.3, line_height=1.9)
    pages = [note.add_page() for _ in range(lay["pages"])]
    for pi, page in enumerate(pages):
        head = "TypeToInk handwriting sheet %d/%d (v%d)\n%s" % (pi + 1, lay["pages"], VERSION, "\n".join(INSTRUCTIONS))
        for s in layout_text(head, font, st, seed=1)[0][0]:
            page.add_stroke(s.points, label, smooth=False)
    st_label = Style(size=4.0, margin=0, jitter=0, color=LABEL, pen=0.35)
    done = set()
    for c in lay["cells"]:
        page = pages[c["page"]]
        x, y, w, h = c["x"], c["y"], c["w"], c["h"]
        page.add_stroke([(x, y), (x + w, y), (x + w, y + h), (x, y + h), (x, y)], guide, smooth=False)
        page.add_stroke([(x + 1, c["baseline"]), (x + w - 1, c["baseline"])], base, smooth=False)
        if c["char"] not in done:
            done.add(c["char"])
            shown = LABELS.get(c["char"], c["char"])
            g = font.glyph(shown)
            if g:
                adv, strokes = g
                k = st_label.size / font.cap
                ox = c["label_x"] + (LABEL_W - adv * k) / 2
                for s in strokes:
                    page.add_stroke([(ox + px * k, c["baseline"] + py * k) for px, py in s], label, smooth=False)
    if path:
        note.save(path)
    return note


def font_from_sheet(source, name="My handwriting"):
    """filled-in sheet export (.sdocx path or bytes) -> (font dict, report dict)"""
    lay = layout()
    pages = read_strokes(source)
    if len(pages) < lay["pages"]:
        raise ValueError("this file has %d pages, the sample sheet has %d" % (len(pages), lay["pages"]))
    guides = sum(1 for _, _, ss in pages for s in ss if s["color"] == GUIDE)
    if guides < len(lay["cells"]) // 2:
        raise ValueError("this does not look like a TypeToInk sample sheet")
    samples = {}
    unassigned = 0
    for pi, (pw, _, strokes) in enumerate(pages[:lay["pages"]]):
        k = pw / PAGE_W                       # canvas units per mm
        cells = [c for c in lay["cells"] if c["page"] == pi]
        buckets = {id(c): [] for c in cells}
        for s in strokes:
            if s["color"] in RESERVED or not s["points"]:
                continue
            pts = [(x / k, y / k) for x, y in s["points"]]
            xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
            cx, cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
            hit = next((c for c in cells if c["x"] - 1 <= cx <= c["x"] + c["w"] + 1 and
                        c["y"] - 1 <= cy <= c["y"] + c["h"] + 1), None)
            if hit is None:
                unassigned += 1
                continue
            buckets[id(hit)].append([(x - hit["x"], y - hit["baseline"]) for x, y in pts])
        for c in cells:
            if buckets[id(c)]:
                samples.setdefault(c["char"], []).append(buckets[id(c)])
    caps = [-min(p[1] for s in v for p in s) for ch in "ABDEHKLMNRT" for v in samples.get(ch, [])]
    xs = [-min(p[1] for s in v for p in s) for ch in "acemnorsuvwxz" for v in samples.get(ch, [])]
    cap_mm = statistics.median(caps) if caps else (statistics.median(xs) * 1.45 if xs else 7.0)
    x_mm = statistics.median(xs) if xs else cap_mm * 0.68
    unit = 700.0 / cap_mm                    # font units per mm
    glyphs = {}
    for ch, variants in samples.items():
        out = []
        for strokes in variants:
            x0 = min(p[0] for s in strokes for p in s)
            x1 = max(p[0] for s in strokes for p in s)
            out.append({"adv": round((x1 - x0) * unit),
                        "strokes": [[v for x, y in _simplify(s, 0.06) for v in (round((x - x0) * unit), round(y * unit))]
                                    for s in strokes]})
        glyphs[ch] = out
    font = {"format": "typetoink-font", "version": 1, "name": name, "em": 1000, "cap": 700,
            "xheight": round(x_mm * unit), "spacing": 0.12, "license": "Personal handwriting font",
            "glyphs": glyphs}
    missing = [c for c in CHARS if c not in glyphs]
    return font, {"characters": len(glyphs), "missing": missing, "unassigned_strokes": unassigned,
                  "cap_height_mm": round(cap_mm, 2)}


def _simplify(p, eps):
    """Ramer-Douglas-Peucker on a polyline (mm)"""
    if len(p) < 3:
        return p
    (x1, y1), (x2, y2) = p[0], p[-1]
    dx, dy = x2 - x1, y2 - y1
    L = (dx * dx + dy * dy) ** 0.5
    i, dm = 0, 0.0
    for k in range(1, len(p) - 1):
        if L > 1e-9:
            d = abs(dy * p[k][0] - dx * p[k][1] + x2 * y1 - y2 * x1) / L
        else:
            d = ((p[k][0] - x1) ** 2 + (p[k][1] - y1) ** 2) ** 0.5
        if d > dm:
            i, dm = k, d
    if dm > eps:
        return _simplify(p[:i + 1], eps)[:-1] + _simplify(p[i:], eps)
    return [p[0], p[-1]]


__all__ = ["make_sheet", "font_from_sheet", "layout", "CHARS", "MM"]
