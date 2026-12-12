import contextlib
import io
import math
import os
import random
import shutil
import struct
import subprocess
import tempfile
import unittest
import uuid
import zipfile
import zlib

from typetoink import (MM, Font, Note, Paper, Pen, Style, SdocxFile, fit_to_page, layout_text, pdf_strokes,
                       read_strokes, roundtrip, svg_strokes, to_note, to_pdf, to_svg, verify)
from typetoink import sdocx as S
from typetoink.sheet import CHARS, GUIDE, font_from_sheet, layout, make_sheet


def png(w, h, rgb=(200, 60, 60)):
    raw = b"".join(b"\0" + bytes(rgb) * w for _ in range(h))

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) +
            chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def sample_note(seed=1):
    n = Note(unit="mm", seed=seed, mtime=1_800_000_000_000_000)
    p = n.add_page()
    p.add_stroke([(20 + t, 30 + 10 * math.sin(t / 5)) for t in range(41)])
    p.add_stroke([(30, 60)])
    p.add_image(png(40, 20), 20, 80, 80)
    q = n.add_page("lines")
    q.add_stroke([(10, 10), (200, 287)], Pen.mm("#c02020", 0.8))
    return n


class Codec(unittest.TestCase):
    def test_coords_inverse(self):
        rng = random.Random(3)
        for _ in range(50):
            pts = [(rng.uniform(0, 1440), rng.uniform(0, 2036))]
            for _ in range(rng.randint(1, 60)):
                pts.append((pts[-1][0] + rng.uniform(-900, 900), pts[-1][1] + rng.uniform(-900, 900)))
            back, used = S.decode_coords(S.encode_coords(pts), len(pts))
            self.assertEqual(used, 16 + 4 * (len(pts) - 1))
            for a, b in zip(pts, back):
                self.assertLessEqual(abs(a[0] - b[0]), 1 / 64 + 1e-9)
                self.assertLessEqual(abs(a[1] - b[1]), 1 / 64 + 1e-9)

    def test_sign_magnitude(self):
        for v in (0, 1, -1, 0x7FFF, -0x7FFF, 1234, -1234):
            self.assertEqual(S._from_sm16(S._sm16(v)), v)
        with self.assertRaises(ValueError):
            S._sm16(0x8000)

    def test_long_jumps_are_split(self):
        pts = S._split_long([(0, 0), (1440, 2036)])
        self.assertGreater(len(pts), 2)
        S.encode_coords(pts)          # does not raise

    def test_identity_hash(self):
        self.assertEqual(S._identity("abc", 12), __import__("hashlib").sha256(b"abc12").digest())


class Writer(unittest.TestCase):
    def test_integrity(self):
        data = sample_note().to_bytes()
        self.assertEqual(verify(data), [])

    def test_strokes_read_back(self):
        pages = read_strokes(sample_note().to_bytes())
        self.assertEqual([len(s) for _, _, s in pages], [2, 1])
        s = pages[1][2][0]
        self.assertEqual(s["color"], "#c02020")
        self.assertAlmostEqual(s["width"], 0.8 * MM, places=4)
        self.assertAlmostEqual(s["points"][0][0], 10 * MM, delta=0.05)
        self.assertAlmostEqual(s["points"][-1][1], 287 * MM, delta=0.05)

    def test_spare_page_at_end(self):
        # Samsung Notes hides the last page of a note; the writer adds an empty one so every real page shows
        data = sample_note().to_bytes()
        pages = SdocxFile(data).pages()
        self.assertEqual(len(pages), 3)
        self.assertEqual(sum(len(L.objects) for L in pages[-1][1].layers), 0)
        self.assertEqual(len(read_strokes(data)), 2)

    def test_unsmoothed_strokes_keep_straight_edges(self):
        n = Note(seed=1)
        n.add_page().add_stroke([(100, 100), (1100, 100), (1100, 300)], smooth=False)
        pts = read_strokes(n.to_bytes())[0][2][0]["points"]
        gaps = [math.dist(a, b) for a, b in zip(pts, pts[1:])]
        self.assertLessEqual(max(gaps), 2.1)
        self.assertTrue(all(abs(y - 100) < 0.05 for x, y in pts if x < 1099))   # no arc at the corner

    def test_members_and_tail(self):
        data = sample_note().to_bytes()
        z = zipfile.ZipFile(io.BytesIO(data))
        names = z.namelist()
        self.assertEqual(names[0], "pageIdInfo.dat")
        self.assertEqual(names[-2:], ["note.note", "end_tag.bin"])
        self.assertIn("media/mediaInfo.dat", names)
        self.assertTrue(data.endswith(z.read("end_tag.bin")))
        self.assertTrue(z.read("end_tag.bin").endswith(b"Document for S-Pen SDK"))
        for n in names:
            if n.endswith(".page"):
                self.assertTrue(z.read(n).endswith(b"Page for SAMSUNG S-Pen SDK"))

    def test_tampering_is_detected(self):
        data = sample_note().to_bytes()
        f = SdocxFile(data)
        pid = f.page_ids()[1][0][0]
        page = bytearray(f.read(pid + ".page"))
        page[200] ^= 0xFF                         # inside the first object's uuid
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            for n in f.zip.namelist():
                z.writestr(n, bytes(page) if n == pid + ".page" else f.read(n))
        self.assertNotEqual(verify(buf.getvalue() + f.tail), [])

    def test_roundtrip_identical(self):
        d = tempfile.mkdtemp()
        try:
            a, b = os.path.join(d, "a.sdocx"), os.path.join(d, "b.sdocx")
            sample_note().save(a)
            roundtrip(a, b)
            fa, fb = SdocxFile.open(a), SdocxFile.open(b)
            self.assertEqual(fa.zip.namelist(), fb.zip.namelist())
            for n in fa.zip.namelist():
                self.assertEqual(fa.read(n), fb.read(n))
            self.assertEqual(fa.tail, fb.tail)
        finally:
            shutil.rmtree(d)

    def test_deterministic_with_seed_and_time(self):
        self.assertEqual(sample_note(5).to_bytes(), sample_note(5).to_bytes())

    def test_uuids_have_no_hardware_address(self):
        f = SdocxFile(sample_note().to_bytes())
        for pid, _ in f.page_ids()[1]:
            self.assertTrue(uuid.UUID(pid).node & (1 << 40))     # multicast bit: random node

    def test_media_manifest(self):
        f = SdocxFile(sample_note().to_bytes())
        mi = f.read("media/mediaInfo.dat")
        self.assertTrue(mi.endswith(b"EOFX"))
        self.assertEqual(struct.unpack_from("<IH", mi, 0), (5500, 1))
        self.assertIsNotNone(f.read("media/0@image.png"))
        # record: size, id, name, 64-byte hash, ref count, time, attached flag (must be 1)
        size = struct.unpack_from("<I", mi, 6)[0]
        rec = mi[10:10 + size]
        self.assertEqual(rec[-11:-9], b"\x01\x00")
        self.assertEqual(rec[-1], 1)
        self.assertEqual(mi[10 + size:], b"EOFX")

    def test_paper_kinds(self):
        for kind in S.PAPER:
            n = Note(paper=kind)
            n.add_page().add_stroke([(1, 1), (100, 100)])
            self.assertEqual(verify(n.to_bytes()), [])
        with self.assertRaises(ValueError):
            Paper("checkered")

    def test_empty_note_gets_a_page(self):
        self.assertEqual(verify(Note().to_bytes()), [])

    def test_fill_effect_size_excludes_type_byte(self):
        eff = S._fill_image_effect(3)
        self.assertEqual(struct.unpack_from("<I", eff, 0)[0], len(eff) - 5)
        self.assertEqual(eff[4], 2)
        self.assertEqual(struct.unpack_from("<i", eff, 6)[0], 3)


@unittest.skipUnless(os.environ.get("SDOCX_CLI"), "set SDOCX_CLI to twangodev/sdocx's sdocx-cli to run")
class IndependentChecker(unittest.TestCase):
    def test_sdocx_cli_integrity(self):
        d = tempfile.mkdtemp()
        try:
            path = os.path.join(d, "n.sdocx")
            sample_note().save(path)
            out = subprocess.run([os.environ["SDOCX_CLI"], "--verify-integrity", "-o", os.path.join(d, "n.svg"), path],
                                 capture_output=True, text=True)
            self.assertEqual(out.returncode, 0, out.stderr)
            log = out.stdout + out.stderr
            self.assertIn("Integrity objects: 4 matched, 0 mismatched", log)
            self.assertNotRegex(log, r"[1-9]\d* mismatched")
        finally:
            shutil.rmtree(d)


class Text(unittest.TestCase):
    def test_builtin_fonts_load(self):
        for name in ("sans", "script", "cursive", "roman"):
            f = Font.load(name)
            self.assertIsNotNone(f.glyph("a"))
            self.assertIsNotNone(f.glyph("Z"))

    def test_accents_are_composed(self):
        f = Font.load("sans")
        plain = f.glyph("e")[1]
        acc = f.glyph("é")[1]
        self.assertEqual(len(acc), len(plain) + 1)

    def test_builtin_fonts_differ(self):
        shapes = {repr([Font.load(n).glyph(c, random.Random(1)) for c in "agR"]) for n in ("sans", "script", "cursive", "roman")}
        self.assertEqual(len(shapes), 4)

    def test_i_loses_its_dot_under_an_accent(self):
        for name in ("sans", "script", "cursive", "roman"):
            f = Font.load(name)
            i = f.glyph("i", random.Random(1))[1]
            dots = [s for s in i if max(p[1] for p in s) < -0.75 * f.xheight]
            self.assertTrue(dots, name)
            self.assertEqual(len(f.glyph("\u00ef", random.Random(1))[1]), len(i) - len(dots) + 2, name)

    def test_caron_becomes_apostrophe_on_d_l_t(self):
        for name in ("sans", "script", "cursive", "roman"):
            f = Font.load(name)
            apo = len(f.glyph("'", random.Random(1))[1])
            for ch, base in (("\u010f", "d"), ("\u013e", "l"), ("\u0165", "t"), ("\u013d", "L")):
                self.assertEqual(len(f.glyph(ch, random.Random(1))[1]), len(f.glyph(base, random.Random(1))[1]) + apo)

    def test_barred_letters(self):
        f = Font.load("sans")
        for ch, base in (("\u0141", "L"), ("\u0142", "l"), ("\u0110", "D"), ("\u0111", "d"), ("\u00d8", "O"), ("\u00f8", "o")):
            self.assertEqual(len(f.glyph(ch, random.Random(1))[1]), len(f.glyph(base, random.Random(1))[1]) + 1)

    def test_grid_paper_follows_samsung_spacing(self):
        from typetoink import paper_ruling
        from typetoink.render import paper_marks
        g = paper_marks("grid")["marks"]
        rows = [m for m in g if m[2] == m[4]]
        cols = [m for m in g if m[1] == m[3]]
        self.assertEqual(rows, paper_marks("lines")["marks"])
        self.assertAlmostEqual(cols[0][1], 92 * 210 / 1440)
        self.assertEqual(paper_ruling("grid"), paper_ruling("lines"))
        self.assertIn('stroke="#d5dbe6"', to_svg([], paper="grid"))
        self.assertGreater(len(to_pdf([[]], paper="dots")), len(to_pdf([[]])))

    def test_layout_wraps_and_paginates(self):
        text = "\n".join("Line %d with a few words to wrap around the page edge nicely" % i for i in range(60))
        pages, missing = layout_text(text, Font.load("sans"), Style(size=5), seed=1)
        self.assertGreater(len(pages), 1)
        self.assertEqual(missing, set())
        for page in pages:
            for s in page:
                for x, y in s.points:
                    self.assertTrue(-1 < x < 211 and -1 < y < 298)

    def test_layout_reports_missing(self):
        _, missing = layout_text("abc 中", Font.load("sans"), seed=1)
        self.assertEqual(missing, {"中"})

    def test_layout_is_seeded(self):
        a, _ = layout_text("Hello there", Font.load("script"), seed=4)
        b, _ = layout_text("Hello there", Font.load("script"), seed=4)
        self.assertEqual([s.points for s in a[0]], [s.points for s in b[0]])

    def test_outputs(self):
        pages, _ = layout_text("# Title\nbody text", Font.load("cursive"), seed=2)
        self.assertEqual(verify(to_note(pages, seed=2).to_bytes()), [])
        self.assertIn("<path", to_svg(pages[0]))
        pdf = to_pdf(pages)
        self.assertTrue(pdf.startswith(b"%PDF-1.4") and pdf.rstrip().endswith(b"%%EOF"))


class Vector(unittest.TestCase):
    def test_svg_shapes_and_transforms(self):
        svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="50mm" viewBox="0 0 200 100">'
               '<g transform="translate(10,10)"><rect x="0" y="0" width="20" height="10"/>'
               '<circle cx="50" cy="50" r="10"/><path d="M0 0 C10 0 20 10 20 20 S30 40 40 40 Q50 50 60 40 T80 40'
               ' A10 10 0 0 1 100 40 Z"/></g><line x1="0" y1="0" x2="200" y2="100"/>'
               '<text x="1" y="1">ignored</text></svg>')
        lines = svg_strokes(svg)
        self.assertEqual(len(lines), 4)
        rect = lines[0]
        self.assertAlmostEqual(rect[0][0], 5.0)          # (0 + 10) * 0.5 mm per unit
        self.assertAlmostEqual(rect[2][0], 15.0)
        self.assertAlmostEqual(lines[3][-1][0], 100.0)
        self.assertAlmostEqual(lines[3][-1][1], 50.0)
        path = lines[2]
        self.assertAlmostEqual(path[-1][0], path[0][0])  # closed with Z

    def test_svg_rounded_rect(self):
        svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="100mm" viewBox="0 0 100 100">'
               '<rect x="10" y="10" width="40" height="20" rx="5"/><rect x="0" y="50" width="10" height="10" ry="50"/></svg>')
        a, b = svg_strokes(svg)
        self.assertGreater(len(a), 20)
        self.assertEqual(a[0], (15.0, 10.0))
        self.assertFalse(any(math.hypot(x - 10, y - 10) < 1 for x, y in a))
        for x, y in b:
            self.assertAlmostEqual(math.hypot(x - 5, y - 55), 5, places=2)

    def test_rejects_entities(self):
        with self.assertRaises(ValueError):
            svg_strokes('<!DOCTYPE x [<!ENTITY a "b">]><svg/>')

    def test_pdf_roundtrip(self):
        pages, _ = layout_text("Plotter", Font.load("sans"), seed=1)
        back = pdf_strokes(to_pdf(pages))
        self.assertEqual(len(back), 1)
        w, h, lines = back[0]
        self.assertAlmostEqual(w, 210.0, places=1)
        self.assertEqual(len(lines), len(pages[0]))
        self.assertAlmostEqual(lines[0][0][0], pages[0][0].points[0][0], places=1)
        self.assertAlmostEqual(lines[0][0][1], pages[0][0].points[0][1], places=1)

    def test_fit_to_page(self):
        out = fit_to_page([[(0, 0), (1000, 500)]])
        xs = [p[0] for p in out[0]]
        self.assertAlmostEqual(min(xs), 15.0)
        self.assertAlmostEqual(max(xs), 195.0)


class Sheet(unittest.TestCase):
    def test_sheet_to_font(self):
        sheet = make_sheet(seed=1)
        self.assertEqual(verify(sheet.to_bytes()), [])
        # fill the sheet: write every character with a built-in font into its boxes
        src = Font.load("script")
        k = 6.0 / src.cap
        lay = layout()
        for c in lay["cells"]:
            g = src.glyph(c["char"])
            if not g:
                continue
            for s in g[1]:
                sheet.pages[c["page"]].add_stroke([(c["x"] + 3 + x * k, c["baseline"] + y * k) for x, y in s],
                                                  Pen.mm("#202020", 0.4))
        font, report = font_from_sheet(sheet.to_bytes(), "Test")
        self.assertEqual(report["unassigned_strokes"], 0)
        drawable = [c for c in CHARS if src.glyph(c)]
        self.assertEqual(report["characters"], len(drawable))
        self.assertAlmostEqual(report["cap_height_mm"], 6.0, delta=0.4)
        self.assertEqual(len(font["glyphs"]["a"]), 2)
        f = Font(font)
        pages, missing = layout_text("Handwriting test", f, seed=1)
        self.assertEqual(missing, set())
        self.assertEqual(verify(to_note(pages).to_bytes()), [])

    def test_rejects_other_notes(self):
        with self.assertRaises(ValueError):
            font_from_sheet(sample_note().to_bytes())

    def test_cli_refuses_a_blank_sheet(self):
        from typetoink.__main__ import main
        d = tempfile.mkdtemp()
        try:
            src, out = os.path.join(d, "blank.sdocx"), os.path.join(d, "font.json")
            make_sheet(src)
            with self.assertRaises(SystemExit) as cm, contextlib.redirect_stderr(io.StringIO()):
                main(["font", src, out])
            self.assertEqual(cm.exception.code, 1)
            self.assertFalse(os.path.exists(out))
        finally:
            shutil.rmtree(d)

    def test_guides_use_reserved_colour(self):
        pages = read_strokes(make_sheet().to_bytes())
        colours = {s["color"] for _, _, ss in pages for s in ss}
        self.assertIn(GUIDE, colours)
        self.assertTrue(colours <= set(layout()["reserved"]))


if __name__ == "__main__":
    unittest.main()
