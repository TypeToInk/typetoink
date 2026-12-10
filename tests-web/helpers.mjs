// Shared helpers for the web module tests (node --test tests-web/).
import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { Font } from "../web/js/fonts.js";
import { build, compress, crc32, concat, ascii } from "../web/js/bytes.js";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const WEB = join(ROOT, "web");

export function loadFont(name) {
  return new Font(JSON.parse(readFileSync(join(WEB, "fonts", `${name}.json`), "utf8")));
}

export function loadLayout() {
  return JSON.parse(readFileSync(join(WEB, "assets", "sheet-v1.json"), "utf8"));
}

export function tempDir() {
  return mkdtempSync(join(tmpdir(), "typetoink-web-"));
}

export const MTIME = 1_800_000_000_000_000;

/** a solid-colour PNG */
export async function png(w, h, rgb = [200, 60, 60]) {
  const raw = new Uint8Array(h * (1 + 3 * w));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + 3 * w)] = 0;
    for (let x = 0; x < w; x++) raw.set(rgb, y * (1 + 3 * w) + 1 + 3 * x);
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

export function python(args, opts = {}) {
  return spawnSync("python", args, {
    cwd: ROOT, encoding: "utf8", env: { ...process.env, PYTHONPATH: join(ROOT, "src"), PYTHONUTF8: "1" }, ...opts,
  });
}

let pyOk = null;
export function hasPython() {
  if (pyOk === null) {
    const r = python(["-c", "import typetoink; print('ok')"]);
    pyOk = r.status === 0 && r.stdout.includes("ok");
  }
  return pyOk;
}

export const CHECKER = process.env.SDOCX_CLI || "sdocx-cli";
export const hasChecker = () => existsSync(CHECKER);

export { build };
