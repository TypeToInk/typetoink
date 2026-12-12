// TypeToInk web app: wires the page to the format, layout and font modules. Everything runs locally.

import { CONFIG } from "../config.js";
import { Font, BUILTIN, validateFontData } from "./fonts.js";
import { layoutText, paperRuling } from "./layout.js";
import { toNote, toPdf, toSvg } from "./render.js";
import { drawPage, drawAlphabet } from "./preview.js";
import { fontFromSheet, sheetChars } from "./sheet.js";
import { svgStrokes, pdfStrokes, fitToPage } from "./vector.js";
import { License, LicenseError, checkoutLink } from "./license.js";
import { fontStore, newId } from "./storage.js";
import { Random } from "./random.js";

const $ = (id) => document.getElementById(id);
const asset = (p) => new URL(`../${p}`, import.meta.url);

const SAMPLE_TEXT = `# Weekend plans
Shopping list: apples, oat milk, rice, coffee beans and 6 eggs.
Call the plumber about the kitchen tap.

Meeting notes
- Move the team call to Thursday 14:00
- Draft the budget for the spring fair
- Ask for two more volunteers`;

const license = new License(CONFIG);
const fontCache = new Map();      // id -> Font
let savedFonts = [];              // [{id, name, created, font}]
let sessionFont = null;           // {name, font} built from a sheet but not saved
let sheetLayout = null;

// ---------------------------------------------------------------- helpers
function setStatus(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle("error", !!isError);
}

function download(bytes, filename, mime) {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function slug(text, fallback = "typetoink-note") {
  const first = (text || "").split("\n").map((l) => l.replace(/^#\s+/, "").trim()).find(Boolean) || "";
  const s = first.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return s || fallback;
}

function debounce(fn, ms) {
  let t = null;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

async function readFileBytes(file) {
  return new Uint8Array(await file.arrayBuffer());
}

const prefs = {
  load() { try { return JSON.parse(localStorage.getItem("typetoink.prefs.v1") || "{}"); } catch (err) { return {}; } },
  save(v) { try { localStorage.setItem("typetoink.prefs.v1", JSON.stringify(v)); } catch (err) { /* private mode */ } },
};

async function builtinFont(name) {
  const id = `builtin:${name}`;
  if (fontCache.has(id)) return fontCache.get(id);
  const res = await fetch(asset(`fonts/${BUILTIN[name].file}`));
  if (!res.ok) throw new Error(`The ${name} font could not be loaded.`);
  const f = new Font(await res.json());
  fontCache.set(id, f);
  return f;
}

async function fontById(id) {
  if (id.startsWith("builtin:")) return builtinFont(id.slice(8));
  if (fontCache.has(id)) return fontCache.get(id);
  if (id === "session" && sessionFont) return new Font(sessionFont.font);
  const rec = savedFonts.find((r) => `user:${r.id}` === id);
  if (!rec) return builtinFont("script");
  const f = new Font(rec.font);
  fontCache.set(id, f);
  return f;
}

// ---------------------------------------------------------------- tabs
function setupTabs() {
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const select = (tab, focus) => {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute("aria-selected", on ? "true" : "false");
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute("aria-controls")).hidden = !on;
    }
    if (focus) tab.focus();
    if (tab.id === "tab-write") renderWrite();
    if (tab.id === "tab-convert") renderVector();
    if (tab.id === "tab-hand" && lastSheet) showSheetResult();
  };
  tabs.forEach((t, i) => {
    t.addEventListener("click", () => select(t, false));
    t.addEventListener("keydown", (e) => {
      let j = null;
      if (e.key === "ArrowRight") j = (i + 1) % tabs.length;
      else if (e.key === "ArrowLeft") j = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") j = 0;
      else if (e.key === "End") j = tabs.length - 1;
      if (j !== null) { e.preventDefault(); select(tabs[j], true); }
    });
  });
  return select;
}

// ---------------------------------------------------------------- write
const W = {
  pages: [[]], page: 0, missing: new Set(),
};

function writeSettings() {
  return {
    font: $("font").value,
    paper: $("paper").value,
    size: Number($("size").value),
    pen: Number($("pen").value),
    slant: Number($("slant").value),
    jitter: Number($("jitter").value),
    line: Number($("line").value),
    color: $("color").value,
    seed: Math.max(0, Math.trunc(Number($("seed").value) || 0)),
  };
}

function updateOutputs() {
  $("size-out").textContent = `${Number($("size").value).toFixed(1)} mm`;
  $("pen-out").textContent = `${Number($("pen").value).toFixed(2)} mm`;
  $("slant-out").textContent = `${$("slant").value} deg`;
  $("jitter-out").textContent = `${Math.round(Number($("jitter").value) * 100)} %`;
  $("line-out").textContent = `${Number($("line").value).toFixed(1)} x`;
  $("vec-pen-out").textContent = `${Number($("vec-pen").value).toFixed(2)} mm`;
  for (const b of document.querySelectorAll(".swatch")) b.setAttribute("aria-pressed", String(b.dataset.color === $("color").value));
}

let writeToken = 0;
async function renderWrite() {
  updateOutputs();
  const s = writeSettings();
  const { font: _f, ...keep } = s;
  prefs.save({ ...keep, font: s.font.startsWith("builtin:") || s.font.startsWith("user:") ? s.font : undefined });
  const token = ++writeToken;
  let font;
  try {
    font = await fontById(s.font);
  } catch (err) {
    setStatus($("write-status"), err.message, true);
    return;
  }
  if (token !== writeToken) return;
  const { pages, missing } = layoutText($("text").value, font, {
    size: s.size, pen: s.pen, slant: s.slant, jitter: s.jitter, lineHeight: s.line, color: s.color,
    ruling: paperRuling($("paper").value),
  }, s.seed);
  W.pages = pages; W.missing = missing;
  W.page = Math.min(W.page, pages.length - 1);
  const miss = [...missing].filter((c) => c.trim());
  $("missing").hidden = !miss.length;
  if (miss.length) $("missing").textContent = `Not in this font, left out: ${miss.slice(0, 30).join(" ")}${miss.length > 30 ? " ..." : ""}`;
  drawWritePage();
}

function drawWritePage() {
  const n = W.pages.length;
  $("page-counter").textContent = `Page ${W.page + 1} of ${n}`;
  $("prev").disabled = W.page === 0;
  $("next").disabled = W.page >= n - 1;
  drawPage($("preview"), W.pages[W.page], { paper: $("paper").value });
  const lim = license.limits().pagesPerNote;
  const over = n > lim;
  $("page-limit").hidden = !over;
  if (over) {
    $("page-limit").textContent = `Your note has ${n} pages. The free version exports ${lim} page per note, so the download will contain page 1 only. Pro removes this limit.`;
  }
}

const QUOTA_MSG = "You have used today's free downloads in this browser. Come back tomorrow, or unlock Pro for unlimited downloads.";

/** count a free download; false (and a message) when today's free downloads are used up */
function takeDownload(statusEl) {
  if (license.useDownload()) return true;
  setStatus(statusEl, QUOTA_MSG, true);
  return false;
}

function exportPages() {
  const lim = license.limits().pagesPerNote;
  return W.pages.slice(0, lim);
}

async function writeDownload(kind) {
  const st = $("write-status");
  try {
    if (!takeDownload(st)) return;
    setStatus(st, "Preparing the file...");
    const s = writeSettings();
    const name = slug($("text").value);
    if (kind === "sdocx") {
      const bytes = await toNote(exportPages(), { paper: s.paper, seed: s.seed }).toBytes();
      download(bytes, `${name}.sdocx`, "application/octet-stream");
    } else if (kind === "pdf") {
      download(await toPdf(exportPages(), { paper: s.paper }), `${name}.pdf`, "application/pdf");
    } else {
      download(toSvg(W.pages[W.page], { paper: s.paper }), `${name}-page${W.page + 1}.svg`, "image/svg+xml");
    }
    setStatus(st, "Downloaded. Open the .sdocx file with Samsung Notes to edit the strokes.");
  } catch (err) {
    setStatus(st, `Could not create the file: ${err.message}`, true);
  }
}

async function fillFontPicker(selected) {
  const sel = $("font");
  const cur = selected || sel.value;
  sel.textContent = "";
  const g1 = document.createElement("optgroup");
  g1.label = "Built-in fonts";
  for (const [key, v] of Object.entries(BUILTIN)) g1.append(new Option(v.label, `builtin:${key}`));
  sel.append(g1);
  if (savedFonts.length || sessionFont) {
    const g2 = document.createElement("optgroup");
    g2.label = "Your handwriting";
    for (const r of savedFonts) g2.append(new Option(r.name, `user:${r.id}`));
    if (sessionFont) g2.append(new Option(`${sessionFont.name} (not saved)`, "session"));
    sel.append(g2);
  }
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : "builtin:script";
}

function setupWrite() {
  const p = prefs.load();
  $("text").value = SAMPLE_TEXT;
  for (const [k, id] of [["paper", "paper"], ["size", "size"], ["pen", "pen"], ["slant", "slant"], ["jitter", "jitter"],
    ["line", "line"], ["color", "color"], ["seed", "seed"]]) {
    if (p[k] !== undefined && p[k] !== null) $(id).value = p[k];
  }
  const rerender = debounce(renderWrite, 120);
  for (const id of ["text", "size", "pen", "slant", "jitter", "line", "color", "seed"]) $(id).addEventListener("input", rerender);
  for (const id of ["font", "paper"]) $(id).addEventListener("change", renderWrite);
  for (const b of document.querySelectorAll(".swatch")) {
    b.addEventListener("click", () => { $("color").value = b.dataset.color; renderWrite(); });
  }
  $("shuffle").addEventListener("click", () => {
    $("seed").value = String(1 + Math.floor(Math.random() * 999999));
    renderWrite();
  });
  $("prev").addEventListener("click", () => { if (W.page > 0) { W.page--; drawWritePage(); } });
  $("next").addEventListener("click", () => { if (W.page < W.pages.length - 1) { W.page++; drawWritePage(); } });
  $("dl-sdocx").addEventListener("click", () => writeDownload("sdocx"));
  $("dl-pdf").addEventListener("click", () => writeDownload("pdf"));
  $("dl-svg").addEventListener("click", () => writeDownload("svg"));
  return p.font;
}

// ---------------------------------------------------------------- handwriting
let lastSheet = null;   // {font, report}

async function getSheetLayout() {
  if (!sheetLayout) {
    const res = await fetch(asset("assets/sheet-v1.json"));
    if (!res.ok) throw new Error("The sheet layout could not be loaded.");
    sheetLayout = await res.json();
  }
  return sheetLayout;
}

function showSheetResult() {
  const { font, report } = lastSheet;
  const lay = sheetLayout;
  $("sheet-result").hidden = false;
  const ul = $("sheet-report");
  ul.textContent = "";
  const total = sheetChars(lay).length;
  const items = [
    `Characters found: ${report.characters} of ${total}`,
    report.missing.length ? `Missing: ${report.missing.map((c) => (/\p{M}/u.test(c) ? `\u25cc${c}` : c)).join(" ")}` : "Missing: none",
    `Capital letter height: ${report.capHeightMm} mm`,
  ];
  if (report.unassignedStrokes) items.push(`${report.unassignedStrokes} stroke(s) were outside the boxes and were left out.`);
  for (const t of items) { const li = document.createElement("li"); li.textContent = t; ul.append(li); }
  drawAlphabet($("alphabet"), new Font(font), sheetChars(lay), new Random(1));
}

async function onSheetFile(file) {
  const st = $("sheet-status");
  if (!file) return;
  try {
    setStatus(st, "Reading the sheet...");
    const lay = await getSheetLayout();
    const name = $("font-name").value.trim() || "My handwriting";
    lastSheet = await fontFromSheet(await readFileBytes(file), lay, name);
    if (!lastSheet.report.characters) {
      setStatus(st, "No handwriting was found in the boxes. Write in the boxes with a dark or coloured pen (not grey or light blue) and export again.", true);
      return;
    }
    sessionFont = { name, font: lastSheet.font };
    fontCache.delete("session");
    await fillFontPicker();
    showSheetResult();
    setStatus(st, "Done. Save the font to keep it, or pick it in the Write tab to try it now.");
  } catch (err) {
    setStatus(st, err.message || "This file could not be read.", true);
  }
}

async function refreshFontList() {
  const store = await fontStore();
  savedFonts = (await store.list()).sort((a, b) => a.created - b.created);
  const ul = $("font-list");
  ul.textContent = "";
  if (!savedFonts.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "No saved fonts yet.";
    ul.append(li);
  }
  for (const r of savedFonts) {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = `${r.name} (${Object.keys(r.font.glyphs || {}).length} characters)`;
    const actions = document.createElement("span");
    actions.className = "actions";
    const btn = (label, fn, cls = "btn ghost small") => {
      const b = document.createElement("button");
      b.type = "button"; b.className = cls; b.textContent = label;
      b.addEventListener("click", fn);
      actions.append(b);
      return b;
    };
    btn("Use", async () => {
      await fillFontPicker(`user:${r.id}`);
      $("tab-write").click();
    }).setAttribute("aria-label", `Use ${r.name} in the Write tab`);
    btn("Rename", async () => {
      const n = prompt("New name for this font", r.name);
      if (!n || !n.trim()) return;
      r.name = n.trim().slice(0, 60);
      r.font.name = r.name;
      await (await fontStore()).put(r);
      fontCache.delete(`user:${r.id}`);
      await refreshFontList();
    }).setAttribute("aria-label", `Rename ${r.name}`);
    btn("Download .json", () => download(JSON.stringify(r.font), `${slug(r.name, "handwriting")}.json`, "application/json"))
      .setAttribute("aria-label", `Download ${r.name} as JSON`);
    btn("Delete", async () => {
      if (!confirm(`Delete the font "${r.name}" from this browser? Download it first if you want to keep a copy.`)) return;
      await (await fontStore()).remove(r.id);
      fontCache.delete(`user:${r.id}`);
      await refreshFontList();
    }, "btn danger small").setAttribute("aria-label", `Delete ${r.name}`);
    li.append(name, actions);
    ul.append(li);
  }
  await fillFontPicker();
}

async function saveFont(fontData, statusEl) {
  const lim = license.limits().handwritingFonts;
  if (savedFonts.length >= lim) {
    setStatus(statusEl, `The free version keeps ${lim} handwriting font. Delete the saved one or unlock Pro. You can still download this font as .json.`, true);
    return false;
  }
  const rec = { id: newId(), name: fontData.name || "My handwriting", created: Date.now(), font: fontData };
  try {
    await (await fontStore()).put(rec);
  } catch (err) {
    setStatus(statusEl, err.message, true);
    return false;
  }
  await refreshFontList();
  await fillFontPicker(`user:${rec.id}`);
  setStatus(statusEl, `Saved "${rec.name}". It is now selected in the Write tab.`);
  return true;
}

function setupHandwriting() {
  $("sheet-file").addEventListener("change", (e) => onSheetFile(e.target.files[0]));
  $("font-name").addEventListener("input", () => {
    if (lastSheet) lastSheet.font.name = $("font-name").value.trim() || "My handwriting";
  });
  $("save-font").addEventListener("click", async () => {
    if (!lastSheet) return;
    const data = { ...lastSheet.font, name: $("font-name").value.trim() || "My handwriting" };
    if (await saveFont(data, $("sheet-status"))) { sessionFont = null; await fillFontPicker(); }
  });
  $("export-new-font").addEventListener("click", () => {
    if (!lastSheet) return;
    const data = { ...lastSheet.font, name: $("font-name").value.trim() || "My handwriting" };
    download(JSON.stringify(data), `${slug(data.name, "handwriting")}.json`, "application/json");
  });
  $("font-import").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    const st = $("fonts-status");
    if (!file) return;
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error("This file is too large for a font.");
      const data = JSON.parse(await file.text());
      validateFontData(data);
      await saveFont(data, st);
    } catch (err) {
      setStatus(st, `This is not a usable TypeToInk font: ${err.message}`, true);
    } finally {
      e.target.value = "";
    }
  });
}

// ---------------------------------------------------------------- convert
const V = { source: null, pages: [], page: 0, name: "drawing", dropped: 0 };

function vectorPages() {
  const color = $("vec-color").value, width = Number($("vec-pen").value);
  const fit = $("vec-fit").checked;
  return V.pages.map((lines) => (fit ? fitToPage(lines) : lines).map((pts) => ({ points: pts, color, width })));
}

function renderVector() {
  updateOutputs();
  const has = V.pages.length > 0;
  $("vec-dl").disabled = !has;
  $("vec-prev").disabled = !has || V.page === 0;
  $("vec-next").disabled = !has || V.page >= V.pages.length - 1;
  $("vec-counter").textContent = has ? `Page ${V.page + 1} of ${V.pages.length}` : "No drawing yet";
  const pages = vectorPages();
  drawPage($("vec-preview"), has ? pages[V.page] : [], { paper: $("vec-paper").value });
  $("vec-limit").hidden = !V.dropped;
  if (V.dropped) {
    $("vec-limit").textContent = `This PDF has ${V.pages.length + V.dropped} pages. The free version imports the first page only; Pro imports every page.`;
  }
}

async function onVectorFile(file) {
  const st = $("vec-status");
  if (!file) return;
  try {
    if (file.size > 50 * 1024 * 1024) throw new Error("This file is larger than 50 MB.");
    setStatus(st, "Reading the drawing...");
    const bytes = await readFileBytes(file);
    const isPdf = bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
    let pages;
    if (isPdf) pages = (await pdfStrokes(bytes)).map((p) => p.lines);
    else pages = [svgStrokes(new TextDecoder().decode(bytes))];
    const lim = license.limits().pdfImportPages;
    V.dropped = Math.max(0, pages.length - lim);
    pages = pages.slice(0, lim);
    const n = pages.reduce((a, p) => a + p.length, 0);
    V.pages = pages; V.page = 0; V.name = slug(file.name.replace(/\.[^.]+$/, ""), "drawing");
    if (!n) setStatus(st, "No outlines were found. Paths, lines and shapes are converted; text and pictures are not.", true);
    else setStatus(st, `Found ${n} stroke(s) on ${pages.length} page(s).`);
    renderVector();
  } catch (err) {
    V.pages = []; V.dropped = 0;
    renderVector();
    setStatus(st, `This drawing could not be read: ${err.message}`, true);
  }
}

function setupConvert() {
  $("vec-file").addEventListener("change", (e) => onVectorFile(e.target.files[0]));
  for (const id of ["vec-fit", "vec-paper", "vec-color"]) $(id).addEventListener("change", renderVector);
  $("vec-pen").addEventListener("input", debounce(renderVector, 80));
  $("vec-color").addEventListener("input", debounce(renderVector, 80));
  $("vec-prev").addEventListener("click", () => { if (V.page > 0) { V.page--; renderVector(); } });
  $("vec-next").addEventListener("click", () => { if (V.page < V.pages.length - 1) { V.page++; renderVector(); } });
  $("vec-dl").addEventListener("click", async () => {
    const st = $("vec-status");
    try {
      const pages = vectorPages().filter((p) => p.length);
      if (!pages.length) throw new Error("there are no strokes to write");
      if (!takeDownload(st)) return;
      const bytes = await toNote(pages, { paper: $("vec-paper").value, smooth: false }).toBytes();
      download(bytes, `${V.name}.sdocx`, "application/octet-stream");
      setStatus(st, "Downloaded. Open the .sdocx file with Samsung Notes.");
    } catch (err) {
      setStatus(st, `Could not create the file: ${err.message}`, true);
    }
  });
}

// ---------------------------------------------------------------- licence and pricing
function renderLicense() {
  const s = license.state();
  $("beta-note").hidden = s.paywall;
  $("license-box").hidden = !s.paywall;
  $("price-yearly").textContent = CONFIG.yearlyPrice;
  $("price-lifetime").textContent = CONFIG.lifetimePrice;
  $("price-lifetime-regular").textContent = CONFIG.lifetimeRegular;
  let live = false;
  for (const [id, plan] of [["buy", "yearly"], ["buy-lifetime", "lifetime"]]) {
    const btn = $(id);
    const link = checkoutLink(CONFIG, plan);
    if (link) {
      live = true;
      btn.href = link.href;
      btn.textContent = link.label;
      btn.removeAttribute("aria-disabled");
      btn.removeAttribute("role");
      btn.target = "_blank";   // checkout in a new tab, so the key can be pasted here afterwards
      btn.rel = "noopener";
    } else {
      btn.removeAttribute("href");
      btn.setAttribute("aria-disabled", "true");
      btn.setAttribute("role", "link");
      btn.textContent = "Coming soon";
    }
  }
  $("buy-note").textContent = live
    ? "Checkout opens in a new tab and is handled by Polar. Your licence key arrives by email; enter it in the Pro licence box of the app."
    : (s.paywall ? "Pro will be available soon." : "During the beta every feature is free.");
  if (s.paywall) {
    $("license-state").textContent = s.hasKey
      ? `Pro is active on this device (key ${s.key}).`
      : "You are using the free version. Enter your licence key to unlock Pro.";
    $("license-forget").hidden = !s.hasKey;
  }
  if (W.pages) drawWritePage();
}

function setupLicense() {
  license.onChange(renderLicense);
  $("license-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const st = $("license-state");
    st.textContent = "Checking the key...";
    try {
      await license.activate($("license-key").value);
      $("license-key").value = "";
      renderLicense();
    } catch (err) {
      st.textContent = err instanceof LicenseError ? err.message : "The key could not be checked. Please try again.";
    }
  });
  $("license-forget").addEventListener("click", () => { license.forget().then(renderLicense); });
  renderLicense();
  license.refresh().then(renderLicense).catch(() => { /* offline: keep the cached state */ });
}

// ---------------------------------------------------------------- start
async function main() {
  setupTabs();
  const prefFont = setupWrite();
  setupHandwriting();
  setupConvert();
  setupLicense();
  await fillFontPicker(prefFont);
  renderWrite();
  renderVector();
  window.addEventListener("resize", debounce(() => { drawWritePage(); renderVector(); }, 150));
  try {
    await refreshFontList();
    if (prefFont && prefFont.startsWith("user:") && $("font").value !== prefFont) {
      await fillFontPicker(prefFont);
      renderWrite();
    }
  } catch (err) {
    setStatus($("fonts-status"), "Saved fonts are not available in this browser mode.", true);
  }
}

main();
