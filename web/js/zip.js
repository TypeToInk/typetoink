// Minimal ZIP writer and reader (no ZIP64, no encryption), using the platform's deflate.

import { build, concat, crc32, compress, decompress, u16, u32, utf8 } from "./bytes.js";

function dosTime(date) {
  const year = Math.max(1980, date.getFullYear());
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return [time, day];
}

/** entries: [[name, data, deflate], ...] -> ZIP bytes (same header fields as Python's zipfile) */
export async function writeZip(entries, date = new Date()) {
  const [time, day] = dosTime(date);
  const parts = [], central = [];
  let offset = 0;
  for (const [name, data, deflate] of entries) {
    const nameBytes = utf8(name);
    const flags = /[^\x00-\x7f]/.test(name) ? 0x800 : 0;
    const body = deflate ? await compress(data, "deflate-raw") : data;
    const crc = crc32(data);
    const method = deflate ? 8 : 0;
    const local = build((w) => {
      w.u32(0x04034b50).u16(20).u16(flags).u16(method).u16(time).u16(day);
      w.u32(crc).u32(body.length).u32(data.length).u16(nameBytes.length).u16(0).bytes(nameBytes);
    });
    central.push(build((w) => {
      w.u32(0x02014b50).u16(20).u16(20).u16(flags).u16(method).u16(time).u16(day);
      w.u32(crc).u32(body.length).u32(data.length).u16(nameBytes.length).u16(0).u16(0).u16(0).u16(0);
      w.u32(0o600 << 16).u32(offset).bytes(nameBytes);
    }));
    parts.push(local, body);
    offset += local.length + body.length;
  }
  const cd = concat(central);
  const eocd = build((w) => {
    w.u32(0x06054b50).u16(0).u16(0).u16(entries.length).u16(entries.length);
    w.u32(cd.length).u32(offset).u16(0);
  });
  return concat([...parts, cd, eocd]);
}

/** -> {names(), read(name) -> Promise<Uint8Array|null>, tail} ; tail = bytes after the ZIP directory */
export async function readZip(data) {
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557 - 1024); i--) {
    if (data[i] === 0x50 && data[i + 1] === 0x4b && data[i + 2] === 5 && data[i + 3] === 6) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a ZIP file (a Samsung Notes .sdocx file is a ZIP archive)");
  const count = u16(data, eocd + 10);
  const cdOff = u32(data, eocd + 16);
  const tail = data.subarray(eocd + 22 + u16(data, eocd + 20));
  const entries = new Map();
  let o = cdOff;
  for (let i = 0; i < count; i++) {
    if (u32(data, o) !== 0x02014b50) throw new Error("damaged ZIP directory");
    const method = u16(data, o + 10);
    const csize = u32(data, o + 20), usize = u32(data, o + 24);
    const nlen = u16(data, o + 28), elen = u16(data, o + 30), clen = u16(data, o + 32);
    const lho = u32(data, o + 42);
    const name = new TextDecoder().decode(data.subarray(o + 46, o + 46 + nlen));
    entries.set(name, { method, csize, usize, lho });
    o += 46 + nlen + elen + clen;
  }
  const cache = new Map();
  return {
    tail,
    names: () => [...entries.keys()],
    async read(name) {
      const e = entries.get(name);
      if (!e) return null;
      if (cache.has(name)) return cache.get(name);
      if (u32(data, e.lho) !== 0x04034b50) throw new Error("damaged ZIP entry " + name);
      const start = e.lho + 30 + u16(data, e.lho + 26) + u16(data, e.lho + 28);
      const raw = data.subarray(start, start + e.csize);
      let out;
      if (e.method === 0) out = raw;
      else if (e.method === 8) out = await decompress(raw, "deflate-raw");
      else throw new Error(`unsupported compression in ${name}`);
      cache.set(name, out);
      return out;
    },
  };
}
