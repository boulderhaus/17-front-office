// What every App Store card shares (6.9-inch, 1320x2868): the font, the icon, the iPhone frame at one fixed size and
// place, a phone screen built from a real owner-app capture, callouts lifted off real captures, and the "hug" script.
// Used by gen.mjs (the phone cards), cards.mjs (the texts card) and scenes-1203/scenes.mjs (the photo cards).
import fs from "node:fs";
export const HERE = new URL(".", import.meta.url).pathname;
export const FONT = HERE + "../../ai-front-office/web/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2";
export const ICON = HERE + "../assets/icon-1024.png";
export const OTTO = HERE + "src/otto-mascot.png";
export const RAW = HERE + "raw/";
// Owner-app captures from app-shots/shoot-all.sh: 402 pt wide at 3x (1206 px), a made-up shop and made-up callers.
export const WEB = HERE + "app-shots/web/";
export const SRC = process.env.CARDS_SRC || HERE + "src/";
export const W = 1320, H = 2868;
export const TEXTS = JSON.parse(fs.readFileSync(HERE + "app-shots/texts.json", "utf8"));

// The phone: an iPhone 17 Pro screen (402x874 pt) drawn 852 px wide. Screen corners are the real display's (55 pt of
// 402 pt wide, Brock 12-03: tighter corners read as a tablet); the bezel's outer radius is the screen's plus the bezel.
export const SW = 852, SH = 1879, BEZEL = 14, PW = SW + 2 * BEZEL, PH = SH + 2 * BEZEL;
export const SCREEN_RADIUS = Math.round(SW * 55 / 393), FRAME_RADIUS = SCREEN_RADIUS + BEZEL;
// Brock 12-05: every card's phone is the same size in the same place. Every subtitle is two lines, so the phone sits
// 48 px under the second line (490 + 2 x 70 + 48) and runs to 64 px above the bottom edge.
export const PHONE_TOP = 678, PHONE_SCALE = (H - 64 - PHONE_TOP) / PH, PHONE_LEFT = Math.round((W - PW * PHONE_SCALE) / 2);
// Raw pixels (1206 wide) to the drawn screen.
export const K = SW / 1206;
// The iOS status bar and safe area above the app's header, from a real simulator screen of the app (raw/jobs.png):
// 180 raw px, after which the app's own header starts, as in the web capture's first row.
export const STATUS_PX = 180;

// A callout is a piece of UI lifted off the screen: an app card's corner (12 to 17 pt, about 36 px at 3x, never more
// than 10% of its shorter side), room around the content, and a slight tilt.
export const CARD_RADIUS = 36;
export const POP_PAD = 34;

export const baseCss = `@font-face{font-family:Geist;src:url("file://${FONT}") format("woff2");font-weight:100 900}
*{margin:0;box-sizing:border-box}html,body{width:${W}px;height:${H}px;overflow:hidden;background:#FAF8F1}
.b{position:relative;width:${W}px;height:${H}px;overflow:hidden;font-family:Geist,-apple-system,sans-serif;color:#0B2545;background:linear-gradient(180deg,#E9F447 0%,#F2F79A 30%,#FAF8F1 62%)}
.logo{position:absolute;left:606px;top:144px;width:108px;height:108px;border-radius:28px;border:5px solid #0B2545;box-shadow:0 6px 18px rgba(11,37,69,.18)}
h1{position:absolute;left:40px;top:282px;width:1240px;text-align:center;font-weight:800;font-size:80px;line-height:90px;letter-spacing:-2.4px;text-wrap:balance}
h1 em{font-family:Georgia,serif;font-style:italic;font-weight:600;letter-spacing:-1.5px}
.lede{position:absolute;left:90px;top:490px;width:1140px;text-align:center;font-size:57px;line-height:70px;font-weight:500;color:#26405F;text-wrap:balance}
.ph{position:absolute;left:${PHONE_LEFT}px;top:${PHONE_TOP}px;width:${PW}px;height:${PH}px;border-radius:${FRAME_RADIUS}px;background:#0B1424;padding:${BEZEL}px;transform:scale(${PHONE_SCALE});transform-origin:0 0;box-shadow:0 30px 70px rgba(11,37,69,.25)}
.scr{width:${SW}px;height:${SH}px;border-radius:${SCREEN_RADIUS}px;overflow:hidden;background:#FAF8F1;position:relative}
.scr img{position:absolute;max-width:none}
.isl{position:absolute;left:286px;top:22px;width:280px;height:82px;border-radius:41px;background:#05080F}
.pop{position:absolute;overflow:hidden;background:#fff;box-shadow:0 24px 60px rgba(11,37,69,.30);outline:3px solid rgba(11,37,69,.08)}
.pop img{position:absolute;max-width:none}
.popin{position:absolute;overflow:hidden}
/* The navy card (04): its own look, so it never reads as a copy of the card before it. */
.b.navy{background:linear-gradient(180deg,#0B2545 0%,#123A66 55%,#1D5390 100%);color:#fff}
.b.navy h1{color:#fff}.b.navy h1 em{color:#E9F447}.b.navy .lede{color:rgba(255,255,255,.9)}
.b.navy .logo{border-color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.35)}
.b.navy .ph{background:#05080F;box-shadow:0 30px 80px rgba(0,0,0,.45),0 0 0 3px rgba(255,255,255,.12)}`;

/** The iOS status bar (9:41, full battery) from a real simulator screen of the app. */
export const statusBar = () => `<div style="position:absolute;left:0;top:0;width:${SW}px;height:${Math.round(STATUS_PX * K)}px;overflow:hidden"><img src="file://${RAW}jobs.png" style="left:0;top:0;width:${SW}px;height:${Math.round(2622 * K)}px"></div>`;
/** A phone screen: the status bar, then the app's own capture (its header first) under it. */
export const appScreen = (capture) => `${statusBar()}<img src="file://${WEB}${capture}" style="left:0;top:${Math.round(STATUS_PX * K)}px;width:${SW}px"><div class=isl></div>`;
/** The iPhone, at its one size and place, holding `screen`. */
export const phone = (screen) => `<div class=ph><div class=scr>${screen}</div></div>`;

/**
 * A callout: [file, cropX, cropY, cropW, cropH] in the capture's own pixels (1206 wide), drawn at `k` of that size,
 * its top-left corner at (x, y) on the card, tilted `rot` degrees; `fill` is the colour around the lifted piece.
 */
export function pop({ file, crop: [cx, cy, cw, ch], x, y, k = 1, rot = 0, fill = "#FAF8F1", inner = 0, imgW = 1206 }) {
  const P = POP_PAD, w = Math.round(cw * k + 2 * P), h = Math.round(ch * k + 2 * P);
  const r = Math.round(Math.min(CARD_RADIUS, Math.min(w, h) * 0.1));
  return `<div class=pop style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;border-radius:${r}px;background:${fill};transform:rotate(${rot}deg)"><div class=popin style="left:${P}px;top:${P}px;width:${Math.round(cw * k)}px;height:${Math.round(ch * k)}px;border-radius:${inner}px"><img src="file://${file}" style="width:${imgW * k}px;left:${-cx * k}px;top:${-cy * k}px"></div></div>`;
}

// Pills, chips and bubbles hug their text (Brock 12-03: no empty run to the right of the last word). CSS can't shrink
// a wrapped box to its widest line, so this measures the lines once the font is in and sets the width to the widest
// one plus the padding. Works inside a scaled phone too (sizes are read back at the element's own scale).
export const HUG = `<script>
document.fonts.ready.then(() => requestAnimationFrame(() => {
  for (const el of [...document.querySelectorAll(".hug")].reverse()) {
    for (let pass = 0; pass < 2; pass++) {
      const box = el.getBoundingClientRect(), scale = box.width / el.offsetWidth, style = getComputedStyle(el);
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), range = document.createRange();
      let widest = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        range.selectNodeContents(node);
        for (const line of range.getClientRects()) widest = Math.max(widest, (line.right - box.left) / scale - parseFloat(style.paddingLeft) - parseFloat(style.borderLeftWidth));
      }
      for (const inner of el.querySelectorAll(".hug")) widest = Math.max(widest, (inner.getBoundingClientRect().right - box.left) / scale - parseFloat(style.paddingLeft) - parseFloat(style.borderLeftWidth));
      el.style.width = Math.ceil(widest + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth) + 2) + "px";
    }
  }
}));
</script>`;

// A check the render can't skip: the subtitle must be exactly two lines (Brock 12-05: a one-line subtitle left the
// phone floating). The page draws a red bar over itself when it isn't, so a bad card can't pass a look.
export const TWO_LINES = `<script>
document.fonts.ready.then(() => {
  const p = document.querySelector(".lede"), lines = Math.round(p.getBoundingClientRect().height / parseFloat(getComputedStyle(p).lineHeight));
  if (lines !== 2) document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;left:0;top:0;width:100%;height:60px;background:red;color:#fff;font:700 40px sans-serif;z-index:9">SUBTITLE IS ' + lines + ' LINES</div>');
});
</script>`;

export function writeCard(n, html) {
  fs.mkdirSync(SRC, { recursive: true });
  fs.writeFileSync(`${SRC}${String(n).padStart(2, "0")}.html`, html);
}
