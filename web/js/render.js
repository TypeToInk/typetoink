// Turn pages of strokes (mm, y down) into a Samsung Notes note, SVG or PDF.

import { Note, Pen } from "./sdocx.js";
import { ascii, compress, concat } from "./bytes.js";

/** pages: list of lists of {points, color, width} in mm -> unsaved Note (call toBytes()) */
export function toNote(pages, { paper = "dots", seed = null, mtime = null, smooth = true } = {}) {
  const note = new Note({ paper, unit: "mm", seed, mtime, pen: firstPen(pages) });
  for (const strokes of pages) {
    const p = note.addPage();
    for (const s of strokes) p.addStroke(s.points, Pen.mm(s.color, s.width), smooth);
  }
  return note;
}

function firstPen(pages) {
  for (const strokes of pages) for (const s of strokes) return Pen.mm(s.color, s.width);
  return new Pen();
}

const fmt2 = (v) => v.toFixed(2);

function range(a, b, step) {
  const out = [];
  for (let v = a; v < b; v += step) out.push(v);
  return out;
}

/** paper pattern lines in mm: [{kind: 'dot'|'line', ...}] shared by the SVG, PDF and canvas preview */
export function paperMarks(paper, w = 210.0, h = 297.0) {
  const p = paper || "plain";
  const step = p.endsWith("-narrow") ? 4 : p.endsWith("-wide") ? 7 : 5;
  // lines and dots follow Samsung Notes' own spacing: pitch = size * 1.35 * (1440 / 360) canvas units
  const size = p.endsWith("-narrow") ? 12 : p.endsWith("-wide") ? 28 : 17;
  const unit = 1440 / w;                    // canvas units per mm
  const pitch = size * 1.35 * 4;
  const first = 40 * pitch / Math.ceil(pitch);
  if (p.startsWith("dots")) {
    const out = [];
    const px = (Math.ceil(pitch) + 6) / unit;
    for (let x = 0; x < w; x += px) for (let y = first / unit; y < h; y += pitch / unit) out.push({ dot: [x, y] });
    return { color: "#c9c9c9", width: 0.5, marks: out };
  }
  if (p.startsWith("lines")) {
    const out = [];
    for (let y = first / unit; y < h; y += pitch / unit) out.push({ line: [0, y, w, y] });
    return { color: "#b9c8e6", width: 0.2, marks: out };
  }
  if (p.startsWith("grid")) {
    return {
      color: "#d5dbe6", width: 0.15,
      marks: [...range(step, Math.trunc(h), step).map((y) => ({ line: [0, y, w, y] })),
        ...range(step, Math.trunc(w), step).map((x) => ({ line: [x, 0, x, h] }))],
    };
  }
  return { color: "#ffffff", width: 0, marks: [] };
}

function paperSvg(paper, w, h) {
  const pm = paperMarks(paper, w, h);
  return pm.marks.map((m) => (m.dot
    ? `<circle cx="${m.dot[0]}" cy="${m.dot[1]}" r="0.25" fill="${pm.color}"/>`
    : `<line x1="${m.line[0]}" y1="${m.line[1]}" x2="${m.line[2]}" y2="${m.line[3]}" stroke="${pm.color}" stroke-width="${pm.width}"/>`)).join("");
}

const pts2 = (s) => (s.points.length > 1 ? s.points : [s.points[0], [s.points[0][0] + 0.05, s.points[0][1] + 0.05]]);

/** one page of strokes -> SVG document (mm) */
export function toSvg(strokes, { w = 210.0, h = 297.0, paper = "plain" } = {}) {
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">`,
    '<rect width="100%" height="100%" fill="white"/>', paperSvg(paper, w, h),
    '<g fill="none" stroke-linecap="round" stroke-linejoin="round">'];
  for (const s of strokes) {
    if (!s.points.length) continue;
    const d = "M" + pts2(s).map(([x, y]) => `${fmt2(x)},${fmt2(y)}`).join(" L");
    out.push(`<path d="${d}" stroke="${escapeAttr(s.color)}" stroke-width="${fmt2(s.width)}"/>`);
  }
  out.push("</g></svg>");
  return out.join("\n");
}

function escapeAttr(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function rgb(color) {
  const c = String(color).replace(/^#/, "");
  const full = c.length === 3 ? c.split("").map((x) => x + x).join("") : c.slice(-6);
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
}

/** minimal vector PDF, one page per list of strokes; paper adds the background pattern */
export async function toPdf(pages, { w = 210.0, h = 297.0, paper = "plain" } = {}) {
  const k = 72 / 25.4;
  const objs = [];
  const add = (body) => { objs.push(body); return objs.length; };
  const pageIds = [];
  const pagesId = pages.length * 2 + 1;
  const f3 = (v) => v.toFixed(3);
  for (const strokes of pages) {
    const ops = ["1 J 1 j"];
    const pm = paperMarks(paper, w, h);
    if (pm.marks.length) {
      const [r, g, b] = rgb(pm.color);
      ops.push(`${f3(r)} ${f3(g)} ${f3(b)} RG ${f3(r)} ${f3(g)} ${f3(b)} rg ${f3(pm.width * k)} w`);
      for (const m of pm.marks) {
        if (m.dot) ops.push(`${fmt2((m.dot[0] - 0.25) * k)} ${fmt2((h - m.dot[1] - 0.25) * k)} ${fmt2(0.5 * k)} ${fmt2(0.5 * k)} re f`);
        else ops.push(`${fmt2(m.line[0] * k)} ${fmt2((h - m.line[1]) * k)} m ${fmt2(m.line[2] * k)} ${fmt2((h - m.line[3]) * k)} l S`);
      }
    }
    for (const s of strokes) {
      if (!s.points.length) continue;
      const [r, g, b] = rgb(s.color);
      const p = pts2(s);
      ops.push(`${f3(r)} ${f3(g)} ${f3(b)} RG ${f3(s.width * k)} w`);
      ops.push(`${fmt2(p[0][0] * k)} ${fmt2((h - p[0][1]) * k)} m ` +
        p.slice(1).map(([x, y]) => `${fmt2(x * k)} ${fmt2((h - y) * k)} l`).join(" ") + " S");
    }
    const data = await compress(ascii(ops.join("\n")), "deflate");
    const cid = add(concat([ascii(`<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n`), data, ascii("\nendstream")]));
    const pid = add(ascii(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${fmt2(w * k)} ${fmt2(h * k)}] /Contents ${cid} 0 R >>`));
    pageIds.push(pid);
  }
  add(ascii(`<< /Type /Pages /Kids [${pageIds.map((i) => `${i} 0 R`).join(" ")}] /Count ${pageIds.length} >>`));
  const root = add(ascii(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`));
  const parts = [Uint8Array.of(...ascii("%PDF-1.4\n%"), 0xe2, 0xe3, 0xcf, 0xd3, 0x0a)];
  let len = parts[0].length;
  const offs = [];
  objs.forEach((body, i) => {
    offs.push(len);
    const chunk = concat([ascii(`${i + 1} 0 obj\n`), body, ascii("\nendobj\n")]);
    parts.push(chunk); len += chunk.length;
  });
  const xref = len;
  let tail = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offs) tail += `${String(o).padStart(10, "0")} 00000 n \n`;
  tail += `trailer\n<< /Size ${objs.length + 1} /Root ${root} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  parts.push(ascii(tail));
  return concat(parts);
}
