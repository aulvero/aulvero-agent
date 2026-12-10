#!/usr/bin/env python
"""Render the Aulvero logo (transparent RGBA PNG) as terminal art with half-block characters.

    python scripts/make_logo.py ../aulvero.github.io/public/aulvero-logo.png --cols 18

Each character cell holds two vertical pixels (upper/lower half block), so pixels are about
square in a terminal. Prints a Python list literal to paste into src/aulvero_agent/logo.py.
Pure standard library: reads 8-bit RGBA, non-interlaced PNGs (what the website ships).
"""

from __future__ import annotations

import argparse
import struct
import zlib


def read_alpha(path: str) -> tuple[int, int, list[list[int]]]:
    data = open(path, "rb").read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    pos, idat, width, height = 8, b"", 0, 0
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos : pos + 4])
        kind, body = data[pos + 4 : pos + 8], data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if kind == b"IHDR":
            width, height, depth, color = struct.unpack(">IIBB", body[:10])
            assert depth == 8 and color == 6, "expects 8-bit RGBA"
        elif kind == b"IDAT":
            idat += body
    raw, bpp, stride = zlib.decompress(idat), 4, width * 4
    rows, prev, i = [], bytearray(stride), 0
    for _ in range(height):
        ftype, line = raw[i], bytearray(raw[i + 1 : i + 1 + stride])
        i += 1 + stride
        for x in range(stride):
            a = line[x - bpp] if x >= bpp else 0
            b = prev[x]
            c = prev[x - bpp] if x >= bpp else 0
            if ftype == 1:
                line[x] = (line[x] + a) & 255
            elif ftype == 2:
                line[x] = (line[x] + b) & 255
            elif ftype == 3:
                line[x] = (line[x] + (a + b) // 2) & 255
            elif ftype == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[x] = (line[x] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        rows.append([line[x * 4 + 3] for x in range(width)])
        prev = line
    return width, height, rows


def render(path: str, cols: int, threshold: float) -> list[str]:
    width, height, alpha = read_alpha(path)
    cell = width / cols
    pix_rows = max(2, round(height / cell))
    pix_rows += pix_rows % 2

    def covered(px: int, py: int) -> bool:
        x0, x1 = int(px * cell), max(int((px + 1) * cell), int(px * cell) + 1)
        y0 = int(py * height / pix_rows)
        y1 = max(int((py + 1) * height / pix_rows), y0 + 1)
        total = sum(alpha[y][x] for y in range(y0, min(y1, height)) for x in range(x0, min(x1, width)))
        return total / (255 * (x1 - x0) * (y1 - y0)) >= threshold

    lines = []
    for r in range(0, pix_rows, 2):
        chars = []
        for c in range(cols):
            top, bottom = covered(c, r), covered(c, r + 1)
            chars.append("█" if top and bottom else "▀" if top else "▄" if bottom else " ")
        lines.append("".join(chars).rstrip())
    while lines and not lines[-1].strip():
        lines.pop()
    return lines


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("png")
    ap.add_argument("--cols", type=int, default=18)
    ap.add_argument("--threshold", type=float, default=0.45)
    args = ap.parse_args()
    lines = render(args.png, args.cols, args.threshold)
    print("\n".join(lines))
    print()
    print("LOGO = [")
    for line in lines:
        print(f"    {line!r},")
    print("]")
