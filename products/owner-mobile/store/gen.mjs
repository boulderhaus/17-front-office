// App Store screenshots (6.9-inch, 1320x2868): caption on top, real simulator screens in a phone frame, one zoomed
// callout. Same layout as the Lovebug set (.sandbox/lovebug/shots/banners5/gen8.mjs), in Call Otto's brand.
// Screens: raw/*.png from the iPhone 17 Pro simulator (1206x2622) with a made-up shop and made-up callers.
// Render: node gen.mjs && sh render.sh
import fs from "node:fs";
const HERE = new URL(".", import.meta.url).pathname;
const FONT = HERE + "../../ai-front-office/web/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2";
const ICON = HERE + "../assets/icon-1024.png";
const RAW = HERE + "raw/";
// pop: [screen, cropX, cropY, cropW, cropH, left, top, rotateDeg, radius]
const D = [
  { h: "Every call answered,<br>even when you <em>can’t</em>", s: "Otto picks up, takes the job details and tells you who needs you.", scr: "calls.png", pop: ["calls.png", 51, 799, 1104, 514, 104, 1980, -2, 48] },
  { h: "Know the second<br>Otto takes a <em>call</em>", s: "Alerts on your phone. Emergencies break through.", scr: "lock.png", pop: ["lock.png", 61, 1992, 1084, 202, 118, 2170, 2, 52] },
  { h: "The whole job<br>before you <em>call back</em>", s: "Who called, what’s wrong, where, and what Otto told them.", scr: "call-card.png", pop: ["call-card.png", 49, 656, 1108, 192, 106, 2060, -2, 40] },
  { h: "One tap to call,<br>text or <em>drive there</em>", s: "Your dialer, your messages, your maps app.", scr: "maps-choice.png", pop: ["call-card.png", 49, 1222, 1108, 166, 106, 2110, 2, 40] },
  { h: "Every job, by<br>where it <em>stands</em>", s: "Needs reply, waiting, booked, done.", scr: "jobs.png", pop: ["jobs.png", 49, 660, 1108, 191, 106, 2080, -2, 48] },
  { h: "Your phone,<br>your <em>rules</em>", s: "Pick how Otto reaches you and which maps app opens.", scr: "settings-alerts.png", pop: ["settings-alerts.png", 49, 952, 1108, 732, 106, 1900, 2, 48] },
];
const SW = 852, SH = 1879;
fs.mkdirSync(HERE + "src", { recursive: true });
D.forEach((d, i) => {
  const [img, cx, cy, cw, ch, x, y, rot, r] = d.pop;
  const k = 1.0; // callouts at 1:1 of the raw screen = about 1.4x the phone's own scale
  const pop = `<div class=pop style="left:${x}px;top:${y}px;width:${cw * k}px;height:${ch * k}px;border-radius:${r}px;transform:rotate(${rot}deg)"><img src="file://${RAW}${img}" style="width:${1206 * k}px;height:${2622 * k}px;left:${-cx * k}px;top:${-cy * k}px"></div>`;
  const html = `<!doctype html><meta charset=utf-8><style>
@font-face{font-family:Geist;src:url("file://${FONT}") format("woff2");font-weight:100 900}
*{margin:0;box-sizing:border-box}html,body{width:1320px;height:2868px;overflow:hidden}
.b{position:relative;width:1320px;height:2868px;overflow:hidden;font-family:Geist,-apple-system,sans-serif;background:linear-gradient(180deg,#E9F447 0%,#F2F79A 30%,#FAF8F1 62%)}
.logo{position:absolute;left:606px;top:144px;width:108px;height:108px;border-radius:28px;border:5px solid #0B2545;box-shadow:0 6px 18px rgba(11,37,69,.18)}
h1{position:absolute;left:40px;top:282px;width:1240px;text-align:center;font-weight:800;font-size:80px;line-height:90px;letter-spacing:-2.4px;color:#0B2545;text-wrap:balance}
h1 em{font-family:Georgia,serif;font-style:italic;font-weight:600;letter-spacing:-1.5px}
p{position:absolute;left:110px;top:490px;width:1100px;text-align:center;font-size:36px;line-height:46px;font-weight:500;color:#26405F;text-wrap:balance}
.ph{position:absolute;left:220px;top:700px;width:880px;height:1907px;border-radius:130px;background:#0B1424;padding:14px;transform:scale(1.04545);transform-origin:50% 0;box-shadow:0 30px 70px rgba(11,37,69,.25)}
.scr{width:852px;height:1879px;border-radius:116px;overflow:hidden;background:#FAF8F1;position:relative}
.scr img{position:absolute;left:0;top:0;width:${SW}px;height:${SH}px;object-fit:cover;object-position:50% 0}
.isl{position:absolute;left:286px;top:22px;width:280px;height:82px;border-radius:41px;background:#05080F}
.pop{position:absolute;overflow:hidden;background:#fff;box-shadow:0 24px 60px rgba(11,37,69,.30);outline:3px solid rgba(11,37,69,.08)}
.pop img{position:absolute;max-width:none}
</style><div class=b><img class=logo src="file://${ICON}"><h1>${d.h}</h1><p>${d.s}</p><div class=ph><div class=scr><img src="file://${RAW}${d.scr}"><div class=isl></div></div></div>${pop}</div>`;
  fs.writeFileSync(`${HERE}src/${String(i + 1).padStart(2, "0")}.html`, html);
});
console.log(`${D.length} pages in src/`);
