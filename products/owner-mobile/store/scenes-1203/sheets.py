# Before/after sheet per card: the live card (store/out) left, the new one right, both at half size, labelled.
import sys, pathlib, textwrap
from PIL import Image, ImageDraw, ImageFont
before, after, dest = (pathlib.Path(a) for a in sys.argv[1:4])
font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial Bold.ttf", 40)
small = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 30)
W, H = 660, 1434
# Position in the review set -> (card it was in the current set, what changed).
WAS = {"01": ("01", "Photo scene: Ray on the ladder, Calls screen in an iPhone frame, padded pop-out"), "02": ("02", "Bigger subtitle, padded pop-out"), "03": ("03", "Bigger subtitle, padded pop-out"),
       "04": ("04", "Bigger subtitle, padded pop-out"), "05": ("09", "Moved from 09; photo scene: caller at night (co-ps S04); new title"),
       "06": ("05", "Moved from 05; new title, bigger subtitle, padded pop-out"), "07": ("06", "Moved from 06; bigger subtitle, padded pop-out"),
       "08": ("08", "Photo scene: Ray in the crawlspace (co-ps S05)"), "09": ("07", "Moved from 07; bigger subtitle")}
for new in sorted(after.glob("iphone69-0*.png")):
    n = new.stem.split("-")[1]
    was, note = WAS[n]
    old = before / f"iphone69-{was}.png"
    sheet = Image.new("RGB", (2 * W + 120, H + 270), "white")
    d = ImageDraw.Draw(sheet)
    for i, (label, sub, path) in enumerate(((f"Before: card {was}", "The current set (store/out)", old), (f"After: card {n}", note, new))):
        x = 40 + i * (W + 40)
        d.text((x, 30), label, fill="black", font=font)
        d.multiline_text((x, 86), "\n".join(textwrap.wrap(sub, 40)), fill="#444", font=small, spacing=6)
        sheet.paste(Image.open(path).convert("RGB").resize((W, H), Image.LANCZOS), (x, 190))
    d.text((40, H + 220), "Both at half of the 1320x2868 store size. All nine new cards: subtitle 36 to 57 px.", fill="#555", font=small)
    sheet.save(dest / f"before-after-{n}.png")
print("before/after sheets in", dest)
