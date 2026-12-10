// Stroke fonts: single-line glyphs stored as polylines.
//
// Font file (JSON):
//   {"format": "typetoink-font", "version": 1, "name": "...", "em": 1000, "cap": 700, "xheight": 480,
//    "license": "...", "glyphs": {"a": [{"adv": 520, "strokes": [[x0, y0, x1, y1, ...], ...]}, ...]}}
//
// Coordinates are font units (em per em), the baseline is y = 0 and y grows downwards, so letters have
// negative y. A character may have several variants (handwriting fonts keep every sample); the layout
// picks one at random and avoids repeating the previous one.

import { Random } from "./random.js";

export const BUILTIN = {
  sans: { file: "sans.json", label: "Sans (Hershey)" },
  script: { file: "script.json", label: "Script (Hershey)" },
  cursive: { file: "cursive.json", label: "Cursive (Hershey)" },
  roman: { file: "roman.json", label: "Roman (Hershey)" },
};

// characters that can stand in for missing ones
export const ALIAS = {
  "\u2212": "-", "\u2013": "-", "\u2014": "-", "\u00d7": "x", "\u201c": '"', "\u201d": '"', "\u201e": '"',
  "\u2018": "'", "\u2019": "'", "\u00b4": "'", "`": "'", "\u2026": "...", "\u00a0": " ", "\u2022": "*",
  "\u00b7": ".", "\u00b2": "2", "\u00b3": "3",
};

// combining marks drawn when a font has no glyph for them (font units, origin at the mark's centre
// bottom, y up is negative)
const ring = [45, -50, 39, -28, 23, -11, 0, -5, -22, -11, -39, -28, -45, -50, -39, -72, -23, -89, 0, -95, 23, -89, 39, -73,
  45, -50];
const MARK_SHAPES = {
  "\u0301": [[-40, 0, 60, -110]],                                // acute
  "\u0300": [[40, 0, -60, -110]],                                // grave
  "\u030c": [[-70, -100, 0, 0, 70, -100]],                       // caron
  "\u0302": [[-70, 0, 0, -100, 70, 0]],                          // circumflex
  "\u0308": [[-60, -40, -58, -50], [60, -40, 62, -50]],          // diaeresis
  "\u0307": [[0, -40, 2, -50]],                                  // dot above
  "\u0303": [[-80, -30, -40, -70, 0, -40, 40, -10, 80, -50]],    // tilde
  "\u030a": [ring],                                              // ring above
  "\u030b": [[-80, 0, -20, -110], [20, 0, 80, -110]],            // double acute
  "\u0306": [[-70, -100, -40, -20, 0, 0, 40, -20, 70, -100]],    // breve
  "\u0304": [[-70, -40, 70, -40]],                               // macron
  "\u0327": [[0, 0, 30, 60, -20, 110]],                          // cedilla (below)
  "\u0328": [[20, 0, -30, 60, 30, 110]],                         // ogonek (below)
};
const BELOW = new Set(["\u0327", "\u0328"]);

const isUpper = (c) => c !== c.toLowerCase() && c === c.toUpperCase();
const isDigit = (c) => /^\p{Nd}$/u.test(c);
const firstCodePoint = (s) => (s ? String.fromCodePoint(s.codePointAt(0)) : "");

export class Font {
  constructor(data) {
    if (!data || data.format !== "typetoink-font") throw new Error("not a TypeToInk font file");
    if (!data.glyphs || typeof data.glyphs !== "object") throw new Error("the font has no glyphs");
    this.data = data;
    this.name = data.name || "font";
    this.em = Number(data.em ?? 1000);
    this.cap = Number(data.cap ?? 700);
    this.xheight = Number(data.xheight ?? 480);
    this.glyphs = new Map();
    for (const [ch, variants] of Object.entries(data.glyphs)) {
      const vs = [];
      for (const v of variants) {
        const strokes = v.strokes.map((s) => {
          const pts = [];
          for (let i = 0; i < s.length - 1; i += 2) pts.push([s[i], s[i + 1]]);
          return pts;
        });
        vs.push([Number(v.adv), strokes]);
      }
      if (vs.length) this.glyphs.set(ch, vs);
    }
    this._last = new Map();
  }

  /** forget which variants were used last, so a layout with the same seed repeats exactly */
  reset() { this._last.clear(); }

  has(ch) { return this.glyphs.has(ch); }

  _pick(ch, rng) {
    const vs = this.glyphs.get(ch);
    const prev = this._last.get(ch);
    let opts = [];
    for (let i = 0; i < vs.length; i++) if (i !== prev) opts.push(i);
    if (!opts.length) opts = [0];
    const i = rng.choice(opts);
    this._last.set(ch, i);
    return vs[i];
  }

  /** -> [advance, strokes] in font units, or null when the character cannot be drawn */
  glyph(ch, rng = null) {
    rng = rng || new Random();
    if (this.glyphs.has(ch)) return this._pick(ch, rng);
    if (ch in ALIAS) {
      const parts = [...ALIAS[ch]].map((c) => this.glyph(c, rng));
      if (parts.every(Boolean)) return concatGlyphs(parts);
    }
    const d = [...ch.normalize("NFD")];
    if (d.length >= 2 && this.glyphs.has(d[0])) {
      const [adv, base] = this._pick(d[0], rng);
      const strokes = [...base];
      const top = isUpper(d[0]) || isDigit(d[0]) || "bdfhklt".includes(d[0]) ? this.cap : this.xheight;
      d.slice(1).forEach((mark, k) => {
        const shape = this._mark(mark, rng);
        if (!shape) return;
        const below = BELOW.has(mark);
        const ox = adv / 2 + (mark === "\u0328" ? adv * 0.12 : 0);
        const oy = below ? 0 : -top - 60 - 130 * k;
        for (const s of shape) strokes.push(s.map(([x, y]) => [ox + x, oy + y]));
      });
      return [adv, strokes];
    }
    const base = firstCodePoint(ch.normalize("NFKD"));
    if (base && base !== ch && this.glyphs.has(base)) return this._pick(base, rng);
    return null;
  }

  _mark(mark, rng) {
    if (this.glyphs.has(mark)) {            // a handwriting font may carry its own marks
      const [, strokes] = this._pick(mark, rng);
      const xs = [], ys = [];
      for (const s of strokes) for (const [x, y] of s) { xs.push(x); ys.push(y); }
      if (!xs.length) return null;
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2, by = Math.max(...ys);
      return strokes.map((s) => s.map(([x, y]) => [x - cx, y - by]));
    }
    if (mark in MARK_SHAPES) {
      const k = this.em / 1000.0;
      return MARK_SHAPES[mark].map((s) => {
        const pts = [];
        for (let i = 0; i < s.length; i += 2) pts.push([s[i] * k, s[i + 1] * k]);
        return pts;
      });
    }
    return null;
  }
}

function concatGlyphs(parts) {
  let x = 0;
  const out = [];
  for (const [adv, strokes] of parts) {
    for (const s of strokes) out.push(s.map(([px, py]) => [px + x, py]));
    x += adv;
  }
  return [x, out];
}

/** check a parsed JSON value before saving it as a font; throws with a readable message */
export function validateFontData(data) {
  const f = new Font(data);
  if (!f.glyphs.size) throw new Error("the font has no glyphs");
  for (const vs of f.glyphs.values()) {
    for (const [adv, strokes] of vs) {
      if (!Number.isFinite(adv)) throw new Error("a glyph has a bad advance width");
      for (const s of strokes) for (const [x, y] of s) {
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("a glyph has bad coordinates");
      }
    }
  }
  return f;
}
