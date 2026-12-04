// Photo-scene versions of three App Store cards (6.9-inch, 1320x2868), for Brock's review (12-03). Same words,
// numbers, app crops and source line as gen.mjs and cards.mjs; the plain yellow background becomes a real scene from
// our own ad stills, the way the approved Nitelite and Lovebug tests do it: the still scaled to the card width and
// pinned to the bottom, its top rows carried upward (stretched and blurred, never mirrored) behind the headline, a dark
// scrim, white type, and the card's own pieces floated over the photo with the app's card corner.
// Brock 12-03: spread the scenes through the set, so the order of the review set is
//   01 scene: every call answered (Ray on the ladder)   02-04 gen.mjs 02-04   05 scene: Chase (homeowner at night)
//   06-07 gen.mjs 05-06   08 scene: missed calls (Ray in the crawlspace)   09 cards.mjs's texts card (yellow)
// Stills (synthetic adults generated for our ads, no real person; copies in photos/):
//   ladder-co18-S09.jpg      15-ad-pipeline/projects/co-18/kit/07-keyframes/S09-keyframe.png (Ray on a ladder at dawn reading his phone)
//   crawlspace-coPS-S05.jpg  15-ad-pipeline/projects/co-ps/kit/07-keyframes/S05-keyframe.png (Ray in a crawlspace, phone in the dirt)
//   caller-coPS-S04.jpg      15-ad-pipeline/projects/co-ps/kit/07-keyframes/S04-keyframe.png (a homeowner on the phone at night)
// Run through build.sh (it renders gen.mjs and cards.mjs into scenes-1203/src first; this reorders them).
import fs from "node:fs";
const HERE = new URL(".", import.meta.url).pathname;
const STORE = HERE + "../";
const SRC = process.env.CARDS_SRC || STORE + "src/";
const FONT = STORE + "../../ai-front-office/web/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2";
const ICON = STORE + "../assets/icon-1024.png";
const OTTO = STORE + "src/otto-mascot.png";
const PHOTOS = HERE + "photos/";
const RAW = STORE + "raw/";
const W = 1320, H = 2868;
const CARD_RADIUS = 36; // the app card corner, as gen.mjs's callouts
// Pills, chips and bubbles hug their text (Brock 12-03: no empty run to the right of the last word). CSS can't shrink
// a wrapped box to its widest line, so this measures the lines once the font is in and sets the width to the widest
// one plus the padding. Works inside a scaled phone too (sizes are read back at the element's own scale).
const HUG = `<script>
document.fonts.ready.then(() => requestAnimationFrame(() => {
  // Innermost first, so a card that hugs sees its chips already hugged.
  for (const el of [...document.querySelectorAll(".hug")].reverse()) {
    for (let pass = 0; pass < 2; pass++) {
      const box = el.getBoundingClientRect(), scale = box.width / el.offsetWidth, style = getComputedStyle(el);
      // Text nodes only: a child element's own box (a grid row, a block) spans the full width.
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

// photo: [file, width, height]. The still fills the width and sits on the bottom edge; the band above it is the
// still's top EXT rows stretched up and blurred, so the header reads as the same place. `frame` can draw it wider
// (width), shifted left (left, negative) and with its bottom rows below the canvas (drop), to place the person.
const scene = ({ photo: [file, pw, ph], frame: { width = W, left = 0, drop = 0 } = {}, h, sub, css, body, scrim = 1080 }) => {
  const height = Math.round(width * ph / pw), top = H - height + drop, EXT = 150;
  const band = top + 160;
  return `<!doctype html><meta charset=utf-8><style>
@font-face{font-family:Geist;src:url("file://${FONT}") format("woff2");font-weight:100 900}
*{margin:0;box-sizing:border-box}html,body{width:${W}px;height:${H}px;overflow:hidden;background:#0B1424}
.b{position:relative;width:${W}px;height:${H}px;overflow:hidden;font-family:Geist,-apple-system,sans-serif;color:#0B2545;background:#0B1424}
.ext{position:absolute;left:-60px;top:-60px;width:${W + 120}px;height:${band + 60}px;overflow:hidden;filter:blur(26px) saturate(1.05)}
.ext img{position:absolute;left:${left + 60}px;top:0;width:${width}px;height:${Math.round(height * (band + 60) / EXT)}px}
.photo{position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px;-webkit-mask-image:linear-gradient(180deg,transparent 0,#000 170px)}
.scrim{position:absolute;left:0;top:0;width:${W}px;height:${scrim}px;background:linear-gradient(180deg,rgba(8,14,26,.86) 0%,rgba(8,14,26,.72) 45%,rgba(8,14,26,.30) 80%,rgba(8,14,26,0) 100%)}
.logo{position:absolute;left:606px;top:144px;width:108px;height:108px;border-radius:28px;border:5px solid #0B2545;box-shadow:0 8px 24px rgba(0,0,0,.35)}
h1{position:absolute;left:40px;top:282px;width:1240px;text-align:center;font-weight:800;font-size:80px;line-height:90px;letter-spacing:-2.4px;color:#fff;text-wrap:balance;text-shadow:0 2px 22px rgba(4,8,16,.5)}
h1 em{font-family:Georgia,serif;font-style:italic;font-weight:600;letter-spacing:-1.5px;color:#E9F447}
.lede{position:absolute;left:90px;top:490px;width:1140px;text-align:center;font-size:57px;line-height:70px;font-weight:500;color:rgba(255,255,255,.94);text-wrap:balance;text-shadow:0 2px 18px rgba(4,8,16,.55)}
.card{position:absolute;background:#fff;border-radius:${CARD_RADIUS}px;box-shadow:0 34px 90px rgba(4,8,16,.50),0 6px 18px rgba(4,8,16,.22)}
${css}
</style><div class=b>
<div class=ext><img src="file://${PHOTOS}${file}"></div><img class=photo src="file://${PHOTOS}${file}"><div class=scrim></div>
<img class=logo src="file://${ICON}"><h1>${h}</h1><p class=lede>${sub}</p>
${body}</div>${HUG}`;
};

// 01: every call answered. Ray on the ladder, drawn larger and shifted left so all of him and the ladder show
// (Brock 12-03); the Calls screen in the same iPhone frame the other cards use (bezel, display corners, island,
// status bar), standing to his right; and the emergency call lifted off it at full size with room around it, as on
// gen.mjs's card 01, so it reads at thumbnail size.
const SW = 852, SH = 1879, BEZEL = 14, PW = SW + 2 * BEZEL, PH = SH + 2 * BEZEL;
const SCREEN_RADIUS = Math.round(SW * 55 / 393), FRAME_RADIUS = SCREEN_RADIUS + BEZEL;
const POP_PAD = 34; // as gen.mjs
const pop = ([img, cx, cy, cw, ch, x, y, rot, fill, inner = 0]) => {
  const P = POP_PAD, w = cw + 2 * P, h = ch + 2 * P, r = Math.round(Math.min(CARD_RADIUS, Math.min(w, h) * 0.1));
  return `<div class=pop style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;border-radius:${r}px;background:${fill};transform:rotate(${rot}deg)"><div class=popin style="left:${P}px;top:${P}px;width:${cw}px;height:${ch}px;border-radius:${inner}px"><img src="file://${RAW}${img}" style="left:${-cx}px;top:${-cy}px"></div></div>`;
};
const env = (name, fallback) => Number(process.env[name] || fallback);
const answered = scene({
  photo: ["ladder-co18-S09.jpg", 1536, 2720],
  frame: { width: env("PHOTO_W", 1580), left: env("PHOTO_L", -250), drop: env("PHOTO_DROP", 125) },
  h: "Every call answered,<br>even when you <em>can’t</em>",
  sub: "Otto picks up, takes the job details and tells you who needs you.",
  css: `.ph{position:absolute;width:${PW}px;height:${PH}px;border-radius:${FRAME_RADIUS}px;background:#0B1424;padding:${BEZEL}px;transform-origin:0 0;box-shadow:0 34px 90px rgba(4,8,16,.55),0 0 0 3px rgba(255,255,255,.10)}
.scr{width:${SW}px;height:${SH}px;border-radius:${SCREEN_RADIUS}px;overflow:hidden;background:#FAF8F1;position:relative}
.scr img{position:absolute;left:0;top:0;width:${SW}px;height:${SH}px;object-fit:cover;object-position:50% 0}
.isl{position:absolute;left:286px;top:22px;width:280px;height:82px;border-radius:41px;background:#05080F}
.pop{position:absolute;overflow:hidden;box-shadow:0 34px 90px rgba(4,8,16,.50),0 6px 18px rgba(4,8,16,.22);outline:3px solid rgba(11,37,69,.08)}
.popin{position:absolute;overflow:hidden}
.popin img{position:absolute;width:1206px;height:2622px;max-width:none}`,
  body: `<div class=ph style="left:${env("PH_X", 742)}px;top:${env("PH_Y", 690)}px;transform:scale(${env("PH_SCALE", 0.6)})"><div class=scr><img src="file://${RAW}calls.png"><div class=isl></div></div></div>
${pop(["calls.png", 54, 804, 1098, 509, env("POP_X", 74), env("POP_Y", 2228), -2, "#fff", 44])}`,
});

// 08 (was 08): the two CallRail numbers as cards, the promise, the set's one big mascot and the source line.
const stat = (x, y, w, number, line) => `<div class="card stat" style="left:${x}px;top:${y}px;width:${w}px"><div class=num>${number}</div><div class=line>${line}</div></div>`;
const missed = scene({
  photo: ["crawlspace-coPS-S05.jpg", 1536, 2752],
  h: "Every missed call<br>is a missed <em>job</em>",
  sub: "Callers don’t wait for a call back.",
  scrim: 980,
  css: `.stat{padding:40px 44px 44px}
.num{font-size:150px;line-height:1;font-weight:850;letter-spacing:-6px;display:inline-block;background:linear-gradient(transparent 62%,#E9F447 62%,#E9F447 92%,transparent 92%)}
.line{margin-top:14px;font-size:42px;line-height:53px;font-weight:650;letter-spacing:-.8px;text-wrap:balance}
.promise{position:absolute;left:40px;top:2090px;width:760px;background:#0B2545;color:#fff;border-radius:${CARD_RADIUS}px;padding:44px 52px;font-size:48px;line-height:62px;font-weight:700;letter-spacing:-.6px;text-wrap:balance;box-shadow:0 34px 90px rgba(4,8,16,.5)}
.promise em{font-family:Georgia,serif;font-style:italic;font-weight:600;color:#E9F447}
.otto{position:absolute;left:830px;top:2200px;height:520px;transform:rotate(4deg);filter:drop-shadow(0 26px 40px rgba(0,0,0,.45))}
.srcbar{position:absolute;left:0;top:2740px;width:${W}px;height:128px;background:linear-gradient(180deg,rgba(8,14,26,0),rgba(8,14,26,.75))}
.src{position:absolute;left:96px;top:2790px;width:1128px;text-align:center;font-size:26px;line-height:34px;font-weight:500;color:rgba(255,255,255,.85)}`,
  body: `${stat(40, 700, 640, "82%", "say they’ll call a competitor if you don’t answer.")}
${stat(640, 1160, 640, "78%", "have abandoned a business after an unanswered call.")}
<div class="promise hug">Otto answers every call you can’t, <em>day and night</em>.</div>
<img class=otto src="file://${OTTO}"><div class=srcbar></div>
<div class=src>Source: CallRail survey of 1,000 U.S. consumers, 2025.</div>`,
});

// 05 (was 09): Chase. The three moments of the timeline as cards around the caller, then what the owner controls.
// x is the left edge, or {right} to keep the card against the right edge when it hugs its text.
const step = (x, y, w, time, what, chip) => `<div class="card step hug" style="${typeof x === "number" ? `left:${x}px` : `right:${x.right}px`};top:${y}px;width:${w}px"><div class=time><i></i>${time}</div><div class=what>${what}</div>${chip}</div>`;
const chase = scene({
  photo: ["caller-coPS-S04.jpg", 1536, 2720],
  h: "They hung up early?<br>Otto calls them <em>back</em>",
  sub: "Chase turns a call that dropped into a job.",
  scrim: 1000,
  css: `.step{padding:34px 38px 38px}
.time{display:flex;align-items:center;gap:14px;font-size:32px;line-height:40px;font-weight:700;color:#5A6B80}
.time i{width:26px;height:26px;border-radius:50%;background:#E9F447;border:6px solid #0B2545;flex:none}
.what{margin-top:10px;font-size:46px;line-height:56px;font-weight:750;letter-spacing:-.9px;text-wrap:balance}
.chip{margin-top:18px;border-radius:24px;padding:20px 26px;font-size:34px;line-height:45px;font-weight:550}
.chip.gray{background:#F1F2F4;color:#5A6B80}
.chip.say{background:#F4F8B5;color:#0B2545;font-style:italic}
.chip.text{background:#E9E9EB;color:#0B2545}
.chip.text b{font-weight:800}
.you{position:absolute;left:40px;top:2594px;width:max-content;max-width:1240px;background:#0B2545;color:#fff;border-radius:${CARD_RADIUS}px;padding:40px 52px;font-size:48px;line-height:62px;font-weight:650;letter-spacing:-.5px;box-shadow:0 34px 90px rgba(4,8,16,.5)}
.you b{color:#E9F447;font-weight:800}`,
  body: `${step(40, 700, 640, "2:14 PM", "Caller hangs up before leaving details", `<div class="chip gray hug">Call ended, no details left</div>`)}
${step(40, 1240, 560, "2:16 PM", "Otto calls them back", `<div class="chip say hug">“Hi, this is Otto from Gulf Coast Air, returning your call from a few minutes ago, what can we help with?”</div>`)}
${step({ right: 40 }, 2030, 720, "2:19 PM", "It lands on your Jobs board", `<div class="chip text hug"><b>Maria · Needs reply</b><br>Kitchen sink is backing up. Wants someone tomorrow morning.</div>`)}
<div class=you>Every call becomes a job you can track.<br>Chase tries <b>1 to 3</b> times, in your business hours.</div>`,
});

// Reorder what gen.mjs and cards.mjs wrote (see the order at the top), then write the scenes.
const move = (from, to) => fs.renameSync(SRC + from + ".html", SRC + to + ".html");
for (const n of ["08", "09"]) fs.rmSync(SRC + n + ".html", { force: true }); // cards.mjs's stats and Chase: scenes now
move("07", "09"); // the texts card, yellow
move("06", "07");
move("05", "06");
fs.writeFileSync(SRC + "01.html", answered);
fs.writeFileSync(SRC + "05.html", chase);
fs.writeFileSync(SRC + "08.html", missed);
console.log(`review set 01-09 in ${SRC}`);
