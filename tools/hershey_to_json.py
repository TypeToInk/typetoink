"""Convert a Hershey .jhf font file into a TypeToInk stroke font (JSON).

    python tools/hershey_to_json.py futural.jhf "Hershey Sans" out.json

The .jhf files come from https://github.com/kamalmostafa/hershey-fonts (directory hershey-fonts/).
Glyphs are stored for ASCII 32..126 in file order. Coordinates: em = 1000, baseline y = 0, y grows
downwards, glyph x starts at 0 at the left bearing.
"""
import json
import sys

NOTICE = ("The Hershey Fonts were originally created by Dr. A. V. Hershey while working at the "
          "U. S. National Bureau of Standards. The format of the Font data in this distribution was "
          "originally created by James Hurt, Cognition, Inc., 900 Technology Park Drive, Billerica, MA 01821.")


def read_jhf(text):
    """-> list of (left, right, strokes) with raw Hershey coordinates"""
    s = text.replace("\r", "")
    i, out = 0, []
    while i < len(s):
        if s[i] == "\n":
            i += 1; continue
        n = int(s[i + 5:i + 8]); i += 8
        data = []
        while len(data) < 2 * n:
            if s[i] != "\n":
                data.append(s[i])
            i += 1
        v = [ord(c) - ord("R") for c in data]
        left, right = v[0], v[1]
        strokes, cur = [], []
        for k in range(2, len(v), 2):
            if data[k] == " " and data[k + 1] == "R":
                if cur: strokes.append(cur)
                cur = []
            else:
                cur.append((v[k], v[k + 1]))
        if cur: strokes.append(cur)
        out.append((left, right, strokes))
    return out


def convert(text, name, baseline=9, cap_top=-12):
    glyphs = read_jhf(text)
    s = 700.0 / (baseline - cap_top)
    out = {}
    for code, (left, right, strokes) in zip(range(32, 127), glyphs):
        st = [[v for x, y in stroke for v in (round((x - left) * s), round((y - baseline) * s))]
              for stroke in strokes]
        out[chr(code)] = [{"adv": round((right - left) * s), "strokes": st}]
    xs = [-min(stroke[1::2]) for ch in "acemnorsuvwxz" if ch in out for stroke in out[ch][0]["strokes"]]
    return {"format": "typetoink-font", "version": 1, "name": name, "em": 1000, "cap": 700,
            "xheight": max(xs) if xs else 500, "license": "Hershey font data, free for any use with this notice",
            "notice": NOTICE, "glyphs": out}


if __name__ == "__main__":
    src, name, dst = sys.argv[1:4]
    with open(src, encoding="ascii") as f:
        font = convert(f.read(), name)
    with open(dst, "w", encoding="utf-8") as f:
        json.dump(font, f, separators=(",", ":"), ensure_ascii=False)
    print(dst, len(font["glyphs"]), "glyphs")
