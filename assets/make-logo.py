"""Draw assets/icon.png: one bold "C" on a flat dark tile. No glow, outline, shadow or overlap.

Run: python assets/make-logo.py && node assets/make-ico.cjs
Supersampled 4x for clean edges.
"""
import math
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).with_name("icon.png")
N = 1024
S = 4
W = N * S

BG = (13, 22, 36)
C0 = (56, 232, 205)   # teal
C1 = (64, 140, 250)   # blue


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def gradient(size, c0, c1):
    """Diagonal two-colour fill, built small and scaled up (smooth, cheap)."""
    g = 256
    img = Image.new("RGB", (g, g))
    px = img.load()
    for y in range(g):
        for x in range(g):
            px[x, y] = lerp(c0, c1, (x + y) / (2 * (g - 1)))
    return img.resize((size, size), Image.BILINEAR)


tile = Image.new("L", (W, W), 0)
ImageDraw.Draw(tile).rounded_rectangle((0, 0, W - 1, W - 1), int(W * 0.225), fill=255)
img = Image.new("RGBA", (W, W), (0, 0, 0, 0))
img.paste(Image.new("RGB", (W, W), BG), (0, 0), tile)

cx = cy = W // 2
R = int(W * 0.285)      # centre-line radius of the stroke
T = int(W * 0.15)       # stroke thickness
start, end = 42, 318    # opening faces right
m = Image.new("L", (W, W), 0)
d = ImageDraw.Draw(m)
d.arc((cx - R - T // 2, cy - R - T // 2, cx + R + T // 2, cy + R + T // 2), start, end, fill=255, width=T)
for ang in (start, end):
    a = math.radians(ang)
    ex, ey = cx + R * math.cos(a), cy + R * math.sin(a)
    d.ellipse((ex - T / 2, ey - T / 2, ex + T / 2, ey + T / 2), fill=255)
img.paste(gradient(W, C0, C1), (0, 0), m)

img.resize((N, N), Image.LANCZOS).save(OUT)
print("wrote", OUT)
