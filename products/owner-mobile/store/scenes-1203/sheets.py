# Before/after sheet per card: the live card (store/out) left, the new one right, both at half size, labelled.
import sys, pathlib
from PIL import Image, ImageDraw, ImageFont
before, after, dest = (pathlib.Path(a) for a in sys.argv[1:4])
font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial Bold.ttf", 40)
small = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 30)
W, H = 660, 1434
SCENES = {"07": "Photo scene: ladder at dawn (co-18 S09)", "08": "Photo scene: crawlspace (co-ps S05)", "09": "Photo scene: caller at night (co-ps S04)"}
for new in sorted(after.glob("iphone69-0*.png")):
    n = new.stem.split("-")[1]
    old = before / new.name
    sheet = Image.new("RGB", (2 * W + 120, H + 230), "white")
    d = ImageDraw.Draw(sheet)
    for i, (label, note, path) in enumerate((("Before", "The current set (store/out)", old), ("After", SCENES.get(n, "Bigger subtitle (36 to 57 px)") + (", bigger subtitle" if n in SCENES else ""), new))):
        x = 40 + i * (W + 40)
        d.text((x, 30), f"{n}  {label}", fill="black", font=font)
        d.text((x, 86), note, fill="#444", font=small)
        sheet.paste(Image.open(path).convert("RGB").resize((W, H), Image.LANCZOS), (x, 150))
    d.text((40, H + 180), "Both at half of the 1320x2868 store size.", fill="#555", font=small)
    sheet.save(dest / f"before-after-{n}.png")
print("before/after sheets in", dest)
