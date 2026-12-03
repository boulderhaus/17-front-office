// App Store screenshots (6.9-inch, 1320x2868): caption on top, real simulator screens in a phone frame, one zoomed
// callout. Same layout as the Lovebug set (.sandbox/lovebug/shots/banners5/gen8.mjs), in Call Otto's brand.
// Screens: raw/*.png from the iPhone 17 Pro simulator (1206x2622) with a made-up shop and made-up callers.
// Render: node gen.mjs && node cards.mjs && node scenes-1203/scenes.mjs && sh render.sh (the store set, in its order: see scenes-1203/scenes.mjs)
import fs from "node:fs";
const HERE = new URL(".", import.meta.url).pathname;
const FONT = HERE + "../../ai-front-office/web/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2";
const ICON = HERE + "../assets/icon-1024.png";
const RAW = HERE + "raw/";
// Where the pages go (default src/; scenes-1203/build.sh writes its own copy).
const SRC = process.env.CARDS_SRC || HERE + "src/";
// pop: [screen, cropX, cropY, cropW, cropH, left, top (against the old phone top of 700), rotateDeg, fill, innerRadius]
// fill is the colour around the lifted piece (the screen's own background, or white inside a white card), or "grow"
// to take the margin from the screen itself (the lock-screen banner sits on the wallpaper).
const D = [
  { h: "Every call answered,<br>even when you <em>can’t</em>", s: "Otto picks up, takes the job details and tells you who needs you.", scr: "calls.png", pop: ["calls.png", 54, 804, 1098, 509, 107, 1983, -2, "#fff", 44] },
  { h: "Know the second<br>Otto takes a <em>call</em>", s: "Alerts on your phone. Emergencies break through.", scr: "lock.png", pop: ["lock.png", 44, 2038, 1122, 200, 104, 2217, 2, "grow"] },
  { h: "The whole job<br>before you <em>call back</em>", s: "Who called, what’s wrong, where, and what Otto told them.", scr: "call-card.png", pop: ["call-card.png", 49, 656, 1108, 192, 106, 2060, -2, "#FAF8F1"] },
  { h: "One tap to call,<br>text or <em>drive there</em>", s: "Your dialer, your messages, your maps app.", scr: "maps-choice.png", pop: ["call-card.png", 49, 1222, 1108, 166, 106, 2110, 2, "#FAF8F1"] },
  { h: "Track every job.<br>See where it <em>stands</em>", s: "Needs reply, waiting, booked, done.", scr: "jobs.png", pop: ["jobs.png", 49, 660, 1108, 191, 106, 2080, -2, "#FAF8F1"] },
  { h: "Your phone,<br>your <em>rules</em>", s: "Pick how Otto reaches you and which maps app opens.", scr: "settings-alerts.png", pop: ["settings-alerts.png", 47, 840, 1112, 740, 104, 1900, 2, "#FAF8F1"] },
];
const SW = 852, SH = 1879;
// The phone frame: screen corners are the real display's (about 14% of the screen width: 55 pt of 393 pt), and the
// bezel's outer radius is the screen radius plus the bezel. Brock 12-03: tighter corners read as a tablet.
const BEZEL = 14, PW = SW + 2 * BEZEL, PH = SH + 2 * BEZEL;
const SCREEN_RADIUS = Math.round(SW * 55 / 393);
const FRAME_RADIUS = SCREEN_RADIUS + BEZEL;
// A callout is a piece of UI lifted off the screen, so it gets an app card's corner, not the display's (Brock 12-03:
// display corners made them pills): the app's cards are 12 to 17 pt (rounded-lg to rounded-xl), about 36 px at the
// raw 3x scale the callouts are drawn at, and never more than 10% of the callout's shorter side.
const CARD_RADIUS = 36;
// Room between a callout's content and its own edge (Brock 12-03: tight crops looked cut out and cheap).
const POP_PAD = 34;
// Layout, measured in the page once the font has loaded: the phone's top edge sits 48 px under the subtitle's last
// line, it grows to use the height (centred, never wider than the canvas), and each callout keeps its place on it.
const LAYOUT = `<script>
document.fonts.ready.then(() => {
  const BASE_TOP = 700, BASE_SCALE = 1.04545, GAP = 48, FOOT = 64, SIDE = 64;
  const top = Math.round(document.querySelector("p").getBoundingClientRect().bottom + GAP);
  const scale = Math.min((2868 - FOOT - top) / ${PH}, (1320 - 2 * SIDE) / ${PW});
  const phone = document.querySelector(".ph");
  phone.style.top = top + "px";
  phone.style.left = Math.round((1320 - ${PW} * scale) / 2) + "px";
  phone.style.transform = "scale(" + scale + ")";
  for (const pop of document.querySelectorAll(".pop")) pop.style.top = Math.round(top + (Number(pop.dataset.y) - BASE_TOP) * scale / BASE_SCALE) + "px";
});
</script>`;
// A callout: the lifted piece of screen at 1:1, with POP_PAD of room on every side, an app card's corner (never more
// than 10% of its shorter side) and a slight tilt. scenes-1203/scenes.mjs draws its callouts the same way.
function popHtml([img, cx, cy, cw, ch, x, y, rot, fill, inner = 0], scale = 1) {
  const P = POP_PAD, k = scale, w = cw + 2 * P, h = ch + 2 * P;
  const r = Math.round(Math.min(CARD_RADIUS, Math.min(w, h) * 0.1));
  const shot = (ox, oy) => `<img src="file://${RAW}${img}" style="width:${1206 * k}px;height:${2622 * k}px;left:${-ox * k}px;top:${-oy * k}px">`;
  const body = fill === "grow" ? shot(cx - P, cy - P)
    : `<div class=popin style="left:${P * k}px;top:${P * k}px;width:${cw * k}px;height:${ch * k}px;border-radius:${inner * k}px">${shot(cx, cy)}</div>`;
  const bg = fill === "grow" ? "#fff" : fill;
  return `<div class=pop data-y="${y - P}" style="left:${x - P}px;top:${y - P}px;width:${w * k}px;height:${h * k}px;border-radius:${r}px;background:${bg};transform:rotate(${rot}deg)">${body}</div>`;
}
fs.mkdirSync(SRC, { recursive: true });
D.forEach((d, i) => {
  const pop = popHtml(d.pop);
  const html = `<!doctype html><meta charset=utf-8><style>
@font-face{font-family:Geist;src:url("file://${FONT}") format("woff2");font-weight:100 900}
*{margin:0;box-sizing:border-box}html,body{width:1320px;height:2868px;overflow:hidden}
.b{position:relative;width:1320px;height:2868px;overflow:hidden;font-family:Geist,-apple-system,sans-serif;background:linear-gradient(180deg,#E9F447 0%,#F2F79A 30%,#FAF8F1 62%)}
.logo{position:absolute;left:606px;top:144px;width:108px;height:108px;border-radius:28px;border:5px solid #0B2545;box-shadow:0 6px 18px rgba(11,37,69,.18)}
h1{position:absolute;left:40px;top:282px;width:1240px;text-align:center;font-weight:800;font-size:80px;line-height:90px;letter-spacing:-2.4px;color:#0B2545;text-wrap:balance}
h1 em{font-family:Georgia,serif;font-style:italic;font-weight:600;letter-spacing:-1.5px}
p{position:absolute;left:90px;top:490px;width:1140px;text-align:center;font-size:57px;line-height:70px;font-weight:500;color:#26405F;text-wrap:balance}
.ph{position:absolute;left:220px;top:700px;width:${PW}px;height:${PH}px;border-radius:${FRAME_RADIUS}px;background:#0B1424;padding:${BEZEL}px;transform:scale(1.04545);transform-origin:0 0;box-shadow:0 30px 70px rgba(11,37,69,.25)}
.scr{width:${SW}px;height:${SH}px;border-radius:${SCREEN_RADIUS}px;overflow:hidden;background:#FAF8F1;position:relative}
.scr img{position:absolute;left:0;top:0;width:${SW}px;height:${SH}px;object-fit:cover;object-position:50% 0}
.isl{position:absolute;left:286px;top:22px;width:280px;height:82px;border-radius:41px;background:#05080F}
.pop{position:absolute;overflow:hidden;background:#fff;box-shadow:0 24px 60px rgba(11,37,69,.30);outline:3px solid rgba(11,37,69,.08)}
.pop img{position:absolute;max-width:none}
.popin{position:absolute;overflow:hidden}
</style><div class=b><img class=logo src="file://${ICON}"><h1>${d.h}</h1><p>${d.s}</p><div class=ph><div class=scr><img src="file://${RAW}${d.scr}"><div class=isl></div></div></div>${pop}</div>${LAYOUT}`;
  fs.writeFileSync(`${SRC}${String(i + 1).padStart(2, "0")}.html`, html);
});
console.log(`${D.length} pages in ${SRC}`);
