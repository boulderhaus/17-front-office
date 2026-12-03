#!/bin/sh
# Brock's 12-03 review copy of the store set (cards 1, 5 and 8 as photo scenes; see scenes.mjs), rendered into
# scenes-1203/out with before/after sheets against ../out. The approved set itself is rendered into ../out by
# ../render.sh (see there). Never touches ../out or ../src. Needs ai-front-office/web's node_modules for the Geist
# font, and Pillow.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
export CARDS_SRC="$HERE/src/"
node "$HERE/../gen.mjs"
node "$HERE/../cards.mjs"
node "$HERE/scenes.mjs"
SRC="$HERE/src" OUT="$HERE/out" sh "$HERE/../render.sh"
"${PYTHON:-python3}" "$HERE/sheets.py" "$HERE/../out" "$HERE/out" "$HERE"
"${PYTHON:-python3}" "$HERE/popsheet.py" "$HERE/../out" "$HERE/out" "$HERE"
