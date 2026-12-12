// Cross-check the JavaScript port against the Python library and an independent .sdocx checker.
// Needs `python` with the repo's src/ (skipped otherwise) and, for the checker part, the sdocx-cli
// binary (set SDOCX_CLI, skipped when missing). Generated files go to a temp directory.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { Note, Pen, PAPER, verify, readStrokes, SdocxFile } from "../web/js/sdocx.js";
import { layoutText } from "../web/js/layout.js";
import { toNote, paperMarks } from "../web/js/render.js";
import { makeSheet, fontFromSheet } from "../web/js/sheet.js";
import { svgStrokes, pdfStrokes, fitToPage } from "../web/js/vector.js";
import { Random } from "../web/js/random.js";
import { loadFont, loadLayout, png, tempDir, python, hasPython, hasChecker, CHECKER, MTIME } from "./helpers.mjs";

const TEXT = "# Shopping list\nMilk, eggs, bread\n  Caf\u00e9 cr\u00e8me: 2 \u00d7 3 \u2013 done\u2026\n" + "word ".repeat(80);
const LONG = Array.from({ length: 70 }, (_, i) => `Line ${i}: meeting notes about the spring fair budget`).join("\n");

let dir;
// a Python string literal in plain ASCII (non-ASCII command-line arguments are not safe on every system)
const asciiJson = (s) => JSON.stringify(s).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const files = {};   // name -> path

async function save(name, bytes) {
  const p = join(dir, name);
  writeFileSync(p, bytes);
  files[name] = p;
  return p;
}

before(async () => {
  dir = tempDir();
  // 1. text page
  const one = layoutText(TEXT, loadFont("script"), { size: 5, slant: 8, jitter: 0.7 }, 42).pages;
  await save("text.sdocx", await toNote(one, { paper: "grid", seed: 3, mtime: MTIME }).toBytes());
  // 2. multi-page text
  const many = layoutText(LONG, loadFont("cursive"), { size: 6 }, 7).pages;
  assert.ok(many.length >= 2);
  await save("multipage.sdocx", await toNote(many, { paper: "lines", seed: 4, mtime: MTIME }).toBytes());
  // 3. image (PNG) plus strokes
  const img = new Note({ unit: "mm", seed: 1, mtime: MTIME });
  const p = img.addPage();
  const pts = [];
  for (let t = 0; t <= 40; t++) pts.push([20 + t, 30 + 10 * Math.sin(t / 5)]);
  p.addStroke(pts);
  p.addStroke([[30, 60]]);
  p.addImage(await png(40, 20), 20, 80, 80);
  img.addPage("lines").addStroke([[10, 10], [200, 287]], Pen.mm("#c02020", 0.8));
  await save("image.sdocx", await img.toBytes());
  // 4. every paper kind, one page each
  const papers = new Note({ unit: "mm", seed: 5, mtime: MTIME });
  for (const kind of Object.keys(PAPER)) papers.addPage(kind).addStroke([[20, 20], [120, 60], [60, 200]]);
  await save("papers.sdocx", await papers.toBytes());
  // 5. filled handwriting sheet
  const layout = loadLayout();
  const sheet = makeSheet(layout, loadFont("sans"), { seed: 1, mtime: MTIME });
  const src = loadFont("roman"), k = 6.0 / src.cap, rng = new Random(2);
  for (const c of layout.cells) {
    const g = src.glyph(c.char, rng);
    if (!g) continue;
    for (const s of g[1]) sheet.pages[c.page].addStroke(s.map(([x, y]) => [c.x + 3 + x * k, c.baseline + y * k]), Pen.mm("#203060", 0.4));
  }
  await save("sheet-filled.sdocx", await sheet.toBytes());
  // 6. blank sheet, same seed and time as the Python reference below
  await save("sheet-blank.sdocx", await makeSheet(layout, loadFont("sans"), { seed: 7, mtime: MTIME }).toBytes());
  // 7. vector conversion
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/>' +
    '<path d="M10 90 Q50 10 90 90"/><rect x="20" y="20" width="60" height="60" transform="rotate(15 50 50)"/></svg>';
  const vec = fitToPage(svgStrokes(svg)).map((pts2) => ({ points: pts2, color: "#1a1a1a", width: 0.35 }));
  await save("vector.sdocx", await toNote([vec], { paper: "plain", seed: 6, mtime: MTIME, smooth: false }).toBytes());
});

after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

describe("JS-written files", () => {
  test("pass the JS verifier", async () => {
    for (const [name, p] of Object.entries(files)) assert.deepEqual(await verify(new Uint8Array(readFileSync(p))), [], name);
  });

  test("pass the Python verifier", { skip: !hasPython() && "python with typetoink not available" }, () => {
    const code = "import sys\nfrom typetoink import verify\nfor f in sys.argv[1:]:\n    print(f, verify(f))";
    const r = python(["-c", code, ...Object.values(files)]);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, Object.keys(files).length);
    for (const ln of lines) assert.ok(ln.endsWith(" []"), ln);
  });

  test("pass the independent sdocx-cli integrity check", { skip: !hasChecker() && "sdocx-cli not found (set SDOCX_CLI)" }, () => {
    for (const [name, p] of Object.entries(files)) {
      const r = spawnSync(CHECKER, ["--verify-integrity", "-o", join(dir, `${name}.png`), p], { encoding: "utf8" });
      const log = `${r.stdout}\n${r.stderr}`;
      assert.equal(r.status, 0, `${name}: ${log}`);
      assert.match(log, /Integrity objects: \d+ matched, 0 mismatched/, name);
      assert.doesNotMatch(log, /[1-9]\d* mismatched/, name);
    }
  });

  test("the filled sheet becomes a font", async () => {
    const { report } = await fontFromSheet(new Uint8Array(readFileSync(files["sheet-filled.sdocx"])), loadLayout(), "Roman test");
    assert.equal(report.unassignedStrokes, 0);
    assert.ok(report.characters > 80);
  });
});

describe("parity with the Python library", { skip: !hasPython() && "python with typetoink not available" }, () => {
  async function members(path) {
    const f = await SdocxFile.open(new Uint8Array(readFileSync(path)));
    const out = {};
    for (const n of f.names()) out[n] = await f.read(n);
    return { out, tail: f.tail, names: f.names() };
  }

  async function assertSameMembers(jsPath, pyPath) {
    const a = await members(jsPath), b = await members(pyPath);
    assert.deepEqual(a.names, b.names);
    for (const n of a.names) assert.deepEqual(a.out[n], b.out[n], n);
    assert.deepEqual(a.tail, b.tail);
  }

  test("same layout; text note, blank sheet and image note members are byte-identical", async () => {
    const py = join(dir, "py");
    const code = `
import math, sys, struct, zlib, os
from typetoink import Font, Style, layout_text, to_note, Note, Pen
from typetoink.sheet import make_sheet
out = sys.argv[1]
os.makedirs(out, exist_ok=True)
T = 1_800_000_000_000_000
text = ${asciiJson(TEXT)}
pages, _ = layout_text(text, Font.load("script"), Style(size=5, slant=8, jitter=0.7), seed=42)
n = to_note(pages, paper="grid", seed=3); n.mtime = T; n.save(os.path.join(out, "text.sdocx"))
import json
json.dump([[{"points": s.points, "color": s.color, "width": s.width} for s in pg] for pg in pages],
          open(os.path.join(out, "text-layout.json"), "w"))
def png(w, h, rgb=(200, 60, 60)):
    raw = b"".join(b"\\0" + bytes(rgb) * w for _ in range(h))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return (b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) +
            chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
n = Note(unit="mm", seed=1, mtime=T)
p = n.add_page()
p.add_stroke([(20 + t, 30 + 10 * math.sin(t / 5)) for t in range(41)])
p.add_stroke([(30, 60)])
p.add_image(png(40, 20), 20, 80, 80)
n.add_page("lines").add_stroke([(10, 10), (200, 287)], Pen.mm("#c02020", 0.8))
n.save(os.path.join(out, "image.sdocx"))
s = make_sheet(seed=7); s.mtime = T; s.save(os.path.join(out, "sheet-blank.sdocx"))
`;
    const r = python(["-c", code, py]);
    assert.equal(r.status, 0, r.stderr);
    // the layout agrees to rounding noise (sin/cos may differ in the last bit between maths libraries)
    const pyPages = JSON.parse(readFileSync(join(py, "text-layout.json"), "utf8"));
    const jsPages = layoutText(TEXT, loadFont("script"), { size: 5, slant: 8, jitter: 0.7 }, 42).pages;
    assert.equal(jsPages.length, pyPages.length);
    let maxDiff = 0;
    jsPages.forEach((pg, i) => {
      assert.equal(pg.length, pyPages[i].length);
      pg.forEach((s, j) => {
        assert.equal(s.points.length, pyPages[i][j].points.length);
        s.points.forEach(([x, y], k) => {
          maxDiff = Math.max(maxDiff, Math.abs(x - pyPages[i][j].points[k][0]), Math.abs(y - pyPages[i][j].points[k][1]));
        });
      });
    });
    assert.ok(maxDiff < 1e-9, `layout differs by ${maxDiff} mm`);
    // the writer is byte-identical for the same input points
    const fromPy = join(dir, "text-from-py-layout.sdocx");
    writeFileSync(fromPy, await toNote(pyPages, { paper: "grid", seed: 3, mtime: MTIME }).toBytes());
    await assertSameMembers(fromPy, join(py, "text.sdocx"));
    await assertSameMembers(files["sheet-blank.sdocx"], join(py, "sheet-blank.sdocx"));
    // the PNG bytes (and so the media manifest hash) differ: different deflate encoders made the test PNG
    const a = await members(files["image.sdocx"]), b = await members(join(py, "image.sdocx"));
    assert.deepEqual(a.names, b.names);
    for (const n of a.names) if (!n.startsWith("media/")) assert.deepEqual(a.out[n], b.out[n], n);
  });

  test("the JS reader decodes a Python-written note", async () => {
    const out = join(dir, "py-hello.sdocx");
    const r = python(["-m", "typetoink", "write", "Hello", "-o", out, "--seed", "1"]);
    assert.equal(r.status, 0, r.stderr);
    const data = new Uint8Array(readFileSync(out));
    assert.deepEqual(await verify(data), []);
    const pages = await readStrokes(data);
    assert.equal(pages.length, 1);
    const js = layoutText("Hello", loadFont("script"), {}, 1).pages[0];
    assert.equal(pages[0].strokes.length, js.length);
    assert.equal(pages[0].strokes[0].color, "#1a1a1a");
  });

  test("the JS PDF reader reads a Python-written PDF", async () => {
    const out = join(dir, "py-plotter.pdf");
    const r = python(["-m", "typetoink", "write", "Plotter", "-o", out, "--seed", "1", "--font", "sans", "--paper", "plain"]);
    assert.equal(r.status, 0, r.stderr);
    const back = await pdfStrokes(new Uint8Array(readFileSync(out)));
    const js = layoutText("Plotter", loadFont("sans"), {}, 1).pages[0];
    assert.equal(back[0].lines.length, js.length);
    assert.ok(Math.abs(back[0].lines[0][0][0] - js[0].points[0][0]) < 0.01);
  });

  test("composed letters and paper patterns are the same in Python", () => {
    const CH = "\u00ef\u00ed\u0129\u0135\u010f\u013e\u0165\u013d\u0141\u0142\u0110\u0111\u00d8\u00f8\u010d\u017e\u00e9\u0105";
    const code = "import sys, json, random\nfrom typetoink.fonts import Font\nfrom typetoink.render import paper_marks\n" +
      `CH = ${asciiJson(CH)}\nout = {}\n` +
      "for n in ['sans', 'script', 'cursive', 'roman']:\n    f = Font.load(n); rng = random.Random(3)\n" +
      "    out[n] = [[g[0], [[list(p) for p in s] for s in g[1]]] if g else None for g in (f.glyph(c, rng) for c in CH)]\n" +
      "out['paper'] = {k: paper_marks(k) for k in ['plain', 'lines', 'lines-wide', 'grid-narrow', 'grid', 'dots', 'dots-wide']}\n" +
      "print(json.dumps(out))";
    const r = python(["-c", code]);
    assert.equal(r.status, 0, r.stderr);
    const py = JSON.parse(r.stdout);
    for (const n of ["sans", "script", "cursive", "roman"]) {
      const f = loadFont(n), rng = new Random(3);
      assert.deepEqual([...CH].map((c) => f.glyph(c, rng)), py[n], n);
    }
    for (const [k, v] of Object.entries(py.paper)) {
      const js = paperMarks(k);
      assert.equal(js.color, v.color, k);
      assert.equal(js.width, v.width, k);
      assert.deepEqual(js.marks.map((m) => (m.dot ? ["dot", ...m.dot] : ["line", ...m.line])), v.marks, k);
    }
  });

  test("Python's font_from_sheet agrees with the JS port", async () => {
    const code = "import sys, json\nfrom typetoink.sheet import font_from_sheet\nf, r = font_from_sheet(sys.argv[1], 'X')\nprint(json.dumps({'font': f, 'report': r}))";
    const r = python(["-c", code, files["sheet-filled.sdocx"]]);
    assert.equal(r.status, 0, r.stderr);
    const py = JSON.parse(r.stdout);
    const js = await fontFromSheet(new Uint8Array(readFileSync(files["sheet-filled.sdocx"])), loadLayout(), "X");
    assert.equal(js.report.characters, py.report.characters);
    assert.deepEqual(js.report.missing, py.report.missing);
    assert.equal(js.report.capHeightMm, py.report.cap_height_mm);
    assert.deepEqual(js.font, py.font);
  });
});
