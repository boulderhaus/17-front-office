// App Store product page header (creative asset): 3840x1646, opaque PNG. Art only, no wordmark and no words
// (Brock 12-02; the live header in App Store Connect): the mascot in the middle of the brand yellow, between two
// tilted phones showing the call list and the lock-screen alert. No prices, URLs or other platforms.
// Render: node header.mjs (Google Chrome) writes out/header-3840x1646.png.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const HERE = new URL(".", import.meta.url).pathname;
const RAW = HERE + "raw/";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// Phone corners as on the real display (screen radius about 14% of its width, 55 pt of 393 pt; the bezel's outer
// radius is the screen radius plus the bezel), so the phones never read as tablets (Brock 12-03).
const SCREEN_W = 618, BEZEL = 11;
const SCREEN_RADIUS = Math.round(SCREEN_W * 55 / 393), FRAME_RADIUS = SCREEN_RADIUS + BEZEL;
const phone = (img, left, top, rot) => `<div class=ph style="left:${left}px;top:${top}px;transform:rotate(${rot}deg)"><div class=scr><img src="file://${RAW}${img}"><div class=isl></div></div></div>`;
const html = `<!doctype html><meta charset=utf-8><style>
*{margin:0;box-sizing:border-box}html,body{width:3840px;height:1646px;overflow:hidden}
.b{position:relative;width:3840px;height:1646px;overflow:hidden;background:radial-gradient(ellipse 60% 80% at 50% 50%,#F4F8B5 0%,#E9F447 70%)}
.ph{position:absolute;width:640px;height:1386px;border-radius:${FRAME_RADIUS}px;background:#0B1424;padding:${BEZEL}px;box-shadow:0 40px 90px rgba(11,37,69,.28)}
.scr{width:${SCREEN_W}px;height:1364px;border-radius:${SCREEN_RADIUS}px;overflow:hidden;position:relative;background:#FAF8F1}
.scr img{width:618px;height:1364px;object-fit:cover;object-position:50% 0}
.isl{position:absolute;left:208px;top:16px;width:202px;height:60px;border-radius:30px;background:#05080F}
.otto{position:absolute;left:50%;top:50%;height:690px;width:auto;transform:translate(-50%,-50%) rotate(-3deg);filter:drop-shadow(0 30px 50px rgba(11,37,69,.18))}
</style><div class=b>
${phone("calls.png", 560, 170, -8)}${phone("lock.png", 2640, 130, 7)}
<img class=otto src="file://${HERE}src/otto-mascot.png">
</div>`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), "otto-header-"));
fs.writeFileSync(path.join(work, "header.html"), html);
fs.mkdirSync(HERE + "out", { recursive: true });
const target = HERE + "out/header-3840x1646.png";
execFileSync(CHROME, ["--headless=new", "--disable-gpu", "--hide-scrollbars", `--user-data-dir=${path.join(work, "profile")}`, "--force-device-scale-factor=1",
  "--window-size=3840,1646", "--virtual-time-budget=3000", `--screenshot=${target}`, `file://${path.join(work, "header.html")}`], { stdio: "ignore" });
// App Store Connect rejects alpha.
execFileSync("sips", ["-s", "format", "png", "-s", "formatOptions", "default", target], { stdio: "ignore" });
fs.rmSync(work, { recursive: true, force: true });
console.log(target);
