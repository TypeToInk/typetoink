"""Typed text written with a built-in stroke font, saved as an editable note, a PDF and an SVG."""
from typetoink import Font, Style, layout_text, paper_ruling, to_note, to_pdf, to_svg

text = """# Weekend plan
Saturday: farmers market at 9, then repair the bike light.
Sunday: long walk by the river, call the plumber about the kitchen tap.
Remember: buy coffee, oats, lemons and batteries (AA)."""

pages, missing = layout_text(text, Font.load("script"), Style(size=5.5, color="#1a1a1a", jitter=0.6,
                                                                ruling=paper_ruling("lines")), seed=42)
to_note(pages, paper="lines").save("weekend.sdocx")
open("weekend.pdf", "wb").write(to_pdf(pages))
open("weekend.svg", "w", encoding="utf-8").write(to_svg(pages[0], paper="lines"))
print("pages:", len(pages), "missing glyphs:", missing or "none")
