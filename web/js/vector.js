// Vector drawings (SVG, simple PDF) to pen strokes, for pen-plotter style artwork.
//
//   const lines = svgStrokes(svgText);         // [[[x, y], ...], ...] in mm
//   const page = fitToPage(lines);             // scaled into an A4 page with margins
//
// Filled areas are not converted: every path, line, polyline, polygon, rect, circle and ellipse
// outline becomes one or more strokes, as a plotter would draw them.

import { decompress, latin1, ascii } from "./bytes.js";

const NUM_SRC = "[-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?";
const NUM = () => new RegExp(NUM_SRC, "g");
const UNITS = { mm: 1.0, cm: 10.0, in: 25.4, pt: 25.4 / 72, pc: 25.4 / 6, px: 25.4 / 96, "": 25.4 / 96 };
const DEG = Math.PI / 180.0;
const nums = (s) => (String(s || "").match(NUM()) || []).map(Number);

// ---------------------------------------------------------------- affine helpers
export function mul(a, b) {
  return [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
}

export function apply(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

export const ID = Object.freeze([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);

export function parseTransform(s) {
  let m = ID;
  const re = /(\w+)\s*\(([^)]*)\)/g;
  let mt;
  while ((mt = re.exec(s || ""))) {
    const name = mt[1], v = nums(mt[2]);
    let t;
    if (name === "matrix" && v.length === 6) t = v;
    else if (name === "translate" && v.length) t = [1, 0, 0, 1, v[0], v.length > 1 ? v[1] : 0];
    else if (name === "scale" && v.length) t = [v[0], 0, 0, v.length > 1 ? v[1] : v[0], 0, 0];
    else if (name === "rotate" && v.length) {
      const a = v[0] * DEG, c = Math.cos(a), sn = Math.sin(a);
      t = [c, sn, -sn, c, 0, 0];
      if (v.length === 3) t = mul(mul([1, 0, 0, 1, v[1], v[2]], t), [1, 0, 0, 1, -v[1], -v[2]]);
    } else if (name === "skewX" && v.length) t = [1, 0, Math.tan(v[0] * DEG), 1, 0, 0];
    else if (name === "skewY" && v.length) t = [1, Math.tan(v[0] * DEG), 0, 1, 0, 0];
    else continue;
    m = mul(m, t);
  }
  return m;
}

// ---------------------------------------------------------------- path data
function bezier(p0, p1, p2, p3, n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    const t = i / n, u = 1 - t;
    out.push([u ** 3 * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t ** 3 * p3[0],
      u ** 3 * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t ** 3 * p3[1]]);
  }
  return out;
}

function steps(pts, tol = 0.5) {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return Math.max(2, Math.min(200, Math.trunc(L / tol)));
}

/** SVG elliptical arc to points (endpoint parameterisation, SVG spec F.6) */
function arc(p0, rx, ry, phi, large, sweep, p1) {
  if (rx === 0 || ry === 0) return [p1];
  rx = Math.abs(rx); ry = Math.abs(ry);
  const cp = Math.cos(phi * DEG), sp = Math.sin(phi * DEG);
  const dx = (p0[0] - p1[0]) / 2, dy = (p0[1] - p1[1]) / 2;
  const x1 = cp * dx + sp * dy, y1 = -sp * dx + cp * dy;
  const lam = x1 * x1 / (rx * rx) + y1 * y1 / (ry * ry);
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
  const den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  let co = den ? Math.sqrt(Math.max(0.0, num / den)) : 0.0;
  if (large === sweep) co = -co;
  const cx1 = co * rx * y1 / ry, cy1 = -co * ry * x1 / rx;
  const cx = cp * cx1 - sp * cy1 + (p0[0] + p1[0]) / 2, cy = sp * cx1 + cp * cy1 + (p0[1] + p1[1]) / 2;
  const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = ang(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry);
  let dt = ang((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  else if (sweep && dt < 0) dt += 2 * Math.PI;
  const n = Math.min(Math.max(4, Math.trunc(Math.abs(dt) * Math.max(rx, ry) / 0.5)), 360);
  const out = [];
  for (let i = 1; i <= n; i++) {
    const t = t1 + dt * i / n;
    const x = rx * Math.cos(t), y = ry * Math.sin(t);
    out.push([cp * x - sp * y + cx, sp * x + cp * y + cy]);
  }
  return out;
}

/** SVG path data -> list of polylines (user units) */
export function pathPolylines(d) {
  const toks = String(d || "").match(new RegExp("[MmLlHhVvCcSsQqTtAaZz]|" + NUM_SRC, "g")) || [];
  let i = 0, cmd = null;
  let cur = [0.0, 0.0], start = [0.0, 0.0], lastC = null, lastQ = null;
  const lines = [];
  let poly = [];
  const num = () => {
    if (i >= toks.length || /[A-Za-z]/.test(toks[i][0]) && !/^[-+.\d]/.test(toks[i])) throw new RangeError("truncated");
    return Number(toks[i++]);
  };
  const flag = () => {
    const t = toks[i];
    if (t === undefined) throw new RangeError("truncated");
    if (t.length > 1 && "01".includes(t[0]) && "01.".includes(t[1])) { toks[i] = t.slice(1); return Number(t[0]); }
    i++;
    return Math.trunc(Number(t));
  };
  try {
    while (i < toks.length) {
      const t = toks[i];
      if (/^[A-Za-z]$/.test(t)) {
        cmd = t; i++;
        if (cmd === "Z" || cmd === "z") {
          if (poly.length) { poly.push(start); lines.push(poly); poly = []; }
          cur = start; lastC = lastQ = null;
          continue;
        }
      } else if (cmd === null) { i++; continue; }
      const rel = cmd === cmd.toLowerCase();
      const C = cmd.toUpperCase();
      const [ox, oy] = rel ? cur : [0.0, 0.0];
      if (C === "M") {
        if (poly.length > 1) lines.push(poly);
        cur = [ox + num(), oy + num()]; start = cur; poly = [cur];
        cmd = rel ? "l" : "L"; lastC = lastQ = null;
        continue;
      }
      if (!poly.length) poly = [cur];
      if (C === "L") {
        cur = [ox + num(), oy + num()]; poly.push(cur); lastC = lastQ = null;
      } else if (C === "H") {
        cur = [(rel ? ox : 0) + num(), cur[1]]; poly.push(cur); lastC = lastQ = null;
      } else if (C === "V") {
        cur = [cur[0], (rel ? oy : 0) + num()]; poly.push(cur); lastC = lastQ = null;
      } else if (C === "C" || C === "S") {
        const c1 = C === "C" ? [ox + num(), oy + num()] : lastC ? [2 * cur[0] - lastC[0], 2 * cur[1] - lastC[1]] : cur;
        const c2 = [ox + num(), oy + num()], end = [ox + num(), oy + num()];
        poly.push(...bezier(cur, c1, c2, end, steps([cur, c1, c2, end])));
        lastC = c2; lastQ = null; cur = end;
      } else if (C === "Q" || C === "T") {
        const q = C === "Q" ? [ox + num(), oy + num()] : lastQ ? [2 * cur[0] - lastQ[0], 2 * cur[1] - lastQ[1]] : cur;
        const end = [ox + num(), oy + num()];
        const c1 = [cur[0] + 2 / 3 * (q[0] - cur[0]), cur[1] + 2 / 3 * (q[1] - cur[1])];
        const c2 = [end[0] + 2 / 3 * (q[0] - end[0]), end[1] + 2 / 3 * (q[1] - end[1])];
        poly.push(...bezier(cur, c1, c2, end, steps([cur, q, end])));
        lastQ = q; lastC = null; cur = end;
      } else if (C === "A") {
        const rx = num(), ry = num(), phi = num();
        const large = flag(), sweep = flag();
        const end = [ox + num(), oy + num()];
        poly.push(...arc(cur, rx, ry, phi, large, sweep, end));
        cur = end; lastC = lastQ = null;
      } else {
        i++;
      }
    }
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;   // truncated path data: keep what was drawn
  }
  if (poly.length > 1) lines.push(poly);
  return lines;
}

function length(v, dflt = 0.0) {
  if (v === null || v === undefined) return dflt;
  const m = /^\s*([-+]?[\d.eE+-]+)\s*(mm|cm|in|pt|pc|px|%)?/.exec(v);
  if (!m) return dflt;
  if (m[2] === "%") return dflt;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return dflt;
  return n * (UNITS[m[2] || ""] ?? 25.4 / 96);
}

function ellipse(cx, cy, rx, ry) {
  const n = Math.max(16, Math.min(360, Math.trunc(2 * Math.PI * Math.max(rx, ry) / 0.5)));
  const out = [];
  for (let k = 0; k <= n; k++) out.push([cx + rx * Math.cos(2 * Math.PI * k / n), cy + ry * Math.sin(2 * Math.PI * k / n)]);
  return out;
}

// ---------------------------------------------------------------- tiny XML parser (elements and attributes only)
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (m, e) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return ENT[e] ?? m;
  });
}

/** -> root element {tag, attrs, children} ; text content is ignored */
export function parseXml(text) {
  if (text.includes("<!ENTITY")) throw new Error("SVG files with entity declarations are not supported");
  const root = { tag: "#document", attrs: {}, children: [] };
  const stack = [root];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    if (text.startsWith("<!--", lt)) { const e = text.indexOf("-->", lt + 4); i = e < 0 ? n : e + 3; continue; }
    if (text.startsWith("<![CDATA[", lt)) { const e = text.indexOf("]]>", lt); i = e < 0 ? n : e + 3; continue; }
    if (text.startsWith("<?", lt)) { const e = text.indexOf("?>", lt); i = e < 0 ? n : e + 2; continue; }
    if (text.startsWith("<!", lt)) {
      // doctype, possibly with an internal subset in brackets
      let j = lt + 2, depth = 0;
      while (j < n && !(text[j] === ">" && depth === 0)) { if (text[j] === "[") depth++; else if (text[j] === "]") depth--; j++; }
      i = j + 1; continue;
    }
    if (text[lt + 1] === "/") {
      const e = text.indexOf(">", lt);
      const name = text.slice(lt + 2, e < 0 ? n : e).trim();
      for (let k = stack.length - 1; k > 0; k--) if (stack[k].tag === name) { stack.length = k; break; }
      i = e < 0 ? n : e + 1; continue;
    }
    // start tag: scan respecting quoted attribute values
    let j = lt + 1, q = null;
    while (j < n) {
      const c = text[j];
      if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === ">") break;
      j++;
    }
    let inner = text.slice(lt + 1, j);
    const selfClose = inner.endsWith("/");
    if (selfClose) inner = inner.slice(0, -1);
    const nm = /^[^\s/>]+/.exec(inner);
    if (!nm) { i = j + 1; continue; }
    const el = { tag: nm[0], attrs: {}, children: [] };
    const are = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let a;
    const rest = inner.slice(nm[0].length);
    while ((a = are.exec(rest))) el.attrs[a[1]] = decodeEntities(a[3] ?? a[4] ?? "");
    stack[stack.length - 1].children.push(el);
    if (!selfClose) stack.push(el);
    i = j + 1;
  }
  const top = root.children.find((c) => c.tag.split(":").pop() === "svg") || root.children[0];
  if (!top) throw new Error("no SVG element found");
  return top;
}

const SKIP = new Set(["defs", "clipPath", "mask", "symbol", "marker", "pattern", "style", "title", "desc", "metadata", "text",
  "script", "foreignObject"]);

/** SVG document -> list of polylines in mm (document coordinates, y down) */
export function svgStrokes(svgText) {
  const root = parseXml(svgText);
  const vb = nums(root.attrs.viewBox);
  const wMm = root.attrs.width ? length(root.attrs.width, null) : null;
  const hMm = root.attrs.height ? length(root.attrs.height, null) : null;
  let base;
  if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
    const sx = wMm ? wMm / vb[2] : 25.4 / 96;
    const sy = hMm ? hMm / vb[3] : sx;
    const s = Math.min(sx, sy);
    base = [s, 0, 0, s, -vb[0] * s, -vb[1] * s];
  } else {
    base = [25.4 / 96, 0, 0, 25.4 / 96, 0, 0];
  }
  const out = [];
  const walk = (el, m, depth) => {
    if (depth > 200) return;
    const t = el.tag.split(":").pop();
    if (SKIP.has(t)) return;
    const style = (el.attrs.style || "").replace(/\s/g, "");
    if (el.attrs.display === "none" || style.includes("display:none")) return;
    m = mul(m, parseTransform(el.attrs.transform));
    const g = (k, d = 0.0) => { const v = nums(el.attrs[k]); return v.length ? v[0] : d; };
    let lines = [];
    if (t === "path") lines = pathPolylines(el.attrs.d || "");
    else if (t === "line") lines = [[[g("x1"), g("y1")], [g("x2"), g("y2")]]];
    else if (t === "polyline" || t === "polygon") {
      const v = nums(el.attrs.points);
      const pts = [];
      for (let k = 0; k + 1 < v.length; k += 2) pts.push([v[k], v[k + 1]]);
      if (t === "polygon" && pts.length) pts.push(pts[0]);
      lines = pts.length > 1 ? [pts] : [];
    } else if (t === "rect") {
      const x = g("x"), y = g("y"), w = g("width"), h = g("height");
      // rounded corners: a missing or negative rx takes ry and the other way round, both at most half the side
      const ax = el.attrs.rx !== undefined ? g("rx", -1) : -1, ay = el.attrs.ry !== undefined ? g("ry", -1) : -1;
      const rx = Math.min(ax >= 0 ? ax : ay >= 0 ? ay : 0, w / 2), ry = Math.min(ay >= 0 ? ay : ax >= 0 ? ax : 0, h / 2);
      if (w > 0 && h > 0 && rx > 0 && ry > 0) {
        const a = `A${rx} ${ry} 0 0 1 `;
        lines = pathPolylines(`M${x + rx} ${y}H${x + w - rx}${a}${x + w} ${y + ry}V${y + h - ry}${a}${x + w - rx} ${y + h}` +
          `H${x + rx}${a}${x} ${y + h - ry}V${y + ry}${a}${x + rx} ${y}Z`);
      } else if (w > 0 && h > 0) lines = [[[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]]];
    } else if (t === "circle") {
      const r = g("r");
      if (r > 0) lines = [ellipse(g("cx"), g("cy"), r, r)];
    } else if (t === "ellipse") {
      const rx = g("rx"), ry = g("ry");
      if (rx > 0 && ry > 0) lines = [ellipse(g("cx"), g("cy"), rx, ry)];
    }
    for (const ln of lines) out.push(ln.map(([x, y]) => apply(m, x, y)));
    for (const child of el.children) walk(child, m, depth + 1);
  };
  walk(root, base, 0);
  return out;
}

// ---------------------------------------------------------------- PDF (uncompressed or Flate content streams)
const bytesOf = (s) => ascii(s);

async function stream(body) {
  const m = /stream\r?\n/.exec(body);
  if (!m) return null;
  const dict = body.slice(0, m.index);
  let raw = body.slice(m.index + m[0].length);
  const e = raw.lastIndexOf("endstream");
  if (e >= 0) raw = raw.slice(0, e);
  const lm = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
  if (lm && Number(lm[1]) <= raw.length) raw = raw.slice(0, Number(lm[1]));
  if (/\/FlateDecode/.test(dict)) {
    try {
      return latin1(await decompress(bytesOf(raw), "deflate", true));
    } catch (err) {
      try { return latin1(await decompress(bytesOf(raw.replace(/\r?\n$/, "")), "deflate", true)); } catch (err2) { return null; }
    }
  }
  if (/\/Filter/.test(dict)) return null;
  return raw.replace(/[\r\n]+$/, "");
}

async function pdfObjects(text) {
  const objs = new Map();
  const re = /(\d+)\s+0\s+obj([\s\S]*?)endobj/g;
  let m;
  while ((m = re.exec(text))) objs.set(Number(m[1]), m[2]);
  for (const [, body] of [...objs]) {
    if (!body.includes("/ObjStm")) continue;
    const s = await stream(body);
    if (s === null) continue;
    const nm = /\/N\s+(\d+)/.exec(body), fm = /\/First\s+(\d+)/.exec(body);
    if (!nm || !fm) continue;
    const n = Number(nm[1]), first = Number(fm[1]);
    const head = s.slice(0, first).trim().split(/\s+/).map(Number);
    for (let k = 0; k < n; k++) {
      const on = head[2 * k], off = head[2 * k + 1];
      const end = k + 1 < n ? head[2 * k + 3] : s.length - first;
      if (!objs.has(on)) objs.set(on, s.slice(first + off, first + end));
    }
  }
  return objs;
}

/** simple vector PDF -> list of pages {w, h, lines} in mm, y down */
export async function pdfStrokes(data) {
  const text = latin1(data instanceof Uint8Array ? data : new Uint8Array(data));
  if (!text.startsWith("%PDF")) throw new Error("this is not a PDF file");
  const objs = await pdfObjects(text);
  const pages = [];
  for (const num of [...objs.keys()].sort((a, b) => a - b)) {
    const body = objs.get(num);
    if (!/\/Type\s*\/Page(?![s\w])/.test(body)) continue;
    const mb = /\/MediaBox\s*\[([^\]]*)\]/.exec(body);
    const box = mb ? mb[1].trim().split(/\s+/).map(Number) : [0, 0, 595.28, 841.89];
    const cm = /\/Contents\s*(\[[^\]]*\]|\d+\s+0\s+R)/.exec(body);
    const refs = cm ? [...cm[1].matchAll(/(\d+)\s+0\s+R/g)].map((r) => Number(r[1])) : [];
    const contents = [];
    for (const r of refs) {
      const s = await stream(objs.get(r) || "");
      if (s) contents.push(s);
    }
    const k = 25.4 / 72;
    const h = box[3] - box[1];
    const lines = contentPaths(contents.join("\n")).map((poly) => poly.map(([x, y]) => [(x - box[0]) * k, (h - (y - box[1])) * k]));
    pages.push({ w: (box[2] - box[0]) * k, h: h * k, lines });
  }
  return pages;
}

function contentPaths(content) {
  const toks = content.match(/\((?:\\.|[^\\)])*\)|<[^>]*>|\/[^\s/[\]()<>]+|[-+]?(?:\d+\.?\d*|\.\d+)|[A-Za-z'"*]+|\[|\]/g) || [];
  let stack = [], ctm = ID;
  const saved = [], out = [];
  let sub = [], cur = null;
  for (const t of toks) {
    if (/^[-+]?(?:\d|\.\d)/.test(t)) { stack.push(Number(t)); continue; }
    if (!/^[A-Za-z'"*]/.test(t)) { stack.push(t); continue; }
    const op = t;
    const a = stack.filter((v) => typeof v === "number");
    const P = (x, y) => apply(ctm, x, y);
    if (op === "q") saved.push(ctm);
    else if (op === "Q") ctm = saved.length ? saved.pop() : ID;
    else if (op === "cm" && a.length >= 6) ctm = mul(ctm, a.slice(-6));
    else if (op === "m" && a.length >= 2) {
      if (sub.length > 1) out.push(sub);
      cur = a.slice(-2); sub = [P(...cur)];
    } else if (op === "l" && a.length >= 2 && sub.length) {
      cur = a.slice(-2); sub.push(P(...cur));
    } else if ((op === "c" || op === "v" || op === "y") && sub.length) {
      let c1, c2, end;
      if (op === "c" && a.length >= 6) { c1 = a.slice(-6, -4); c2 = a.slice(-4, -2); end = a.slice(-2); }
      else if (op === "v" && a.length >= 4) { c1 = cur; c2 = a.slice(-4, -2); end = a.slice(-2); }
      else if (op === "y" && a.length >= 4) { c1 = a.slice(-4, -2); c2 = a.slice(-2); end = a.slice(-2); }
      else { stack = []; continue; }
      for (const p of bezier(cur, c1, c2, end, 16)) sub.push(P(...p));
      cur = end;
    } else if (op === "h" && sub.length) sub.push(sub[0]);
    else if (op === "re" && a.length >= 4) {
      const [x, y, w, h] = a.slice(-4);
      if (sub.length > 1) out.push(sub);
      out.push([P(x, y), P(x + w, y), P(x + w, y + h), P(x, y + h), P(x, y)]); sub = [];
    } else if (["S", "s", "f", "F", "f*", "B", "B*", "b", "b*", "n"].includes(op)) {
      if ((op === "s" || op === "b" || op === "b*") && sub.length) sub.push(sub[0]);
      if (sub.length > 1 && op !== "n") out.push(sub);
      sub = [];
    }
    stack = [];
  }
  if (sub.length > 1) out.push(sub);
  return out;
}

/** scale (keeping proportions) and centre polylines on a page; returns polylines in mm */
export function fitToPage(polylines, { pageW = 210.0, pageH = 297.0, margin = 15.0, scale = null } = {}) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, any = false;
  for (const ln of polylines) for (const [x, y] of ln) {
    any = true;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (!any) return [];
  const w = Math.max(x1 - x0, 1e-9), h = Math.max(y1 - y0, 1e-9);
  const s = scale || Math.min((pageW - 2 * margin) / w, (pageH - 2 * margin) / h);
  const ox = (pageW - w * s) / 2 - x0 * s;
  const oy = (pageH - h * s) / 2 - y0 * s;
  return polylines.map((ln) => ln.map(([x, y]) => [x * s + ox, y * s + oy]));
}

/** total number of points in a list of polylines */
export function countPoints(polylines) {
  let n = 0;
  for (const ln of polylines) n += ln.length;
  return n;
}
