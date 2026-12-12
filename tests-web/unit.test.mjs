import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { ByteWriter, crc32, sha256, hex, utf8, roundHalfEven, concat } from "../web/js/bytes.js";
import { Random } from "../web/js/random.js";
import { writeZip, readZip } from "../web/js/zip.js";
import {
  Note, Pen, Paper, PAPER, MM, verify, readStrokes, SdocxFile, PageData, decodeStroke, identity,
  encodeCoords, decodeCoords, sm16, fromSm16, splitLong, fillImageEffect,
} from "../web/js/sdocx.js";
import { Font, validateFontData } from "../web/js/fonts.js";
import { layoutText, paperRuling } from "../web/js/layout.js";
import { toNote, toSvg, toPdf, paperMarks } from "../web/js/render.js";
import { svgStrokes, pdfStrokes, fitToPage, parseTransform, pathPolylines } from "../web/js/vector.js";
import { fontFromSheet, makeSheet, sheetChars, GUIDE } from "../web/js/sheet.js";
import { License, LicenseError, checkoutLink } from "../web/js/license.js";
import { loadFont, loadLayout, png, MTIME, WEB } from "./helpers.mjs";

async function sampleNote(seed = 1) {
  const n = new Note({ unit: "mm", seed, mtime: MTIME });
  const p = n.addPage();
  const pts = [];
  for (let t = 0; t <= 40; t++) pts.push([20 + t, 30 + 10 * Math.sin(t / 5)]);
  p.addStroke(pts);
  p.addStroke([[30, 60]]);
  p.addImage(await png(40, 20), 20, 80, 80);
  n.addPage("lines").addStroke([[10, 10], [200, 287]], Pen.mm("#c02020", 0.8));
  return n;
}

describe("primitives", () => {
  test("random matches Python's random.Random", () => {
    // values printed by CPython 3.10 for random.Random(seed)
    const want = {
      0: [0.8444218515250481, 250584532339884n, 6890, 3.013244857470398],
      1: [0.13436424411240122, 225820135221983n, 12513, 0.554490077652699],
      123456789: [0.6414006161858726, 199834272066175n, 16272, 2.194656877256107],
    };
    for (const [seed, [r, b48, b14, g]] of Object.entries(want)) {
      const rng = new Random(Number(seed));
      assert.equal(rng.random(), r);
      assert.equal(rng.getrandbitsBig(48), b48);
      assert.equal(rng.getrandbits(14), b14);
      assert.equal(rng.gauss(0, 1.2), g);
    }
  });

  test("round half to even like Python", () => {
    assert.deepEqual([0.5, 1.5, 2.5, -0.5, -1.5, -2.5, 2.4, -2.6].map(roundHalfEven).map((v) => v + 0), [0, 2, 2, 0, -2, -2, 2, -3]);
  });

  test("crc32 and sha256", async () => {
    assert.equal(crc32(utf8("123456789")), 0xcbf43926);
    assert.equal(hex(await sha256(utf8("abc12"))), hex(await identity("abc", 12)));
  });

  test("zip round trip keeps names, data and the tail", async () => {
    const a = utf8("hello ".repeat(100)), b = Uint8Array.of(1, 2, 3);
    const z = concat([await writeZip([["a.txt", a, true], ["dir/b.bin", b, false]]), utf8("TAIL")]);
    const r = await readZip(z);
    assert.deepEqual(r.names(), ["a.txt", "dir/b.bin"]);
    assert.deepEqual(await r.read("a.txt"), a);
    assert.deepEqual(await r.read("dir/b.bin"), b);
    assert.equal(await r.read("missing"), null);
    assert.equal(new TextDecoder().decode(r.tail), "TAIL");
  });
});

describe("codec", () => {
  test("coords encode/decode are inverse within 1/64 unit", () => {
    const rng = new Random(3);
    for (let k = 0; k < 50; k++) {
      const pts = [[rng.uniform(0, 1440), rng.uniform(0, 2036)]];
      const n = 1 + rng.randbelow(60);
      for (let i = 0; i < n; i++) {
        const [x, y] = pts[pts.length - 1];
        pts.push([x + rng.uniform(-900, 900), y + rng.uniform(-900, 900)]);
      }
      const [back, used] = decodeCoords(encodeCoords(pts), pts.length);
      assert.equal(used, 16 + 4 * (pts.length - 1));
      pts.forEach((p, i) => {
        assert.ok(Math.abs(p[0] - back[i][0]) <= 1 / 64 + 1e-9);
        assert.ok(Math.abs(p[1] - back[i][1]) <= 1 / 64 + 1e-9);
      });
    }
  });

  test("sign-magnitude", () => {
    for (const v of [0, 1, -1, 0x7fff, -0x7fff, 1234, -1234]) assert.equal(fromSm16(sm16(v)), v);
    assert.throws(() => sm16(0x8000));
  });

  test("long jumps are split", () => {
    const pts = splitLong([[0, 0], [1440, 2036]]);
    assert.ok(pts.length > 2);
    encodeCoords(pts);
  });

  test("fill effect size excludes the type byte", () => {
    const eff = fillImageEffect(3);
    const dv = new DataView(eff.buffer);
    assert.equal(dv.getUint32(0, true), eff.length - 5);
    assert.equal(eff[4], 2);
    assert.equal(dv.getInt32(6, true), 3);
  });
});

describe("writer and reader", () => {
  test("integrity", async () => {
    assert.deepEqual(await verify(await (await sampleNote()).toBytes()), []);
  });

  test("spare page at end", async () => {
    // Samsung Notes hides the last page of a note; the writer adds an empty one so every real page shows
    const bytes = await (await sampleNote()).toBytes();
    const pages = await (await SdocxFile.open(bytes)).pages();
    assert.equal(pages.length, 3);
    assert.equal(pages[2][1].layers.reduce((n, L) => n + L.objects.length, 0), 0);
    assert.equal((await readStrokes(bytes)).length, 2);
  });

  test("unsmoothed strokes keep straight edges", async () => {
    const n = new Note({ seed: 1 });
    n.addPage().addStroke([[100, 100], [1100, 100], [1100, 300]], null, false);
    const pts = (await readStrokes(await n.toBytes()))[0].strokes[0].points;
    for (let i = 1; i < pts.length; i++) assert.ok(Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) <= 2.1);
    for (const [x, y] of pts) if (x < 1099) assert.ok(Math.abs(y - 100) < 0.05);
  });

  test("strokes read back", async () => {
    const pages = await readStrokes(await (await sampleNote()).toBytes());
    assert.deepEqual(pages.map((p) => p.strokes.length), [2, 1]);
    const s = pages[1].strokes[0];
    assert.equal(s.color, "#c02020");
    assert.ok(Math.abs(s.width - 0.8 * MM) < 1e-4);
    assert.ok(Math.abs(s.points[0][0] - 10 * MM) < 0.05);
    assert.ok(Math.abs(s.points[s.points.length - 1][1] - 287 * MM) < 0.05);
    assert.equal(pages[0].width, 1440);
  });

  test("members, order and appended end tag", async () => {
    const data = await (await sampleNote()).toBytes();
    const f = await SdocxFile.open(data);
    const names = f.names();
    assert.equal(names[0], "pageIdInfo.dat");
    assert.deepEqual(names.slice(-2), ["note.note", "end_tag.bin"]);
    assert.ok(names.includes("media/mediaInfo.dat"));
    assert.ok(names.includes("media/0@image.png"));
    const et = await f.read("end_tag.bin");
    assert.deepEqual(data.subarray(data.length - et.length), et);
    assert.ok(new TextDecoder().decode(et).endsWith("Document for S-Pen SDK"));
    for (const n of names.filter((x) => x.endsWith(".page"))) {
      assert.ok(new TextDecoder().decode(await f.read(n)).endsWith("Page for SAMSUNG S-Pen SDK"));
    }
    const mi = await f.read("media/mediaInfo.dat");
    const dv = new DataView(mi.buffer, mi.byteOffset);
    assert.equal(dv.getUint32(0, true), 5500);
    assert.equal(dv.getUint16(4, true), 1);
    const size = dv.getUint32(6, true);
    assert.equal(mi[10 + size - 1], 1);           // attached flag: file present in the archive
    assert.equal(dv.getUint16(10 + size - 11, true), 1);   // reference count
  });

  test("tampering is detected", async () => {
    const data = await (await sampleNote()).toBytes();
    const f = await SdocxFile.open(data);
    const [, ids] = await f.pageIds();
    const pid = ids[0][0];
    const page = new Uint8Array(await f.read(pid + ".page"));
    page[200] ^= 0xff;
    const entries = [];
    for (const n of f.names()) entries.push([n, n === pid + ".page" ? page : await f.read(n), true]);
    const bad = await verify(concat([await writeZip(entries), f.tail]));
    assert.notDeepEqual(bad, []);
  });

  test("deterministic with seed and time", async () => {
    const a = await (await sampleNote(5)).toBytes(), b = await (await sampleNote(5)).toBytes();
    assert.deepEqual(a, b);
  });

  test("uuids carry a random node, not a hardware address", async () => {
    const f = await SdocxFile.open(await (await sampleNote()).toBytes());
    for (const [pid] of (await f.pageIds())[1]) {
      const node = BigInt("0x" + pid.split("-")[4]);
      assert.ok(node & (1n << 40n));
    }
  });

  test("every paper kind", async () => {
    for (const kind of Object.keys(PAPER)) {
      const n = new Note({ paper: kind, seed: 2, mtime: MTIME });
      n.addPage().addStroke([[1, 1], [100, 100]]);
      assert.deepEqual(await verify(await n.toBytes()), [], kind);
    }
    assert.throws(() => new Paper("checkered"));
  });

  test("an empty note gets a page", async () => {
    assert.deepEqual(await verify(await new Note().toBytes()), []);
  });

  test("decodes uncompressed strokes, nested objects and several layers", async () => {
    const note = new Note({ unit: "mm", seed: 9, mtime: MTIME });
    note.addPage().addStroke([[10, 10], [50, 40]], Pen.mm("#123456", 0.5));
    const f = await SdocxFile.open(await note.toBytes());
    const [, ids] = await f.pageIds();
    const name = ids[0][0] + ".page";
    const page = PageData.parse(await f.read(name));
    const layer = page.layers[0];
    const compressed = layer.objects[0];
    // an uncompressed stroke: base frame + stroke frame without the compressed-points property bit
    const uid = "00000000-0000-1000-8000-010000000000";
    const base = new ByteWriter();
    const fixed0 = new ByteWriter().u32(4000).u16(36).ascii(uid).i64(MTIME).f64(0).f64(0).f64(1).f64(1).i32(0).u8(0).result();
    base.u32(4 + 2 + 4 + 1 + 2 + 1 + 4 + fixed0.length).i16(0).u32(0).u8(2).u16(0x01bf).u8(4).u32(0).bytes(fixed0);
    const pts = [[100.5, 200.25], [110, 220], [130.75, 260]];
    const sfixed = new ByteWriter().u16(pts.length);
    for (const [x, y] of pts) sfixed.f64(x).f64(y);
    for (let i = 0; i < pts.length; i++) sfixed.f32(0.5);
    const sf = sfixed.result();
    const style = new ByteWriter().u32(0xff00aa11).f32(7.5).result();
    const head = 4 + 2 + 4 + 1 + 2 + 1 + 4;
    const stroke = new ByteWriter().u32(head + sf.length + style.length).i16(1).u32(head + sf.length)
      .u8(2).u16(0x0434).u8(4).u32(0x0c).bytes(sf).bytes(style).result();
    const Obj = compressed.constructor;
    const plain = new Obj(1, concat([base.result(), stroke]), new Uint8Array(32), []);
    const group = new Obj(4, base.result(), new Uint8Array(32), [compressed, plain]);
    const decoded = decodeStroke(plain);
    assert.deepEqual(decoded.points, pts);
    assert.equal(decoded.color, "#00aa11");
    assert.equal(decoded.width, 7.5);
    page.layers = [layer, new layer.constructor(layer.frame, [group], layer.hash)];
    layer.objects = [];
    const entries = [];
    for (const n of f.names()) entries.push([n, n === name ? page.serialize() : await f.read(n), true]);
    const back = await readStrokes(concat([await writeZip(entries), f.tail]));
    assert.equal(back[0].strokes.length, 2);
    assert.equal(back[0].strokes[0].color, "#123456");
    assert.deepEqual(back[0].strokes[1].points, pts);
  });
});

describe("fonts and layout", () => {
  test("built-in fonts load", () => {
    for (const name of ["sans", "script", "cursive", "roman"]) {
      const f = loadFont(name);
      assert.ok(f.glyph("a", new Random(1)));
      assert.ok(f.glyph("Z", new Random(1)));
    }
  });

  test("accents are composed", () => {
    const f = loadFont("sans");
    const plain = f.glyph("e", new Random(1))[1];
    const acc = f.glyph("\u00e9", new Random(1))[1];
    assert.equal(acc.length, plain.length + 1);
  });

  test("the four built-in fonts look different", () => {
    const names = ["sans", "script", "cursive", "roman"];
    const shapes = names.map((n) => JSON.stringify(["a", "g", "R"].map((c) => loadFont(n).glyph(c, new Random(1)))));
    assert.equal(new Set(shapes).size, names.length);
  });

  test("i and j lose their dot under an accent", () => {
    for (const name of ["sans", "script", "cursive", "roman"]) {
      const f = loadFont(name);
      const i = f.glyph("i", new Random(1))[1], uml = f.glyph("\u00ef", new Random(1))[1];
      const dots = i.filter((s) => Math.max(...s.map((p) => p[1])) < -0.75 * f.xheight);
      assert.ok(dots.length > 0, name);
      assert.equal(uml.length, i.length - dots.length + 2, name);
      for (const d of dots) assert.ok(!uml.some((s) => JSON.stringify(s) === JSON.stringify(d)), name);
      assert.equal(f.glyph("\u0129", new Random(1))[1].length, i.length - dots.length + 1, name);   // i tilde
      assert.equal(f.glyph("\u0123", new Random(1))[1].length, f.glyph("g", new Random(1))[1].length + 1, name);
    }
  });

  test("d, l, t and L take the caron as an apostrophe on the right", () => {
    for (const name of ["sans", "script", "cursive", "roman"]) {
      const f = loadFont(name);
      const apo = f.glyph("'", new Random(1))[1].length;
      for (const [ch, base] of [["\u010f", "d"], ["\u013e", "l"], ["\u0165", "t"], ["\u013d", "L"]]) {
        const [adv0, b] = f.glyph(base, new Random(1));
        const [adv, g] = f.glyph(ch, new Random(1));
        assert.equal(g.length, b.length + apo, `${name} ${ch}`);
        const top = Math.min(...b.flat().map((p) => p[1]));
        const added = g.slice(b.length).flat();
        assert.ok(Math.min(...added.map((p) => p[1])) === top, `${name} ${ch} top`);
        assert.ok(adv >= adv0, `${name} ${ch} advance`);
      }
      // other letters keep the caron above
      assert.equal(f.glyph("\u010d", new Random(1))[1].length, f.glyph("c", new Random(1))[1].length + 1);
    }
  });

  test("barred letters: \u0141 \u0142 \u0110 \u0111 \u00d8 \u00f8", () => {
    for (const name of ["sans", "script", "cursive", "roman"]) {
      const f = loadFont(name);
      for (const [ch, base] of [["\u0141", "L"], ["\u0142", "l"], ["\u0110", "D"], ["\u0111", "d"], ["\u00d8", "O"], ["\u00f8", "o"]]) {
        const [adv0, b] = f.glyph(base, new Random(1));
        const [adv, g] = f.glyph(ch, new Random(1));
        assert.equal(adv, adv0);
        assert.equal(g.length, b.length + 1, `${name} ${ch}`);
        assert.equal(g[g.length - 1].length, 2);
      }
    }
    assert.equal(layoutText("\u0141\u00f3d\u017a", loadFont("sans"), {}, 1).missing.size, 0);
  });

  test("aliases", () => {
    const f = loadFont("sans");
    assert.ok(f.glyph("\u2019", new Random(1)));
    assert.ok(f.glyph("\u2026", new Random(1))[1].length >= 3);
  });

  test("layout wraps and paginates", () => {
    const lines = [];
    for (let i = 0; i < 60; i++) lines.push(`Line ${i} with a few words to wrap around the page edge nicely`);
    const { pages, missing } = layoutText(lines.join("\n"), loadFont("sans"), { size: 5 }, 1);
    assert.ok(pages.length > 1);
    assert.equal(missing.size, 0);
    for (const page of pages) for (const s of page) for (const [x, y] of s.points) assert.ok(x > -1 && x < 211 && y > -1 && y < 298);
  });

  test("grid paper matches Samsung Notes: rows on the ruled-line positions, columns ceil(pitch) apart", () => {
    for (const [kind, size] of [["grid-narrow", 12], ["grid", 17], ["grid-wide", 28]]) {
      const lines = kind.replace("grid", "lines");
      const pitch = size * 1.35 * 4, unit = 1440 / 210;
      const g = paperMarks(kind).marks, l = paperMarks(lines).marks;
      const rows = g.filter((m) => m.line[1] === m.line[3]), cols = g.filter((m) => m.line[0] === m.line[2]);
      assert.deepEqual(rows, l, kind);
      assert.ok(Math.abs(cols[0].line[0] - Math.ceil(pitch) / unit) < 1e-9, kind);
      assert.ok(Math.abs(cols[1].line[0] - cols[0].line[0] - Math.ceil(pitch) / unit) < 1e-9, kind);
      assert.deepEqual(paperRuling(kind), paperRuling(lines));
    }
    // measured on a tablet: the normal grid is 92 canvas units (13.4 mm) wide per cell, not 5 mm
    assert.ok(Math.abs(paperMarks("grid").marks.find((m) => m.line[0] === m.line[2]).line[0] - 92 * 210 / 1440) < 1e-9);
    assert.equal(paperRuling("dots"), null);
  });

  test("layout reports missing characters", () => {
    const { missing } = layoutText("abc \u4e2d", loadFont("sans"), {}, 1);
    assert.deepEqual([...missing], ["\u4e2d"]);
  });

  test("layout is seeded", () => {
    const f = loadFont("script");
    const a = layoutText("Hello there", f, {}, 4).pages, b = layoutText("Hello there", f, {}, 4).pages;
    assert.deepEqual(a, b);
    const c = layoutText("Hello there", f, {}, 5).pages;
    assert.notDeepEqual(a, c);
  });

  test("headings are larger", () => {
    const f = loadFont("sans");
    const { pages } = layoutText("# A\nA", f, { jitter: 0 }, 1);
    const h = (s) => Math.max(...s.points.map((p) => p[1])) - Math.min(...s.points.map((p) => p[1]));
    assert.ok(h(pages[0][0]) > h(pages[0][pages[0].length - 1]) * 1.3);
  });

  test("outputs: note, svg, pdf", async () => {
    const { pages } = layoutText("# Title\nbody text", loadFont("cursive"), {}, 2);
    assert.deepEqual(await verify(await toNote(pages, { seed: 2 }).toBytes()), []);
    assert.match(toSvg(pages[0], { paper: "grid" }), /<path/);
    const pdf = new TextDecoder("latin1").decode(await toPdf(pages, { paper: "lines" }));
    assert.ok(pdf.startsWith("%PDF-1.4") && pdf.trimEnd().endsWith("%%EOF"));
  });

  test("font validation", () => {
    assert.throws(() => validateFontData({ format: "other" }));
    assert.throws(() => validateFontData({ format: "typetoink-font", glyphs: { a: [{ adv: 1, strokes: [[0, "x"]] }] } }));
    assert.ok(validateFontData({ format: "typetoink-font", glyphs: { a: [{ adv: 100, strokes: [[0, 0, 10, -10]] }] } }));
  });
});

describe("vector", () => {
  test("svg shapes and transforms", () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="50mm" viewBox="0 0 200 100">' +
      '<g transform="translate(10,10)"><rect x="0" y="0" width="20" height="10"/>' +
      '<circle cx="50" cy="50" r="10"/><path d="M0 0 C10 0 20 10 20 20 S30 40 40 40 Q50 50 60 40 T80 40' +
      ' A10 10 0 0 1 100 40 Z"/></g><line x1="0" y1="0" x2="200" y2="100"/>' +
      '<text x="1" y="1">ignored</text></svg>';
    const lines = svgStrokes(svg);
    assert.equal(lines.length, 4);
    const rect = lines[0];
    assert.ok(Math.abs(rect[0][0] - 5.0) < 1e-9);
    assert.ok(Math.abs(rect[2][0] - 15.0) < 1e-9);
    assert.ok(Math.abs(lines[3][lines[3].length - 1][0] - 100.0) < 1e-9);
    assert.ok(Math.abs(lines[3][lines[3].length - 1][1] - 50.0) < 1e-9);
    const path = lines[2];
    assert.ok(Math.abs(path[path.length - 1][0] - path[0][0]) < 1e-9);
  });

  test("comments, CDATA, entities in attributes, hidden elements, compact arc flags", () => {
    const svg = '<?xml version="1.0"?><!-- c --><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">' +
      '<style><![CDATA[ path { stroke: red } ]]></style><g style="display: none"><line x1="0" y1="0" x2="1" y2="1"/></g>' +
      '<path d="M1 1a1 1 0 011 1" data-x="a &amp; b"/></svg>';
    const lines = svgStrokes(svg);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].length > 3);
    assert.deepEqual(parseTransform("rotate(90)").map((v) => Math.round(v * 1e9) / 1e9 + 0), [0, 1, -1, 0, 0, 0]);
    assert.equal(pathPolylines("M0 0 L10").length, 0);
  });

  test("rounded rectangles keep their rounded corners", () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100mm" height="100mm" viewBox="0 0 100 100">' +
      '<rect x="10" y="10" width="40" height="20" rx="5"/><rect x="0" y="50" width="10" height="10" ry="50"/></svg>';
    const [a, b] = svgStrokes(svg);
    assert.ok(a.length > 20);
    assert.deepEqual(a[0], [15, 10]);
    assert.ok(Math.hypot(a[a.length - 1][0] - 15, a[a.length - 1][1] - 10) < 1e-9);
    assert.ok(!a.some(([x, y]) => Math.hypot(x - 10, y - 10) < 1));    // no square corner
    for (const [x, y] of a) assert.ok(x > 9.99 && x < 50.01 && y > 9.99 && y < 30.01);
    // ry alone sets rx too, clamped to half the side: a circle
    for (const [x, y] of b) assert.ok(Math.abs(Math.hypot(x - 5, y - 55) - 5) < 0.01);
  });

  test("rejects entity declarations", () => {
    assert.throws(() => svgStrokes('<!DOCTYPE x [<!ENTITY a "b">]><svg/>'), /entity/);
  });

  test("pdf round trip", async () => {
    const { pages } = layoutText("Plotter", loadFont("sans"), {}, 1);
    const back = await pdfStrokes(await toPdf(pages));
    assert.equal(back.length, 1);
    assert.ok(Math.abs(back[0].w - 210) < 0.05);
    assert.equal(back[0].lines.length, pages[0].length);
    assert.ok(Math.abs(back[0].lines[0][0][0] - pages[0][0].points[0][0]) < 0.05);
    assert.ok(Math.abs(back[0].lines[0][0][1] - pages[0][0].points[0][1]) < 0.05);
  });

  test("fit to page", () => {
    const out = fitToPage([[[0, 0], [1000, 500]]]);
    const xs = out[0].map((p) => p[0]);
    assert.ok(Math.abs(Math.min(...xs) - 15) < 1e-9);
    assert.ok(Math.abs(Math.max(...xs) - 195) < 1e-9);
    assert.deepEqual(fitToPage([]), []);
  });
});

describe("handwriting sheet", () => {
  test("synthetically filled sheet becomes a font", async () => {
    const layout = loadLayout();
    const sheet = makeSheet(layout, loadFont("sans"), { seed: 1, mtime: MTIME });
    assert.deepEqual(await verify(await sheet.toBytes()), []);
    const src = loadFont("script");
    const k = 6.0 / src.cap;
    const rng = new Random(1);
    for (const c of layout.cells) {
      const g = src.glyph(c.char, rng);
      if (!g) continue;
      for (const s of g[1]) sheet.pages[c.page].addStroke(s.map(([x, y]) => [c.x + 3 + x * k, c.baseline + y * k]), Pen.mm("#202020", 0.4));
    }
    const { font, report } = await fontFromSheet(await sheet.toBytes(), layout, "Test");
    assert.equal(report.unassignedStrokes, 0);
    const drawable = sheetChars(layout).filter((c) => src.glyph(c, new Random(1)));
    assert.equal(report.characters, drawable.length);
    assert.ok(Math.abs(report.capHeightMm - 6.0) < 0.4);
    assert.equal(font.glyphs.a.length, 2);
    const f = new Font(font);
    const { pages, missing } = layoutText("Handwriting test", f, {}, 1);
    assert.equal(missing.size, 0);
    assert.deepEqual(await verify(await toNote(pages).toBytes()), []);
  });

  test("rejects other notes", async () => {
    await assert.rejects(fontFromSheet(await (await sampleNote()).toBytes(), loadLayout()), /sample sheet|page/);
  });

  test("the shipped blank sheet uses reserved colours only and yields no glyphs", async () => {
    const data = new Uint8Array(readFileSync(join(WEB, "assets", "typetoink-sheet-v1.sdocx")));
    const layout = loadLayout();
    const pages = await readStrokes(data);
    const colours = new Set(pages.flatMap((p) => p.strokes.map((s) => s.color)));
    assert.ok(colours.has(GUIDE));
    for (const c of colours) assert.ok(layout.reserved.includes(c), c);
    const { report } = await fontFromSheet(data, layout);
    assert.equal(report.characters, 0);
    assert.equal(report.missing.length, sheetChars(layout).length);
  });

  test("the shipped sheet and samples were written by the current writer", async () => {
    // Samsung Notes hides the last page unless an empty spare page follows it, and draws sparse straight
    // strokes as arcs; files written before those fixes show the problems on a tablet
    const files = [join(WEB, "assets", "typetoink-sheet-v1.sdocx"),
      ...readdirSync(join(WEB, "samples")).filter((f) => f.endsWith(".sdocx")).map((f) => join(WEB, "samples", f))];
    for (const f of files) {
      const data = new Uint8Array(readFileSync(f));
      assert.deepEqual(await verify(data), [], f);
      const pages = (await readZip(data)).names().filter((n) => n.endsWith(".page")).length;
      assert.equal(pages, (await readStrokes(data)).length + 1, `${f}: spare end page`);
    }
    const sheet = await readStrokes(new Uint8Array(readFileSync(files[0])));
    const box = sheet[0].strokes.find((s) => s.color === GUIDE);
    assert.ok(box.points.length > 20, "box outlines carry evenly spaced points");
  });
});

describe("licence", () => {
  const cfg = (over = {}) => ({
    paywallEnabled: true, polarOrganizationId: "org-test", checkoutUrlYearly: "", checkoutUrlLifetime: "", recheckDays: 7,
    polarValidateUrl: "https://api.polar.sh/v1/customer-portal/license-keys/validate",
    free: { pagesPerNote: 1, handwritingFonts: 1, pdfImportPages: 1 }, ...over,
  });
  const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };
  const reply = (status, body) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body });

  test("activation: device slot first, then validate with its id; limit reached is refused", async () => {
    const calls = [];
    const fetch = async (url, init) => {
      const body = JSON.parse(init.body); calls.push([url.split("/").pop(), body]);
      if (url.endsWith("/activate")) return body.key === "FULL"
        ? { status: 403, ok: false, json: async () => ({ detail: "limit reached" }) }
        : { status: 200, ok: true, json: async () => ({ id: "act-1" }) };
      if (url.endsWith("/validate")) return { status: 200, ok: true, json: async () => ({ status: "granted", limit_activations: 3 }) };
      return { status: 204, ok: true, json: async () => ({}) };
    };
    const storage = mem();
    const l = new License(cfg({ activationLimit: true, polarValidateUrl: undefined }), { storage, fetch });
    await l.activate("KEY-1234-5678");
    assert.deepEqual(calls.map((c) => c[0]), ["activate", "validate"]);
    assert.equal(calls[1][1].activation_id, "act-1");
    assert.match(calls[0][1].label, /^Browser [0-9a-f]{12}$/);
    assert.equal(l.pro, true);
    await l.activate("KEY-1234-5678");                       // same key again: reuses the slot
    assert.deepEqual(calls.map((c) => c[0]), ["activate", "validate", "validate"]);
    await l.forget();
    assert.equal(calls.at(-1)[0], "deactivate");
    assert.equal(calls.at(-1)[1].activation_id, "act-1");
    assert.equal(l.pro, false);
    await assert.rejects(l.activate("FULL"), (e) => e.kind === "invalid" && /already used in 3 browsers/.test(e.message));
  });

  // a fake Polar: keys {key: {status, limit, activations: Set}}, following the customer-portal API
  function polar(keys) {
    const calls = [];
    let next = 0;
    const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
    const fetch = async (url, init) => {
      const b = JSON.parse(init.body), action = url.split("/").pop(), k = keys[b.key];
      calls.push([action, b]);
      if (b.organization_id !== "org-test") return res(422, { detail: "bad organization_id" });
      if (action === "activate") {
        if (!k) return res(404, { error: "ResourceNotFound" });
        if (k.status !== "granted" || k.limit === null || k.activations.size >= k.limit) return res(403, { error: "NotPermitted" });
        const id = `act-${++next}`;
        k.activations.add(id);
        return res(200, { id, label: b.label });
      }
      if (action === "validate") {
        if (!k || k.status !== "granted" || (b.activation_id && !k.activations.has(b.activation_id))) return res(404, { error: "ResourceNotFound" });
        return res(200, { status: "granted", limit_activations: k.limit, expires_at: null });
      }
      if (action === "deactivate") {
        if (!k || !k.activations.delete(b.activation_id)) return res(404, {});
        return res(204, null);
      }
      return res(404, {});
    };
    return { fetch, calls };
  }
  const key = (over = {}) => ({ status: "granted", limit: 3, activations: new Set(), ...over });

  test("Polar: a key without an activation limit is accepted without a device slot", async () => {
    const p = polar({ OPEN: key({ limit: null }) });
    const l = new License(cfg({ activationLimit: true }), { storage: mem(), fetch: p.fetch });
    await l.activate("OPEN");
    assert.equal(l.pro, true);
    assert.deepEqual(p.calls.map((c) => c[0]), ["activate", "validate", "validate"]);
    await l.forget();
    assert.equal(p.calls.at(-1)[0], "validate");          // nothing to deactivate
  });

  test("Polar: a revoked key is refused with a clear message", async () => {
    const p = polar({ OLD: key({ status: "revoked" }) });
    await assert.rejects(new License(cfg({ activationLimit: true }), { storage: mem(), fetch: p.fetch }).activate("OLD"),
      (e) => e.kind === "invalid" && /no longer valid/.test(e.message));
  });

  test("Polar: a device removed in the customer portal gets a new slot instead of locking the buyer out", async () => {
    const k = key();
    const p = polar({ K: k });
    const storage = mem();
    const l = new License(cfg({ activationLimit: true }), { storage, fetch: p.fetch });
    await l.activate("K");
    k.activations.clear();                                // the buyer removed this browser in the portal
    await l.activate("K");
    assert.equal(l.pro, true);
    assert.deepEqual([...k.activations], ["act-2"]);
    assert.equal(JSON.parse(storage.getItem("typetoink.license.v1")).activationId, "act-2");
  });

  test("Polar: the activation limit, then a free slot after Remove key elsewhere", async () => {
    const k = key({ limit: 1 });
    const p = polar({ K: k });
    const a = new License(cfg({ activationLimit: true }), { storage: mem(), fetch: p.fetch });
    const b = new License(cfg({ activationLimit: true }), { storage: mem(), fetch: p.fetch });
    await a.activate("K");
    await assert.rejects(b.activate("K"), /already used in 1 browser, /);
    await a.forget();
    await b.activate("K");
    assert.equal(b.pro, true);
    assert.equal(a.pro, false);
  });

  test("Polar: a wrong organization id is a site problem and never removes a cached licence", async () => {
    const storage = mem();
    let now = 1_000_000_000_000;
    const good = polar({ K: key() });
    await new License(cfg({ activationLimit: true }), { storage, fetch: good.fetch, now: () => now }).activate("K");
    now += 8 * 86400000;
    const bad = new License(cfg({ activationLimit: true, polarOrganizationId: "typo" }), { storage, fetch: good.fetch, now: () => now });
    assert.equal((await bad.refresh()).pro, true);
    await assert.rejects(new License(cfg({ polarOrganizationId: "typo" }), { storage: mem(), fetch: good.fetch }).activate("K"),
      (e) => e.kind === "config");
  });

  test("paywall on: free limits, then Pro after a key, then free again after Remove key", async () => {
    const p = polar({ K: key() });
    const l = new License(cfg({ activationLimit: true, free: { pagesPerNote: 1, handwritingFonts: 1, pdfImportPages: 1, downloadsPerDay: 3 } }),
      { storage: mem(), fetch: p.fetch });
    assert.equal(l.limits().pagesPerNote, 1);
    assert.equal(l.downloadsLeft(), 3);
    await l.activate("K");
    assert.equal(l.limits().pagesPerNote, Infinity);
    assert.equal(l.downloadsLeft(), Infinity);
    assert.equal(l.state().hasKey, true);
    await l.forget();
    assert.equal(l.limits().pagesPerNote, 1);
  });

  test("checkout links: https only, and only with the paywall on", () => {
    const c = cfg({ checkoutUrlYearly: "https://buy.polar.sh/polar_cl_yearly", checkoutUrlLifetime: "javascript:alert(1)",
      yearlyPrice: "9.99 EUR", lifetimePrice: "19.99 EUR" });
    assert.deepEqual(checkoutLink(c, "yearly"), { href: "https://buy.polar.sh/polar_cl_yearly", label: "Buy yearly, 9.99 EUR" });
    assert.equal(checkoutLink(c, "lifetime"), null);
    assert.equal(checkoutLink({ ...c, checkoutUrlLifetime: "http://buy.polar.sh/x" }, "lifetime"), null);
    assert.equal(checkoutLink({ ...c, checkoutUrlLifetime: "" }, "lifetime"), null);
    assert.deepEqual(checkoutLink({ ...c, checkoutUrlLifetime: "https://buy.polar.sh/polar_cl_life" }, "lifetime").label, "Buy lifetime, 19.99 EUR");
    assert.equal(checkoutLink({ ...c, paywallEnabled: false }, "yearly"), null);
  });

  test("free downloads per day are counted per browser and reset the next day", () => {
    let t = Date.parse("2026-12-10T10:00:00Z");
    const l = new License(cfg({ free: { pagesPerNote: 1, downloadsPerDay: 2 } }), { storage: mem(), fetch: reply(500), now: () => t });
    assert.equal(l.downloadsLeft(), 2);
    assert.equal(l.useDownload(), true);
    assert.equal(l.useDownload(), true);
    assert.equal(l.useDownload(), false);
    t += 24 * 3600 * 1000;
    assert.equal(l.useDownload(), true);
    const pro = new License(cfg({ paywallEnabled: false, free: { downloadsPerDay: 0 } }), { storage: mem(), fetch: reply(500) });
    assert.equal(pro.useDownload(), true);
  });

  test("paywall off unlocks everything", () => {
    const l = new License(cfg({ paywallEnabled: false }), { storage: mem(), fetch: reply(500) });
    assert.equal(l.pro, true);
    assert.equal(l.limits().pagesPerNote, Infinity);
  });

  test("free limits without a key", () => {
    const l = new License(cfg(), { storage: mem(), fetch: reply(500) });
    assert.equal(l.pro, false);
    assert.deepEqual(l.limits(), { downloadsPerDay: Infinity, pagesPerNote: 1, handwritingFonts: 1, pdfImportPages: 1 });
  });

  test("a granted key is cached and sent with the organization id only", async () => {
    let sent = null;
    const fetch = async (url, init) => { sent = { url, init }; return { status: 200, ok: true, json: async () => ({ status: "granted", expires_at: null }) }; };
    const storage = mem();
    const l = new License(cfg(), { storage, fetch });
    await l.activate("  KEY-1234-ABCD  ");
    assert.equal(l.pro, true);
    assert.equal(sent.init.method, "POST");
    assert.deepEqual(JSON.parse(sent.init.body), { key: "KEY-1234-ABCD", organization_id: "org-test" });
    assert.equal(new License(cfg(), { storage, fetch: reply(500) }).pro, true);
    assert.equal(l.state().key, "KEY-...ABCD");
  });

  test("unknown, revoked and expired keys are refused", async () => {
    await assert.rejects(new License(cfg(), { storage: mem(), fetch: reply(404, {}) }).activate("x"), (e) => e instanceof LicenseError && e.kind === "invalid");
    await assert.rejects(new License(cfg(), { storage: mem(), fetch: reply(200, { status: "revoked" }) }).activate("x"), /revoked/);
    await assert.rejects(new License(cfg(), { storage: mem(), fetch: reply(200, { status: "granted", expires_at: "2001-01-01T00:00:00Z" }) }).activate("x"), /expired/);
  });

  test("network or CORS failure gives a clear message", async () => {
    const l = new License(cfg(), { storage: mem(), fetch: async () => { throw new TypeError("Failed to fetch"); } });
    await assert.rejects(l.activate("x"), (e) => e.kind === "network" && /polar/.test(e.message));
  });

  test("not configured", async () => {
    await assert.rejects(new License(cfg({ polarOrganizationId: "" }), { storage: mem() }).activate("x"), (e) => e.kind === "config");
  });

  test("re-check after 7 days; offline keeps Pro, a definite no removes it", async () => {
    let now = 1_000_000_000_000;
    const storage = mem();
    let calls = 0;
    const ok = async () => { calls++; return { status: 200, ok: true, json: async () => ({ status: "granted" }) }; };
    await new License(cfg(), { storage, fetch: ok, now: () => now }).activate("k");
    now += 3 * 86400000;
    await new License(cfg(), { storage, fetch: ok, now: () => now }).refresh();
    assert.equal(calls, 1);
    now += 5 * 86400000;
    const offline = new License(cfg(), { storage, fetch: async () => { throw new TypeError("offline"); }, now: () => now });
    assert.equal((await offline.refresh()).pro, true);
    const gone = new License(cfg(), { storage, fetch: reply(404, {}), now: () => now });
    assert.equal((await gone.refresh()).pro, false);
  });
});
