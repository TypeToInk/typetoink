"""Stroke fonts: single-line glyphs stored as polylines.

Font file format (JSON)::

    {"format": "typetoink-font", "version": 1, "name": "...", "em": 1000, "cap": 700, "xheight": 480,
     "license": "...", "glyphs": {"a": [{"adv": 520, "strokes": [[x0, y0, x1, y1, ...], ...]}, ...]}}

Coordinates are in font units (``em`` per em), the baseline is y = 0 and y grows downwards, so letters
have negative y. A character may have several variants (handwriting fonts keep every sample); the
layout picks one at random and avoids repeating the previous one.
"""
from __future__ import annotations

import json
import math
import os
import random
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
BUILTIN = {
    "sans": "sans.json",
    "script": "script.json",
    "cursive": "cursive.json",
    "roman": "roman.json",
}

# characters that can stand in for missing ones
ALIAS = {"\u2212": "-", "\u2013": "-", "\u2014": "-", "\u00d7": "x", "\u201c": '"', "\u201d": '"', "\u201e": '"',
         "\u2018": "'", "\u2019": "'", "\u00b4": "'", "`": "'", "\u2026": "...", "\u00a0": " ", "\u2022": "*",
         "\u00b7": ".", "\u00b2": "2", "\u00b3": "3"}

# combining marks we can draw ourselves when a font has no glyph for them (font units, origin at the
# mark's centre bottom, y up is negative)
_MARK_SHAPES = {
    "\u0301": [[-40, 0, 60, -110]],                                   # acute
    "\u0300": [[40, 0, -60, -110]],                                   # grave
    "\u030c": [[-70, -100, 0, 0, 70, -100]],                          # caron
    "\u0302": [[-70, 0, 0, -100, 70, 0]],                             # circumflex
    "\u0308": [[-60, -40, -58, -50], [60, -40, 62, -50]],            # diaeresis
    "\u0307": [[0, -40, 2, -50]],                                     # dot above
    "\u0303": [[-80, -30, -40, -70, 0, -40, 40, -10, 80, -50]],       # tilde
    "\u030a": [[round(45 * math.cos(t * math.pi / 6)), round(-50 + 45 * math.sin(t * math.pi / 6))]
               for t in range(13)],                                   # ring above
    "\u030b": [[-80, 0, -20, -110], [20, 0, 80, -110]],               # double acute
    "\u0306": [[-70, -100, -40, -20, 0, 0, 40, -20, 70, -100]],       # breve
    "\u0304": [[-70, -40, 70, -40]],                                  # macron
    "\u0327": [[0, 0, 30, 60, -20, 110]],                             # cedilla (below)
    "\u0328": [[20, 0, -30, 60, 30, 110]],                            # ogonek (below)
}
_MARK_SHAPES["\u030a"] = [[v for p in _MARK_SHAPES["\u030a"] for v in p]]
_BELOW = {"\u0327", "\u0328"}
# letters drawn as a base letter with a stroke through it (they have no Unicode decomposition)
_BARRED = {"\u0141": "L", "\u0142": "l", "\u0110": "D", "\u0111": "d", "\u00d8": "O", "\u00f8": "o"}


class Font:
    def __init__(self, data: dict):
        if data.get("format") != "typetoink-font":
            raise ValueError("not a TypeToInk font file")
        self.data = data
        self.name = data.get("name", "font")
        self.em = float(data.get("em", 1000))
        self.cap = float(data.get("cap", 700))
        self.xheight = float(data.get("xheight", 480))
        self.glyphs = {}
        for ch, variants in data["glyphs"].items():
            vs = []
            for v in variants:
                strokes = [[(s[i], s[i + 1]) for i in range(0, len(s) - 1, 2)] for s in v["strokes"]]
                vs.append((float(v["adv"]), strokes))
            if vs:
                self.glyphs[ch] = vs
        self._last = {}

    @classmethod
    def load(cls, name_or_path: str) -> "Font":
        path = os.path.join(HERE, "fonts", BUILTIN[name_or_path]) if name_or_path in BUILTIN else name_or_path
        with open(path, encoding="utf-8") as f:
            return cls(json.load(f))

    def has(self, ch):
        return ch in self.glyphs

    def _pick(self, ch, rng):
        vs = self.glyphs[ch]
        prev = self._last.get(ch)
        opts = [i for i in range(len(vs)) if i != prev] or [0]
        i = rng.choice(opts)
        self._last[ch] = i
        return vs[i]

    def glyph(self, ch, rng: random.Random | None = None):
        """-> (advance, strokes) in font units, or None when the character cannot be drawn"""
        rng = rng or random
        if ch in self.glyphs:
            return self._pick(ch, rng)
        if ch in ALIAS:
            parts = [self.glyph(c, rng) for c in ALIAS[ch]]
            if all(parts):
                return _concat(parts)
        if ch in _BARRED and _BARRED[ch] in self.glyphs:
            return self._barred(ch, rng)
        d = unicodedata.normalize("NFD", ch)
        if len(d) >= 2 and d[0] in self.glyphs:
            adv, strokes = self._pick(d[0], rng)
            strokes = list(strokes)
            top = self.cap if d[0].isupper() or d[0].isdigit() or d[0] in "bdfhklt" else self.xheight
            # i and j lose their dot under a mark above (\u00ef, \u00ed): drop strokes that stay above the x-height
            if d[0] in "ij" and any(m not in _BELOW for m in d[1:]):
                kept = [s for s in strokes if max(p[1] for p in s) >= -0.75 * self.xheight]
                if kept:
                    strokes = kept
            # d, l, t and L take the caron as an apostrophe beside the stem (\u010f \u013e \u0165 \u013d)
            if len(d) == 2 and d[1] == "\u030c" and d[0] in "dltL" and strokes:
                pts = [p for s in strokes for p in s]
                y0 = min(p[1] for p in pts)
                ax = max(p[0] for p in pts if p[1] <= y0 + 0.15 * self.cap) + 40 * (self.em / 1000.0)
                aw, apo = self._apostrophe(rng)
                strokes += [[(ax + x, y0 + y) for x, y in s] for s in apo]
                return max(adv, ax + aw + 40 * (self.em / 1000.0)), strokes
            for k, mark in enumerate(d[1:]):
                shape = self._mark(mark, rng)
                if shape is None:
                    continue
                below = mark in _BELOW
                ox = adv / 2 + (adv * 0.12 if mark == "\u0328" else 0)
                oy = (0 if below else -top - 60 - 130 * k)
                strokes += [[(ox + x, oy + y) for x, y in s] for s in shape]
            return adv, strokes
        base = unicodedata.normalize("NFKD", ch)[:1]
        if base and base != ch and base in self.glyphs:
            return self._pick(base, rng)
        return None

    def _barred(self, ch, rng):
        """\u0141 \u0142 \u0110 \u0111 \u00d8 \u00f8: the base letter with a stroke through it"""
        adv, base = self._pick(_BARRED[ch], rng)
        k = self.em / 1000.0
        pts = [p for s in base for p in s]
        if not pts:
            return adv, list(base)
        xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
        x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
        band = [p[0] for p in pts if p[1] <= y0 + 0.15 * self.cap]
        sx = (min(band) + max(band)) / 2
        if ch in ("\u0141", "\u0142"):
            y = (y0 + y1) / 2
            bar = [(sx - 100 * k, y + 60 * k), (sx + 100 * k, y - 60 * k)]
        elif ch == "\u0110":
            bar = [(x0 - 40 * k, y0 / 2), (x0 + 0.35 * (x1 - x0), y0 / 2)]
        elif ch == "\u0111":
            bar = [(sx - 120 * k, (y0 - self.xheight) / 2), (sx + 60 * k, (y0 - self.xheight) / 2)]
        else:
            bar = [(x0 - 30 * k, y1 + 30 * k), (x1 + 30 * k, y0 - 30 * k)]
        return adv, list(base) + [bar]

    def _apostrophe(self, rng):
        """-> (width, strokes) of an apostrophe with its top-left corner at (0, 0)"""
        if "'" in self.glyphs:
            strokes = self._pick("'", rng)[1]
        else:
            k = self.em / 1000.0
            strokes = [[(30 * k, 0), (0, 150 * k)]]
        pts = [p for s in strokes for p in s]
        if not pts:
            return 0, []
        x0, x1 = min(p[0] for p in pts), max(p[0] for p in pts)
        y0 = min(p[1] for p in pts)
        return x1 - x0, [[(x - x0, y - y0) for x, y in s] for s in strokes]

    def _mark(self, mark, rng):
        if mark in self.glyphs:                     # a handwriting font may carry its own marks
            adv, strokes = self._pick(mark, rng)
            xs = [p[0] for s in strokes for p in s]; ys = [p[1] for s in strokes for p in s]
            cx, by = (min(xs) + max(xs)) / 2, max(ys)
            return [[(x - cx, y - by) for x, y in s] for s in strokes]
        if mark in _MARK_SHAPES:
            k = self.em / 1000.0
            return [[(s[i] * k, s[i + 1] * k) for i in range(0, len(s), 2)] for s in _MARK_SHAPES[mark]]
        return None


def _concat(parts):
    x, out = 0.0, []
    for adv, strokes in parts:
        out += [[(px + x, py) for px, py in s] for s in strokes]
        x += adv
    return x, out
