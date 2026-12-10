// Canvas previews: a page of strokes on its paper, and a font's alphabet.

import { paperMarks } from "./render.js";

/** draw one A4 page (mm strokes) into a canvas, fitting its CSS width */
export function drawPage(canvas, strokes, { paper = "plain", pageW = 210, pageH = 297 } = {}) {
  const cssW = canvas.clientWidth || 420;
  const cssH = cssW * pageH / pageW;
  const dpr = Math.min(globalThis.devicePixelRatio || 1, 3);
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  canvas.style.height = `${cssH}px`;
  const ctx = canvas.getContext("2d");
  const k = canvas.width / pageW;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(k, 0, 0, k, 0, 0);
  const pm = paperMarks(paper, pageW, pageH);
  if (pm.marks.length) {
    ctx.strokeStyle = pm.color; ctx.fillStyle = pm.color;
    ctx.lineWidth = Math.max(pm.width, 1 / k);
    ctx.beginPath();
    for (const m of pm.marks) {
      if (m.dot) { ctx.moveTo(m.dot[0] + 0.3, m.dot[1]); ctx.arc(m.dot[0], m.dot[1], 0.3, 0, Math.PI * 2); }
      else { ctx.moveTo(m.line[0], m.line[1]); ctx.lineTo(m.line[2], m.line[3]); }
    }
    if (pm.marks[0].dot) ctx.fill(); else ctx.stroke();
  }
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  for (const s of strokes) {
    if (!s.points.length) continue;
    ctx.strokeStyle = s.color;
    ctx.lineWidth = Math.max(s.width, 0.5 / k);
    ctx.beginPath();
    const [x0, y0] = s.points[0];
    ctx.moveTo(x0, y0);
    if (s.points.length === 1) ctx.lineTo(x0 + 0.05, y0 + 0.05);
    for (let i = 1; i < s.points.length; i++) ctx.lineTo(s.points[i][0], s.points[i][1]);
    ctx.stroke();
  }
}

/** draw every character of a font in a grid with small labels */
export function drawAlphabet(canvas, font, chars, rng) {
  const cols = Math.max(6, Math.floor((canvas.clientWidth || 600) / 56));
  const cell = (canvas.clientWidth || 600) / cols;
  const rows = Math.ceil(chars.length / cols);
  const dpr = Math.min(globalThis.devicePixelRatio || 1, 3);
  canvas.width = Math.round(cols * cell * dpr);
  canvas.height = Math.round(rows * cell * dpr);
  canvas.style.height = `${rows * cell}px`;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, cols * cell, rows * cell);
  const k = cell * 0.5 / font.cap;
  chars.forEach((ch, i) => {
    const cx = (i % cols) * cell, cy = Math.floor(i / cols) * cell;
    ctx.strokeStyle = "#e3e6ec"; ctx.lineWidth = 1;
    ctx.strokeRect(cx + 0.5, cy + 0.5, cell - 1, cell - 1);
    ctx.fillStyle = "#8a93a3";
    ctx.font = `${Math.max(9, cell * 0.16)}px system-ui, sans-serif`;
    ctx.fillText(ch.length === 1 && /\p{M}/u.test(ch) ? `\u25cc${ch}` : ch, cx + 4, cy + cell * 0.2);
    const g = font.glyphs.has(ch) ? font.glyph(ch, rng) : null;
    if (!g) {
      ctx.strokeStyle = "#e0a0a0";
      ctx.beginPath(); ctx.moveTo(cx + cell * 0.3, cy + cell * 0.7); ctx.lineTo(cx + cell * 0.7, cy + cell * 0.7); ctx.stroke();
      return;
    }
    const [adv, strokes] = g;
    const ox = cx + (cell - adv * k) / 2, oy = cy + cell * 0.78;
    ctx.strokeStyle = "#1a1a1a"; ctx.lineWidth = Math.max(1, cell / 40);
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    for (const s of strokes) {
      if (!s.length) continue;
      ctx.beginPath();
      ctx.moveTo(ox + s[0][0] * k, oy + s[0][1] * k);
      if (s.length === 1) ctx.lineTo(ox + s[0][0] * k + 0.5, oy + s[0][1] * k + 0.5);
      for (const [x, y] of s.slice(1)) ctx.lineTo(ox + x * k, oy + y * k);
      ctx.stroke();
    }
  });
}
