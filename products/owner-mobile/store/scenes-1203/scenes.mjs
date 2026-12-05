// The three photo cards of the store set (6.9-inch, 1320x2868): 01, 05 and 08. A real scene from our own ad stills,
// the way the approved Nitelite and Lovebug tests do it: the still scaled to the card width and pinned to the bottom,
// its top rows carried upward (stretched and blurred, never mirrored) behind the headline, a dark scrim, white type,
// and the card's own pieces floated over the photo with the app's card corner. No phone on these three: the other six
// cards carry the iPhone, at one size and place (common.mjs).
// Brock 12-05: Otto books jobs and brings in money; no emergency anywhere.
// Stills (synthetic adults generated for our ads, no real person; copies in photos/):
//   ladder-co18-S09.jpg          15-ad-pipeline/projects/co-18/kit/07-keyframes/S09-keyframe.png (Ray on a ladder at dawn reading his phone)
//   crawlspace-coPS-S05.jpg      15-ad-pipeline/projects/co-ps/kit/07-keyframes/S05-keyframe.png (Ray in a crawlspace, phone in the dirt)
//   caller-smile-coPS-S04.jpg    15-ad-pipeline/projects/co-ps/kit/07-keyframes/S04-keyframe.png (a homeowner on the phone at night),
//                                edited to smile (Brock 12-05) by smile-edit.mjs with the paid Gemini key; the unedited
//                                still is caller-coPS-S04.jpg
// Render: node gen.mjs && node cards.mjs && node scenes-1203/scenes.mjs && sh render.sh
import { CARD_RADIUS, FONT, HUG, ICON, OTTO, SRC, TWO_LINES, W, H, WEB, pop, writeCard } from "../common.mjs";
const PHOTOS = new URL(".", import.meta.url).pathname + "photos/";
void SRC;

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
.pop{position:absolute;overflow:hidden;box-shadow:0 34px 90px rgba(4,8,16,.50),0 6px 18px rgba(4,8,16,.22);outline:3px solid rgba(11,37,69,.08)}
.pop img{position:absolute;max-width:none}
.popin{position:absolute;overflow:hidden}
${css}
</style><div class=b>
<div class=ext><img src="file://${PHOTOS}${file}"></div><img class=photo src="file://${PHOTOS}${file}"><div class=scrim></div>
<img class=logo src="file://${ICON}"><h1>${h}</h1><p class=lede>${sub}</p>
${body}</div>${HUG}${TWO_LINES}`;
};
const env = (name, fallback) => Number(process.env[name] || fallback);

// 01: more customers booked. Ray on the ladder, drawn larger and shifted left so all of him and the ladder show
// (Brock 12-03). Brock 12-05: not a screen that looks like work, a week full of confirmed visits: the owner app's own
// Calendar, week view (app-shots/web/week-tall.png), Monday to Thursday lifted off at a readable size, centred and level (Brock 12-05 round 2).
const booked = scene({
  photo: ["ladder-co18-S09.jpg", 1536, 2720],
  frame: { width: env("PHOTO_W", 1580), left: env("PHOTO_L", -250), drop: env("PHOTO_DROP", 125) },
  h: "Book more clients<br>with <em>Otto</em>",
  sub: "Otto answers the calls you miss and books the jobs on your calendar.",
  // Brock 12-05 round 2: the first card's title is set bigger than the rest; the subtitle moves down to match.
  css: `h1{font-size:108px;line-height:114px;letter-spacing:-3.4px;top:276px}.lede{top:536px}`,
  body: pop({ file: WEB + "week-tall.png", crop: [54, 868, 1098, 1010], x: Math.round((W - (1098 * 0.86 + 68)) / 2), y: env("CAL_Y", 1900), k: 0.86, rot: 0, fill: "#fff" }),
});

// 05: Chase. Brock 12-05: too busy to call back, Otto calls back for you. The call back as a flow, drawn the way the
// app draws its call steps (Settings, What Otto does on a call: a numbered rail, the last stop yellow): reached her,
// got the details, booked. Then what Otto said, and what the owner controls. Wording follows the product
// (src/domain/chase.ts: the first try about 2 minutes after, 1 to 3 tries, always within business hours). Rosa and her
// Wednesday visit are the same made-up caller as on the Calendar and Jobs cards.
const flowStep = (n, title, line, last) => `<li class="${last ? "last" : ""}"><span class=node>${last ? "✓" : n}</span><div><b>${title}</b>${line ? `<span>${line}</span>` : ""}</div></li>`;
const chase = scene({
  photo: ["caller-smile-coPS-S04.jpg", 1536, 2752],
  // Drawn lower, so the flow card sits above her face, never over it.
  frame: { drop: env("CHASE_DROP", 260) },
  h: "Too busy to call back?<br>Otto calls them <em>for you</em>",
  sub: "Otto calls back the callers you missed, gets the details and books the job.",
  scrim: 1000,
  css: `.flow{left:40px;top:${env("FLOW_Y", 700)}px;width:${env("FLOW_W", 690)}px;padding:40px 44px 44px}
.flow h2{font-size:34px;line-height:42px;font-weight:700;color:#5A6B80;margin-bottom:26px}
.flow ol{list-style:none;display:grid;padding:0}
.flow li{position:relative;display:grid;grid-template-columns:64px 1fr;gap:26px;padding-bottom:34px}
.flow li::after{content:"";position:absolute;left:30px;top:64px;bottom:0;width:5px;border-radius:3px;background:#C9D0D8}
.flow li.last{padding-bottom:0}.flow li.last::after{display:none}
.node{width:64px;height:64px;border-radius:50%;background:#0B2545;color:#fff;display:grid;place-items:center;font-size:32px;font-weight:800}
.flow li.last .node{background:#E9F447;color:#0B2545;font-size:36px}
.flow b{display:block;font-size:44px;line-height:54px;font-weight:750;letter-spacing:-.8px;padding-top:4px}
.flow li span:not(.node){display:block;font-size:34px;line-height:44px;color:#5A6B80;margin-top:4px}
.say{left:40px;top:${env("SAY_Y", 1940)}px;width:560px;padding:34px 38px 38px}
.say .time{display:flex;align-items:center;gap:14px;font-size:32px;line-height:40px;font-weight:700;color:#5A6B80}
.say .time i{width:26px;height:26px;border-radius:50%;background:#E9F447;border:6px solid #0B2545;flex:none}
.say .what{margin-top:10px;font-size:46px;line-height:56px;font-weight:750;letter-spacing:-.9px}
.say .chip{margin-top:18px;border-radius:24px;padding:20px 26px;font-size:34px;line-height:45px;font-weight:550;background:#F4F8B5;color:#0B2545;font-style:italic}
.you{position:absolute;left:40px;top:2594px;width:max-content;max-width:1240px;background:#0B2545;color:#fff;border-radius:${CARD_RADIUS}px;padding:40px 52px;font-size:48px;line-height:62px;font-weight:650;letter-spacing:-.5px;box-shadow:0 34px 90px rgba(4,8,16,.5)}
.you b{color:#E9F447;font-weight:800}`,
  body: `<div class="card flow"><h2>Otto’s call back · 2:16 PM</h2><ol>
${flowStep(1, "Reached Rosa", "She picked up.")}
${flowStep(2, "Got the job details", "Mini split clicking at night")}
${flowStep(3, "Booked Wed 11:30 AM", "", true)}</ol></div>
<div class="card say"><div class=time><i></i>2:16 PM</div><div class=what>Otto calls them back</div><div class="chip">“Hi, this is Otto from Gulf Coast Air, returning your call from a few minutes ago. What can we help with?”</div></div>
<div class=you>Otto calls back within minutes.<br>You pick <b>1 to 3</b> tries, in your business hours.</div>`,
});

// 08: missed calls are missed opportunities (Brock 12-05: not every missed call is a missed job). The positive number
// up top, the two CallRail numbers down by the promise and the mascot. Brock 12-05 round 2: the sources on the card are
// a superscript and the publication's name in very small type at the bottom.
// The top number: ServiceTitan, "Typical call-booking rate for ServiceTitan users? The number might shock you into
// action" (Pat McManamon, Oct 25 2022, https://www.servicetitan.com/blog/data-call-booking-rates), from data on 3,000+
// U.S. and Canadian trade businesses: for companies with 5 to 14 technicians, every 5% increase "equates to
// approximately $100,000 in additional revenue" and "can be achieved with less than one additional call booked per
// weekday". Quoted as modestly as the source says it; no Call Otto price anywhere on the card.
// The CallRail numbers: CallRail survey of 1,000 U.S. consumers, 2025 (82% call a competitor when a business doesn't
// answer; 78% have abandoned a business after an unanswered call).
const missed = scene({
  photo: ["crawlspace-coPS-S05.jpg", 1536, 2752],
  h: "Missed calls are<br>missed <em>opportunities</em>",
  sub: "Otto answers when you can’t, so more of those calls turn into booked jobs.",
  scrim: 980,
  css: `.big{left:40px;top:700px;width:1240px;padding:44px 56px 50px}
.big .num{font-size:190px;line-height:1;font-weight:850;letter-spacing:-8px;display:inline-block;background:linear-gradient(transparent 62%,#E9F447 62%,#E9F447 92%,transparent 92%)}
.big .num small{font-size:64px;letter-spacing:-1px;font-weight:700;margin-right:22px;vertical-align:.9em}
.big .num sup{font-size:56px;letter-spacing:0;vertical-align:2.1em;margin-left:6px;font-weight:700}
.big .line{margin-top:18px;font-size:50px;line-height:62px;font-weight:650;letter-spacing:-1px;text-wrap:balance}
.pair{left:40px;top:${env("PAIR_Y", 1880)}px;width:770px;padding:34px 44px 38px;display:grid;gap:26px}
.pair div{display:grid;grid-template-columns:auto 1fr;gap:26px;align-items:center}
.pair b{font-size:92px;line-height:1;font-weight:850;letter-spacing:-4px}
.pair b sup{font-size:30px;letter-spacing:0;vertical-align:1.6em;margin-left:4px}
.pair span{font-size:36px;line-height:46px;font-weight:650;letter-spacing:-.5px}
.promise{position:absolute;left:40px;top:${env("PROMISE_Y", 2330)}px;width:780px;background:#0B2545;color:#fff;border-radius:${CARD_RADIUS}px;padding:40px 52px;font-size:48px;line-height:62px;font-weight:700;letter-spacing:-.6px;text-wrap:balance;box-shadow:0 34px 90px rgba(4,8,16,.5)}
.promise em{font-family:Georgia,serif;font-style:italic;font-weight:600;color:#E9F447}
.otto{position:absolute;left:850px;top:2210px;height:500px;transform:rotate(4deg);filter:drop-shadow(0 26px 40px rgba(0,0,0,.45))}
.srcbar{position:absolute;left:0;top:2720px;width:${W}px;height:148px;background:linear-gradient(180deg,rgba(8,14,26,0),rgba(8,14,26,.8))}
.src{position:absolute;left:60px;top:2808px;width:1200px;text-align:center;font-size:20px;line-height:28px;font-weight:500;color:rgba(255,255,255,.8)}`,
  body: `<div class="card big"><div class=num><small>about</small>$100K<sup>1</sup></div><div class=line>more a year for a shop with 5 to 14 techs, from less than one more booked call each weekday.</div></div>
<div class="card pair"><div><b>82%<sup>2</sup></b><span>say they’ll call a competitor if you don’t answer.</span></div><div><b>78%<sup>2</sup></b><span>have abandoned a business after an unanswered call.</span></div></div>
<div class="promise hug">Otto answers every call you can’t, <em>day and night</em>.</div>
<img class=otto src="file://${OTTO}"><div class=srcbar></div>
<div class=src>¹ ServiceTitan&nbsp;&nbsp;² CallRail</div>`,
});

writeCard(1, booked);
writeCard(5, chase);
writeCard(8, missed);
console.log("cards 01, 05, 08");
