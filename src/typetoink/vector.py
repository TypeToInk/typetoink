"""Vector drawings (SVG, simple PDF) to pen strokes, for pen-plotter style artwork.

    strokes = svg_strokes(open("drawing.svg").read())          # [[(x, y), ...], ...] in mm
    pages = fit_to_page([strokes])                              # scale into an A4 page with margins

Filled areas are not converted: every path, line, polyline, polygon, rect, circle and ellipse outline
becomes one or more strokes, as a plotter would draw them.
"""
from __future__ import annotations

import math
import re
import xml.etree.ElementTree as ET
import zlib

_NUM = re.compile(r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")
_UNITS = {"mm": 1.0, "cm": 10.0, "in": 25.4, "pt": 25.4 / 72, "pc": 25.4 / 6, "px": 25.4 / 96, "": 25.4 / 96}


# ---------------------------------------------------------------- affine helpers
def _mul(a, b):
    return (a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3],
            a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5])


def _apply(m, x, y):
    return m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]


ID = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)


def parse_transform(s):
    m = ID
    for name, args in re.findall(r"(\w+)\s*\(([^)]*)\)", s or ""):
        v = [float(x) for x in _NUM.findall(args)]
        if name == "matrix" and len(v) == 6:
            t = tuple(v)
        elif name == "translate":
            t = (1, 0, 0, 1, v[0], v[1] if len(v) > 1 else 0)
        elif name == "scale":
            t = (v[0], 0, 0, v[1] if len(v) > 1 else v[0], 0, 0)
        elif name == "rotate":
            a = math.radians(v[0]); c, s_ = math.cos(a), math.sin(a)
            t = (c, s_, -s_, c, 0, 0)
            if len(v) == 3:
                t = _mul(_mul((1, 0, 0, 1, v[1], v[2]), t), (1, 0, 0, 1, -v[1], -v[2]))
        elif name == "skewX":
            t = (1, 0, math.tan(math.radians(v[0])), 1, 0, 0)
        elif name == "skewY":
            t = (1, math.tan(math.radians(v[0])), 0, 1, 0, 0)
        else:
            continue
        m = _mul(m, t)
    return m


# ---------------------------------------------------------------- path data
def _bezier(p0, p1, p2, p3, n):
    out = []
    for i in range(1, n + 1):
        t = i / n; u = 1 - t
        out.append((u ** 3 * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t ** 3 * p3[0],
                    u ** 3 * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t ** 3 * p3[1]))
    return out


def _steps(*pts, tol=0.5):
    L = sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(pts, pts[1:]))
    return max(2, min(200, int(L / tol)))


def _arc(p0, rx, ry, phi, large, sweep, p1):
    """SVG elliptical arc to points (endpoint parameterisation, SVG spec F.6)"""
    if rx == 0 or ry == 0:
        return [p1]
    rx, ry = abs(rx), abs(ry)
    cp, sp = math.cos(math.radians(phi)), math.sin(math.radians(phi))
    dx, dy = (p0[0] - p1[0]) / 2, (p0[1] - p1[1]) / 2
    x1, y1 = cp * dx + sp * dy, -sp * dx + cp * dy
    lam = x1 * x1 / (rx * rx) + y1 * y1 / (ry * ry)
    if lam > 1:
        rx *= math.sqrt(lam); ry *= math.sqrt(lam)
    num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1
    den = rx * rx * y1 * y1 + ry * ry * x1 * x1
    co = math.sqrt(max(0.0, num / den)) if den else 0.0
    if large == sweep:
        co = -co
    cx1, cy1 = co * rx * y1 / ry, -co * ry * x1 / rx
    cx, cy = cp * cx1 - sp * cy1 + (p0[0] + p1[0]) / 2, sp * cx1 + cp * cy1 + (p0[1] + p1[1]) / 2

    def ang(ux, uy, vx, vy):
        a = math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)
        return a

    t1 = ang(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry)
    dt = ang((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry)
    if not sweep and dt > 0:
        dt -= 2 * math.pi
    elif sweep and dt < 0:
        dt += 2 * math.pi
    n = max(4, int(abs(dt) * max(rx, ry) / 0.5))
    n = min(n, 360)
    out = []
    for i in range(1, n + 1):
        t = t1 + dt * i / n
        x, y = rx * math.cos(t), ry * math.sin(t)
        out.append((cp * x - sp * y + cx, sp * x + cp * y + cy))
    return out


def path_polylines(d: str):
    """SVG path data -> list of polylines (user units)"""
    toks = re.findall(r"[MmLlHhVvCcSsQqTtAaZz]|" + _NUM.pattern, d or "")
    i, cmd = 0, None
    cur = (0.0, 0.0); start = (0.0, 0.0); last_c = None; last_q = None
    lines, poly = [], []

    def num():
        nonlocal i
        v = float(toks[i]); i += 1
        return v

    def flag():
        nonlocal i
        t = toks[i]
        if len(t) > 1 and t[0] in "01" and t[1] in "01.":   # compact flags like "11"
            toks[i] = t[1:]
            return int(t[0])
        i += 1
        return int(float(t))

    while i < len(toks):
        t = toks[i]
        if re.match(r"[A-Za-z]", t):
            cmd = t; i += 1
            if cmd in "Zz":
                if poly:
                    poly.append(start); lines.append(poly); poly = []
                cur = start; last_c = last_q = None
                continue
        elif cmd is None:
            i += 1; continue
        rel = cmd.islower(); C = cmd.upper()
        ox, oy = cur if rel else (0.0, 0.0)
        if C == "M":
            if len(poly) > 1: lines.append(poly)
            cur = (ox + num(), oy + num()); start = cur; poly = [cur]
            cmd = "l" if rel else "L"; last_c = last_q = None; continue
        if not poly:
            poly = [cur]
        if C == "L":
            cur = (ox + num(), oy + num()); poly.append(cur); last_c = last_q = None
        elif C == "H":
            cur = ((ox if rel else 0) + num(), cur[1]); poly.append(cur); last_c = last_q = None
        elif C == "V":
            cur = (cur[0], (oy if rel else 0) + num()); poly.append(cur); last_c = last_q = None
        elif C in "CS":
            if C == "C":
                c1 = (ox + num(), oy + num())
            else:
                c1 = (2 * cur[0] - last_c[0], 2 * cur[1] - last_c[1]) if last_c else cur
            c2 = (ox + num(), oy + num()); end = (ox + num(), oy + num())
            poly += _bezier(cur, c1, c2, end, _steps(cur, c1, c2, end))
            last_c, last_q, cur = c2, None, end
        elif C in "QT":
            if C == "Q":
                q = (ox + num(), oy + num())
            else:
                q = (2 * cur[0] - last_q[0], 2 * cur[1] - last_q[1]) if last_q else cur
            end = (ox + num(), oy + num())
            c1 = (cur[0] + 2 / 3 * (q[0] - cur[0]), cur[1] + 2 / 3 * (q[1] - cur[1]))
            c2 = (end[0] + 2 / 3 * (q[0] - end[0]), end[1] + 2 / 3 * (q[1] - end[1]))
            poly += _bezier(cur, c1, c2, end, _steps(cur, q, end))
            last_q, last_c, cur = q, None, end
        elif C == "A":
            rx, ry, phi = num(), num(), num()
            large, sweep = flag(), flag()
            end = (ox + num(), oy + num())
            poly += _arc(cur, rx, ry, phi, large, sweep, end)
            cur = end; last_c = last_q = None
        else:
            i += 1
    if len(poly) > 1:
        lines.append(poly)
    return lines


def _length(v, default=0.0):
    if v is None:
        return default
    m = re.match(r"\s*([-+]?[\d.eE+-]+)\s*(mm|cm|in|pt|pc|px|%)?", v)
    if not m:
        return default
    if m.group(2) == "%":
        return default
    return float(m.group(1)) * _UNITS.get(m.group(2) or "", 25.4 / 96)


def _ellipse(cx, cy, rx, ry):
    n = max(16, min(360, int(2 * math.pi * max(rx, ry) / 0.5)))
    return [(cx + rx * math.cos(2 * math.pi * k / n), cy + ry * math.sin(2 * math.pi * k / n)) for k in range(n + 1)]


def svg_strokes(svg_text: str):
    """SVG document -> list of polylines in mm (document coordinates, y down)"""
    if "<!ENTITY" in svg_text:
        raise ValueError("SVG files with entity declarations are not supported")
    root = ET.fromstring(svg_text)
    vb = [float(v) for v in _NUM.findall(root.get("viewBox", ""))]
    w_mm = _length(root.get("width"), None) if root.get("width") else None
    h_mm = _length(root.get("height"), None) if root.get("height") else None
    if len(vb) == 4 and vb[2] > 0 and vb[3] > 0:
        sx = (w_mm / vb[2]) if w_mm else 25.4 / 96
        sy = (h_mm / vb[3]) if h_mm else sx
        s = min(sx, sy)
        base = (s, 0, 0, s, -vb[0] * s, -vb[1] * s)
    else:
        base = (25.4 / 96, 0, 0, 25.4 / 96, 0, 0)
    out = []

    def tag(el):
        return el.tag.rsplit("}", 1)[-1]

    def walk(el, m):
        t = tag(el)
        if t in ("defs", "clipPath", "mask", "symbol", "marker", "pattern", "style", "title", "desc", "metadata", "text"):
            return
        if el.get("display") == "none" or "display:none" in (el.get("style") or "").replace(" ", ""):
            return
        m = _mul(m, parse_transform(el.get("transform")))
        g = lambda k, d=0.0: float(_NUM.findall(el.get(k, str(d)))[0]) if _NUM.findall(el.get(k, str(d))) else d
        lines = []
        if t == "path":
            lines = path_polylines(el.get("d", ""))
        elif t == "line":
            lines = [[(g("x1"), g("y1")), (g("x2"), g("y2"))]]
        elif t in ("polyline", "polygon"):
            v = [float(x) for x in _NUM.findall(el.get("points", ""))]
            pts = list(zip(v[0::2], v[1::2]))
            if t == "polygon" and pts:
                pts.append(pts[0])
            lines = [pts] if len(pts) > 1 else []
        elif t == "rect":
            x, y, w, h = g("x"), g("y"), g("width"), g("height")
            # rounded corners: a missing or negative rx takes ry and the other way round, both at most half the side
            ax = g("rx", -1.0) if el.get("rx") is not None else -1.0
            ay = g("ry", -1.0) if el.get("ry") is not None else -1.0
            rx = min(ax if ax >= 0 else ay if ay >= 0 else 0.0, w / 2)
            ry = min(ay if ay >= 0 else ax if ax >= 0 else 0.0, h / 2)
            if w > 0 and h > 0 and rx > 0 and ry > 0:
                a = "A%r %r 0 0 1 " % (rx, ry)
                lines = path_polylines("M%r %rH%r%s%r %rV%r%s%r %r" % (x + rx, y, x + w - rx, a, x + w, y + ry, y + h - ry, a,
                                                                       x + w - rx, y + h) +
                                       "H%r%s%r %rV%r%s%r %rZ" % (x + rx, a, x, y + h - ry, y + ry, a, x + rx, y))
            elif w > 0 and h > 0:
                lines = [[(x, y), (x + w, y), (x + w, y + h), (x, y + h), (x, y)]]
        elif t == "circle":
            r = g("r")
            if r > 0: lines = [_ellipse(g("cx"), g("cy"), r, r)]
        elif t == "ellipse":
            rx, ry = g("rx"), g("ry")
            if rx > 0 and ry > 0: lines = [_ellipse(g("cx"), g("cy"), rx, ry)]
        for ln in lines:
            out.append([_apply(m, x, y) for x, y in ln])
        for child in el:
            walk(child, m)

    walk(root, base)
    return out


# ---------------------------------------------------------------- PDF (uncompressed or Flate content streams)
_OBJ = re.compile(rb"(\d+)\s+0\s+obj(.*?)endobj", re.S)


def _pdf_objects(data: bytes):
    objs = {}
    for m in _OBJ.finditer(data):
        objs[int(m.group(1))] = m.group(2)
    # objects inside object streams
    for num, body in list(objs.items()):
        if b"/ObjStm" in body:
            s = _stream(body)
            if s is None:
                continue
            n = int(re.search(rb"/N\s+(\d+)", body).group(1)); first = int(re.search(rb"/First\s+(\d+)", body).group(1))
            head = [int(x) for x in s[:first].split()]
            for k in range(n):
                on, off = head[2 * k], head[2 * k + 1]
                end = head[2 * k + 3] if k + 1 < n else len(s) - first
                objs.setdefault(on, s[first + off:first + end])
    return objs


def _stream(body: bytes):
    m = re.search(rb"stream\r?\n", body)
    if not m:
        return None
    raw = body[m.end():]
    e = raw.rfind(b"endstream")
    raw = raw[:e] if e >= 0 else raw
    if b"/FlateDecode" in body[:m.start()]:
        try:
            return zlib.decompressobj().decompress(raw)
        except zlib.error:
            return None
    if b"/Filter" in body[:m.start()]:
        return None
    return raw.rstrip(b"\r\n")


def pdf_strokes(data: bytes):
    """simple vector PDF (e.g. plotter exports) -> list of pages, each (w_mm, h_mm, polylines in mm, y down)"""
    objs = _pdf_objects(data)
    pages = []
    for num in sorted(objs):
        body = objs[num]
        if not re.search(rb"/Type\s*/Page(?![s\w])", body):
            continue
        mb = re.search(rb"/MediaBox\s*\[([^\]]*)\]", body)
        box = [float(x) for x in mb.group(1).split()] if mb else [0, 0, 595.28, 841.89]
        cm = re.search(rb"/Contents\s*(\[[^\]]*\]|\d+\s+0\s+R)", body)
        refs = [int(x) for x in re.findall(rb"(\d+)\s+0\s+R", cm.group(1))] if cm else []
        content = b"\n".join(s for s in (_stream(objs.get(r, b"")) for r in refs) if s)
        k = 25.4 / 72
        h = box[3] - box[1]
        lines = []
        for poly in _content_paths(content):
            lines.append([((x - box[0]) * k, (h - (y - box[1])) * k) for x, y in poly])
        pages.append(((box[2] - box[0]) * k, h * k, lines))
    return pages


def _content_paths(content: bytes):
    toks = re.findall(rb"\((?:\\.|[^\\)])*\)|<[^>]*>|/[^\s/\[\]()<>]+|[-+]?(?:\d+\.?\d*|\.\d+)|[A-Za-z'\"*]+|\[|\]", content)
    stack, ctm, saved = [], ID, []
    out, sub, cur = [], [], None
    for t in toks:
        if re.match(rb"[-+]?(?:\d|\.\d)", t):
            stack.append(float(t)); continue
        if not re.match(rb"[A-Za-z'\"*]", t):
            stack.append(t); continue
        op = t
        a = [v for v in stack if isinstance(v, float)]
        P = lambda x, y: _apply(ctm, x, y)
        if op == b"q":
            saved.append(ctm)
        elif op == b"Q":
            ctm = saved.pop() if saved else ID
        elif op == b"cm" and len(a) >= 6:
            ctm = _mul(ctm, tuple(a[-6:]))
        elif op == b"m" and len(a) >= 2:
            if len(sub) > 1: out.append(sub)
            cur = (a[-2], a[-1]); sub = [P(*cur)]; start = cur
        elif op == b"l" and len(a) >= 2 and sub:
            cur = (a[-2], a[-1]); sub.append(P(*cur))
        elif op in (b"c", b"v", b"y") and sub:
            if op == b"c" and len(a) >= 6: c1, c2, end = a[-6:-4], a[-4:-2], a[-2:]
            elif op == b"v" and len(a) >= 4: c1, c2, end = cur, a[-4:-2], a[-2:]
            elif op == b"y" and len(a) >= 4: c1, c2, end = a[-4:-2], a[-2:], a[-2:]
            else: stack = []; continue
            pts = _bezier(cur, tuple(c1), tuple(c2), tuple(end), 16)
            sub += [P(*p) for p in pts]; cur = tuple(end)
        elif op == b"h" and sub:
            sub.append(sub[0])
        elif op == b"re" and len(a) >= 4:
            x, y, w, h = a[-4:]
            if len(sub) > 1: out.append(sub)
            out.append([P(x, y), P(x + w, y), P(x + w, y + h), P(x, y + h), P(x, y)]); sub = []
        elif op in (b"S", b"s", b"f", b"F", b"f*", b"B", b"B*", b"b", b"b*", b"n"):
            if op in (b"s", b"b", b"b*") and sub: sub.append(sub[0])
            if len(sub) > 1 and op != b"n": out.append(sub)
            sub = []
        elif op == b"BT":
            pass
        stack = []
    if len(sub) > 1:
        out.append(sub)
    return out


def fit_to_page(polylines, page_w=210.0, page_h=297.0, margin=15.0, scale=None):
    """scale (keeping proportions) and centre polylines on a page; returns polylines in mm"""
    pts = [p for ln in polylines for p in ln]
    if not pts:
        return []
    x0 = min(p[0] for p in pts); x1 = max(p[0] for p in pts)
    y0 = min(p[1] for p in pts); y1 = max(p[1] for p in pts)
    w, h = max(x1 - x0, 1e-9), max(y1 - y0, 1e-9)
    s = scale if scale else min((page_w - 2 * margin) / w, (page_h - 2 * margin) / h)
    ox = (page_w - w * s) / 2 - x0 * s
    oy = (page_h - h * s) / 2 - y0 * s
    return [[(x * s + ox, y * s + oy) for x, y in ln] for ln in polylines]
