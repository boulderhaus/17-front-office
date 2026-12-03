#!/bin/sh
# Renders the icon masters in assets/ from the in-app logo: "CO" in Geist Black on the brand yellow (web/src/components/app/bits.tsx).
# Needs Google Chrome and the web app's node_modules (for the Geist font). Then run `npm run assets`.
set -eu
HERE="$(cd "$(dirname "$0")/.." && pwd)"
FONT="$HERE/../ai-front-office/web/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
TMP="$(mktemp -d)"
render() { # name background color size
  cat > "$TMP/$1.html" <<HTML
<!doctype html><meta charset=utf-8><style>
@font-face{font-family:Geist;src:url("file://$FONT") format("woff2");font-weight:100 900}
html,body{margin:0;width:1024px;height:1024px;overflow:hidden;background:$2}
.t{width:1024px;height:1024px;display:grid;place-items:center;font:900 ${4}px/1 Geist;letter-spacing:-0.035em;color:$3}
.t span{transform:translateY(-1.5%)}
</style><div class=t><span>CO</span></div>
HTML
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --user-data-dir="$TMP/profile" --default-background-color=00000000 \
    --force-device-scale-factor=1 --window-size=1024,1024 --virtual-time-budget=2000 --screenshot="$HERE/assets/$1.png" "file://$TMP/$1.html" >/dev/null 2>&1
}
render icon-1024 "#e9f447" "#0b2545" 470
render icon-dark-1024 transparent "#e9f447" 470
render icon-tinted-1024 transparent "#ffffff" 470
render icon-foreground-1024 transparent "#0b2545" 300
rm -rf "$TMP"
echo "icon masters written to assets/"
