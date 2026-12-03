// Scene versions of App Store cards 07, 08 and 09 (6.9-inch, 1320x2868), for Brock's review (12-03). Same words,
// numbers and source line as cards.mjs; the plain yellow background becomes a real scene from our own ad stills,
// the way the approved Nitelite and Lovebug tests do it: the still scaled to the card width and pinned to the bottom,
// its top rows carried upward (stretched and blurred, never mirrored) behind the headline, a dark scrim, white type,
// and the card's own pieces floated over the photo as white cards with the app's card corner.
// Stills (synthetic adults generated for our ads, no real person; copies in photos/):
//   07 ladder-co18-S09.jpg      15-ad-pipeline/projects/co-18/kit/07-keyframes/S09-keyframe.png (Ray on a ladder at dawn reading his phone)
//   08 crawlspace-coPS-S05.jpg  15-ad-pipeline/projects/co-ps/kit/07-keyframes/S05-keyframe.png (Ray in a crawlspace, phone in the dirt)
//   09 caller-coPS-S04.jpg      15-ad-pipeline/projects/co-ps/kit/07-keyframes/S04-keyframe.png (a homeowner on the phone at night)
// Run through build.sh (writes into scenes-1203/src after gen.mjs and cards.mjs).
import fs from "node:fs";
const HERE = new URL(".", import.meta.url).pathname;
const STORE = HERE + "../";
const SRC = process.env.CARDS_SRC || HERE + "src/";
const FONT = STORE + "../../ai-front-office/web/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2";
const ICON = STORE + "../assets/icon-1024.png";
const OTTO = STORE + "src/otto-mascot.png";
const PHOTOS = HERE + "photos/";
const W = 1320, H = 2868;
const CARD_RADIUS = 36; // the app card corner, as gen.mjs's callouts

// photo: [file, width, height]. The still fills the width and sits on the bottom edge; the band above it is the
// still's top EXT rows stretched up and blurred, so the header reads as the same place.
const scene = ({ photo: [file, pw, ph], h, sub, css, body, scrim = 1080 }) => {
  const height = Math.round(W * ph / pw), top = H - height, EXT = 150;
  const band = top + 160;
  return `<!doctype html><meta charset=utf-8><style>
@font-face{font-family:Geist;src:url("file://${FONT}") format("woff2");font-weight:100 900}
*{margin:0;box-sizing:border-box}html,body{width:${W}px;height:${H}px;overflow:hidden;background:#0B1424}
.b{position:relative;width:${W}px;height:${H}px;overflow:hidden;font-family:Geist,-apple-system,sans-serif;color:#0B2545;background:#0B1424}
.ext{position:absolute;left:-60px;top:-60px;width:${W + 120}px;height:${band + 60}px;overflow:hidden;filter:blur(26px) saturate(1.05)}
.ext img{position:absolute;left:0;top:0;width:${W + 120}px;height:${Math.round(height * (band + 60) / EXT)}px}
.photo{position:absolute;left:0;top:${top}px;width:${W}px;height:${height}px;-webkit-mask-image:linear-gradient(180deg,transparent 0,#000 170px)}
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
${body}</div>`;
};

// 07: the three texts from cards.mjs, each as its own Messages card (Otto's avatar and name, the time, the bubble).
const text = (x, y, w, time, head, lines) => `<div class="card msg" style="left:${x}px;top:${y}px;width:${w}px">
<div class=who><img src="file://${OTTO}"><b>Otto</b><span>${time}</span></div>
<div class=bub><b>${head}</b>${lines.map((line) => `<span>${line}</span>`).join("")}</div></div>`;
const texts = scene({
  photo: ["ladder-co18-S09.jpg", 1536, 2720],
  h: "Texts that tell you<br>the <em>whole job</em>",
  sub: "Who called, what they need and where. Right in the text.",
  css: `.msg{padding:30px 30px 32px}
.who{display:flex;align-items:center;gap:18px;margin:0 6px 22px}
.who img{width:68px;height:68px;border-radius:50%;background:#E9F447;object-fit:contain;padding:5px}
.who b{font-size:38px;font-weight:700}
.who span{margin-left:auto;font-size:30px;font-weight:600;color:#8A94A3}
.bub{background:#E9E9EB;border-radius:34px;padding:26px 32px;font-size:40px;line-height:53px;font-weight:500;display:grid}
.bub b{font-weight:800}`,
  body: [
    text(700, 1020, 580, "Today 9:12 AM", "Otto: New call - Maria", ["Kitchen sink is backing up. Wants someone tomorrow morning.", "41 Palm Ave, Sarasota"]),
    text(40, 1800, 760, "Today 11:48 AM", "Otto: EMERGENCY - gas leak at Dana’s", ["Smells gas at home and wants help fast.", "8 Bay St, Venice"]),
    text(480, 2300, 800, "Today 2:05 PM", "Otto: Booked - Maria, Tue 10am", ["Water heater leaking in the garage.", "41 Palm Ave, Sarasota"]),
  ].join("\n"),
});

// 08: the two CallRail numbers as cards, the promise, the set's one big mascot and the source line.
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
<div class=promise>Otto answers every call you can’t, <em>day and night</em>.</div>
<img class=otto src="file://${OTTO}"><div class=srcbar></div>
<div class=src>Source: CallRail survey of 1,000 U.S. consumers, 2025.</div>`,
});

// 09: Chase. The three moments of the timeline as cards around the caller, then what the owner controls.
const step = (x, y, w, time, what, chip) => `<div class="card step" style="left:${x}px;top:${y}px;width:${w}px"><div class=time><i></i>${time}</div><div class=what>${what}</div>${chip}</div>`;
const chase = scene({
  photo: ["caller-coPS-S04.jpg", 1536, 2720],
  h: "Hung up early?<br>Otto calls them <em>back</em>",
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
.you{position:absolute;left:40px;top:2600px;width:1240px;background:#0B2545;color:#fff;border-radius:${CARD_RADIUS}px;padding:40px 52px;font-size:44px;line-height:58px;font-weight:650;letter-spacing:-.5px;text-wrap:balance;box-shadow:0 34px 90px rgba(4,8,16,.5)}
.you b{color:#E9F447;font-weight:800}`,
  body: `${step(40, 700, 640, "2:14 PM", "Caller hangs up before leaving details", `<div class="chip gray">Call ended, no details left</div>`)}
${step(40, 1240, 560, "2:16 PM", "Otto calls them back", `<div class="chip say">“Hi, this is Otto from Gulf Coast Air, returning your call from a few minutes ago, what can we help with?”</div>`)}
${step(560, 2030, 720, "2:19 PM", "Job details land in your texts", `<div class="chip text"><b>Otto: New call - Maria</b><br>Kitchen sink is backing up. Wants someone tomorrow morning.</div>`)}
<div class=you>You pick how many tries, <b>1 to 3</b>. Otto only calls within your business hours.</div>`,
});

fs.mkdirSync(SRC, { recursive: true });
fs.writeFileSync(SRC + "07.html", texts);
fs.writeFileSync(SRC + "08.html", missed);
fs.writeFileSync(SRC + "09.html", chase);
console.log(`scene 07, 08, 09 in ${SRC}`);
