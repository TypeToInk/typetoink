"""Turn pages of strokes (mm, y down) into a Samsung Notes note, SVG or PDF."""
from __future__ import annotations

import math
import zlib

from .sdocx import Note, Paper, Pen


def to_note(pages, paper: Paper | str = "dots", seed=None) -> Note:
    """pages: list of lists of Stroke (mm). Returns an unsaved Note (call .save(path))."""
    note = Note(paper=paper, unit="mm", seed=seed,
                pen=_first_pen(pages))
    for strokes in pages:
        p = note.add_page()
        for s in strokes:
            p.add_stroke(s.points, Pen.mm(s.color, s.width))
    return note


def _first_pen(pages):
    for strokes in pages:
        for s in strokes:
            return Pen.mm(s.color, s.width)
    return Pen()


def paper_marks(paper, w=210.0, h=297.0):
    """paper pattern in mm, the same as the web app's preview: {'color', 'width', 'marks': [('dot', x, y) |
    ('line', x1, y1, x2, y2)]}. Lines, grid and dots follow Samsung Notes' own spacing:
    pitch = size * 1.35 * (1440 / 360) canvas units, size 12, 17 or 28."""
    p = paper or "plain"
    size = 12 if p.endswith("-narrow") else 28 if p.endswith("-wide") else 17
    unit = 1440 / w                         # canvas units per mm
    pitch = size * 1.35 * 4
    first = 40 * pitch / math.ceil(pitch)
    out = []
    if p.startswith("dots"):
        px = (math.ceil(pitch) + 6) / unit
        x = 0.0
        while x < w:
            y = first / unit
            while y < h:
                out.append(("dot", x, y))
                y += pitch / unit
            x += px
        return {"color": "#c9c9c9", "width": 0.5, "marks": out}
    if p.startswith("lines") or p.startswith("grid"):
        y = first / unit
        while y < h:
            out.append(("line", 0, y, w, y))
            y += pitch / unit
        if p.startswith("lines"):
            return {"color": "#b9c8e6", "width": 0.2, "marks": out}
        col = math.ceil(pitch) / unit       # grid columns are ceil(pitch) canvas units apart
        x = col
        while x < w:
            out.append(("line", x, 0, x, h))
            x += col
        return {"color": "#d5dbe6", "width": 0.15, "marks": out}
    return {"color": "#ffffff", "width": 0, "marks": []}


def _paper_svg(paper, w, h):
    pm = paper_marks(paper, w, h)
    return "".join('<circle cx="%.2f" cy="%.2f" r="0.25" fill="%s"/>' % (m[1], m[2], pm["color"]) if m[0] == "dot" else
                   '<line x1="%.2f" y1="%.2f" x2="%.2f" y2="%.2f" stroke="%s" stroke-width="%g"/>'
                   % (m[1], m[2], m[3], m[4], pm["color"], pm["width"]) for m in pm["marks"])


def _rgb(color):
    c = color.lstrip("#")
    c = "".join(x + x for x in c) if len(c) == 3 else c[-6:]
    return tuple(int(c[i:i + 2], 16) / 255 for i in (0, 2, 4))


def to_svg(strokes, w=210.0, h=297.0, paper="plain") -> str:
    out = ['<svg xmlns="http://www.w3.org/2000/svg" width="%gmm" height="%gmm" viewBox="0 0 %g %g">' % (w, h, w, h),
           '<rect width="100%" height="100%" fill="white"/>', _paper_svg(paper, w, h),
           '<g fill="none" stroke-linecap="round" stroke-linejoin="round">']
    for s in strokes:
        pts = s.points if len(s.points) > 1 else [s.points[0], (s.points[0][0] + 0.05, s.points[0][1] + 0.05)]
        d = "M" + " L".join("%.2f,%.2f" % p for p in pts)
        out.append('<path d="%s" stroke="%s" stroke-width="%.2f"/>' % (d, s.color, s.width))
    out.append("</g></svg>")
    return "\n".join(out)


def to_pdf(pages, w=210.0, h=297.0, paper="plain") -> bytes:
    """minimal vector PDF, one page per list of strokes; paper adds the background pattern"""
    k = 72 / 25.4
    objs = []

    def add(body: bytes):
        objs.append(body)
        return len(objs)

    page_ids = []
    pages_id = len(pages) * 2 + 1          # the page tree object follows the pages
    for strokes in pages:
        ops = ["1 J 1 j"]
        pm = paper_marks(paper, w, h)
        if pm["marks"]:
            r, g, b = _rgb(pm["color"])
            ops.append("%.3f %.3f %.3f RG %.3f %.3f %.3f rg %.3f w" % (r, g, b, r, g, b, pm["width"] * k))
            for m in pm["marks"]:
                if m[0] == "dot":
                    ops.append("%.2f %.2f %.2f %.2f re f" % ((m[1] - 0.25) * k, (h - m[2] - 0.25) * k, 0.5 * k, 0.5 * k))
                else:
                    ops.append("%.2f %.2f m %.2f %.2f l S" % (m[1] * k, (h - m[2]) * k, m[3] * k, (h - m[4]) * k))
        for s in strokes:
            r, g, b = _rgb(s.color)
            pts = s.points if len(s.points) > 1 else [s.points[0], (s.points[0][0] + 0.05, s.points[0][1] + 0.05)]
            ops.append("%.3f %.3f %.3f RG %.3f w" % (r, g, b, s.width * k))
            ops.append("%.2f %.2f m " % (pts[0][0] * k, (h - pts[0][1]) * k) +
                       " ".join("%.2f %.2f l" % (x * k, (h - y) * k) for x, y in pts[1:]) + " S")
        data = zlib.compress("\n".join(ops).encode("ascii"))
        cid = add(b"<< /Length %d /Filter /FlateDecode >>\nstream\n" % len(data) + data + b"\nendstream")
        pid = add(b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 %.2f %.2f] /Contents %d 0 R >>"
                  % (pages_id, w * k, h * k, cid))
        page_ids.append(pid)
    assert len(objs) + 1 == pages_id
    add(b"<< /Type /Pages /Kids [%s] /Count %d >>" % (b" ".join(b"%d 0 R" % i for i in page_ids), len(page_ids)))
    root = add(b"<< /Type /Catalog /Pages %d 0 R >>" % pages_id)
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offs = []
    for i, body in enumerate(objs, 1):
        offs.append(len(out))
        out += b"%d 0 obj\n" % i + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
    out += b"".join(b"%010d 00000 n \n" % o for o in offs)
    out += b"trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, root, xref)
    return bytes(out)
