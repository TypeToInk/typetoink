// Lay out text with a stroke font into pages of pen strokes (millimetres, y down).
// A line starting with "# " is written larger (a heading).

import { Random } from "./random.js";

export const DEFAULT_STYLE = Object.freeze({
  size: 5.0,            // capital-letter height in mm
  letterSpacing: null,  // extra gap between letters, fraction of the cap height (null: font default)
  wordSpacing: 0.55,    // gap between words, fraction of the cap height
  lineHeight: 2.1,      // baseline distance, multiple of the cap height
  margin: 20.0,         // page margins in mm
  pageW: 210.0,         // A4 portrait
  pageH: 297.0,
  color: "#1a1a1a",
  headingColor: null,
  pen: 0.45,            // pen width in mm
  jitter: 0.5,          // 0 = perfectly regular, 1 = loose handwriting
  slant: 0.0,           // degrees, positive leans right
  headingScale: 1.4,
  ruling: null,         // [first baseline mm, line pitch mm]: write on ruled paper, see paperRuling()
});

/**
 * [first line, pitch] in mm of Samsung Notes ruled or grid paper ("lines", "grid" and their "-narrow" and
 * "-wide" kinds), or null for other papers. Pitch = size * 1.35 * (page width / 360), size 12, 17 or 28.
 * Grid rows sit exactly where ruled lines do.
 */
export function paperRuling(paper, pageW = 210.0) {
  const sizes = {
    "lines-narrow": 12.0, "lines": 17.0, "lines-wide": 28.0, "grid-narrow": 12.0, "grid": 17.0, "grid-wide": 28.0,
  };
  if (!(paper in sizes)) return null;
  const density = 1440 / 360.0;
  const pitch = sizes[paper] * 1.35 * density;
  const first = 10.0 * density * pitch / Math.ceil(pitch);
  const mm = 1440 / pageW;
  return [first / mm, pitch / mm];
}

const DEG = Math.PI / 180.0;
const radians = (d) => d * DEG;   // same rounding as Python's math.radians

function shapeWord(word, font, st, scale, color, rng, missing) {
  const k = st.size * scale / font.cap;
  const gapDefault = font.data.spacing ?? 0.0;
  const gap = (st.letterSpacing === null ? gapDefault : st.letterSpacing) * st.size * scale;
  const j = st.jitter;
  const shear = Math.tan(radians(st.slant));
  const w = { strokes: [], width: 0 };
  let x = 0.0;
  let first = true;
  for (const ch of word) {
    const g = font.glyph(ch, rng);
    if (g === null) { missing.add(ch); continue; }
    const [adv, strokes] = g;
    if (!first) x += gap * (1 + rng.uniform(-0.4, 0.4) * j);
    first = false;
    const s = k * (1 + rng.gauss(0, 0.03) * j);
    const rot = radians(rng.gauss(0, 1.2) * j);
    const dy = rng.gauss(0, 0.012) * st.size * scale * j;
    const cs = Math.cos(rot), sn = Math.sin(rot);
    for (const stroke of strokes) {
      const pts = [];
      for (const [px, py] of stroke) {
        const gx = px * s, gy = py * s;
        const rx = gx * cs - gy * sn, ry = gx * sn + gy * cs;
        pts.push([x + rx - ry * shear, dy + ry]);
      }
      w.strokes.push([pts, color]);
    }
    x += adv * s;
  }
  w.width = x;
  return w;
}

/**
 * text -> {pages, missing}: pages is a list of lists of strokes {points, color, width} in mm,
 * missing the set of characters the font could not draw. Same seed, same result.
 */
export function layoutText(text, font, style = {}, seed = null) {
  const st = { ...DEFAULT_STYLE, ...style };
  const rng = new Random(seed === null || seed === undefined ? undefined : seed);
  font.reset();
  const missing = new Set();
  const width = st.pageW - 2 * st.margin;
  const lines = [];
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const heading = raw.startsWith("# ");
    const body = heading ? raw.slice(2) : raw;
    const scale = heading ? st.headingScale : 1.0;
    const color = heading ? (st.headingColor || st.color) : st.color;
    if (!body.trim()) { lines.push(null); continue; }
    let cur = [], curW = 0.0;
    const space = st.wordSpacing * st.size * scale;
    const lead = body.length - body.replace(/^ +/, "").length;
    let pending = lead * space;
    for (const token of body.replace(/^ +| +$/g, "").split(" ")) {
      if (token === "") { pending += space; continue; }
      const wd = shapeWord(token, font, st, scale, color, rng, missing);
      let gap = cur.length ? space * (1 + rng.uniform(-0.15, 0.2) * st.jitter) : 0.0;
      if (cur.length && curW + gap + wd.width > width) {
        lines.push([cur, scale]); cur = []; curW = 0.0; gap = 0.0; pending = 0.0;
      }
      const ox = curW + gap + pending;
      pending = 0.0;
      cur.push([wd, ox]);
      curW = ox + wd.width;
    }
    lines.push([cur, scale]);
  }
  const pages = [];
  let page = [];
  let first = 0, pitch = 0, topRow = 0;
  if (st.ruling) {
    [first, pitch] = st.ruling;
    topRow = Math.ceil((st.margin + st.size * 1.2 - first) / pitch);
  }
  const top = () => (st.ruling ? first + (topRow - 1) * pitch : st.margin);
  let y = top();
  for (const ln of lines) {
    let lh = st.size * st.lineHeight * (ln ? ln[1] : 1.0);
    if (st.ruling) lh = Math.max(1, Math.round(lh / pitch)) * pitch;
    if (y + lh > st.pageH - st.margin && page.length) { pages.push(page); page = []; y = top(); }
    y += lh;
    if (ln === null) continue;
    const [words, scale] = ln;
    const drift = rng.gauss(0, 0.04) * st.size * st.jitter;
    const slope = rng.gauss(0, 0.004) * st.jitter;
    for (const [wd, ox] of words) {
      for (const [pts, color] of wd.strokes) {
        page.push({
          points: pts.map(([px, py]) => [st.margin + ox + px, y + drift + py + slope * (ox + px)]),
          color,
          width: st.pen * Math.min(1.0, 0.8 + 0.2 * scale),
        });
      }
    }
  }
  pages.push(page);
  return { pages, missing };
}
