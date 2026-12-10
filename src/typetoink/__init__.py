"""TypeToInk: write editable Samsung Notes (.sdocx) files with real pen strokes.

    from typetoink import Note, Pen
    note = Note(unit="mm")
    note.add_page().add_stroke([(20, 20), (80, 30)], Pen.mm("#1a1a1a", 0.5))
    note.save("hello.sdocx")

Not affiliated with or endorsed by Samsung. Samsung Notes is a trademark of Samsung Electronics.
"""
from .sdocx import MM, PAGE_H, PAGE_W, PAPER, Note, Page, Paper, Pen, SdocxFile, info, read_strokes, roundtrip, verify
from .fonts import Font
from .layout import Stroke, Style, layout_text, paper_ruling
from .render import to_note, to_pdf, to_svg
from .vector import fit_to_page, pdf_strokes, svg_strokes

__version__ = "0.1.0"

__all__ = ["Note", "Page", "Pen", "Paper", "PAPER", "PAGE_W", "PAGE_H", "MM", "SdocxFile", "info", "read_strokes",
           "roundtrip", "verify", "Font", "Style", "Stroke", "layout_text", "paper_ruling", "to_note", "to_svg", "to_pdf",
           "svg_strokes", "pdf_strokes", "fit_to_page", "__version__"]
