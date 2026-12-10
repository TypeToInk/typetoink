"""Smallest example: one page with a hand-drawn wave and a dot."""
import math

from typetoink import Note, Pen

note = Note(paper="dots", unit="mm")                     # A4 page, coordinates in millimetres
page = note.add_page()
page.add_stroke([(20 + t, 40 + 8 * math.sin(t / 6)) for t in range(0, 120)], Pen.mm("#1f3a93", 0.5))
page.add_stroke([(20, 60)])                              # a single point becomes a dot
note.save("hello.sdocx")
print("wrote hello.sdocx")
