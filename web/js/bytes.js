// Byte helpers shared by the writer and the reader: a growable little-endian writer, readers,
// SHA-256, CRC-32 and deflate through the platform's CompressionStream.

const te = new TextEncoder();

export class ByteWriter {
  constructor(size = 256) {
    this.buf = new Uint8Array(size);
    this.dv = new DataView(this.buf.buffer);
    this.length = 0;
  }

  _need(n) {
    if (this.length + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.length + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.length));
    this.buf = nb;
    this.dv = new DataView(nb.buffer);
  }

  u8(v) { this._need(1); this.buf[this.length++] = v & 0xff; return this; }
  u16(v) { this._need(2); this.dv.setUint16(this.length, v, true); this.length += 2; return this; }
  i16(v) { this._need(2); this.dv.setInt16(this.length, v, true); this.length += 2; return this; }
  u32(v) { this._need(4); this.dv.setUint32(this.length, v >>> 0, true); this.length += 4; return this; }
  i32(v) { this._need(4); this.dv.setInt32(this.length, v | 0, true); this.length += 4; return this; }
  i64(v) { this._need(8); this.dv.setBigInt64(this.length, BigInt(v), true); this.length += 8; return this; }
  f32(v) { this._need(4); this.dv.setFloat32(this.length, v, true); this.length += 4; return this; }
  f64(v) { this._need(8); this.dv.setFloat64(this.length, v, true); this.length += 8; return this; }

  /** unsigned little-endian integer of n bytes */
  uint(v, n) {
    let x = BigInt(v);
    for (let i = 0; i < n; i++) { this.u8(Number(x & 0xffn)); x >>= 8n; }
    return this;
  }

  bytes(b) { this._need(b.length); this.buf.set(b, this.length); this.length += b.length; return this; }
  zeros(n) { this._need(n); this.buf.fill(0, this.length, this.length + n); this.length += n; return this; }
  ascii(s) { for (let i = 0; i < s.length; i++) this.u8(s.charCodeAt(i)); return this; }

  /** u16 count of UTF-16 code units, then UTF-16LE */
  str16(s) {
    this.u16(s.length);
    for (let i = 0; i < s.length; i++) this.u16(s.charCodeAt(i));
    return this;
  }

  /** u32 count of UTF-16 code units, then UTF-16LE */
  str32(s) {
    this.u32(s.length);
    for (let i = 0; i < s.length; i++) this.u16(s.charCodeAt(i));
    return this;
  }

  result() { return this.buf.slice(0, this.length); }
}

/** small helper: build bytes with a callback */
export function build(fn) {
  const w = new ByteWriter();
  fn(w);
  return w.result();
}

export function concat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function view(d) { return new DataView(d.buffer, d.byteOffset, d.byteLength); }
export function u16(d, o) { return view(d).getUint16(o, true); }
export function i16(d, o) { return view(d).getInt16(o, true); }
export function u32(d, o) { return view(d).getUint32(o, true); }
export function i32(d, o) { return view(d).getInt32(o, true); }
export function i64(d, o) { return view(d).getBigInt64(o, true); }
export function f32(d, o) { return view(d).getFloat32(o, true); }
export function f64(d, o) { return view(d).getFloat64(o, true); }

/** little-endian unsigned integer of n bytes as a Number (n <= 6) */
export function uintLE(d, o, n) {
  let v = 0;
  for (let i = n - 1; i >= 0; i--) v = v * 256 + d[o + i];
  return v;
}

export function readStr16(d, o) {
  const n = u16(d, o);
  let s = "";
  for (let i = 0; i < n; i++) s += String.fromCharCode(u16(d, o + 2 + 2 * i));
  return [s, o + 2 + 2 * n];
}

export function utf8(s) { return te.encode(s); }
export function ascii(s) { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff; return b; }

/** bytes -> string with one char per byte (for regex work on binary data) */
export function latin1(d) {
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < d.length; i += CH) s += String.fromCharCode.apply(null, d.subarray(i, i + CH));
  return s;
}

export function equal(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function endsWith(d, tail) {
  if (d.length < tail.length) return false;
  return equal(d.subarray(d.length - tail.length), tail);
}

export function hex(d) {
  let s = "";
  for (const b of d) s += b.toString(16).padStart(2, "0");
  return s;
}

export async function sha256(data) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

let CRC_TABLE = null;
export function crc32(data) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function pump(data, stream, lenient) {
  const reader = new Blob([data]).stream().pipeThrough(stream).getReader();
  const chunks = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  } catch (err) {
    if (!lenient || !chunks.length) throw err;
  }
  return concat(chunks);
}

/** format: "deflate-raw" (ZIP members) or "deflate" (zlib wrapper, PDF and PNG streams) */
export function compress(data, format = "deflate-raw") {
  return pump(data, new CompressionStream(format), false);
}

/** lenient: return what was decoded before an error (trailing bytes after a PDF stream) */
export function decompress(data, format = "deflate-raw", lenient = false) {
  return pump(data, new DecompressionStream(format), lenient);
}

/** Python's round(): halves go to the even neighbour */
export function roundHalfEven(x) {
  let r = Math.round(x);
  if (Math.abs(x % 1) === 0.5 && r % 2 !== 0) r -= 1;
  return r === 0 ? 0 : r;   // never -0, like Python's int
}
