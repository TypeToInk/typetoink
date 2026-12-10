"""A page with an image object and a caption written with a stroke font."""
import sys

from typetoink import Font, Note, Pen, Style, layout_text

note = Note(paper="grid", unit="mm")
page = note.add_page()
if len(sys.argv) > 1:
    page.add_image(sys.argv[1], x=20, y=30, w=120)          # PNG or JPEG; height keeps the aspect ratio
lines, _ = layout_text("Figure 1: the sketch above.", Font.load("sans"), Style(size=4, margin=20), seed=1)
for s in lines[0]:
    page.add_stroke([(x, y + 150) for x, y in s.points], Pen.mm(s.color, s.width))
note.save("figure.sdocx")
print("wrote figure.sdocx")
