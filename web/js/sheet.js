// Handwriting sample sheet: turn a filled-in Samsung Notes export into a personal stroke font.
//
// The sheet's boxes, baselines and labels are pen strokes in reserved colours, so extraction can tell
// them apart from the user's writing (any other colour). The cell layout comes from
// assets/sheet-v1.json (pages, cells with character, box and baseline in mm).

import { Note, Pen, readStrokes } from "./sdocx.js";
import { layoutText } from "./layout.js";
import { Random } from "./random.js";
import { roundHalfEven } from "./bytes.js";

export const GUIDE = "#b4bccb";   // box outlines
export const BASE = "#8fb0ea";    // baselines
export const LABEL = "#7d8799";   // printed characters and instructions
const SHEET_W = 210.0;

// combining marks are written on the sheet next to a spacing look-alike
export const MARK_LABELS = {
  "\u0301": "\u00b4", "\u030c": "\u02c7", "\u0308": "\u00a8", "\u0302": "^", "\u0300": "`", "\u030a": "\u02da",
};

const INSTRUCTIONS = ["Write each character twice, once in each box, sitting on the blue line.",
  "Use your normal pen and size. Then export this note as a Samsung Notes file (.sdocx)."];

/** the characters of a sheet layout, in sheet order */
export function sheetChars(layout) {
  const out = [];
  for (const c of layout.cells) if (!out.includes(c.char)) out.push(c.char);
  return out;
}

function median(v) {
  const s = [...v].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** Ramer-Douglas-Peucker on a polyline (mm) */
export function simplify(p, eps) {
  if (p.length < 3) return p;
  const [x1, y1] = p[0], [x2, y2] = p[p.length - 1];
  const dx = x2 - x1, dy = y2 - y1;
  const L = (dx * dx + dy * dy) ** 0.5;
  let i = 0, dm = 0.0;
  for (let k = 1; k < p.length - 1; k++) {
    const d = L > 1e-9
      ? Math.abs(dy * p[k][0] - dx * p[k][1] + x2 * y1 - y2 * x1) / L
      : ((p[k][0] - x1) ** 2 + (p[k][1] - y1) ** 2) ** 0.5;
    if (d > dm) { i = k; dm = d; }
  }
  if (dm > eps) return [...simplify(p.slice(0, i + 1), eps).slice(0, -1), ...simplify(p.slice(i), eps)];
  return [p[0], p[p.length - 1]];
}

/**
 * filled-in sheet export (.sdocx bytes) -> {font, report}
 * report: {characters, missing: [...], unassignedStrokes, capHeightMm}
 */
export async function fontFromSheet(data, layout, name = "My handwriting") {
  const reserved = new Set(layout.reserved.map((c) => c.toLowerCase()));
  const pages = await readStrokes(data);
  if (pages.length < layout.pages) {
    throw new Error(`This file has ${pages.length} page(s), the sample sheet has ${layout.pages}. ` +
      "Export the whole filled-in sheet as one Samsung Notes file.");
  }
  let guides = 0;
  for (const pg of pages) for (const s of pg.strokes) if (s.color === GUIDE) guides++;
  if (guides < Math.floor(layout.cells.length / 2)) {
    throw new Error("This does not look like a TypeToInk sample sheet. Download the sheet from this page, " +
      "write in it with Samsung Notes and export that note.");
  }
  const samples = new Map();
  let unassigned = 0;
  pages.slice(0, layout.pages).forEach((pg, pi) => {
    const k = pg.width / SHEET_W;
    const cells = layout.cells.filter((c) => c.page === pi);
    const buckets = new Map(cells.map((c) => [c, []]));
    for (const s of pg.strokes) {
      if (reserved.has(s.color) || !s.points.length) continue;
      const pts = s.points.map(([x, y]) => [x / k, y / k]);
      let xa = Infinity, xb = -Infinity, ya = Infinity, yb = -Infinity;
      for (const [x, y] of pts) { xa = Math.min(xa, x); xb = Math.max(xb, x); ya = Math.min(ya, y); yb = Math.max(yb, y); }
      const cx = (xa + xb) / 2, cy = (ya + yb) / 2;
      const hit = cells.find((c) => c.x - 1 <= cx && cx <= c.x + c.w + 1 && c.y - 1 <= cy && cy <= c.y + c.h + 1);
      if (!hit) { unassigned++; continue; }
      buckets.get(hit).push(pts.map(([x, y]) => [x - hit.x, y - hit.baseline]));
    }
    for (const c of cells) {
      const b = buckets.get(c);
      if (!b.length) continue;
      if (!samples.has(c.char)) samples.set(c.char, []);
      samples.get(c.char).push(b);
    }
  });
  const topOf = (v) => { let m = Infinity; for (const s of v) for (const p of s) m = Math.min(m, p[1]); return -m; };
  const caps = [], xs = [];
  for (const ch of "ABDEHKLMNRT") for (const v of samples.get(ch) || []) caps.push(topOf(v));
  for (const ch of "acemnorsuvwxz") for (const v of samples.get(ch) || []) xs.push(topOf(v));
  const capMm = caps.length ? median(caps) : xs.length ? median(xs) * 1.45 : 7.0;
  const xMm = xs.length ? median(xs) : capMm * 0.68;
  const unit = 700.0 / capMm;
  const glyphs = {};
  for (const [ch, variants] of samples) {
    glyphs[ch] = variants.map((strokes) => {
      let x0 = Infinity, x1 = -Infinity;
      for (const s of strokes) for (const [x] of s) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); }
      return {
        adv: roundHalfEven((x1 - x0) * unit),
        strokes: strokes.map((s) => simplify(s, 0.06).flatMap(([x, y]) => [roundHalfEven((x - x0) * unit), roundHalfEven(y * unit)])),
      };
    });
  }
  const font = {
    format: "typetoink-font", version: 1, name, em: 1000, cap: 700, xheight: roundHalfEven(xMm * unit),
    spacing: 0.12, license: "Personal handwriting font", glyphs,
  };
  const missing = sheetChars(layout).filter((c) => !(c in glyphs));
  return {
    font,
    report: {
      characters: Object.keys(glyphs).length, missing, unassignedStrokes: unassigned,
      capHeightMm: Math.round(capMm * 100) / 100,
    },
  };
}

/** the blank sample sheet as a Note (same content as the Python library's make_sheet) */
export function makeSheet(layout, sansFont, { seed = 7, mtime = null } = {}) {
  const note = new Note({ paper: "plain", unit: "mm", seed, mtime, pen: Pen.mm("#1a1a1a", 0.45) });
  const guide = Pen.mm(GUIDE, 0.25), base = Pen.mm(BASE, 0.3), label = Pen.mm(LABEL, 0.3);
  const st = { size: 2.6, margin: 15.0, jitter: 0, color: LABEL, pen: 0.3, lineHeight: 1.9 };
  const pages = [];
  for (let i = 0; i < layout.pages; i++) pages.push(note.addPage());
  pages.forEach((page, pi) => {
    const head = `TypeToInk handwriting sheet ${pi + 1}/${layout.pages} (v${layout.version})\n${INSTRUCTIONS.join("\n")}`;
    for (const s of layoutText(head, sansFont, st, 1).pages[0]) page.addStroke(s.points, label, false);
  });
  const labelSize = 4.0, labelW = 7.0;
  const rng = new Random(0);
  const done = new Set();
  for (const c of layout.cells) {
    const page = pages[c.page];
    const { x, y, w, h } = c;
    page.addStroke([[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]], guide, false);
    page.addStroke([[x + 1, c.baseline], [x + w - 1, c.baseline]], base, false);
    if (done.has(c.char)) continue;
    done.add(c.char);
    const g = sansFont.glyph(MARK_LABELS[c.char] || c.char, rng);
    if (!g) continue;
    const [adv, strokes] = g;
    const k = labelSize / sansFont.cap;
    const ox = c.label_x + (labelW - adv * k) / 2;
    for (const s of strokes) page.addStroke(s.map(([px, py]) => [ox + px * k, c.baseline + py * k]), label, false);
  }
  return note;
}
