"""Turn pages of strokes (mm, y down) into a Samsung Notes note, SVG or PDF."""
from __future__ import annotations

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


def _paper_svg(paper, w, h):
    if paper.startswith("dots"):
        return "".join('<circle cx="%d" cy="%d" r="0.25" fill="#c9c9c9"/>' % (x, y)
                       for x in range(5, int(w), 5) for y in range(5, int(h), 5))
    if paper.startswith("lines"):
        return "".join('<line x1="0" x2="%g" y1="%d" y2="%d" stroke="#b9c8e6" stroke-width="0.2"/>' % (w, y, y)
                       for y in range(20, int(h), 9))
    if paper.startswith("grid"):
        return ("".join('<line x1="0" x2="%g" y1="%d" y2="%d" stroke="#d5dbe6" stroke-width="0.15"/>' % (w, y, y)
                        for y in range(5, int(h), 5)) +
                "".join('<line y1="0" y2="%g" x1="%d" x2="%d" stroke="#d5dbe6" stroke-width="0.15"/>' % (h, x, x)
                        for x in range(5, int(w), 5)))
    return ""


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


def to_pdf(pages, w=210.0, h=297.0) -> bytes:
    """minimal vector PDF, one page per list of strokes"""
    k = 72 / 25.4
    objs = []

    def add(body: bytes):
        objs.append(body)
        return len(objs)

    page_ids = []
    pages_id = len(pages) * 2 + 1          # the page tree object follows the pages
    for strokes in pages:
        ops = ["1 J 1 j"]
        for s in strokes:
            c = s.color.lstrip("#")
            r, g, b = (int(c[i:i + 2], 16) / 255 for i in (0, 2, 4))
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
