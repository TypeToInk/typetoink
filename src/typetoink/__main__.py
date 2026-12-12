"""Command line: python -m typetoink <command> ... (also installed as ``typetoink``)

  write  "text" -o note.sdocx [--font script] [--size 5] [--color #1a1a1a] [--paper dots] [--seed 1]
         (-o may also end in .svg or .pdf; -f file.txt reads the text from a file)
  svg    drawing.svg -o note.sdocx [--paper plain] [--no-fit]
  pdf    drawing.pdf -o note.sdocx
  sheet  sheet.sdocx                      handwriting sample sheet to fill in with Samsung Notes
  font   filled.sdocx my-font.json        build a font from the filled-in sheet (exported as .sdocx)
  info   note.sdocx                       pages, objects and integrity check
"""
import argparse
import json
import os
import sys

from . import Font, Note, Pen, Style, info, layout_text, to_note, to_pdf, to_svg
from .layout import paper_ruling
from .sdocx import PAPER
from .vector import fit_to_page, pdf_strokes, svg_strokes


def _save_vector(polyline_pages, out, paper, color, width):
    note = Note(paper=paper, unit="mm", pen=Pen.mm(color, width))
    for lines in polyline_pages:
        p = note.add_page()
        for ln in lines:
            p.add_stroke(ln, smooth=False)
    note.save(out)
    return sum(len(x) for x in polyline_pages)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="typetoink", description="Editable Samsung Notes files with pen strokes")
    sub = ap.add_subparsers(dest="cmd", required=True)
    w = sub.add_parser("write", help="write text with a stroke font")
    w.add_argument("text", nargs="?")
    w.add_argument("-f", "--file")
    w.add_argument("-o", "--out", required=True)
    w.add_argument("--font", default="script", help="sans, script, cursive, roman or a font .json")
    w.add_argument("--size", type=float, default=5.0, help="capital height in mm")
    w.add_argument("--color", default="#1a1a1a")
    w.add_argument("--pen", type=float, default=0.45, help="pen width in mm")
    w.add_argument("--jitter", type=float, default=0.5)
    w.add_argument("--slant", type=float, default=0.0)
    w.add_argument("--paper", default="dots", choices=sorted(PAPER))
    w.add_argument("--seed", type=int)
    for name in ("svg", "pdf"):
        v = sub.add_parser(name, help="convert vector strokes from %s" % name.upper())
        v.add_argument("input"); v.add_argument("-o", "--out", required=True)
        v.add_argument("--paper", default="plain", choices=sorted(PAPER))
        v.add_argument("--color", default="#1a1a1a"); v.add_argument("--pen", type=float, default=0.35)
        v.add_argument("--no-fit", action="store_true", help="keep the original size and position")
    s = sub.add_parser("sheet", help="write the handwriting sample sheet")
    s.add_argument("out")
    s.add_argument("--layout", help="also write the cell layout as JSON")
    f = sub.add_parser("font", help="build a font from a filled-in sample sheet")
    f.add_argument("sheet"); f.add_argument("out"); f.add_argument("--name", default="My handwriting")
    i = sub.add_parser("info", help="show pages and check integrity")
    i.add_argument("file")
    a = ap.parse_args(argv)

    if a.cmd == "write":
        text = open(a.file, encoding="utf-8").read() if a.file else (a.text or "").replace("\\n", "\n") or None
        if text is None:
            ap.error("give the text or -f FILE")
        font = Font.load(a.font)
        st = Style(size=a.size, color=a.color, pen=a.pen, jitter=a.jitter, slant=a.slant, ruling=paper_ruling(a.paper))
        pages, missing = layout_text(text, font, st, seed=a.seed)
        ext = os.path.splitext(a.out)[1].lower()
        if ext == ".svg":
            open(a.out, "w", encoding="utf-8").write(to_svg(pages[0], paper=a.paper))
        elif ext == ".pdf":
            open(a.out, "wb").write(to_pdf(pages, paper=a.paper))
        else:
            to_note(pages, paper=a.paper, seed=a.seed).save(a.out)
        print("wrote %s (%d page(s), %d strokes)" % (a.out, len(pages), sum(len(p) for p in pages)))
        if missing:
            print("no glyph for: " + " ".join(sorted(missing)), file=sys.stderr)
    elif a.cmd in ("svg", "pdf"):
        data = open(a.input, "rb").read()
        if a.cmd == "svg":
            pages = [svg_strokes(data.decode("utf-8"))]
        else:
            pages = [lines for _, _, lines in pdf_strokes(data)]
        if not a.no_fit:
            pages = [fit_to_page(p) for p in pages]
        n = _save_vector(pages, a.out, a.paper, a.color, a.pen)
        print("wrote %s (%d page(s), %d strokes)" % (a.out, len(pages), n))
    elif a.cmd == "sheet":
        from .sheet import layout, make_sheet
        make_sheet(a.out)
        if a.layout:
            json.dump(layout(), open(a.layout, "w", encoding="utf-8"), ensure_ascii=False)
        print("wrote", a.out)
    elif a.cmd == "font":
        from .sheet import font_from_sheet
        font, rep = font_from_sheet(a.sheet, a.name)
        if not rep["characters"]:
            ap.exit(1, "no handwriting found in the boxes of %s: write in them with a dark or coloured pen and "
                       "export the note again\n" % a.sheet)
        json.dump(font, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
        print("wrote %s: %d characters, cap height %.1f mm" % (a.out, rep["characters"], rep["cap_height_mm"]))
        if rep["missing"]:
            print("missing: " + " ".join(rep["missing"]), file=sys.stderr)
    elif a.cmd == "info":
        print(info(a.file))


if __name__ == "__main__":
    main()
