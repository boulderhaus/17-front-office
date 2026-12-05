// App Store product page header (creative asset): 3840x1646, opaque PNG. Only the brand's yellow glow (Brock 12-03:
// no mascot, no phones, no wordmark, no words): the cards' yellow (#E9F447) warming to their pale cream in a soft
// oval glow a little below the middle. Drawn pixel by pixel on a canvas with a little random dither, so the wide,
// gentle gradient never bands. No prices, URLs or other platforms.
// Render: node header.mjs (Google Chrome) writes out/header-3840x1646.png.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const HERE = new URL(".", import.meta.url).pathname;
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// [distance from the glow's centre (1 = the edge of the oval), r, g, b]; eased between stops.
const STOPS = [[0, 248, 249, 216], [0.28, 245, 248, 184], [0.55, 240, 246, 140], [0.9, 233, 244, 71]];
const html = `<!doctype html><meta charset=utf-8><style>*{margin:0}html,body{width:3840px;height:1646px;overflow:hidden;background:#E9F447}canvas{display:block}</style>
<canvas width=3840 height=1646></canvas><script>
const W = 3840, H = 1646, STOPS = ${JSON.stringify(STOPS)};
const ctx = document.querySelector("canvas").getContext("2d"), img = ctx.createImageData(W, H), px = img.data;
const ease = (t) => t * t * (3 - 2 * t);
const color = (d) => {
  if (d >= STOPS[STOPS.length - 1][0]) return STOPS[STOPS.length - 1].slice(1);
  for (let i = 1; i < STOPS.length; i++) if (d <= STOPS[i][0]) {
    const [d0, ...a] = STOPS[i - 1], [d1, ...b] = STOPS[i], t = ease((d - d0) / (d1 - d0));
    return a.map((v, k) => v + (b[k] - v) * t);
  }
};
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const d = Math.hypot((x - W / 2) / (0.62 * W), (y - 0.56 * H) / (1.05 * H));
  const c = color(d), o = (y * W + x) * 4;
  for (let k = 0; k < 3; k++) px[o + k] = Math.round(c[k] + Math.random() + Math.random() - 1);
  px[o + 3] = 255;
}
ctx.putImageData(img, 0, 0);
</script>`;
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
