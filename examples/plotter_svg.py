"""Convert a pen-plotter style SVG into editable strokes, scaled to fit an A4 page."""
import sys

from typetoink import Note, Pen, fit_to_page, svg_strokes

src = sys.argv[1] if len(sys.argv) > 1 else None
svg = open(src, encoding="utf-8").read() if src else (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">'
    '<circle cx="50" cy="50" r="40"/><path d="M20 50 Q50 0 80 50 T20 50"/></svg>')
lines = fit_to_page(svg_strokes(svg), margin=20)
note = Note(paper="plain", unit="mm", pen=Pen.mm("#222222", 0.35))
page = note.add_page()
for ln in lines:
    page.add_stroke(ln, smooth=False)
note.save("drawing.sdocx")
print("wrote drawing.sdocx with", len(lines), "strokes")
