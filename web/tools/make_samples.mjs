// Write the sample notes in web/samples/ with the web app's own modules, the way the app makes them.
//
//     node web/tools/make_samples.mjs
//
// The output is fixed (seeds and timestamps are constant), so running it again without code changes
// gives the same bytes. Run it again after changing the fonts, the layout or the .sdocx writer.

import { readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { Font, BUILTIN } from "../js/fonts.js";
import { layoutText, paperRuling } from "../js/layout.js";
import { toNote } from "../js/render.js";
import { svgStrokes, fitToPage } from "../js/vector.js";
import { Note, Pen, verify } from "../js/sdocx.js";
import { compress, crc32, concat, ascii } from "../js/bytes.js";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(WEB, "samples");
const MTIME = 1_796_083_200_000_000;   // 2026-12-01 00:00 UTC, in microseconds

const font = (name) => new Font(JSON.parse(readFileSync(join(WEB, "fonts", BUILTIN[name].file), "utf8")));

const TEXT = `# Weekend plans
Shopping list: apples, oat milk, rice, coffee beans and 6 eggs.
Call the plumber about the kitchen tap.

Meeting notes
- Move the team call to Thursday 14:00
- Draft the budget for the spring fair
- Ask for two more volunteers`;

const LONG = Array.from({ length: 60 }, (_, i) =>
  `${i + 1}. Every line of this note is a set of real pen strokes you can move, recolour or erase.`).join("\n");

const ACCENTS = `naïve café, ďakujem, ľadová ťava, Čeština, žluťoučký kůň
Łódź, żółw, Đakovica, Øresund, søster, über, garçon, mañana
The quick brown fox jumps over the lazy dog 0123456789`;

async function save(name, note) {
  const bytes = await note.toBytes();
  const errors = await verify(bytes);
  if (errors.length) throw new Error(`${name}: ${errors.join("; ")}`);
  writeFileSync(join(OUT, name), bytes);
  console.log(`${name}: ${note.pages.length} page(s) plus the spare end page, ${bytes.length} bytes`);
}

/** a small RGB PNG with a soft two-colour gradient */
async function gradientPng(w, h) {
  const raw = new Uint8Array(h * (1 + 3 * w));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + 3 * w)] = 0;
    for (let x = 0; x < w; x++) {
      const t = x / (w - 1), u = y / (h - 1);
      raw.set([Math.round(40 + 180 * t), Math.round(70 + 100 * u), Math.round(160 - 90 * t)], y * (1 + 3 * w) + 1 + 3 * x);
    }
  }
  const be = (v) => Uint8Array.of(v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
  const chunk = (type, data) => {
    const td = concat([ascii(type), data]);
    return concat([be(data.length), td, be(crc32(td))]);
  };
  const ihdr = concat([be(w), be(h), Uint8Array.of(8, 2, 0, 0, 0)]);
  return concat([Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), chunk("IHDR", ihdr),
    chunk("IDAT", await compress(raw, "deflate")), chunk("IEND", new Uint8Array(0))]);
}

// 1. typed text, the app's default font on ruled paper
{
  const { pages } = layoutText(TEXT, font("script"), { size: 5, color: "#1f3f8f", ruling: paperRuling("lines") }, 42);
  await save("test-1-text.sdocx", toNote(pages, { paper: "lines", seed: 1, mtime: MTIME }));
}

// 2. a long text that runs over several pages
{
  const { pages } = layoutText(LONG, font("sans"), { size: 4, ruling: paperRuling("lines-narrow") }, 7);
  await save("test-2-pages.sdocx", toNote(pages, { paper: "lines-narrow", seed: 2, mtime: MTIME }));
}

// 3. a picture next to pen strokes
{
  const note = new Note({ unit: "mm", paper: "dots", seed: 3, mtime: MTIME });
  const p = note.addPage();
  for (const s of layoutText("# A picture and pen strokes", font("sans"), { size: 5 }, 3).pages[0]) {
    p.addStroke(s.points, Pen.mm(s.color, s.width));
  }
  p.addImage(await gradientPng(160, 90), 25, 50, 160);
  const wave = [];
  for (let t = 0; t <= 160; t++) wave.push([25 + t, 160 + 8 * Math.sin(t / 9)]);
  p.addStroke(wave, Pen.mm("#a12020", 0.6));
  p.addStroke([[25, 180], [185, 180], [185, 230], [25, 230], [25, 180]], Pen.mm("#1d6b3a", 0.5), false);
  await save("test-3-image.sdocx", note);
}

// 4. the blank handwriting sample sheet, as the app offers it
copyFileSync(join(WEB, "assets", "typetoink-sheet-v1.sdocx"), join(OUT, "test-4-sheet.sdocx"));
console.log("test-4-sheet.sdocx: copied from assets/typetoink-sheet-v1.sdocx");

// 5. the four built-in fonts with accented letters, one page each, on grid paper
{
  const colors = ["#1a1a1a", "#1f3f8f", "#a12020", "#1d6b3a"];
  const pages = Object.keys(BUILTIN).map((name, i) => layoutText(`# ${BUILTIN[name].label}\n${ACCENTS}`, font(name),
    { size: 5, color: colors[i], ruling: paperRuling("grid") }, 5 + i).pages[0]);
  await save("test-5-fonts.sdocx", toNote(pages, { paper: "grid", seed: 5, mtime: MTIME }));
}

// 6. an SVG drawing converted to strokes, as the Convert tab does it
{
  const lines = fitToPage(svgStrokes(readFileSync(join(WEB, "assets", "sample-plotter.svg"), "utf8")));
  const pages = [lines.map((points) => ({ points, color: "#1a1a1a", width: 0.35 }))];
  await save("test-6-drawing.sdocx", toNote(pages, { paper: "plain", seed: 6, mtime: MTIME, smooth: false }));
}
