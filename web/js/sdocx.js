// Read and write Samsung Notes .sdocx files with real, editable pen strokes.
//
// A port of the TypeToInk Python library (typetoink/sdocx.py). For the same seed, time and input
// points it produces the same archive members byte for byte. Everything written is generated from
// documented structures; the layout follows the community reverse-engineering notes of
// github.com/twangodev/sdocx.
//
// Archive members:
//   pageIdInfo.dat        note hash + ordered page ids and page hashes
//   <page uuid>.page      page header, one layer, stroke and image objects, hashes
//   media/mediaInfo.dat   media manifest (images)
//   media/<id>@<name>     image files
//   note.note             document header, empty title and body, pen settings, SHA-256 trailer
//   end_tag.bin           document summary (also appended after the ZIP directory)
//
// Integrity chain:
//   object hash = SHA256(uuid + String(modified_time_us))
//   layer hash  = SHA256(object hashes in depth-first order + identity(layer))
//   page hash   = SHA256(layer hashes + identity(page))
//   note hash   = SHA256(note.note without its last 32 bytes) = note.note[-32:] = pageIdInfo.dat[:32]
//
// Coordinates are canvas units: a page is 1440 units wide (A4 portrait 1440 x 2036), y grows down.

import {
  ByteWriter, build, concat, sha256, hex, ascii, utf8, u16, i16, u32, i64, f32, f64, uintLE,
  readStr16, equal, endsWith, roundHalfEven,
} from "./bytes.js";
import { Random, randomSeed } from "./random.js";
import { writeZip, readZip } from "./zip.js";

export const PAGE_W = 1440;
export const PAGE_H = 2036;
export const MM = PAGE_W / 210.0;
export const PAGE_GAP = 32;
const FORMAT_VERSION = 4000;
const MEDIA_VERSION = 5500;
const PAGE_SIG = ascii("Page for SAMSUNG S-Pen SDK");
const DOC_SIG = ascii("Document for S-Pen SDK");
const PEN_NAME = "com.samsung.android.sdk.pen.pen.preload.InkPen2";
const PEN_ADVANCED = "9;";
const MAX_POINTS = 60000;            // the point count is a u16

export const T_STROKE = 1, T_IMAGE = 3;

export const PAPER = {
  plain: 0,
  "lines-narrow": 1, lines: 2, "lines-wide": 3,
  "grid-narrow": 4, grid: 5, "grid-wide": 6,
  "dots-narrow": 7, dots: 8, "dots-wide": 9,
};

// ---------------------------------------------------------------- primitives
export async function identity(uid, mtime) {
  return sha256(utf8(uid + String(mtime)));
}

function newUuid(rng, mtimeUs, counter) {
  const ts = BigInt(mtimeUs) * 10n + 0x01B21DD213814000n + BigInt(counter);
  const node = rng.getrandbitsBig(48) | (1n << 40n);
  const seq = rng.getrandbits(14);
  const h = (v, n) => v.toString(16).padStart(n, "0");
  const timeLow = ts & 0xffffffffn, timeMid = (ts >> 32n) & 0xffffn;
  const timeHi = ((ts >> 48n) & 0x0fffn) | 0x1000n;
  return `${h(timeLow, 8)}-${h(timeMid, 4)}-${h(timeHi, 4)}-${h(0x80 | (seq >> 8), 2)}${h(seq & 0xff, 2)}-${h(node, 12)}`;
}

/** '#rgb', '#rrggbb', '#aarrggbb' or a number -> ARGB (unsigned) */
export function argb(color) {
  if (typeof color === "number") return color > 0xffffff ? color >>> 0 : (0xff000000 | color) >>> 0;
  let c = String(color).replace(/^#+/, "");
  if (c.length === 3) c = c.split("").map((ch) => ch + ch).join("");
  if (/^[0-9a-fA-F]{6}$/.test(c)) return (0xff000000 | parseInt(c, 16)) >>> 0;
  if (/^[0-9a-fA-F]{8}$/.test(c)) return parseInt(c, 16) >>> 0;
  throw new Error(`bad colour: ${color}`);
}

function frame(ftype, prop, propLen, field, fieldLen, fixed, flex) {
  const headLen = 4 + 2 + 4 + 1 + propLen + 1 + fieldLen;
  const flexOff = headLen + fixed.length;
  const size = flexOff + flex.length;
  return build((w) => {
    w.u32(size).i16(ftype).u32(flex.length ? flexOff : 0);
    w.u8(propLen).uint(prop, propLen).u8(fieldLen).uint(field, fieldLen);
    w.bytes(fixed).bytes(flex);
  });
}

export function sm16(v) {
  if (v < -0x7fff || v > 0x7fff) throw new RangeError("delta out of range");
  return v < 0 ? 0x8000 | -v : v;
}

export function fromSm16(v) {
  return v & 0x8000 ? -(v & 0x7fff) : v;
}

// ---------------------------------------------------------------- object frames
function baseFrame(uid, mtime, bbox, flexFields, flex) {
  const fixed = build((w) => {
    w.u32(FORMAT_VERSION).u16(36).ascii(uid).i64(mtime);
    for (const v of bbox) w.f64(v);
    w.i32(0).u8(0);
  });
  return frame(0, 0x01bf, 2, flexFields, 4, fixed, flex);
}

const SHAPE_BASE_FLEX = build((w) => {
  w.u32(19).u16(1).u32(2).u32(0xff).zeros(9).u32(12).zeros(12);
});

function shapeBaseFrame(magnetic = []) {
  const fixed = build((w) => {
    w.u32(magnetic.length);
    for (const [x, y] of magnetic) w.f64(x).f64(y);
    w.u32(4).zeros(5);
  });
  return frame(6, 0, 1, 0x0c, 1, fixed, SHAPE_BASE_FLEX);
}

function textCommon(margins = [16.0, 10.0, 16.0, 10.0]) {
  const b = build((w) => {
    w.u32(0);                 // empty text
    w.u32(0);                 // no spans
    w.u32(0);                 // no paragraphs
    for (const m of margins) w.f32(m);
    w.u8(0).u16(0);           // gravity, no page text sections
    w.zeros(8);               // object-span flags + reserved
  });
  return build((w) => w.u32(b.length).bytes(b));
}

function textObject(uid, mtime, tc, body) {
  const base = baseFrame(uid, mtime, [0, 0, 0, 0], 0, new Uint8Array(0));
  const shape = shapeBaseFrame();
  const fixed7 = build((w) => w.u32(4).zeros(32).f32(0).u32(0).u8(0));
  const flex7 = body ? concat([tc, Uint8Array.of(2)]) : tc;
  const text = frame(7, 0x04, 1, body ? 0x2001 : 0x0001, 4, fixed7, flex7);
  const box = frame(2, 0, 1, 0, 2, new Uint8Array(0), new Uint8Array(0));
  return concat([base, shape, text, box]);
}

// ---------------------------------------------------------------- public helpers
export class Pen {
  /** width in canvas units (1 mm = 6.857 units on A4) */
  constructor(color = "#1a1a1a", width = 3.0, pressure = 0.6) {
    this.color = color; this.width = Number(width); this.pressure = Number(pressure);
  }

  static mm(color = "#1a1a1a", widthMm = 0.45, pressure = 0.6) {
    return new Pen(color, widthMm * MM, pressure);
  }
}

export class Paper {
  constructor(kind = "dots", color = "#ffffff") {
    if (typeof kind === "string") {
      if (!(kind in PAPER)) throw new Error(`paper must be one of ${Object.keys(PAPER).join(", ")}`);
      kind = PAPER[kind];
    }
    this.kind = kind | 0;
    this.color = argb(color);
  }
}

/** Catmull-Rom through a polyline, about one point per `step` units */
export function densify(pts, step) {
  if (pts.length < 2) return pts.length ? [pts[0], pts[0]] : [];
  const out = [pts[0]];
  const P = [pts[0], ...pts, pts[pts.length - 1]];
  for (let i = 1; i < P.length - 2; i++) {
    const p0 = P[i - 1], p1 = P[i], p2 = P[i + 1], p3 = P[i + 2];
    const seg = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const k = Math.max(1, Math.trunc(seg / step));
    for (let j = 1; j <= k; j++) {
      const t = j / k, t2 = t * t, t3 = t * t * t;
      const c = (n) => 0.5 * (2 * p1[n] + (-p0[n] + p2[n]) * t + (2 * p0[n] - 5 * p1[n] + 4 * p2[n] - p3[n]) * t2 +
        (-p0[n] + 3 * p1[n] - 3 * p2[n] + p3[n]) * t3);
      out.push([c(0), c(1)]);
    }
  }
  return out;
}

/** straight segments with about one point per `step` units */
export function linear(pts, step) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    const k = Math.max(1, Math.trunc(Math.hypot(x1 - x0, y1 - y0) / step));
    for (let j = 1; j <= k; j++) {
      const t = j / k;
      out.push([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t]);
    }
  }
  return out;
}

/** insert points so no delta exceeds the 1/32-unit u16 range */
export function splitLong(pts) {
  const out = [pts[0]];
  for (const [x, y] of pts.slice(1)) {
    const [px, py] = out[out.length - 1];
    const n = Math.floor(Math.max(Math.abs(x - px), Math.abs(y - py)) / 1000) + 1;
    for (let k = 1; k <= n; k++) out.push([px + (x - px) * k / n, py + (y - py) * k / n]);
  }
  return out;
}

/** f64 first x/y, then per point u16 sign-magnitude deltas in 1/32 unit, from the quantized position */
export function encodeCoords(pts) {
  return build((w) => {
    const [x0, y0] = pts[0];
    w.f64(x0).f64(y0);
    let ax = x0, ay = y0;
    for (let i = 1; i < pts.length; i++) {
      const [x, y] = pts[i];
      const dx = roundHalfEven((x - ax) * 32), dy = roundHalfEven((y - ay) * 32);
      ax += dx / 32.0; ay += dy / 32.0;
      w.u16(sm16(dx)).u16(sm16(dy));
    }
  });
}

/** -> [points, bytes used] */
export function decodeCoords(blob, n, o = 0) {
  let x = f64(blob, o), y = f64(blob, o + 8);
  const pts = [[x, y]];
  let p = o + 16;
  for (let i = 0; i < n - 1; i++) {
    x += fromSm16(u16(blob, p)) / 32.0; y += fromSm16(u16(blob, p + 2)) / 32.0; p += 4;
    pts.push([x, y]);
  }
  return [pts, p - o];
}

function encChannel(w, vals, scale) {
  w.f32(vals[0]);
  let acc = Math.fround(vals[0]);
  for (let i = 1; i < vals.length; i++) {
    const d = Math.max(-0x7fff, Math.min(0x7fff, roundHalfEven((vals[i] - acc) * scale)));
    acc += d / scale;
    w.u16(sm16(d));
  }
}

const STROKE_PROPS = 0x0435;   // compressed points, tilt channels, fixed width, ms timestamps, generated
const STROKE_FIELDS = 0x258e;  // advanced id, colour, size, pen-name id, fixed width, particle density, tolerance

function strokeObject(uid, mtime, pts, pen, tilt = 0.8, orient = 0.0) {
  const n = pts.length;
  const ramp = [0.55, 0.75, 0.9];
  const pres = [];
  for (let i = 0; i < n; i++) {
    pres.push(pen.pressure * Math.min(i < 3 ? ramp[i] : 1.0, n - 1 - i < 3 ? ramp[n - 1 - i] : 1.0));
  }
  const fixed = build((w) => {
    w.u16(n).bytes(encodeCoords(pts));
    encChannel(w, pres, 4096.0);
    w.i32(0);
    for (let i = 0; i < n - 1; i++) w.u16(6);
    encChannel(w, new Array(n).fill(tilt), 4096.0);
    encChannel(w, new Array(n).fill(orient), 4096.0);
    w.u8(2).u8(0);
  });
  const width = pen.width;
  const style = build((w) => w.i32(1).u32(argb(pen.color)).f32(width).i32(0).f32(width).i32(1).f32(0.33));
  const stroke = frame(1, STROKE_PROPS, 2, STROKE_FIELDS, 4, fixed, style);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) {
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  const bbox = [x0, y0, x1, y1];
  const base = baseFrame(uid, mtime, bbox, 0x6000, build((w) => w.i64(mtime).u32(PAGE_W).u32(PAGE_H)));
  return [concat([base, stroke]), bbox];
}

export function fillImageEffect(mediaId) {
  const body = build((w) => {
    w.u8(2).u8(0).i32(mediaId);
    w.zeros(16);                       // stretch offsets
    w.zeros(8).f32(100.0).f32(100.0);  // tile offsets and scales (percent)
    w.zeros(4);                        // transparency
    w.u8(0);                           // rotatable
    w.zeros(16).u32(PAGE_W);           // nine-patch rectangle (empty) and width
  });
  return build((w) => w.u32(body.length - 1).bytes(body));
}

function imageObject(uid, mtime, box, mediaId) {
  const [L, T, R, B] = box;
  const cx = (L + R) / 2, cy = (T + B) / 2;
  const base = baseFrame(uid, mtime, box, 0xe000, build((w) => w.i64(mtime).u32(PAGE_W).u32(PAGE_H).u8(2)));
  const shape = shapeBaseFrame([[cx, T], [R, cy], [cx, B], [L, cy]]);
  const path = build((w) => {
    w.u32(5);
    for (const [cmd, x, y] of [[1, L, T], [2, R, T], [2, R, B], [2, L, B]]) w.u8(cmd).f64(x).f64(y);
    w.u8(6);
  });
  const fixed7 = build((w) => {
    w.u32(4).f64(L).f64(T).f64(R).f64(B).f32(0).u32(path.length).bytes(path).u8(0);
  });
  const shape7 = frame(7, 0, 1, 0x20, 4, fixed7, fillImageEffect(mediaId));
  const image3 = frame(3, 0, 1, 0, 4, new Uint8Array(0), new Uint8Array(0));
  return concat([base, shape, shape7, image3]);
}

export function imageSize(data) {
  const be16 = (o) => (data[o] << 8) | data[o + 1];
  const be32 = (o) => ((data[o] << 24) | (data[o + 1] << 16) | (data[o + 2] << 8) | data[o + 3]) >>> 0;
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return [be32(16), be32(20)];
  if (data[0] === 0xff && data[1] === 0xd8) {
    let o = 2;
    while (o < data.length - 9) {
      if (data[o] !== 0xff) { o++; continue; }
      const m = data[o + 1];
      if (m === 0xc0 || m === 0xc1 || m === 0xc2) return [be16(o + 7), be16(o + 5)];
      o += 2 + be16(o + 2);
    }
  }
  throw new Error("only PNG and JPEG images are supported");
}

function rgbToHsv(r, g, b) {
  const maxc = Math.max(r, g, b), minc = Math.min(r, g, b);
  const v = maxc;
  if (minc === maxc) return [0.0, 0.0, v];
  const s = (maxc - minc) / maxc;
  const rc = (maxc - r) / (maxc - minc), gc = (maxc - g) / (maxc - minc), bc = (maxc - b) / (maxc - minc);
  let h;
  if (r === maxc) h = bc - gc;
  else if (g === maxc) h = 2.0 + rc - bc;
  else h = 4.0 + gc - rc;
  h = h / 6.0;
  h = h % 1.0;
  if (h < 0) h += 1.0;
  if (h === 0) h = 0;   // Python's float modulo never returns -0.0
  return [h, s, v];
}

// ---------------------------------------------------------------- note builder
export class Page {
  constructor(note, paper) {
    this.note = note; this.paper = paper;
    this.items = [];   // ["stroke", pts, pen] | ["image", box, mediaIndex]
  }

  _scale(v) { return this.note.unit === "mm" ? v * MM : v; }

  /** points: [[x, y], ...]. A single point becomes a dot. */
  addStroke(points, pen = null, smooth = true) {
    let pts = points.map(([x, y]) => [this._scale(x), this._scale(y)]);
    if (!pts.length) return this;
    if (pts.length === 1) pts = [pts[0], [pts[0][0] + 0.3, pts[0][1] + 0.3]];
    // Samsung Notes draws a smooth curve through the stored points, so sparse points turn straight
    // edges into arcs. Unsmoothed strokes get evenly spaced points along each straight segment.
    pts = smooth ? densify(pts, 1.5) : linear(pts, 2.0);
    pts = splitLong(pts);
    for (let i = 0; i < pts.length; i += MAX_POINTS - 1) {
      const part = pts.slice(i, i + MAX_POINTS);
      if (part.length > 1 || i === 0) this.items.push(["stroke", part, pen || this.note.pen]);
    }
    return this;
  }

  /** image: PNG or JPEG bytes; h defaults to the image's aspect ratio */
  addImage(data, x, y, w, h = null, name = "image") {
    const isPng = data[0] === 0x89 && data[1] === 0x50;
    const [iw, ih] = imageSize(data);
    if (h === null) h = w * ih / iw;
    const box = [this._scale(x), this._scale(y), this._scale(x + w), this._scale(y + h)];
    const idx = this.note._addMedia(data, name + (isPng ? ".png" : ".jpg"));
    this.items.push(["image", box, idx]);
    return this;
  }
}

export class Note {
  /** options: paper (Paper or name), pen (Pen), unit ('px' or 'mm'), seed (integer), mtime (microseconds) */
  constructor({ paper = "dots", pen = null, unit = "px", seed = null, mtime = null } = {}) {
    if (unit !== "px" && unit !== "mm") throw new Error("unit must be 'px' or 'mm'");
    this.paper = paper instanceof Paper ? paper : new Paper(paper);
    this.pen = pen || new Pen();
    this.unit = unit;
    this.pages = [];
    this.media = [];
    this._seed = seed !== null && seed !== undefined ? seed : randomSeed();
    this.mtime = mtime !== null && mtime !== undefined ? mtime : Date.now() * 1000;
    this._ids = 0;
    this._rng = new Random(this._seed);
  }

  _uid() {
    this._ids += 1;
    return newUuid(this._rng, this.mtime, this._ids);
  }

  addPage(paper = null) {
    const p = new Page(this, paper === null ? this.paper : paper instanceof Paper ? paper : new Paper(paper));
    this.pages.push(p);
    return p;
  }

  _addMedia(data, name) {
    this.media.push([name, data]);
    return this.media.length - 1;
  }

  async _pageBytes(page, mediaIds) {
    const mtime = this.mtime;
    const objs = [], hashes = [], boxes = [];
    for (const [kind, a, b] of page.items) {
      const uid = this._uid();
      let payload, bbox, otype;
      if (kind === "stroke") {
        [payload, bbox] = strokeObject(uid, mtime, a, b);
        otype = T_STROKE;
      } else {
        payload = imageObject(uid, mtime, a, mediaIds[b]); bbox = a;
        otype = T_IMAGE;
      }
      const h = await identity(uid, mtime);
      objs.push(build((w) => w.u8(otype).u16(0).u32(payload.length + 32).bytes(payload).bytes(h)));
      hashes.push(h); boxes.push(bbox);
    }
    const pageUid = this._uid(), layerUid = this._uid();
    let fields = 0;
    const flexW = new ByteWriter();
    if (boxes.length) {
      fields |= 1;
      flexW.f64(Math.min(...boxes.map((b) => b[0]))).f64(Math.min(...boxes.map((b) => b[1])));
      flexW.f64(Math.max(...boxes.map((b) => b[2]))).f64(Math.max(...boxes.map((b) => b[3])));
    }
    fields |= (1 << 4) | (1 << 5) | (1 << 6);
    flexW.i32(2).u32(page.paper.color).i32(PAGE_W);
    if (page.paper.kind) {
      fields |= 1 << 9;
      flexW.i32(page.paper.kind);
    }
    const flex = flexW.result();
    const fixed = build((w) => {
      w.u32(0).u32(PAGE_W).u32(PAGE_H).u32(0).u32(0).str16(pageUid).i64(mtime).u32(FORMAT_VERSION).u32(FORMAT_VERSION);
    });
    const masks = build((w) => w.u8(4).u32(0).u8(4).u32(fields));
    const flexOff = 8 + masks.length + fixed.length;
    const layerOff = flexOff + flex.length;
    const header = build((w) => w.u32(layerOff).u32(flexOff).bytes(masks).bytes(fixed).bytes(flex));
    const frameStart = layerOff + 4;
    const lflex = build((w) => w.str16(layerUid).i64(mtime));
    const lfixed = build((w) => w.u32(0));
    const lsize = 8 + 2 + 2 + lfixed.length + lflex.length;
    const lframe = build((w) => w.u32(lsize).u32(frameStart + 12 + lfixed.length).u8(1).u8(2).u8(1).u8(0x18)
      .bytes(lfixed).bytes(lflex));
    const lhash = await sha256(concat([...hashes, await identity(layerUid, mtime)]));
    const phash = await sha256(concat([lhash, await identity(pageUid, mtime)]));
    const data = concat([header, build((w) => w.u16(1).u16(0)), lframe, build((w) => w.u32(objs.length)), ...objs,
      lhash, phash, PAGE_SIG]);
    return [pageUid, phash, data];
  }

  async _noteBytes(nPages) {
    const mtime = this.mtime;
    const title = textObject(this._uid(), mtime, textCommon([15.0, 0.0, 15.0, 0.0]), false);
    const body = textObject(this._uid(), mtime, textCommon(), true);
    const height = nPages * PAGE_H + (nPages - 1) * PAGE_GAP;
    const fixed = build((w) => {
      w.u32(FORMAT_VERSION).str16("").u32(1).i64(mtime).i64(mtime);
      w.u32(PAGE_W).u32(height).u32(0).u32(PAGE_GAP).u32(FORMAT_VERSION);
      w.u32(title.length).bytes(title).u32(body.length).bytes(body).u32(PAGE_W).u32(PAGE_H);
    });
    const strings = build((w) => w.u16(2).u32(1).str16(PEN_ADVANCED).u32(0).str16(PEN_NAME));
    const pen = this.pen;
    const c = argb(pen.color);
    const [h, s, v] = rgbToHsv(((c >>> 16) & 255) / 255, ((c >>> 8) & 255) / 255, (c & 255) / 255);
    const penBlock = build((w) => {
      w.str16(PEN_NAME).f32(pen.width).u32(c).u32(1).str16("");
      w.u32(0).i32(9).i32(1).f32(0.0).u32(1);
      w.f32(h * 360.0).f32(s).f32(v);
      w.u32(0x00200100).u32(0).u32(0).f32(1.0);
    });
    const flex = build((w) => {
      w.i32(0).i32(-1).i64(0);
      w.u32(strings.length).bytes(strings).i32(0);
      w.u32(penBlock.length + 4).bytes(penBlock).i32(2).i32(2);
    });
    const fields = (1 << 7) | (1 << 9) | (1 << 10) | (1 << 11) | (1 << 15) | (1 << 18) | (1 << 19);
    const masks = build((w) => w.u8(4).u32(8).u8(4).u32(fields));
    const flexOff = 4 + masks.length + fixed.length;
    const data = build((w) => w.u32(flexOff).bytes(masks).bytes(fixed).bytes(flex));
    return [concat([data, await sha256(data)]), height];
  }

  _endTag(height) {
    const m = this.mtime;
    const b = build((w) => {
      w.u32(FORMAT_VERSION).str16("").i64(m).u32(0).str16("");
      w.u32(PAGE_W).f32(height).str16("").i32(-1).i32(-1).str16("");
      w.u32(FORMAT_VERSION).i64(m).i32(0).u16(0).u16(0).str16("");
      w.u32(0).u32(0).i64(m).i64(m).i64(0).str16("");
      w.i32(2).i32(2).i64(-1).i32(0).i32(0).u32(0).bytes(DOC_SIG);
    });
    return build((w) => w.u16(b.length).bytes(b));
  }

  /** the uncompressed archive members, in order: [[name, data, deflate], ...] */
  async members() {
    if (!this.pages.length) this.addPage();
    this._rng = new Random(this._seed);
    this._ids = 0;
    const mtime = this.mtime;
    const mediaIds = this.media.map((_, i) => i);
    const mediaFiles = [];
    const records = new ByteWriter();
    for (let i = 0; i < this.media.length; i++) {
      const [name, data] = this.media[i];
      const fname = `${mediaIds[i]}@${name}`;
      mediaFiles.push(["media/" + fname, data]);
      const rec = build((w) => w.u32(mediaIds[i]).str16(fname));
      const digest = ascii(hex(await sha256(data)));
      // reference count, time, attached flag (1 = file present; 0 makes Samsung Notes skip the image)
      const full = concat([rec, digest, build((w) => w.u16(1).i64(mtime).u8(1))]);
      records.u32(full.length).bytes(full);
    }
    const mediaInfo = concat([build((w) => w.u32(MEDIA_VERSION).u16(this.media.length)), records.result(), ascii("EOFX")]);
    // Samsung Notes keeps an empty spare page at the end of every note and does not show it, so
    // without one the last real page would be hidden.
    const spare = new Page(this, this.pages[this.pages.length - 1].paper);
    const pages = [];
    for (const p of [...this.pages, spare]) pages.push(await this._pageBytes(p, mediaIds));
    const [note, height] = await this._noteBytes(pages.length);
    const endTag = this._endTag(height);
    const pageIds = build((w) => {
      w.bytes(note.subarray(note.length - 32)).u16(pages.length);
      for (const [uid, h] of pages) w.str16(uid).bytes(h);
    });
    const entries = [["pageIdInfo.dat", pageIds, true]];
    for (const [uid, , d] of pages) entries.push([uid + ".page", d, true]);
    entries.push(["media/mediaInfo.dat", mediaInfo, true]);
    for (const [n, d] of mediaFiles) entries.push([n, d, false]);
    entries.push(["note.note", note, true], ["end_tag.bin", endTag, true]);
    return { entries, endTag };
  }

  /** the complete .sdocx file */
  async toBytes() {
    const { entries, endTag } = await this.members();
    const zip = await writeZip(entries, new Date(this.mtime / 1000));
    return concat([zip, endTag]);
  }
}

// ---------------------------------------------------------------- reading
class Obj {
  constructor(type, payload, hash, children) {
    this.type = type; this.payload = payload; this.hash = hash; this.children = children;
  }

  serialize() {
    const head = build((w) => w.u8(this.type).u16(this.children.length).u32(this.payload.length + 32));
    return concat([head, this.payload, this.hash, ...this.children.map((c) => c.serialize())]);
  }

  *walk() {
    yield this;
    for (const c of this.children) yield* c.walk();
  }

  base() {
    const p = this.payload;
    if (i16(p, 4) !== 0 || u16(p, 22) !== 36) throw new Error("unexpected base frame");
    let uid = "";
    for (let i = 24; i < 60; i++) uid += String.fromCharCode(p[i]);
    return [uid, i64(p, 60)];
  }

  frames() {
    let o = 0;
    const out = [];
    while (o < this.payload.length) {
      const size = u32(this.payload, o);
      if (size < 12 || o + size > this.payload.length) throw new Error("bad frame size");
      out.push([o, size, i16(this.payload, o + 4)]);
      o += size;
    }
    return out;
  }
}

function parseObj(d, o, depth = 0) {
  if (depth > 64) throw new Error("objects nested too deeply");
  const t = d[o], nch = u16(d, o + 1), size = u32(d, o + 3);
  if (size < 32 || o + 7 + size > d.length) throw new Error(`object record out of range at ${o}`);
  const payload = d.subarray(o + 7, o + 7 + size - 32);
  const h = d.subarray(o + 7 + size - 32, o + 7 + size);
  o += 7 + size;
  const kids = [];
  for (let i = 0; i < nch; i++) {
    const [k, no] = parseObj(d, o, depth + 1);
    kids.push(k); o = no;
  }
  return [new Obj(t, payload, h, kids), o];
}

function readMasks(d, o) {
  const pn = d[o];
  const prop = uintLE(d, o + 1, Math.min(pn, 6)); o += 1 + pn;
  const fn = d[o];
  const field = uintLE(d, o + 1, Math.min(fn, 6)); o += 1 + fn;
  return [prop, field, o];
}

const bit = (v, b) => Math.floor(v / 2 ** b) % 2 === 1;

class Layer {
  constructor(frame, objects, hash) { this.frame = frame; this.objects = objects; this.hash = hash; }

  identityFields(frameOffset) {
    const f = this.frame;
    const [, field] = readMasks(f, 8);
    let o = u32(f, 4) - frameOffset;
    let uid = null, mt = null;
    for (let b = 0; b < 7; b++) {
      if (!bit(field, b)) continue;
      if (b === 0) o += 1;
      else if (b === 1 || b === 5) o += 4;
      else if (b === 2) o = readStr16(f, o)[1];
      else if (b === 3) [uid, o] = readStr16(f, o);
      else if (b === 4) { mt = i64(f, o); o += 8; }
      else if (b === 6) o += 4 + u32(f, o);
    }
    return [uid, mt];
  }
}

export class PageData {
  constructor(header, current, layers, hash, trailer) {
    this.header = header; this.current = current; this.layers = layers; this.hash = hash; this.trailer = trailer;
  }

  static parse(d) {
    const lo = u32(d, 0);
    const nl = u16(d, lo), cur = u16(d, lo + 2);
    let o = lo + 4;
    const layers = [];
    for (let i = 0; i < nl; i++) {
      const hs = u32(d, o);
      const fr = d.subarray(o, o + hs); o += hs;
      const n = u32(d, o); o += 4;
      const objs = [];
      for (let k = 0; k < n; k++) {
        const [ob, no] = parseObj(d, o);
        objs.push(ob); o = no;
      }
      layers.push(new Layer(fr, objs, d.subarray(o, o + 32))); o += 32;
    }
    const page = new PageData(d.subarray(0, lo), cur, layers, d.subarray(o, o + 32), d.subarray(o + 32));
    if (!equal(page.trailer, PAGE_SIG)) throw new Error("page signature missing");
    return page;
  }

  serialize() {
    const parts = [this.header, build((w) => w.u16(this.layers.length).u16(this.current))];
    for (const L of this.layers) {
      parts.push(L.frame, build((w) => w.u32(L.objects.length)));
      for (const ob of L.objects) parts.push(ob.serialize());
      parts.push(L.hash);
    }
    parts.push(this.hash, this.trailer);
    return concat(parts);
  }

  head() {
    const h = this.header;
    const [, , o] = readMasks(h, 8);
    const w = u32(h, o + 4), hgt = u32(h, o + 8);
    const [uid, o2] = readStr16(h, o + 20);
    return { width: w, height: hgt, uuid: uid, mtime: i64(h, o2) };
  }

  _layerOffsets() {
    const offs = [];
    let o = this.header.length + 4;
    for (const L of this.layers) {
      offs.push(o);
      o += L.frame.length + 4 + L.objects.reduce((a, ob) => a + ob.serialize().length, 0) + 32;
    }
    return offs;
  }

  async checkHashes() {
    const bad = [], lh = [];
    const offs = this._layerOffsets();
    for (let i = 0; i < this.layers.length; i++) {
      const L = this.layers[i];
      const hs = [];
      for (const ob of L.objects) {
        for (const x of ob.walk()) {
          const [uid, mt] = x.base();
          if (!equal(await identity(uid, mt), x.hash)) bad.push("object " + uid);
          hs.push(x.hash);
        }
      }
      const [uid, mt] = L.identityFields(offs[i]);
      if (uid === null || mt === null || !equal(await sha256(concat([...hs, await identity(uid, mt)])), L.hash)) {
        bad.push(`layer ${uid}`);
      }
      lh.push(L.hash);
    }
    const hd = this.head();
    if (!equal(await sha256(concat([...lh, await identity(hd.uuid, hd.mtime)])), this.hash)) bad.push("page " + hd.uuid);
    return bad;
  }
}

function frameHeader(p, o) {
  const size = u32(p, o), flex = u32(p, o + 6);
  const [prop, field, fixed] = readMasks(p, o + 10);
  return [size, flex, prop, field, fixed];
}

/** stroke object -> {points, pressure, color '#rrggbb', alpha, width} (canvas units) */
export function decodeStroke(ob) {
  const p = ob.payload;
  const fr = ob.frames();
  if (fr.length < 2 || fr[1][2] !== 1) throw new Error("not a stroke");
  const so = fr[1][0];
  const [size, flex, prop, field, fo] = frameHeader(p, so);
  let o = fo;
  const n = u16(p, o); o += 2;
  let pts = [], pres = [];
  if (n) {
    if (prop % 2 === 1) {
      const [pp, used] = decodeCoords(p, n, o);
      pts = pp; o += used;
      let v = f32(p, o); o += 4; pres = [v];
      for (let i = 0; i < n - 1; i++) { v += fromSm16(u16(p, o)) / 4096.0; o += 2; pres.push(v); }
    } else {
      for (let i = 0; i < n; i++) pts.push([f64(p, o + 16 * i), f64(p, o + 16 * i + 8)]);
      o += 16 * n;
      for (let i = 0; i < n; i++) pres.push(f32(p, o + 4 * i));
    }
  }
  const style = flex ? p.subarray(so + flex, so + size) : new Uint8Array(0);
  let color = null, alpha = null, width = null;
  let k = 0;
  for (let b = 0; b < 26; b++) {
    if (!bit(field, b)) continue;
    if (b === 2) { const c = u32(style, k); color = "#" + (c & 0xffffff).toString(16).padStart(6, "0"); alpha = c >>> 24; }
    if (b === 3) width = f32(style, k);
    if ([0, 1, 2, 3, 7, 8, 10, 13].includes(b)) k += 4;
    else break;
  }
  return { points: pts, pressure: pres, color, alpha, width };
}

export class SdocxFile {
  constructor(data, zip) {
    this.raw = data;
    this.zip = zip;
    this.tail = zip.tail;
  }

  static async open(data) {
    if (data instanceof ArrayBuffer) data = new Uint8Array(data);
    const zip = await readZip(data);
    return new SdocxFile(data, zip);
  }

  names() { return this.zip.names(); }

  read(name) { return this.zip.read(name); }

  async pageIds() {
    const d = await this.read("pageIdInfo.dat");
    if (!d) throw new Error("pageIdInfo.dat missing: this is not a Samsung Notes file");
    const n = u16(d, 32);
    let o = 34;
    const out = [];
    for (let i = 0; i < n; i++) {
      const [pid, no] = readStr16(d, o);
      out.push([pid, d.subarray(no, no + 32)]); o = no + 32;
    }
    return [d.subarray(0, 32), out];
  }

  async pages() {
    const [, ids] = await this.pageIds();
    const out = [];
    for (const [pid] of ids) {
      const d = await this.read(pid + ".page");
      if (!d) throw new Error("missing page " + pid);
      out.push([pid, PageData.parse(d)]);
    }
    return out;
  }
}

/** all strokes of a .sdocx: [{width, height, strokes: [decodeStroke result, ...]}, ...] per page */
export async function readStrokes(data) {
  const f = await SdocxFile.open(data);
  const out = [];
  for (const [, pg] of await f.pages()) {
    const hd = pg.head();
    const strokes = [];
    for (const L of pg.layers) {
      for (const top of L.objects) {
        for (const ob of top.walk()) {
          if (ob.type !== T_STROKE) continue;
          try { strokes.push(decodeStroke(ob)); } catch (err) { /* not a readable stroke: skip it */ }
        }
      }
    }
    out.push({ width: hd.width, height: hd.height, strokes,
      objects: pg.layers.reduce((n, L) => n + L.objects.length, 0) });
  }
  // drop the empty spare page Samsung Notes keeps at the end (it is not shown in the app)
  if (out.length > 1 && out[out.length - 1].objects === 0) out.pop();
  return out.map(({ width, height, strokes }) => ({ width, height, strokes }));
}

/** structural and integrity check; resolves to a list of problems (empty = ok) */
export async function verify(data) {
  const f = await SdocxFile.open(data);
  const bad = [];
  const note = await f.read("note.note");
  if (!note || !equal(await sha256(note.subarray(0, note.length - 32)), note.subarray(note.length - 32))) {
    bad.push("note.note hash");
  }
  const [nh, ids] = await f.pageIds();
  if (note && !equal(nh, note.subarray(note.length - 32))) bad.push("pageIdInfo note hash");
  for (const [pid, h] of ids) {
    const d = await f.read(pid + ".page");
    if (!d) { bad.push("missing page " + pid); continue; }
    const pg = PageData.parse(d);
    if (!equal(pg.serialize(), d)) bad.push(`page ${pid} does not re-serialize`);
    if (!equal(pg.hash, h)) bad.push("pageIdInfo hash for " + pid);
    bad.push(...(await pg.checkHashes()));
    for (const L of pg.layers) for (const top of L.objects) for (const ob of top.walk()) if (ob.type === T_STROKE) decodeStroke(ob);
  }
  const mi = await f.read("media/mediaInfo.dat");
  if (mi) {
    if (!endsWith(mi, ascii("EOFX"))) bad.push("mediaInfo.dat trailer");
    else {
      const n = u16(mi, 4);
      let o = 6;
      for (let i = 0; i < n; i++) {
        const size = u32(mi, o);
        const body = mi.subarray(o + 4, o + 4 + size); o += 4 + size;
        const [name, q] = readStr16(body, 4);
        const md = await f.read("media/" + name);
        if (!md) bad.push("missing media " + name);
        else if (!(body[q] === 0 && body[q + 1] === 0) && !equal(body.subarray(q, q + 64), ascii(hex(await sha256(md))))) {
          bad.push("media hash " + name);
        }
      }
    }
  }
  const et = await f.read("end_tag.bin");
  if (!et || !endsWith(et, DOC_SIG) || u16(et, 0) !== et.length - 2) bad.push("end_tag.bin");
  if (f.tail.length && (!endsWith(f.tail, DOC_SIG) || u16(f.tail, 0) !== f.tail.length - 2)) bad.push("appended end tag");
  return bad;
}
