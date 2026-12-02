// App Store product page header (creative asset): 3840x1646, opaque PNG; key art inside the 1646x661 safe area at
// x1097 y493 (memory: asc-creative-assets-api). No prices, URLs or other platforms.
import fs from "node:fs";
const HERE = new URL(".", import.meta.url).pathname;
const FONT = HERE + "../../ai-front-office/web/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2";
const RAW = HERE + "raw/";
const phone = (img, left, top, rot) => `<div class=ph style="left:${left}px;top:${top}px;transform:rotate(${rot}deg)"><div class=scr><img src="file://${RAW}${img}"><div class=isl></div></div></div>`;
fs.writeFileSync(HERE + "src/header.html", `<!doctype html><meta charset=utf-8><style>
@font-face{font-family:Geist;src:url("file://${FONT}") format("woff2");font-weight:100 900}
*{margin:0;box-sizing:border-box}html,body{width:3840px;height:1646px;overflow:hidden}
.b{position:relative;width:3840px;height:1646px;overflow:hidden;font-family:Geist,sans-serif;background:radial-gradient(ellipse 60% 80% at 50% 50%,#F4F8B5 0%,#E9F447 70%)}
.ph{position:absolute;width:640px;height:1386px;border-radius:96px;background:#0B1424;padding:11px;box-shadow:0 40px 90px rgba(11,37,69,.28)}
.scr{width:618px;height:1364px;border-radius:86px;overflow:hidden;position:relative;background:#FAF8F1}
.scr img{width:618px;height:1364px;object-fit:cover;object-position:50% 0}
.isl{position:absolute;left:208px;top:16px;width:202px;height:60px;border-radius:30px;background:#05080F}
.safe{position:absolute;left:1097px;top:493px;width:1646px;height:661px;display:flex;align-items:center;gap:56px}
.otto{height:640px;width:auto;flex:none;transform:rotate(-4deg)}
.words{display:grid;gap:22px}
.mark{display:flex;align-items:center;gap:26px}
.tile{width:112px;height:112px;border-radius:30px;background:#E9F447;border:6px solid #0B2545;display:grid;place-items:center;font:900 50px/1 Geist;letter-spacing:-.04em;color:#0B2545}
.name{font:800 120px/1 Geist;letter-spacing:-4px;color:#0B2545}
.name em{font-family:Georgia,serif;font-style:italic;font-weight:600;letter-spacing:-2px}
.line{font:700 64px/1.12 Geist;letter-spacing:-1.6px;color:#0B2545;max-width:980px}
.sub{font:500 40px/1.3 Geist;color:#26405F;max-width:960px}
</style><div class=b>
${phone("calls.png", 300, 180, -8)}${phone("lock.png", 2900, 120, 7)}
<div class=safe><img class=otto src="file://${HERE}src/otto-mascot.png"><div class=words>
<div class=mark><div class=tile>CO</div><div class=name>Call <em>Otto</em></div></div>
<div class=line>Every call answered, even when you can’t.</div>
<div class=sub>Your AI receptionist for home-service shops.</div>
</div></div></div>`);
console.log("src/header.html");
