# Builds Call Otto's browser and home-screen icons: the mascot's head on brand yellow #E9F447.
# Run: python3 scripts/make-icons.py ../owner-mobile/store/src/otto-mascot.png public/assets  (needs Pillow)
import sys
from PIL import Image
src = Image.open(sys.argv[1]).convert("RGBA")
out = sys.argv[2]
BOX = (140, 10, 720, 500)  # hard hat to keypad: the head reads at 16px

def bust(size: int, top_pad: float = 0.07, maskable: bool = False) -> Image.Image:
    S = 1024
    head = src.crop(BOX)
    w, h = head.size
    area = 0.8 if maskable else 1.0  # maskable: the face stays inside the platform's safe circle
    scale = (S * area * (1 - top_pad)) / h
    hh = head.resize((round(w * scale), round(h * scale)), Image.LANCZOS)
    canvas = Image.new("RGBA", (S, S), (0xE9, 0xF4, 0x47, 255))
    y = S - hh.height  # the body runs off the bottom edge, never a cut line inside the icon
    canvas.alpha_composite(hh, ((S - hh.width) // 2, y))
    return canvas.resize((size, size), Image.LANCZOS).convert("RGB")

bust(32).save(f"{out}/favicon-32.png", optimize=True)
bust(180).save(f"{out}/apple-touch-icon.png", optimize=True)
bust(192).save(f"{out}/icon-192.png", optimize=True)
bust(512).save(f"{out}/icon-512.png", optimize=True)
bust(512, maskable=True).save(f"{out}/icon-512-maskable.png", optimize=True)
bust(96).save(f"{out}/otto-head.png", optimize=True)  # the header brand mark
bust(48).save(f"{out}/favicon.ico", sizes=[(16, 16), (32, 32), (48, 48)])
