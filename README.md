# TypeToInk

**Write editable Samsung Notes files with real pen strokes.** TypeToInk is a small, dependency-free
Python library and command line tool that creates `.sdocx` notes: typed text in single-line stroke
fonts or in your own handwriting, images, vector drawings and paper templates. Everything it writes
opens in Samsung Notes as ordinary handwriting that you can lasso, move, recolour and erase.

Prefer a website? The free browser app at **https://typetoink.github.io/typetoink/** does the same
without installing anything, and your files never leave your device.

![A note written with the built-in script font on ruled paper](https://raw.githubusercontent.com/TypeToInk/typetoink/main/docs/img/example-note.png)

## Install

```sh
pip install typetoink
```

Python 3.10 or newer, no other dependencies. For the latest code from GitHub:
`pip install git+https://github.com/TypeToInk/typetoink`.

## Command line

```sh
typetoink write "# Weekend plan\nBuy coffee, oats and lemons." -o plan.sdocx --font script --paper lines
typetoink write -f notes.txt -o notes.pdf              # also .svg and .pdf
typetoink svg drawing.svg -o drawing.sdocx             # pen-plotter SVG to editable strokes
typetoink pdf plot.pdf -o plot.sdocx                   # simple vector PDF to strokes
typetoink sheet sheet.sdocx                            # handwriting sample sheet
typetoink font filled-sheet.sdocx my-hand.json         # your handwriting as a stroke font
typetoink write "Hello" --font my-hand.json -o hello.sdocx
typetoink info plan.sdocx                              # pages, objects, integrity check
```

Copy the `.sdocx` file to your tablet and open it with Samsung Notes (for example from My Files).

## Python

```python
from typetoink import Note, Pen

note = Note(paper="dots", unit="mm")          # A4 pages, coordinates in millimetres, y down
page = note.add_page()
page.add_stroke([(20, 20), (60, 28), (100, 20)], Pen.mm("#1f3a93", 0.5))
page.add_image("sketch.png", x=20, y=40, w=120)
note.save("hello.sdocx")
```

Text with a stroke font:

```python
from typetoink import Font, Style, layout_text, paper_ruling, to_note, to_pdf

style = Style(size=5, color="#1a1a1a", jitter=0.5, ruling=paper_ruling("lines"))
pages, missing = layout_text("# Title\nSome text that wraps and paginates.", Font.load("script"), style, seed=1)
to_note(pages, paper="lines").save("text.sdocx")
open("text.pdf", "wb").write(to_pdf(pages))
```

More in [`examples/`](https://github.com/TypeToInk/typetoink/tree/main/examples).

### What you get

| Feature | Notes |
| --- | --- |
| Pen strokes | Ink pen with colour, width, pressure ramp; strokes are densified and smoothed like pen input (`smooth=False` keeps straight lines and corners sharp) |
| Pages | Any number of A4 portrait pages, each with its own paper |
| Paper | `plain`, `lines`, `grid`, `dots` (each also `-narrow` and `-wide`); `paper_ruling()` puts text on the lines of ruled and grid paper |
| Images | PNG and JPEG as movable image objects |
| Fonts | Built-in Hershey single-line fonts: `sans`, `script`, `cursive` (a bolder script) and `roman` (a serif) |
| Handwriting | Sample sheet as a Samsung Notes note; write in it, export, build a font with 2 variants per character |
| Accents | Composed automatically (for example `é č ü ô å ï ď ľ ť ł đ ø`), using your own marks when the sheet has them |
| Vector input | SVG paths and shapes (curves, arcs, rounded rectangles, transforms) and simple vector PDFs |
| Reading | `read_strokes()` decodes strokes from any `.sdocx`; `verify()` checks the full integrity chain |

## Your own handwriting

1. `typetoink sheet sheet.sdocx` and open the sheet in Samsung Notes.
2. Write every character twice, once in each box, sitting on the blue line.
3. Export the note as a Samsung Notes file (`.sdocx`) and copy it back.
4. `typetoink font filled.sdocx my-hand.json`, then use `--font my-hand.json`.

The sheet's boxes and labels are strokes in reserved colours, so any other pen colour counts as
your writing. Use the font only for your own handwriting.

## How the file is built

A `.sdocx` file is a ZIP archive with `note.note`, one `<uuid>.page` per page, `pageIdInfo.dat`,
a media manifest and an end tag, followed by a second copy of the end tag. Every object, layer and
page carries a SHA-256 identity hash, and the note and page manifests are chained together. See
[`docs/FORMAT.md`](https://github.com/TypeToInk/typetoink/blob/main/docs/FORMAT.md) for the parts this library writes.

TypeToInk builds every structure from scratch; it does not copy bytes from any existing note. All
ids are random, so files carry no device, account or hardware information.

## Testing

```sh
pip install -e .
python -m unittest discover -s tests -v
```

The tests cover the stroke encoding, the integrity chain, round trips, every paper kind, images,
layout, the sample sheet to font pipeline and SVG/PDF import. CI also builds the independent
[twangodev/sdocx](https://github.com/twangodev/sdocx) parser and checks that every generated file
passes its `--verify-integrity` check (set `SDOCX_CLI` to run that test locally).

## Credits and licence

MIT licence. The format knowledge comes from the public reverse-engineering notes of
[twangodev/sdocx](https://github.com/twangodev/sdocx) (GPL-3.0); no code from that project is
included. The built-in fonts are converted from the Hershey fonts; see [`NOTICE.md`](https://github.com/TypeToInk/typetoink/blob/main/NOTICE.md) for
the required acknowledgements.

TypeToInk is not affiliated with, endorsed by or sponsored by Samsung. Samsung and Samsung Notes are
trademarks of Samsung Electronics Co., Ltd., named here only to describe file compatibility.
