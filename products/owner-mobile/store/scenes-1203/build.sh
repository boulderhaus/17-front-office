#!/bin/sh
# The review set for Brock (12-03): all nine cards with the larger subtitle, 07-09 as photo scenes, rendered into
# scenes-1203/out, plus a before/after sheet per card (before = the live set in ../out) and a contact sheet.
# Never touches ../out or ../src. Needs ai-front-office/web's node_modules for the Geist font, and Pillow.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
export CARDS_SRC="$HERE/src/"
node "$HERE/../gen.mjs"
node "$HERE/../cards.mjs"
node "$HERE/scenes.mjs"
SRC="$HERE/src" OUT="$HERE/out" sh "$HERE/../render.sh"
"${PYTHON:-python3}" "$HERE/sheets.py" "$HERE/../out" "$HERE/out" "$HERE"
"${PYTHON:-python3}" "$HERE/popsheet.py" "$HERE/../out" "$HERE/out" "$HERE"
