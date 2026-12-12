#!/usr/bin/env python3
"""Generate the Chinese Lens PNG icons (no third-party dependencies)."""
import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "icons"

RED_TOP = (196, 64, 47)
RED_BOTTOM = (166, 42, 34)
GLYPH = (255, 248, 238)


def inside_rounded_rect(x, y, x0, y0, x1, y1, r):
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    dx = x - cx
    dy = y - cy
    return dx * dx + dy * dy <= r * r


def make_icon(size):
    scale = 6
    big = size * scale
    # Precompute stroke rectangles in unit coordinates.
    strokes = [
        (0.255, 0.240, 0.745, 0.318),   # top of 口
        (0.255, 0.682, 0.745, 0.760),   # bottom of 口
        (0.255, 0.240, 0.338, 0.760),   # left of 口
        (0.662, 0.240, 0.745, 0.760),   # right of 口
        (0.458, 0.128, 0.542, 0.872),   # central vertical stroke
    ]
    stroke_px = [(x0 * big, y0 * big, x1 * big, y1 * big) for (x0, y0, x1, y1) in strokes]
    radius_bg = 0.225 * big
    margin = 0.0

    rows = []
    for py in range(size):
        row = bytearray()
        for px in range(size):
            r_acc = g_acc = b_acc = a_acc = 0
            covered = 0
            for sy in range(scale):
                for sx in range(scale):
                    x = px * scale + sx + 0.5
                    y = py * scale + sy + 0.5
                    if not inside_rounded_rect(x, y, margin, margin, big - margin, big - margin, radius_bg):
                        continue
                    covered += 1
                    in_glyph = False
                    for (x0, y0, x1, y1) in stroke_px:
                        if inside_rounded_rect(x, y, x0, y0, x1, y1, 0.035 * big):
                            in_glyph = True
                            break
                    if in_glyph:
                        r, g, b = GLYPH
                    else:
                        t = y / big
                        r = int(RED_TOP[0] + (RED_BOTTOM[0] - RED_TOP[0]) * t)
                        g = int(RED_TOP[1] + (RED_BOTTOM[1] - RED_TOP[1]) * t)
                        b = int(RED_TOP[2] + (RED_BOTTOM[2] - RED_TOP[2]) * t)
                    r_acc += r
                    g_acc += g
                    b_acc += b
                    a_acc += 255
            samples = scale * scale
            alpha = round(255 * covered / samples)
            if covered == 0:
                row += bytes((0, 0, 0, 0))
            else:
                row += bytes((
                    min(255, round(r_acc / covered)),
                    min(255, round(g_acc / covered)),
                    min(255, round(b_acc / covered)),
                    alpha,
                ))
        rows.append(bytes(row))
    return rows


def write_png(path, size, rows):
    raw = b"".join(b"\x00" + row for row in rows)
    compressed = zlib.compress(raw, 9)

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", compressed)
    png += chunk(b"IEND", b"")
    path.write_bytes(png)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for size in (16, 32, 48, 128):
        rows = make_icon(size)
        path = OUT / f"icon-{size}.png"
        write_png(path, size, rows)
        print(f"wrote {path.relative_to(ROOT)} ({path.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
