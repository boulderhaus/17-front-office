# Before/after sheet per card: the live card (store/out) left, the new one right, both at half size, labelled.
import sys, pathlib, textwrap
from PIL import Image, ImageDraw, ImageFont
before, after, dest = (pathlib.Path(a) for a in sys.argv[1:4])
font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial Bold.ttf", 40)
small = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 30)
W, H = 660, 1434
# Cards changed in this round (Brock 12-03, second review): card -> what changed. Before is the same card in ../out.
WAS = {"05": ("05", "Bottom pill, chips and step cards hug their text"), "06": ("06", "Jobs screen recaptured: the list runs to the bottom"),
       "08": ("08", "Promise pill hugs its text"), "09": ("09", "Bubbles hug their text; Messages compose bar at the bottom")}
for new in sorted(after.glob("iphone69-0*.png")):
    n = new.stem.split("-")[1]
    if n not in WAS: continue
    was, note = WAS[n]
    old = before / f"iphone69-{was}.png"
    sheet = Image.new("RGB", (2 * W + 120, H + 270), "white")
    d = ImageDraw.Draw(sheet)
    for i, (label, sub, path) in enumerate(((f"Before: card {was}", "The current set (store/out)", old), (f"After: card {n}", note, new))):
        x = 40 + i * (W + 40)
        d.text((x, 30), label, fill="black", font=font)
        d.multiline_text((x, 86), "\n".join(textwrap.wrap(sub, 40)), fill="#444", font=small, spacing=6)
        sheet.paste(Image.open(path).convert("RGB").resize((W, H), Image.LANCZOS), (x, 190))
    d.text((40, H + 220), "Both at half of the 1320x2868 store size.", fill="#555", font=small)
    sheet.save(dest / f"before-after-{n}.png")
print("before/after sheets in", dest)
