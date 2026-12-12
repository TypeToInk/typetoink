"""Read and write Samsung Notes ``.sdocx`` files with real, editable pen strokes.

Everything a written file contains is generated here from documented structures: no bytes are
copied from any existing note. The layout follows the community reverse-engineering notes of
github.com/twangodev/sdocx (``docs/reverse-engineering/file-format.md``).

Archive members written by :class:`Note`::

    pageIdInfo.dat        note hash + ordered page ids and page hashes
    <page uuid>.page      page header, one layer, stroke and image objects, hashes
    media/mediaInfo.dat   media manifest (images)
    media/<id>@<name>     image files
    note.note             document header, empty title and body, pen settings, SHA-256 trailer
    end_tag.bin           document summary (also appended after the ZIP directory)

Integrity chain::

    object hash = SHA256(uuid + str(modified_time_us))
    layer hash  = SHA256(object hashes in depth-first order + identity(layer))
    page hash   = SHA256(layer hashes + identity(page))
    note hash   = SHA256(note.note without its last 32 bytes) = note.note[-32:] = pageIdInfo.dat[:32]

Coordinates are Samsung Notes canvas units: the page is 1440 units wide (A4 portrait is 1440 x 2036),
y grows downwards.
"""
from __future__ import annotations

import colorsys
import hashlib
import io
import math
import os
import random
import struct
import time
import uuid as _uuid
import zipfile

__all__ = ["Note", "Page", "Pen", "Paper", "PAGE_W", "PAGE_H", "MM", "verify", "read_strokes",
           "SdocxFile", "roundtrip", "info"]

PAGE_W = 1440                     # canvas units across a page
PAGE_H = 2036                     # A4 portrait height in canvas units
MM = PAGE_W / 210.0               # canvas units per millimetre on an A4 page
PAGE_GAP = 32                     # vertical padding between pages in the note header
FORMAT_VERSION = 4000
MEDIA_VERSION = 5500
PAGE_SIG = b"Page for SAMSUNG S-Pen SDK"
DOC_SIG = b"Document for S-Pen SDK"
PEN_NAME = "com.samsung.android.sdk.pen.pen.preload.InkPen2"
PEN_ADVANCED = "9;"

T_STROKE, T_IMAGE = 1, 3
MAX_POINTS = 60000                # the point count is a u16

# Paper (page template) ids used by Samsung Notes page backgrounds.
PAPER = {
    "plain": 0,
    "lines-narrow": 1, "lines": 2, "lines-wide": 3,
    "grid-narrow": 4, "grid": 5, "grid-wide": 6,
    "dots-narrow": 7, "dots": 8, "dots-wide": 9,
}


# ---------------------------------------------------------------- primitives
def _u16(d, o): return struct.unpack_from("<H", d, o)[0]
def _u32(d, o): return struct.unpack_from("<I", d, o)[0]
def _i64(d, o): return struct.unpack_from("<q", d, o)[0]
def _sha(b): return hashlib.sha256(b).digest()


def _identity(uid: str, mtime: int) -> bytes:
    return _sha((uid + str(mtime)).encode("utf-8"))


def _str16(s: str) -> bytes:
    """u16 count of UTF-16 code units, then UTF-16LE"""
    b = s.encode("utf-16le")
    return struct.pack("<H", len(b) // 2) + b


def _read_str16(d, o):
    n = _u16(d, o)
    return d[o + 2:o + 2 + 2 * n].decode("utf-16le"), o + 2 + 2 * n


def _now_us() -> int:
    return int(time.time() * 1e6)


def _new_uuid(rng: random.Random, mtime_us: int, counter: int) -> str:
    """time-based (version 1) id like Samsung Notes uses, built from the note time, a counter and a
    random node with the multicast bit set (never the machine's hardware address)"""
    ts = mtime_us * 10 + 0x01B21DD213814000 + counter
    node = rng.getrandbits(48) | (1 << 40)
    seq = rng.getrandbits(14)
    return str(_uuid.UUID(fields=(ts & 0xFFFFFFFF, (ts >> 32) & 0xFFFF, ((ts >> 48) & 0x0FFF) | 0x1000,
                                  0x80 | (seq >> 8), seq & 0xFF, node)))


def _argb(color) -> int:
    """'#rrggbb', '#aarrggbb' or an int -> ARGB int"""
    if isinstance(color, int):
        return color & 0xFFFFFFFF if color > 0xFFFFFF else 0xFF000000 | color
    c = color.lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    if len(c) == 6:
        return 0xFF000000 | int(c, 16)
    if len(c) == 8:
        return int(c, 16)
    raise ValueError("bad colour: %r" % (color,))


def _frame(ftype: int, prop: int, prop_len: int, field: int, field_len: int, fixed: bytes, flex: bytes) -> bytes:
    """generic object frame: size, type, relative flexible offset, length-prefixed masks, fixed, flexible"""
    head_len = 4 + 2 + 4 + 1 + prop_len + 1 + field_len
    flex_off = head_len + len(fixed)
    size = flex_off + len(flex)
    return (struct.pack("<IhI", size, ftype, flex_off if flex else 0) +
            bytes([prop_len]) + prop.to_bytes(prop_len, "little") +
            bytes([field_len]) + field.to_bytes(field_len, "little") + fixed + flex)


def _sm16(v: int) -> int:
    """signed int -> u16 sign-magnitude"""
    if v < -0x7FFF or v > 0x7FFF:
        raise ValueError("delta out of range")
    return (0x8000 | -v) if v < 0 else v


def _from_sm16(v: int) -> int:
    return -(v & 0x7FFF) if v & 0x8000 else v


# ---------------------------------------------------------------- object frames
def _base_frame(uid: str, mtime: int, bbox, flex_fields: int, flex: bytes) -> bytes:
    """type-0 common object frame: version, uuid, time, bounds, replay time, resize mode (+ flexible)"""
    fixed = (struct.pack("<I", FORMAT_VERSION) + struct.pack("<H", 36) + uid.encode("ascii") +
             struct.pack("<q", mtime) + struct.pack("<4d", *bbox) + struct.pack("<iB", 0, 0))
    return _frame(0, 0x01BF, 2, flex_fields, 4, fixed, flex)


# shape-base frame (type 6) flexible fields: no outline (colour kind 2, width 0) and an empty effect record
_SHAPE_BASE_FLEX = (struct.pack("<I", 19) + struct.pack("<HI", 1, 2) + struct.pack("<I", 0xFF) + bytes(9) +
                    struct.pack("<I", 12) + bytes(12))


def _shape_base_frame(magnetic_points=()) -> bytes:
    """type-6 shape base: magnetic (snap) points, connection settings, outline settings"""
    fixed = struct.pack("<I", len(magnetic_points))
    for x, y in magnetic_points:
        fixed += struct.pack("<dd", x, y)
    fixed += struct.pack("<I", 4) + bytes(5)
    return _frame(6, 0, 1, 0x0C, 1, fixed, _SHAPE_BASE_FLEX)


def _text_common(text="", margins=(16.0, 10.0, 16.0, 10.0), spans=(), paragraphs=(), sections=()) -> bytes:
    """sized TextCommon payload: text, style spans, paragraphs, margins, gravity, page text sections"""
    b = bytearray(struct.pack("<I", len(text.encode("utf-16le")) // 2) + text.encode("utf-16le"))
    b += struct.pack("<I", len(spans))
    for stype, start, end, payload in spans:
        rec = struct.pack("<IIII", stype, start, end, 1) + payload
        b += struct.pack("<H", len(rec)) + rec
    b += struct.pack("<I", len(paragraphs))
    for ptype, start, end, payload in paragraphs:
        rec = struct.pack("<III", ptype, start, end) + payload
        b += struct.pack("<H", len(rec)) + rec
    b += struct.pack("<4f", *margins) + b"\0" + struct.pack("<H", len(sections))
    for start, length in sections:
        b += struct.pack("<ii", start, length)
    b += bytes(8)                                           # object-span flags + reserved: no inline objects
    return struct.pack("<I", len(b)) + bytes(b)


def _text_object(uid: str, mtime: int, tc: bytes, body: bool) -> bytes:
    """note title/body: base + shape base + shape-text + text-box frames"""
    base = _base_frame(uid, mtime, (0.0, 0.0, 0.0, 0.0), 0, b"")
    shape = _shape_base_frame()
    fixed7 = struct.pack("<I", 4) + bytes(32) + struct.pack("<fI", 0.0, 0) + b"\0"
    flex7 = tc + (b"\x02" if body else b"")
    text = _frame(7, 0x04, 1, 0x2001 if body else 0x0001, 4, fixed7, flex7)
    box = _frame(2, 0, 1, 0, 2, b"", b"")
    return base + shape + text + box


# ---------------------------------------------------------------- public helpers
class Pen:
    """Ink pen settings for new strokes. ``width`` is in canvas units (1 mm = 6.857 units on A4)."""

    def __init__(self, color="#1a1a1a", width=3.0, pressure=0.6):
        self.color, self.width, self.pressure = color, float(width), float(pressure)

    @classmethod
    def mm(cls, color="#1a1a1a", width_mm=0.45, pressure=0.6):
        return cls(color, width_mm * MM, pressure)


class Paper:
    """Page background: a Samsung Notes paper template id (see PAPER) and an ARGB background colour."""

    def __init__(self, kind="dots", color="#ffffff"):
        if isinstance(kind, str):
            if kind not in PAPER:
                raise ValueError("paper must be one of %s" % ", ".join(PAPER))
            kind = PAPER[kind]
        self.kind, self.color = int(kind), _argb(color)


def _densify(pts, step):
    """Catmull-Rom through a polyline, about one point per ``step`` units (pen input is dense too)"""
    if len(pts) < 2:
        return list(pts) * (2 if pts else 0)
    out = [pts[0]]
    P = [pts[0]] + list(pts) + [pts[-1]]
    for i in range(1, len(P) - 2):
        p0, p1, p2, p3 = P[i - 1], P[i], P[i + 1], P[i + 2]
        seg = math.hypot(p2[0] - p1[0], p2[1] - p1[1])
        k = max(1, int(seg / step))
        for j in range(1, k + 1):
            t = j / k; t2, t3 = t * t, t * t * t
            out.append(tuple(0.5 * (2 * p1[c] + (-p0[c] + p2[c]) * t + (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * t2 +
                                    (-p0[c] + 3 * p1[c] - 3 * p2[c] + p3[c]) * t3) for c in (0, 1)))
    return out


def _linear(pts, step):
    """straight segments with about one point per ``step`` units"""
    out = [pts[0]]
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        k = max(1, int(math.hypot(x1 - x0, y1 - y0) / step))
        for j in range(1, k + 1):
            t = j / k
            out.append((x0 + (x1 - x0) * t, y0 + (y1 - y0) * t))
    return out


def _split_long(pts):
    """insert points so no delta exceeds the 1/32-unit u16 range (1023 units)"""
    out = [pts[0]]
    for x, y in pts[1:]:
        px, py = out[-1]
        n = int(max(abs(x - px), abs(y - py)) // 1000) + 1
        for k in range(1, n + 1):
            out.append((px + (x - px) * k / n, py + (y - py) * k / n))
    return out


def encode_coords(pts) -> bytes:
    """f64 first x/y, then per point u16 sign-magnitude deltas in 1/32 unit. Deltas are taken from the
    quantized running position, so rounding errors do not accumulate."""
    x0, y0 = pts[0]
    out = bytearray(struct.pack("<dd", x0, y0))
    ax, ay = x0, y0
    for x, y in pts[1:]:
        dx = int(round((x - ax) * 32)); dy = int(round((y - ay) * 32))
        ax += dx / 32.0; ay += dy / 32.0
        out += struct.pack("<HH", _sm16(dx), _sm16(dy))
    return bytes(out)


def decode_coords(blob: bytes, n: int):
    x, y = struct.unpack_from("<dd", blob, 0)
    pts = [(x, y)]; o = 16
    for _ in range(n - 1):
        dx, dy = struct.unpack_from("<HH", blob, o); o += 4
        x += _from_sm16(dx) / 32.0; y += _from_sm16(dy) / 32.0
        pts.append((x, y))
    return pts, o


def _enc_channel(vals, scale, first_fmt) -> bytes:
    out = bytearray(struct.pack(first_fmt, vals[0]))
    acc = struct.unpack(first_fmt, struct.pack(first_fmt, vals[0]))[0]
    for v in vals[1:]:
        d = max(-0x7FFF, min(0x7FFF, int(round((v - acc) * scale))))
        acc += d / scale
        out += struct.pack("<H", _sm16(d))
    return bytes(out)


STROKE_PROPS = 0x0435      # compressed points, tilt channels, fixed width, ms timestamps, generated
STROKE_FIELDS = 0x258E     # advanced id, colour, size, pen-name id, fixed width, particle density, tolerance


def _stroke_object(uid, mtime, pts, pen: Pen, tilt=0.8, orient=0.0):
    n = len(pts)
    ramp = (0.55, 0.75, 0.9)    # pen touches down and lifts off with lower pressure
    pres = [pen.pressure * min(ramp[i] if i < 3 else 1.0, ramp[n - 1 - i] if n - 1 - i < 3 else 1.0)
            for i in range(n)]
    fixed = (struct.pack("<H", n) + encode_coords(pts) + _enc_channel(pres, 4096.0, "<f") +
             struct.pack("<i", 0) + struct.pack("<H", 6) * (n - 1) +
             _enc_channel([tilt] * n, 4096.0, "<f") + _enc_channel([orient] * n, 4096.0, "<f") + b"\x02\x00")
    style = struct.pack("<iIfifif", 1, _argb(pen.color), pen.width, 0, pen.width, 1, 0.33)
    stroke = _frame(1, STROKE_PROPS, 2, STROKE_FIELDS, 4, fixed, style)
    xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
    bbox = (min(xs), min(ys), max(xs), max(ys))
    base = _base_frame(uid, mtime, bbox, 0x6000, struct.pack("<qII", mtime, PAGE_W, PAGE_H))
    return base + stroke, bbox


def _fill_image_effect(media_id: int) -> bytes:
    """type-7 flexible bit 5: FillImageEffect (type 2): mode, media id, stretch and tile settings,
    transparency, rotatable flag, empty nine-patch rectangle and nine-patch width"""
    body = (b"\x02" + b"\x00" + struct.pack("<i", media_id) +
            bytes(16) +                                     # stretch offsets
            bytes(8) + struct.pack("<ff", 100.0, 100.0) +  # tile offsets and scales (percent)
            bytes(4) +                                      # transparency
            b"\x00" +                                       # rotatable
            bytes(16) + struct.pack("<I", PAGE_W))          # nine-patch rectangle (empty) and width
    return struct.pack("<I", len(body) - 1) + body     # size excludes the effect-type byte


def _image_object(uid, mtime, box, media_id):
    L, T, R, B = box
    cx, cy = (L + R) / 2, (T + B) / 2
    base = _base_frame(uid, mtime, box, 0xE000, struct.pack("<qII", mtime, PAGE_W, PAGE_H) + b"\x02")
    magnetic = [(cx, T), (R, cy), (cx, B), (L, cy)]
    shape = _shape_base_frame(magnetic)
    path = struct.pack("<I", 5)
    for cmd, (x, y) in ((1, (L, T)), (2, (R, T)), (2, (R, B)), (2, (L, B))):
        path += bytes([cmd]) + struct.pack("<dd", x, y)
    path += b"\x06"
    fixed7 = struct.pack("<I", 4) + struct.pack("<4d", L, T, R, B) + struct.pack("<fI", 0.0, len(path)) + path + b"\0"
    shape7 = _frame(7, 0, 1, 0x20, 4, fixed7, _fill_image_effect(media_id))
    image3 = _frame(3, 0, 1, 0, 4, b"", b"")
    return base + shape + shape7 + image3


def _image_size(data: bytes):
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return struct.unpack(">II", data[16:24])
    if data[:2] == b"\xff\xd8":
        o = 2
        while o < len(data) - 9:
            if data[o] != 0xFF:
                o += 1; continue
            m = data[o + 1]
            if m in (0xC0, 0xC1, 0xC2):
                h, w = struct.unpack(">HH", data[o + 5:o + 9]); return w, h
            o += 2 + struct.unpack(">H", data[o + 2:o + 4])[0]
    raise ValueError("only PNG and JPEG images are supported")


# ---------------------------------------------------------------- note builder
class Page:
    """One A4 page. Add strokes and images, in canvas units (or mm when the note was created with unit='mm')."""

    def __init__(self, note: "Note", paper: Paper):
        self.note, self.paper = note, paper
        self.items = []          # ("stroke", pts, pen) | ("image", box, media_index)

    def _scale(self, v):
        return v * MM if self.note.unit == "mm" else v

    def add_stroke(self, points, pen: Pen | None = None, smooth=True):
        """points: [(x, y), ...]. A single point becomes a dot. Returns self."""
        pts = [(self._scale(x), self._scale(y)) for x, y in points]
        if not pts:
            return self
        if len(pts) == 1:
            pts = [pts[0], (pts[0][0] + 0.3, pts[0][1] + 0.3)]
        # Samsung Notes draws a smooth curve through the stored points, so sparse points turn straight
        # edges into arcs. Unsmoothed strokes get evenly spaced points along each straight segment.
        pts = _densify(pts, 1.5) if smooth else _linear(pts, 2.0)
        pts = _split_long(pts)
        for i in range(0, len(pts), MAX_POINTS - 1):
            part = pts[i:i + MAX_POINTS]
            if len(part) > 1 or i == 0:
                self.items.append(("stroke", part, pen or self.note.pen))
        return self

    def add_image(self, image, x, y, w, h=None, name=None):
        """image: path or bytes (PNG/JPEG). h defaults to the image's aspect ratio. Returns self."""
        if isinstance(image, (bytes, bytearray)):
            data = bytes(image); ext = ".png" if data[:4] == b"\x89PNG" else ".jpg"
        else:
            with open(image, "rb") as f:
                data = f.read()
            ext = os.path.splitext(str(image))[1].lower().replace(".jpeg", ".jpg") or ".png"
        iw, ih = _image_size(data)
        if h is None:
            h = w * ih / iw
        box = (self._scale(x), self._scale(y), self._scale(x + w), self._scale(y + h))
        idx = self.note._add_media(data, (name or "image") + ext)
        self.items.append(("image", box, idx))
        return self


class Note:
    """A new Samsung Notes document.

    >>> note = Note(unit="mm")
    >>> note.add_page().add_stroke([(20, 20), (60, 25)])
    >>> note.save("hello.sdocx")
    """

    def __init__(self, paper: Paper | str = "dots", pen: Pen | None = None, unit="px", seed=None, mtime=None):
        if unit not in ("px", "mm"):
            raise ValueError("unit must be 'px' or 'mm'")
        self.paper = paper if isinstance(paper, Paper) else Paper(paper)
        self.pen = pen or Pen()
        self.unit = unit
        self.pages: list[Page] = []
        self.media = []            # (name, data)
        self._seed = seed if seed is not None else random.getrandbits(64)
        self._rng = random.Random(self._seed)
        self.mtime = mtime if mtime is not None else _now_us()
        self._ids = 0

    def _uid(self):
        self._ids += 1
        return _new_uuid(self._rng, self.mtime, self._ids)

    def add_page(self, paper: Paper | str | None = None) -> Page:
        p = Page(self, self.paper if paper is None else (paper if isinstance(paper, Paper) else Paper(paper)))
        self.pages.append(p)
        return p

    def _add_media(self, data, name):
        self.media.append((name, data))
        return len(self.media) - 1

    # -------------------------------------------------- serialisation
    def _page_bytes(self, page: Page, media_ids):
        rng, mtime = self._rng, self.mtime
        objs, hashes, boxes = [], [], []
        for kind, a, b in page.items:
            uid = self._uid()
            if kind == "stroke":
                payload, bbox = _stroke_object(uid, mtime, a, b)
                otype = T_STROKE
            else:
                payload, bbox = _image_object(uid, mtime, a, media_ids[b]), a
                otype = T_IMAGE
            h = _identity(uid, mtime)
            objs.append(struct.pack("<BHI", otype, 0, len(payload) + 32) + payload + h)
            hashes.append(h); boxes.append(bbox)
        page_uid, layer_uid = self._uid(), self._uid()
        # page header: fixed fields, then flexible fields in bit order
        fields, flex = 0, b""
        if boxes:
            fields |= 1
            flex += struct.pack("<4d", min(b[0] for b in boxes), min(b[1] for b in boxes),
                                max(b[2] for b in boxes), max(b[3] for b in boxes))
        fields |= (1 << 4) | (1 << 5) | (1 << 6)
        flex += struct.pack("<iIi", 2, page.paper.color, PAGE_W)   # background mode, colour, width
        if page.paper.kind:
            fields |= 1 << 9
            flex += struct.pack("<i", page.paper.kind)
        fixed = (struct.pack("<5I", 0, PAGE_W, PAGE_H, 0, 0) + _str16(page_uid) + struct.pack("<q", mtime) +
                 struct.pack("<II", FORMAT_VERSION, FORMAT_VERSION))
        masks = b"\x04" + struct.pack("<I", 0) + b"\x04" + struct.pack("<I", fields)
        flex_off = 8 + len(masks) + len(fixed)
        layer_off = flex_off + len(flex)
        header = struct.pack("<II", layer_off, flex_off) + masks + fixed + flex
        # one layer: 98-byte frame with uuid and modified time, absolute flexible offset
        frame_start = layer_off + 4
        lflex = _str16(layer_uid) + struct.pack("<q", mtime)
        lfixed = struct.pack("<I", 0)
        lsize = 8 + 2 + 2 + len(lfixed) + len(lflex)
        lframe = struct.pack("<II", lsize, frame_start + 12 + len(lfixed)) + b"\x01\x02\x01\x18" + lfixed + lflex
        lhash = _sha(b"".join(hashes) + _identity(layer_uid, mtime))
        phash = _sha(lhash + _identity(page_uid, mtime))
        data = (header + struct.pack("<HH", 1, 0) + lframe + struct.pack("<I", len(objs)) + b"".join(objs) +
                lhash + phash + PAGE_SIG)
        return page_uid, phash, data

    def _note_bytes(self, n_pages):
        rng, mtime = self._rng, self.mtime
        title = _text_object(self._uid(), mtime, _text_common(margins=(15.0, 0.0, 15.0, 0.0)), body=False)
        body = _text_object(self._uid(), mtime, _text_common(), body=True)
        height = n_pages * PAGE_H + (n_pages - 1) * PAGE_GAP
        fixed = (struct.pack("<I", FORMAT_VERSION) + _str16("") + struct.pack("<Iqq", 1, mtime, mtime) +
                 struct.pack("<5I", PAGE_W, height, 0, PAGE_GAP, FORMAT_VERSION) +
                 struct.pack("<I", len(title)) + title + struct.pack("<I", len(body)) + body +
                 struct.pack("<II", PAGE_W, PAGE_H))
        # flexible fields (bits 7, 9, 10, 11, 15, 18, 19)
        strings = struct.pack("<H", 2) + struct.pack("<I", 1) + _str16(PEN_ADVANCED) + struct.pack("<I", 0) + _str16(PEN_NAME)
        pen = self.pen
        argb = _argb(pen.color)
        h, s, v = colorsys.rgb_to_hsv(((argb >> 16) & 255) / 255, ((argb >> 8) & 255) / 255, (argb & 255) / 255)
        pen_block = (_str16(PEN_NAME) + struct.pack("<fII", pen.width, argb, 1) + _str16("") +
                     struct.pack("<IiifI", 0, 9, 1, 0.0, 1) + struct.pack("<fff", h * 360.0, s, v) +
                     struct.pack("<I", 0x00200100) + struct.pack("<IIf", 0, 0, 1.0))
        flex = (struct.pack("<i", 0) + struct.pack("<iq", -1, 0) +
                struct.pack("<I", len(strings)) + strings + struct.pack("<i", 0) +
                struct.pack("<I", len(pen_block) + 4) + pen_block + struct.pack("<ii", 2, 2))
        fields = (1 << 7) | (1 << 9) | (1 << 10) | (1 << 11) | (1 << 15) | (1 << 18) | (1 << 19)
        masks = b"\x04" + struct.pack("<I", 8) + b"\x04" + struct.pack("<I", fields)
        flex_off = 4 + len(masks) + len(fixed)
        data = struct.pack("<I", flex_off) + masks + fixed + flex
        return data + _sha(data), height

    def _end_tag(self, height, n_pages):
        m = self.mtime
        b = (struct.pack("<I", FORMAT_VERSION) + _str16("") + struct.pack("<qI", m, 0) + _str16("") +
             struct.pack("<If", PAGE_W, float(height)) + _str16("") + struct.pack("<ii", -1, -1) + _str16("") +
             struct.pack("<Iqi", FORMAT_VERSION, m, 0) + struct.pack("<HH", 0, 0) + _str16("") +
             struct.pack("<II", 0, 0) + struct.pack("<qqq", m, m, 0) + _str16("") +
             struct.pack("<iiqiiI", 2, 2, -1, 0, 0, 0) + DOC_SIG)
        return struct.pack("<H", len(b)) + b

    def to_bytes(self) -> bytes:
        if not self.pages:
            self.add_page()
        self._rng = random.Random(self._seed)
        self._ids = 0
        mtime = self.mtime
        media_ids = list(range(len(self.media)))
        media_files, records = [], b""
        for mid, (name, data) in zip(media_ids, self.media):
            fname = "%d@%s" % (mid, name)
            media_files.append(("media/" + fname, data))
            # bind id, file name, SHA-256 hex, reference count, time, attached flag. The flag must be 1:
            # it marks the file as present in the archive; with 0 Samsung Notes treats the payload as
            # not available and draws nothing for the image object.
            rec = (struct.pack("<I", mid) + _str16(fname) + hashlib.sha256(data).hexdigest().encode("ascii") +
                   struct.pack("<HqB", 1, mtime, 1))
            records += struct.pack("<I", len(rec)) + rec
        media_info = struct.pack("<IH", MEDIA_VERSION, len(self.media)) + records + b"EOFX"
        # Samsung Notes keeps an empty spare page at the end of every note and does not show it, so
        # without one the last real page would be hidden.
        spare = Page(self, self.pages[-1].paper)
        pages = [self._page_bytes(p, media_ids) for p in self.pages + [spare]]
        note, height = self._note_bytes(len(pages))
        end_tag = self._end_tag(height, len(pages))
        page_ids = note[-32:] + struct.pack("<H", len(pages)) + b"".join(_str16(u) + h for u, h, _ in pages)
        entries = [("pageIdInfo.dat", page_ids, True)]
        entries += [(u + ".page", d, True) for u, _, d in pages]
        entries += [("media/mediaInfo.dat", media_info, True)]
        entries += [(n, d, False) for n, d in media_files]
        entries += [("note.note", note, True), ("end_tag.bin", end_tag, True)]
        lt = time.localtime(mtime / 1e6)
        stamp = (max(1980, lt.tm_year), lt.tm_mon, lt.tm_mday, lt.tm_hour, lt.tm_min, lt.tm_sec - lt.tm_sec % 2)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            for name, data, deflate in entries:
                zi = zipfile.ZipInfo(name, stamp)
                zi.compress_type = zipfile.ZIP_DEFLATED if deflate else zipfile.ZIP_STORED
                zi.create_system = 0
                z.writestr(zi, data)
        return buf.getvalue() + end_tag

    def save(self, path):
        data = self.to_bytes()
        with open(path, "wb") as f:
            f.write(data)
        return path


# ---------------------------------------------------------------- reading
class _Obj:
    def __init__(self, otype, payload, ohash, children):
        self.type, self.payload, self.hash, self.children = otype, payload, ohash, children

    def serialize(self):
        out = struct.pack("<BHI", self.type, len(self.children), len(self.payload) + 32) + self.payload + self.hash
        return out + b"".join(c.serialize() for c in self.children)

    def walk(self):
        yield self
        for c in self.children:
            yield from c.walk()

    def base(self):
        p = self.payload
        if struct.unpack_from("<h", p, 4)[0] != 0 or _u16(p, 22) != 36:
            raise ValueError("unexpected base frame")
        return p[24:60].decode("ascii"), _i64(p, 60)

    def frames(self):
        o, out = 0, []
        while o < len(self.payload):
            size = _u32(self.payload, o)
            if size < 12 or o + size > len(self.payload):
                raise ValueError("bad frame size")
            out.append((o, size, struct.unpack_from("<h", self.payload, o + 4)[0]))
            o += size
        return out


def _parse_obj(d, o):
    t, nch, size = d[o], _u16(d, o + 1), _u32(d, o + 3)
    if size < 32 or o + 7 + size > len(d):
        raise ValueError("object record out of range at %d" % o)
    payload = d[o + 7:o + 7 + size - 32]; h = d[o + 7 + size - 32:o + 7 + size]
    o += 7 + size; kids = []
    for _ in range(nch):
        k, o = _parse_obj(d, o); kids.append(k)
    return _Obj(t, payload, h, kids), o


def _read_masks(d, o):
    pn = d[o]; prop = int.from_bytes(d[o + 1:o + 1 + pn], "little"); o += 1 + pn
    fn = d[o]; field = int.from_bytes(d[o + 1:o + 1 + fn], "little"); o += 1 + fn
    return prop, field, o


class _Layer:
    def __init__(self, frame, objects, lhash):
        self.frame, self.objects, self.hash = frame, objects, lhash

    def identity_fields(self, frame_offset):
        f = self.frame
        _, field, _ = _read_masks(f, 8)
        o = _u32(f, 4) - frame_offset
        uid = mt = None
        for bit in range(7):
            if not field & (1 << bit):
                continue
            if bit == 0: o += 1
            elif bit in (1, 5): o += 4
            elif bit == 2: _, o = _read_str16(f, o)
            elif bit == 3: uid, o = _read_str16(f, o)
            elif bit == 4: mt = _i64(f, o); o += 8
            elif bit == 6: o += 4 + _u32(f, o)
        return uid, mt


class _PageData:
    def __init__(self, header, current, layers, phash, trailer):
        self.header, self.current, self.layers, self.hash, self.trailer = header, current, layers, phash, trailer

    @classmethod
    def parse(cls, d):
        lo = _u32(d, 0)
        nl, cur = _u16(d, lo), _u16(d, lo + 2); o = lo + 4
        layers = []
        for _ in range(nl):
            hs = _u32(d, o); frame = d[o:o + hs]; o += hs
            n = _u32(d, o); o += 4; objs = []
            for _ in range(n):
                ob, o = _parse_obj(d, o); objs.append(ob)
            layers.append(_Layer(frame, objs, d[o:o + 32])); o += 32
        page = cls(d[:lo], cur, layers, d[o:o + 32], d[o + 32:])
        if page.trailer != PAGE_SIG:
            raise ValueError("page signature missing")
        return page

    def serialize(self):
        out = bytearray(self.header) + struct.pack("<HH", len(self.layers), self.current)
        for L in self.layers:
            out += L.frame + struct.pack("<I", len(L.objects))
            for ob in L.objects:
                out += ob.serialize()
            out += L.hash
        return bytes(out) + self.hash + self.trailer

    def head(self):
        h = self.header
        _, field, o = _read_masks(h, 8)
        _, w, hgt = struct.unpack_from("<III", h, o)
        uid, o2 = _read_str16(h, o + 20)
        return dict(width=w, height=hgt, uuid=uid, mtime=_i64(h, o2))

    def _layer_offsets(self):
        offs, o = [], len(self.header) + 4
        for L in self.layers:
            offs.append(o)
            o += len(L.frame) + 4 + sum(len(ob.serialize()) for ob in L.objects) + 32
        return offs

    def check_hashes(self):
        bad, lh = [], []
        for L, off in zip(self.layers, self._layer_offsets()):
            hs = []
            for ob in L.objects:
                for x in ob.walk():
                    uid, mt = x.base()
                    if _identity(uid, mt) != x.hash:
                        bad.append("object " + uid)
                    hs.append(x.hash)
            uid, mt = L.identity_fields(off)
            if uid is None or mt is None or _sha(b"".join(hs) + _identity(uid, mt)) != L.hash:
                bad.append("layer %s" % uid)
            lh.append(L.hash)
        hd = self.head()
        if _sha(b"".join(lh) + _identity(hd["uuid"], hd["mtime"])) != self.hash:
            bad.append("page " + hd["uuid"])
        return bad


def _frame_header(p, o):
    size = _u32(p, o); flex = _u32(p, o + 6)
    prop, field, fixed = _read_masks(p, o + 10)
    return size, flex, prop, field, fixed


def decode_stroke(ob: _Obj) -> dict:
    """stroke object -> dict(points, pressure, color '#rrggbb', alpha, size)"""
    p = ob.payload
    fr = ob.frames()
    if len(fr) < 2 or fr[1][2] != 1:
        raise ValueError("not a stroke")
    so = fr[1][0]
    size, flex, prop, field, o = _frame_header(p, so)
    n = _u16(p, o); o += 2
    pts, pres = [], []
    if n:
        if prop & 1:
            pts, used = decode_coords(p[o:], n); o += used
            v = struct.unpack_from("<f", p, o)[0]; o += 4; pres = [v]
            for _ in range(n - 1):
                v += _from_sm16(_u16(p, o)) / 4096.0; o += 2; pres.append(v)
        else:
            pts = [struct.unpack_from("<dd", p, o + 16 * i) for i in range(n)]; o += 16 * n
            pres = list(struct.unpack_from("<%df" % n, p, o))
    style = p[so + flex:so + size] if flex else b""
    argb = width = None
    k = 0
    for bit in range(26):
        if not field & (1 << bit):
            continue
        if bit == 2: argb = _u32(style, k)
        if bit == 3: width = struct.unpack_from("<f", style, k)[0]
        if bit in (0, 1, 2, 3, 7, 8, 10, 13):
            k += 4
        else:
            break
    color = "#%06x" % (argb & 0xFFFFFF) if argb is not None else None
    return dict(points=pts, pressure=pres, color=color, alpha=(argb >> 24) if argb is not None else None,
                width=width)


class SdocxFile:
    """Read access to an existing .sdocx archive."""

    def __init__(self, data: bytes):
        self.raw = data
        self.zip = zipfile.ZipFile(io.BytesIO(data))
        eocd = data.rfind(b"PK\x05\x06")
        if eocd < 0:
            raise ValueError("not a zip file")
        self.tail = data[eocd + 22 + _u16(data, eocd + 20):]

    @classmethod
    def open(cls, path):
        with open(path, "rb") as f:
            return cls(f.read())

    def read(self, name):
        try:
            return self.zip.read(name)
        except KeyError:
            return None

    def page_ids(self):
        d = self.read("pageIdInfo.dat")
        if d is None:
            raise ValueError("pageIdInfo.dat missing")
        n = _u16(d, 32); o = 34; out = []
        for _ in range(n):
            pid, o = _read_str16(d, o)
            out.append((pid, d[o:o + 32])); o += 32
        return d[:32], out

    def pages(self):
        return [(pid, _PageData.parse(self.read(pid + ".page"))) for pid, _ in self.page_ids()[1]]


def read_strokes(source):
    """All strokes of a .sdocx (path or bytes): list of pages, each a list of decode_stroke dicts,
    plus the page size: [(width, height, [stroke, ...]), ...]"""
    f = SdocxFile(source) if isinstance(source, (bytes, bytearray)) else SdocxFile.open(source)
    out = []
    for _, pg in f.pages():
        hd = pg.head()
        strokes = []
        if pg.layers:
            for L in pg.layers:
                for top in L.objects:
                    for ob in top.walk():
                        if ob.type == T_STROKE:
                            try:
                                strokes.append(decode_stroke(ob))
                            except (ValueError, struct.error):
                                pass
        out.append((hd["width"], hd["height"], strokes, sum(len(L.objects) for L in pg.layers or [])))
    # drop the empty spare page Samsung Notes keeps at the end (it is not shown in the app)
    if len(out) > 1 and out[-1][3] == 0:
        out.pop()
    return [p[:3] for p in out]


def verify(source) -> list:
    """Structural and integrity check of a .sdocx (path or bytes). Returns a list of problems (empty = ok)."""
    f = SdocxFile(source) if isinstance(source, (bytes, bytearray)) else SdocxFile.open(source)
    bad = []
    note = f.read("note.note")
    if note is None or _sha(note[:-32]) != note[-32:]:
        bad.append("note.note hash")
    nh, ids = f.page_ids()
    if note is not None and nh != note[-32:]:
        bad.append("pageIdInfo note hash")
    for pid, h in ids:
        d = f.read(pid + ".page")
        if d is None:
            bad.append("missing page " + pid); continue
        pg = _PageData.parse(d)
        if pg.serialize() != d:
            bad.append("page %s does not re-serialize" % pid)
        if pg.hash != h:
            bad.append("pageIdInfo hash for " + pid)
        bad += pg.check_hashes()
        for L in pg.layers:
            for top in L.objects:
                for ob in top.walk():
                    if ob.type == T_STROKE:
                        decode_stroke(ob)
    mi = f.read("media/mediaInfo.dat")
    if mi is not None:
        if not mi.endswith(b"EOFX"):
            bad.append("mediaInfo.dat trailer")
        else:
            n = _u16(mi, 4); o = 6
            for _ in range(n):
                size = _u32(mi, o); body = mi[o + 4:o + 4 + size]; o += 4 + size
                name, q = _read_str16(body, 4)
                data = f.read("media/" + name)
                if data is None:
                    bad.append("missing media " + name)
                elif body[q:q + 2] != b"\0\0" and body[q:q + 64] != hashlib.sha256(data).hexdigest().encode():
                    bad.append("media hash " + name)
    et = f.read("end_tag.bin")
    if et is None or not et.endswith(DOC_SIG) or _u16(et, 0) != len(et) - 2:
        bad.append("end_tag.bin")
    if f.tail and (not f.tail.endswith(DOC_SIG) or _u16(f.tail, 0) != len(f.tail) - 2):
        bad.append("appended end tag")
    return bad


def roundtrip(src, dst):
    """Parse every page of src and write the archive back; raises if any member would change."""
    f = SdocxFile.open(src)
    for info_ in f.zip.infolist():
        if info_.filename.endswith(".page"):
            d = f.read(info_.filename)
            if _PageData.parse(d).serialize() != d:
                raise ValueError("page %s changed in round trip" % info_.filename)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for info_ in f.zip.infolist():
            zi = zipfile.ZipInfo(info_.filename, info_.date_time)
            zi.compress_type = info_.compress_type
            zi.create_system = 0
            z.writestr(zi, f.read(info_.filename))
    with open(dst, "wb") as out:
        out.write(buf.getvalue() + f.tail)


def info(source) -> str:
    f = SdocxFile(source) if isinstance(source, (bytes, bytearray)) else SdocxFile.open(source)
    lines = []
    for pid, pg in f.pages():
        hd = pg.head(); kinds = {}
        for L in pg.layers:
            for top in L.objects:
                for ob in top.walk():
                    kinds[ob.type] = kinds.get(ob.type, 0) + 1
        names = {1: "strokes", 2: "text boxes", 3: "images"}
        lines.append("page %s  %dx%d  %s" % (pid, hd["width"], hd["height"],
                     ", ".join("%d %s" % (v, names.get(k, "type-%d objects" % k)) for k, v in sorted(kinds.items())) or "empty"))
    bad = verify(source)
    lines.append("integrity: " + ("ok" if not bad else "; ".join(bad)))
    return "\n".join(lines)
