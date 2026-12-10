// Handwriting for the page itself. Headings, margin notes, arrows, ticks and the note in the hero are
// drawn as real strokes by the same fonts and layout code the app uses, then written out like a pen
// would write them. Purely presentational: every element keeps its plain text for screen readers and
// for browsers without JavaScript.

import { Font, BUILTIN } from "./fonts.js";
import { layoutText } from "./layout.js";
import { Random } from "./random.js";
import { svgStrokes } from "./vector.js";

const NS = "http://www.w3.org/2000/svg";
const stillMotion = matchMedia("(prefers-reduced-motion: reduce)");
const canAnimate = () => !stillMotion.matches && typeof Element.prototype.animate === "function";

const num = (v, fallback) => (v === undefined || v === "" || Number.isNaN(Number(v)) ? fallback : Number(v));

function make(name, attrs = {}) {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

function newSvg(w, h, viewBox) {
  return make("svg", {
    width: Math.ceil(w), height: Math.ceil(h), viewBox: viewBox.map((v) => +v.toFixed(2)).join(" "),
    "aria-hidden": "true", focusable: "false", class: "ink-svg",
  });
}

const fonts = new Map();
function loadFont(name) {
  const key = name in BUILTIN ? name : "script";
  if (!fonts.has(key)) {
    fonts.set(key, fetch(new URL(`../fonts/${BUILTIN[key].file}`, import.meta.url))
      .then((r) => { if (!r.ok) throw new Error("font not available"); return r.json(); })
      .then((d) => new Font(d)));
  }
  return fonts.get(key);
}

// ------------------------------------------------------------------ strokes
function polyLength(pts) {
  let n = 0;
  for (let i = 1; i < pts.length; i++) n += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return n;
}

function bounds(strokes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of strokes) for (const [x, y] of s.points) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return Number.isFinite(x0) ? { x0, y0, x1, y1 } : { x0: 0, y0: 0, x1: 0, y1: 0 };
}

/** append strokes {points, width, tone} to a group; returns them in writing order, ready for write() */
function addStrokes(g, strokes) {
  const items = [];
  for (const s of strokes) {
    if (!s.points.length) continue;
    const pts = s.points.length > 1 ? s.points : [s.points[0], [s.points[0][0] + 0.1, s.points[0][1] + 0.1]];
    const path = make("path", {
      d: "M" + pts.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join("L"),
      "stroke-width": s.width.toFixed(2),
    });
    if (s.tone) path.setAttribute("class", `tone-${s.tone}`);
    g.append(path);
    items.push({ path, len: Math.max(polyLength(pts), 0.2), width: s.width, from: pts[0], to: pts[pts.length - 1], tag: s.tag });
  }
  return items;
}

/**
 * Write the items one after another: each stroke takes time in proportion to its length and the pen
 * needs a moment to travel to the next one. Returns {end, anims}; every item gets .at and .until (ms).
 */
function write(items, total, delay = 0) {
  const out = { end: delay, anims: [] };
  if (!canAnimate() || !items.length) return out;
  let ink = 0, air = 0;
  const hop = (i) => Math.hypot(items[i].from[0] - items[i - 1].to[0], items[i].from[1] - items[i - 1].to[1]);
  items.forEach((it, i) => { ink += it.len; if (i) air += hop(i); });
  const speed = (ink + air / 3) / Math.max(total, 1);
  let t = delay;
  items.forEach((it, i) => {
    if (i) t += Math.min(hop(i) / (speed * 3), 220);
    const dur = Math.max(it.len / speed, 24);
    const dash = `${it.len.toFixed(2)} ${(it.len + it.width * 4).toFixed(2)}`;
    out.anims.push(it.path.animate(
      [{ strokeDasharray: dash, strokeDashoffset: it.len + it.width * 2 }, { strokeDasharray: dash, strokeDashoffset: 0 }],
      { duration: dur, delay: t, fill: "backwards", easing: "linear" }));
    it.at = t;
    t += dur;
    it.until = t;
  });
  out.end = t;
  return out;
}

/** a quick wavering line from (x0, y) to (x1, y), the way a pen underlines */
function waver(x0, x1, y, rng, amp) {
  const n = Math.max(5, Math.round(Math.abs(x1 - x0) / 16));
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    pts.push([x0 + (x1 - x0) * t, y - Math.sin(t * Math.PI) * amp * 0.7 + rng.gauss(0, amp * 0.16)]);
  }
  return pts;
}

// ------------------------------------------------------------------ handwritten text
function drawText(el, font) {
  const cs = getComputedStyle(el);
  const size = parseFloat(cs.fontSize) * num(el.dataset.size, 0.72);
  const pen = size * num(el.dataset.pen, 0.075);
  const leading = num(el.dataset.leading, 1.85);
  const seed = num(el.dataset.seed, 7);
  const inline = cs.display.startsWith("inline");
  let avail = el.clientWidth;
  if (inline) {
    const host = el.parentElement, hs = getComputedStyle(host);
    avail = host.clientWidth - parseFloat(hs.paddingLeft) - parseFloat(hs.paddingRight);
  }
  if (!(avail > 0)) return null;

  let label = el.querySelector(":scope > .hand-text");
  if (!label) {
    label = document.createElement("span");
    label.className = "hand-text";
    label.textContent = el.textContent.replace(/\s+/g, " ").trim();
    el.textContent = "";
    el.append(label);
  }
  const { pages } = layoutText(label.textContent, font, {
    size, pen, pageW: Math.max(avail, size * 2), pageH: 1e7, margin: 0, lineHeight: leading,
    jitter: num(el.dataset.jitter, 0.6), slant: num(el.dataset.slant, 0),
  }, seed);
  const strokes = pages[0];
  if (!strokes.length) return null;
  const b = bounds(strokes);
  const firstBase = size * leading;
  const rows = Math.max(1, Math.round((b.y1 - b.y0) / (size * leading)));
  const lastBase = firstBase + (rows - 1) * size * leading;

  if (el.dataset.underline !== undefined) {
    const rng = new Random(seed + 11);
    const y = lastBase + size * 0.3;
    const amp = size * 0.07;
    const pts = waver(b.x0 - size * 0.04, b.x1 + size * 0.1, y, rng, amp);
    const back = waver(b.x1 + size * 0.02, b.x0 + (b.x1 - b.x0) * 0.3, y + amp * 2.6, rng, amp).slice(1);
    strokes.push({ points: [...pts, ...back], width: pen * 0.9, tone: el.dataset.underline || "red" });
  }
  const bb = bounds(strokes);
  const pad = pen;
  const w = bb.x1 - bb.x0 + 2 * pad, h = bb.y1 - bb.y0 + 2 * pad;
  const svg = newSvg(w, h, [bb.x0 - pad, bb.y0 - pad, w, h]);
  svg.style.verticalAlign = `${(lastBase - bb.y1 - pad).toFixed(1)}px`;
  const items = addStrokes(svg, strokes);
  el.querySelector(":scope > svg")?.remove();
  el.append(svg);
  el.classList.add("is-inked");
  return { svg, items };
}

// ------------------------------------------------------------------ arrows and ticks
/** data-arrow="x,y x,y x,y": start, control and end point of the curve in percent of the element's box */
function drawArrow(el) {
  const w = el.clientWidth, h = el.clientHeight;
  if (!w || !h) return null;
  const p = el.dataset.arrow.trim().split(/\s+/).map((q) => q.split(",").map(Number));
  if (p.length !== 3 || p.some((q) => q.length !== 2 || q.some(Number.isNaN))) return null;
  const [a, c, e] = p.map(([x, y]) => [x * w / 100, y * h / 100]);
  const rng = new Random(num(el.dataset.seed, 3));
  const pen = num(el.dataset.pen, 1.6);
  const n = 20, curve = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    const wob = i && i < n ? rng.gauss(0, 0.5) : 0;
    curve.push([u * u * a[0] + 2 * u * t * c[0] + t * t * e[0] + wob, u * u * a[1] + 2 * u * t * c[1] + t * t * e[1] + wob]);
  }
  const back = curve[n - 3];
  const dir = Math.atan2(e[1] - back[1], e[0] - back[0]);
  const len = Math.min(15, Math.max(8, Math.hypot(e[0] - a[0], e[1] - a[1]) * 0.16));
  const barb = (off, k) => [e[0] - Math.cos(dir + off) * len * k, e[1] - Math.sin(dir + off) * len * k];
  const strokes = [
    { points: curve, width: pen },
    { points: [barb(0.5, 1), e, barb(-0.42, 0.9)], width: pen },
  ];
  const svg = newSvg(w, h, [0, 0, w, h]);
  const items = addStrokes(svg, strokes);
  el.textContent = "";
  el.append(svg);
  return { svg, items };
}

function drawTick(el) {
  const s = el.clientHeight || 18;
  const rng = new Random(num(el.dataset.seed, 5));
  const j = () => rng.gauss(0, s * 0.025);
  const pts = [[0.1, 0.52], [0.24, 0.7], [0.36, 0.86], [0.5, 0.6], [0.7, 0.32], [0.96, 0.06]].map(([x, y]) => [x * s + j(), y * s + j()]);
  const svg = newSvg(s, s, [0, 0, s, s]);
  const items = addStrokes(svg, [{ points: pts, width: Math.max(1.3, s * 0.1) }]);
  el.textContent = "";
  el.append(svg);
  return { svg, items };
}

// ------------------------------------------------------------------ specimens
/** the sample sheet in miniature: every character twice, each in its own box on a guide line */
function drawSheetSpecimen(el, font) {
  const W = el.clientWidth;
  if (!W) return null;
  const chars = (el.dataset.chars || "a b g k R 7").split(" ");
  const cols = W < 620 ? Math.min(3, chars.length) : chars.length;
  const rowsN = Math.ceil(chars.length / cols);
  const pairW = W / cols;
  const box = Math.min(pairW * 0.43, 78);
  const labelH = 16, rowH = box + labelH + 14;
  const H = rowsN * rowH;
  const svg = newSvg(W, H, [0, 0, W, H]);
  const frame = make("g", { class: "spec-frame" });
  const guide = make("g", { class: "spec-guide" });
  const inkG = make("g");
  svg.append(frame, guide, inkG);
  const rng = new Random(num(el.dataset.seed, 21));
  const strokes = [];
  const pen = Math.max(1.2, box * 0.03);
  chars.forEach((ch, i) => {
    const x = (i % cols) * pairW, y = Math.floor(i / cols) * rowH;
    const t = make("text", { x: x + 1, y: y + 11, class: "spec-char" });
    t.textContent = ch;
    svg.append(t);
    for (let k = 0; k < 2; k++) {
      const bx = x + k * (box + 5) + 0.5, by = y + labelH + 0.5;
      frame.append(make("rect", { x: bx, y: by, width: box, height: box }));
      const base = by + box * 0.7;
      guide.append(make("line", { x1: bx + 3, y1: base, x2: bx + box - 3, y2: base }));
      const g = font.glyph(ch, rng);
      if (!g) continue;
      const [adv, gs] = g;
      const sc = box * 0.4 / font.cap * (1 + rng.gauss(0, 0.07));
      const rot = rng.gauss(0, 0.07), cs = Math.cos(rot), sn = Math.sin(rot);
      const ox = bx + (box - adv * sc) / 2 + rng.gauss(0, box * 0.03), oy = base + rng.gauss(0, box * 0.02);
      const lean = rng.gauss(0.08, 0.08);
      for (const s of gs) {
        strokes.push({
          points: s.map(([px, py]) => {
            const gx = px * sc, gy = py * sc;
            const rx = gx * cs - gy * sn, ry = gx * sn + gy * cs;
            return [ox + rx - ry * lean, oy + ry];
          }),
          width: pen,
        });
      }
    }
  });
  const items = addStrokes(inkG, strokes);
  el.textContent = "";
  el.append(svg);
  return { svg, items };
}

/** line art the way a pen plotter draws it: one long damped pendulum curve, a single stroke */
function drawPlotterSpecimen(el) {
  const W = el.clientWidth;
  if (!W) return null;
  const H = Math.round(Math.min(W * 0.8, 300));
  const ry = H / 2 - 4, rx = Math.min(W / 2 - 4, ry * 1.2);
  const cx = W / 2, cy = H / 2;
  const pts = [];
  const steps = 3600, span = Math.PI * 2 * 36;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps * span;
    const d = Math.exp(-t * 0.0052);
    pts.push([cx + Math.sin(t * 2.006 + Math.PI / 2) * d * rx, cy + Math.sin(t * 3) * d * ry]);
  }
  const svg = newSvg(W, H, [0, 0, W, H]);
  const items = addStrokes(svg, [{ points: pts, width: 0.7 }]);
  el.textContent = "";
  el.append(svg);
  return { svg, items };
}

/** one page of the handwriting sample sheet, drawn from its layout file; the first cells are written in */
function drawSheetPage(el, layout, sans, hand) {
  const W = el.clientWidth;
  if (!W) return null;
  const pi = num(el.dataset.page, 0), filled = num(el.dataset.fill, 0);
  const pw = layout.page_w, ph = layout.page_h;
  const svg = newSvg(W, W * ph / pw, [0, 0, pw, ph]);
  const frame = make("g", { class: "spec-frame" });
  const guide = make("g", { class: "spec-guide" });
  const inkG = make("g");
  const rng = new Random(num(el.dataset.seed, 7));
  const label = [], strokes = [];
  const head = `TypeToInk handwriting sheet ${pi + 1}/${layout.pages} (v${layout.version})\n` +
    "Write each character twice, once in each box, sitting on the blue line.\n" +
    "Use your normal pen and size. Then export this note as a Samsung Notes file (.sdocx).";
  for (const s of layoutText(head, sans, { size: 2.6, margin: 15, jitter: 0, pen: 0.3, lineHeight: 1.9 }, 1).pages[0]) label.push(s.points);
  const seen = new Set();
  layout.cells.filter((c) => c.page === pi).forEach((c, i) => {
    frame.append(make("rect", { x: c.x, y: c.y, width: c.w, height: c.h }));
    guide.append(make("line", { x1: c.x + 1, y1: c.baseline, x2: c.x + c.w - 1, y2: c.baseline }));
    if (!seen.has(c.char)) {
      seen.add(c.char);
      const g = sans.glyph(c.char, rng);
      if (g) {
        const k = 4 / sans.cap, ox = c.label_x + (7 - g[0] * k) / 2;
        for (const s of g[1]) label.push(s.map(([x, y]) => [ox + x * k, c.baseline + y * k]));
      }
    }
    if (i >= filled) return;
    const g = hand.glyph(c.char, rng);
    if (!g) return;
    const k = 7.2 / hand.cap * (1 + rng.gauss(0, 0.06));
    const ox = c.x + (c.w - g[0] * k) / 2 + rng.gauss(0, 0.5), oy = c.baseline + rng.gauss(0, 0.3);
    const lean = rng.gauss(0.06, 0.06);
    for (const s of g[1]) strokes.push({ points: s.map(([x, y]) => [ox + x * k - y * k * lean, oy + y * k]), width: 0.62 });
  });
  const d = label.filter((ln) => ln.length > 1).map((ln) => "M" + ln.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join("L")).join("");
  svg.append(frame, guide, make("path", { class: "spec-label", d }), inkG);
  const items = addStrokes(inkG, strokes);
  el.textContent = "";
  el.append(svg);
  return { svg, items };
}

/** an SVG file run through the app's own converter and drawn stroke by stroke, the way a plotter would */
function drawSvgSpecimen(el, lines) {
  const W = el.clientWidth;
  if (!W || !lines.length) return null;
  const strokes = lines.map((points) => ({ points, width: 1 }));
  const b = bounds(strokes);
  const bw = Math.max(b.x1 - b.x0, 1e-6), bh = Math.max(b.y1 - b.y0, 1e-6);
  const pad = bw * 0.008;
  const k = W / (bw + 2 * pad);
  const pen = Math.max(0.8, num(el.dataset.pen, 0.45) * k) / k;
  for (const s of strokes) s.width = pen;
  const svg = newSvg(W, (bh + 2 * pad) * k, [b.x0 - pad, b.y0 - pad, bw + 2 * pad, bh + 2 * pad]);
  const items = addStrokes(svg, strokes);
  el.textContent = "";
  el.append(svg);
  const out = el.dataset.count && document.getElementById(el.dataset.count);
  if (out) out.textContent = `${lines.length} pen strokes, ${lines.reduce((n, ln) => n + ln.length, 0).toLocaleString("en")} points.`;
  return { svg, items };
}

// ------------------------------------------------------------------ the note in the hero
const demo = { seed: 4, lines: null, typed: null, raf: 0, quick: false };

/** the note's text: what the visitor typed into #demo-input, or else the fixed text of #demo-typed */
function demoSource() {
  const input = document.getElementById("demo-input");
  if (input) {
    demo.lines = input.value.replace(/\r\n/g, "\n").split("\n").slice(0, 8);
    return true;
  }
  const pre = document.getElementById("demo-typed");
  if (!pre) return false;
  prepareTyped(pre);
  return true;
}

function prepareTyped(pre) {
  if (demo.lines) return;
  demo.lines = pre.textContent.replace(/\r\n/g, "\n").split("\n");
  pre.textContent = "";
  demo.typed = demo.lines.map((line, i) => {
    const row = document.createElement("span");
    row.className = "typed-line";
    const on = document.createElement("span"), off = document.createElement("span");
    on.className = "on"; off.className = "off";
    on.textContent = line;
    row.append(on, off);
    pre.append(row);
    if (i < demo.lines.length - 1) pre.append("\n");
    return { row, on, off };
  });
}

function showTyped(i, count) {
  const t = demo.typed[i], line = demo.lines[i];
  const n = Math.max(0, Math.min(line.length, count));
  if (t.on.textContent.length === n) return;
  t.on.textContent = line.slice(0, n);
  t.off.textContent = line.slice(n);
}

function drawDemo(el, font) {
  const W = el.clientWidth;
  if (!W || !demoSource()) return null;
  const unit = Math.min(Math.max(W / 150, 3.1), 4.5);   // screen pixels per millimetre of paper
  const pw = W / unit;
  const left = pw < 125 ? 15 : 25, right = 7;
  const pitch = 11, first = 9, size = 6;
  const style = { size, pen: 0.52, jitter: 0.65, margin: left, pageW: pw + left - right, pageH: 1e7, lineHeight: pitch / size, headingScale: 1.4 };
  const strokes = [];
  let row = 1;
  demo.lines.forEach((line, i) => {
    if (!line.trim()) { row++; return; }
    const { pages } = layoutText(line, font, style, demo.seed * 100 + i);
    const heading = line.startsWith("# ");
    const base0 = left + pitch * (heading ? style.headingScale : 1);
    let used = 1;
    for (const s of pages[0]) {
      let lo = Infinity, hi = -Infinity;
      for (const [, y] of s.points) { if (y < lo) lo = y; if (y > hi) hi = y; }
      used = Math.max(used, Math.floor(((lo + hi) / 2 - base0 + pitch * 0.62) / pitch) + 1);
      const dy = first + row * pitch - base0;
      strokes.push({ points: s.points.map(([x, y]) => [x, y + dy]), width: s.width, tag: i });
    }
    row += used;
  });
  row = Math.max(row, num(el.dataset.rows, 0) + 1);
  // a postscript in correction ink, slightly off the line like a note added later
  const ps = el.dataset.postscript;
  if (ps) {
    const note = layoutText(ps, font, { size: 4.3, pen: 0.44, jitter: 0.7, margin: 0, pageW: pw - left - right, pageH: 1e7, lineHeight: pitch / 4.3 }, demo.seed + 50).pages[0];
    const b = bounds(note);
    const dx = pw - right - 3 - b.x1, dy = first + (row + 0.55) * pitch - b.y1;
    const cx = (b.x0 + b.x1) / 2 + dx, cy = (b.y0 + b.y1) / 2 + dy;
    const cs = Math.cos(-0.035), sn = Math.sin(-0.035);
    for (const s of note) {
      strokes.push({
        points: s.points.map(([x, y]) => { const px = x + dx - cx, py = y + dy - cy; return [cx + px * cs - py * sn, cy + px * sn + py * cs]; }),
        width: s.width, tone: "red", tag: "ps",
      });
    }
    row += 1;
  }
  const ph = first + (row + 0.9) * pitch;
  const svg = newSvg(W, ph * unit, [0, 0, pw, ph]);
  svg.classList.add("sheet-svg");
  const ruled = make("g", { class: "sheet-ruled" });
  for (let y = first; y < ph; y += pitch) ruled.append(make("line", { x1: 0, y1: y, x2: pw, y2: y }));
  svg.append(ruled, make("line", { class: "sheet-margin", x1: left - 5, y1: 0, x2: left - 5, y2: ph }));
  const g = make("g");
  svg.append(g);
  const items = addStrokes(g, strokes);
  el.querySelector(":scope > svg")?.remove();
  el.append(svg);
  el.classList.add("is-inked");
  const count = document.getElementById("demo-count");
  if (count) count.textContent = `${items.length} pen strokes. `;
  return { svg, items };
}

function playDemo(u, delay) {
  cancelAnimationFrame(demo.raf);
  const body = u.items.filter((it) => it.tag !== "ps"), ps = u.items.filter((it) => it.tag === "ps");
  const a = write(body, demo.quick ? Math.min(1500, 300 + inkLength(body) * 0.9) : num(u.el.dataset.ms, 6200), delay);
  const b = write(ps, demo.quick ? 700 : 1300, a.end + (demo.quick ? 150 : 450));
  u.anims = [...a.anims, ...b.anims];
  if (!a.anims.length || !demo.typed) return;
  // type each line a little ahead of the pen
  const spans = demo.lines.map((line, i) => {
    const mine = body.filter((it) => it.tag === i);
    if (!mine.length) return null;
    const from = Math.max(0, mine[0].at - 420);
    return { from, to: from + Math.min(line.length * 42, Math.max(300, mine[mine.length - 1].until - mine[0].at) * 0.6) };
  });
  demo.lines.forEach((line, i) => showTyped(i, 0));
  const t0 = performance.now();
  const frame = (now) => {
    const t = now - t0;
    let busy = false, active = -1;
    spans.forEach((sp, i) => {
      const len = demo.lines[i].length;
      if (!sp) { if (i === 0 || t > (spans[i - 1]?.to ?? 0)) showTyped(i, len); return; }
      const k = (t - sp.from) / Math.max(1, sp.to - sp.from);
      showTyped(i, Math.floor(k * len));
      if (k >= 0) active = i;
      if (k < 1) busy = true;
    });
    demo.typed.forEach((ty, i) => ty.row.classList.toggle("is-typing", i === Math.max(0, active)));
    if (busy) demo.raf = requestAnimationFrame(frame);
  };
  demo.raf = requestAnimationFrame(frame);
}

// ------------------------------------------------------------------ wiring
const units = [];

function build(u) {
  for (const a of u.anims || []) a.cancel();
  u.anims = [];
  const made = u.draw();
  u.items = made ? made.items : [];
  u.svg = made ? made.svg : null;
  if (u.svg && !u.played && canAnimate()) u.svg.classList.add("ink-wait");
}

function play(u) {
  if (u.played) return;
  u.played = true;
  if (!u.svg) return;
  u.svg.classList.remove("ink-wait");
  const delay = num(u.el.dataset.delay, 0);
  if (u.play) u.play(u, delay);
  else u.anims = write(u.items, u.total(u), delay).anims;
}

function inkLength(items) { return items.reduce((n, it) => n + it.len, 0); }

async function start() {
  const add = (el, draw, total, playFn) => units.push({ el, draw, total, play: playFn, played: false, anims: [], items: [] });
  const jobs = [];
  for (const el of document.querySelectorAll("[data-hand]")) {
    jobs.push(loadFont(el.dataset.hand).then((font) => add(el, () => drawText(el, font),
      (u) => num(el.dataset.ms, Math.min(2200, 260 + inkLength(u.items) * 1.5)))).catch(() => {}));
  }
  for (const el of document.querySelectorAll("[data-arrow]")) add(el, () => drawArrow(el), () => 420);
  for (const list of document.querySelectorAll("ul.ticks")) {
    list.classList.add("is-inked");
    [...list.children].forEach((li, i) => {
      const tick = document.createElement("span");
      tick.className = "tick";
      tick.setAttribute("aria-hidden", "true");
      tick.dataset.seed = String(5 + i * 3);
      tick.dataset.delay = String(i * 110);
      li.prepend(tick);
      add(tick, () => drawTick(tick), () => 240);
    });
  }
  for (const el of document.querySelectorAll('[data-specimen="sheet"]')) {
    jobs.push(loadFont(el.dataset.font || "cursive").then((font) => add(el, () => drawSheetSpecimen(el, font), () => 2600)).catch(() => {}));
  }
  for (const el of document.querySelectorAll('[data-specimen="plotter"]')) add(el, () => drawPlotterSpecimen(el), () => 5200);
  const pages = [...document.querySelectorAll('[data-specimen="sheet-page"]')];
  if (pages.length) {
    const layout = fetch(new URL("../assets/sheet-v1.json", import.meta.url)).then((r) => { if (!r.ok) throw new Error("sheet layout not available"); return r.json(); });
    jobs.push(Promise.all([layout, loadFont("sans"), loadFont("script")]).then(([lay, sans, hand]) => {
      for (const el of pages) add(el, () => drawSheetPage(el, lay, sans, hand), () => 4200);
    }).catch(() => {}));
  }
  for (const el of document.querySelectorAll('[data-specimen="svg"]')) {
    jobs.push(fetch(new URL(el.dataset.src, document.baseURI)).then((r) => { if (!r.ok) throw new Error("drawing not available"); return r.text(); })
      .then((text) => { const lines = svgStrokes(text); add(el, () => drawSvgSpecimen(el, lines), () => 7000); }).catch(() => {}));
  }
  const sheet = document.getElementById("hero-demo");
  if (sheet) {
    jobs.push(loadFont("script").then((font) => {
      add(sheet, () => drawDemo(sheet, font), () => 6200, playDemo);
      // write the note again: with a new seed (the button), or with new text (the try-it field)
      const rewrite = (delay) => {
        const u = units.find((x) => x.el === sheet);
        if (!u) return;
        u.played = false;
        build(u);
        u.played = true;
        u.svg?.classList.remove("ink-wait");
        playDemo(u, delay);
      };
      const again = document.getElementById("demo-again");
      if (again && canAnimate()) {
        again.hidden = false;
        again.addEventListener("click", () => { demo.seed += 1; demo.quick = false; rewrite(150); });
      }
      const input = document.getElementById("demo-input");
      let typing = 0;
      if (input) {
        input.addEventListener("input", () => {
          clearTimeout(typing);
          typing = setTimeout(() => { demo.quick = true; rewrite(0); }, 320);
        });
      }
    }).catch(() => {}));
  }
  await Promise.all(jobs);

  const seen = "IntersectionObserver" in window
    ? new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        seen.unobserve(en.target);
        for (const u of units) if (u.el === en.target) play(u);
      }
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.2 })
    : null;
  for (const u of units) {
    build(u);
    if (seen && canAnimate()) seen.observe(u.el); else play(u);
  }

  let lastW = window.innerWidth, timer = 0;
  window.addEventListener("resize", () => {
    if (window.innerWidth === lastW) return;
    lastW = window.innerWidth;
    clearTimeout(timer);
    timer = setTimeout(() => {
      cancelAnimationFrame(demo.raf);
      if (demo.typed) demo.lines.forEach((line, i) => showTyped(i, line.length));
      for (const u of units) build(u);
    }, 180);
  });
}

start();
