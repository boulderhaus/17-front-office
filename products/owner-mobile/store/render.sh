#!/bin/sh
# Renders src/*.html to the 1320x2868 PNGs App Store Connect takes for 6.9-inch iPhones, then a contact sheet.
# The store set: node gen.mjs && node cards.mjs && node scenes-1203/scenes.mjs && sh render.sh
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
SRC="${SRC:-$HERE/src}"
OUT="${OUT:-$HERE/out}"
PROFILE="$(mktemp -d)"
mkdir -p "$OUT"
for f in "$SRC"/*.html; do
  n="$(basename "$f" .html)"
  # One profile per page (a profile still closing from the last page can refuse the next), and one retry.
  shot() { "$CHROME" --headless=new --disable-gpu --hide-scrollbars --user-data-dir="$PROFILE/$n-$1" --force-device-scale-factor=1 \
    --window-size=1320,2868 --virtual-time-budget=3000 --screenshot="$OUT/iphone69-$n.png" "file://$f" >/dev/null 2>&1; }
  shot a || shot b
  # App Store Connect rejects alpha in screenshots.
  sips -s format png -s formatOptions default "$OUT/iphone69-$n.png" >/dev/null
done
rm -rf "$PROFILE"
"${PYTHON:-python3}" - "$OUT" <<'PY'
import sys, pathlib
from PIL import Image
out = pathlib.Path(sys.argv[1])
# The sheet shows the numbered cards only (01, 02, ...), never a variant.
shots = sorted(p for p in out.glob("iphone69-*.png") if p.stem.split("-", 1)[1].isdigit())
for p in shots:
    im = Image.open(p)
    if im.mode != "RGB": im.convert("RGB").save(p)
thumbs = [Image.open(p).convert("RGB").resize((330, 717)) for p in shots]
sheet = Image.new("RGB", (len(thumbs) * 350 + 20, 757), "white")
for i, t in enumerate(thumbs): sheet.paste(t, (20 + i * 350, 20))
sheet.save(out / "contact-sheet.png")
print(len(shots), "screenshots and contact-sheet.png in", out)
PY
