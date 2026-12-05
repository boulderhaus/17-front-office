# Pop-out padding, before and after at full size: the same three callouts cropped from the current set (store/out)
# and the review set, side by side.
import sys, pathlib
from PIL import Image, ImageDraw, ImageFont
before, after, dest = (pathlib.Path(a) for a in sys.argv[1:4])
font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial Bold.ttf", 40)
# (label, card before, card after, top, bottom) in store pixels
ROWS = [("One tap to call: Call / Text / Map", "04", "04", 2060, 2480), ("Know the second: the emergency alert", "02", "02", 2120, 2520),
        ("Jobs: Needs reply / Waiting / Booked / Done", "05", "06", 2060, 2440)]
W = 1320
rows = []
for label, b, a, top, bottom in ROWS:
    h = bottom - top
    row = Image.new("RGB", (2 * W + 60, h + 80), "white")
    d = ImageDraw.Draw(row)
    d.text((20, 18), f"{label}: before (card {b})", fill="black", font=font)
    d.text((W + 40, 18), f"after (card {a})", fill="black", font=font)
    row.paste(Image.open(before / f"iphone69-{b}.png").convert("RGB").crop((0, top, W, bottom)), (20, 80))
    row.paste(Image.open(after / f"iphone69-{a}.png").convert("RGB").crop((0, top, W, bottom)), (W + 40, 80))
    rows.append(row)
sheet = Image.new("RGB", (rows[0].width, sum(r.height for r in rows) + 40 * len(rows)), "white")
y = 0
for r in rows:
    sheet.paste(r, (0, y)); y += r.height + 40
sheet.save(dest / "popouts-before-after.png")
print(dest / "popouts-before-after.png")
