// Extra App Store cards (6.9-inch, 1320x2868) in the same visual system as gen.mjs, but not app screens:
//   07           the texts Otto sends the owner, on an iPhone (real layout from src/domain/owner-sms.ts, made-up names,
//                no numbers, prices or links); card 9 of the store set
//   08           missed calls are missed jobs: two sourced numbers (final: no Chase, which is built but off; Apple
//                wants screenshots to match what a reviewer sees)
//   09           Chase: a caller who hangs up gets a call back (a made-up timeline, no app screen, no big mascot)
// Every number is quoted as its source words it; the source is printed on the card. Render:
// node gen.mjs && node cards.mjs && node scenes-1203/scenes.mjs && sh render.sh (the store set, in its order: see scenes-1203/scenes.mjs)
import fs from "node:fs";
const HERE = new URL(".", import.meta.url).pathname;
const FONT = HERE + "../../ai-front-office/web/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2";
const ICON = HERE + "../assets/icon-1024.png";
const OTTO = HERE + "src/otto-mascot.png";
const SRC = process.env.CARDS_SRC || HERE + "src/";

const base = `@font-face{font-family:Geist;src:url("file://${FONT}") format("woff2");font-weight:100 900}
*{margin:0;box-sizing:border-box}html,body{width:1320px;height:2868px;overflow:hidden}
.b{position:relative;width:1320px;height:2868px;overflow:hidden;font-family:Geist,-apple-system,sans-serif;color:#0B2545;background:linear-gradient(180deg,#E9F447 0%,#F2F79A 30%,#FAF8F1 62%)}
.logo{position:absolute;left:606px;top:144px;width:108px;height:108px;border-radius:28px;border:5px solid #0B2545;box-shadow:0 6px 18px rgba(11,37,69,.18)}
h1{position:absolute;left:40px;top:282px;width:1240px;text-align:center;font-weight:800;font-size:80px;line-height:90px;letter-spacing:-2.4px;text-wrap:balance}
h1 em{font-family:Georgia,serif;font-style:italic;font-weight:600;letter-spacing:-1.5px}
.lede{position:absolute;left:90px;top:490px;width:1140px;text-align:center;font-size:57px;line-height:70px;font-weight:500;color:#26405F;text-wrap:balance}
.otto{position:absolute;filter:drop-shadow(0 26px 40px rgba(11,37,69,.22))}`;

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
const page = (css, body, script = "") => `<!doctype html><meta charset=utf-8><style>${base}\n${css}</style><div class=b><img class=logo src="file://${ICON}">${body}</div>${script}${HUG}`;

// Measured in the page once the font has loaded (Brock 12-03, same rule as the phone cards): the content starts
// 48 px under the subtitle's last line and ends at `bottom`; the scale --f (1 to `most`) grows until the content
// fills that space. `used` returns the content's height for a given --f.
const fit = (stage, bottom, used, most = 1.6) => `<script>
document.fonts.ready.then(() => {
  const root = document.documentElement, box = document.querySelector("${stage}");
  const top = Math.round(document.querySelector(".lede").getBoundingClientRect().bottom + 48);
  box.style.top = top + "px";
  box.style.height = (${bottom} - top) + "px";
  const used = ${used};
  let lo = 1, hi = ${most};
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    root.style.setProperty("--f", mid);
    if (used() <= box.clientHeight) lo = mid; else hi = mid;
  }
  root.style.setProperty("--f", lo);
});
</script>`;

// 07: the owner's texts. A Messages-style thread from "Otto", three texts, on an iPhone in the same frame, size and
// place as gen.mjs's phones (Brock 12-03: the bare thread needed the iPhone bevel): 48 px under the subtitle, display
// corners about 14% of the screen width, the island, and the 9:41 status bar taken from a real simulator screen.
const SW = 852, SH = 1879, BEZEL = 14, PW = SW + 2 * BEZEL, PH = SH + 2 * BEZEL;
const SCREEN_RADIUS = Math.round(SW * 55 / 393), FRAME_RADIUS = SCREEN_RADIUS + BEZEL;
const RAW = HERE + "raw/";
const PHONE_LAYOUT = `<script>
document.fonts.ready.then(() => {
  const GAP = 48, FOOT = 64, SIDE = 64;
  const top = Math.round(document.querySelector(".lede").getBoundingClientRect().bottom + GAP);
  const scale = Math.min((2868 - FOOT - top) / ${PH}, (1320 - 2 * SIDE) / ${PW});
  const phone = document.querySelector(".ph");
  phone.style.top = top + "px";
  phone.style.left = Math.round((1320 - ${PW} * scale) / 2) + "px";
  phone.style.transform = "scale(" + scale + ")";
});
</script>`;
const bubble = (head, lines) => `<div class="bub hug"><b>${head}</b>${lines.map((line) => `<span>${line}</span>`).join("")}</div>`;
const texts = page(`
.ph{position:absolute;left:220px;top:700px;width:${PW}px;height:${PH}px;border-radius:${FRAME_RADIUS}px;background:#0B1424;padding:${BEZEL}px;transform-origin:0 0;box-shadow:0 30px 70px rgba(11,37,69,.25)}
.scr{width:${SW}px;height:${SH}px;border-radius:${SCREEN_RADIUS}px;overflow:hidden;background:#fff;position:relative}
.bar{position:absolute;left:0;top:0;width:${SW}px;height:${Math.round(160 * SW / 1206)}px;overflow:hidden}
.bar img{position:absolute;left:0;top:0;width:${SW}px;height:${Math.round(2622 * SW / 1206)}px;max-width:none;filter:brightness(1.06)}
.isl{position:absolute;left:286px;top:22px;width:280px;height:82px;border-radius:41px;background:#05080F}
.thread{position:absolute;left:0;top:${Math.round(160 * SW / 1206)}px;width:${SW}px;padding:0 30px}
.who{display:flex;flex-direction:column;align-items:center;gap:10px;padding:18px 0 26px;border-bottom:2px solid #ECEEF1}
.who img{width:112px;height:112px;border-radius:50%;background:#E9F447;object-fit:contain;padding:8px}
.who div{font-size:32px;font-weight:600}
.when{text-align:center;color:#8A94A3;font-size:28px;font-weight:600;margin:40px 0 18px}
.bub{width:88%;background:#E9E9EB;border-radius:42px;padding:28px 36px;font-size:44px;line-height:58px;font-weight:500;display:grid}
.bub b{font-weight:800}
.compose{position:absolute;left:0;right:0;bottom:0;padding:20px 26px 78px;display:flex;align-items:center;gap:18px;background:#fff;border-top:2px solid #F1F1F3}
.plus{width:78px;height:78px;border-radius:50%;background:#EFEFF2;color:#7C7C82;font-size:58px;line-height:78px;text-align:center;font-weight:300;flex:none}
.field{flex:1;height:84px;border:2.5px solid #D9D9DE;border-radius:42px;padding:0 32px;display:flex;align-items:center;color:#A2A2A8;font-size:36px;font-weight:450}
`, `<h1>Texts that tell you<br>the <em>whole job</em></h1><p class=lede>Who called, what they need and where. Right in the text.</p>
<div class=ph><div class=scr><div class=bar><img src="file://${RAW}calls.png"></div><div class=isl></div>
<div class=thread><div class=who><img src="file://${OTTO}"><div>Otto</div></div>
<div class=when>Today 9:12 AM</div>
${bubble("Otto: New call - Maria", ["Kitchen sink is backing up. Wants someone tomorrow morning.", "41 Palm Ave, Sarasota"])}
<div class=when>Today 11:48 AM</div>
${bubble("Otto: EMERGENCY - gas leak at Dana’s", ["Smells gas at home and wants help fast.", "8 Bay St, Venice"])}
<div class=when>Today 2:05 PM</div>
${bubble("Otto: Booked - Maria, Tue 10am", ["Water heater leaking in the garage.", "41 Palm Ave, Sarasota"])}
</div><div class=compose><div class=plus>+</div><div class=field>Text Message · SMS</div></div></div></div>`, PHONE_LAYOUT);

// 08: missed calls are missed jobs. Two numbers from one survey, worded as the source words them.
const SOURCE = "Source: CallRail survey of 1,000 U.S. consumers, 2025.";
const stat = (number, line) => `<div class=stat><div class=num>${number}</div><div class=line>${line}</div></div>`;
const missed = (promise) => page(`
:root{--f:1}
.column{position:absolute;left:96px;top:700px;width:1128px;height:1950px;display:flex;flex-direction:column;justify-content:space-between}
.stats{display:grid;gap:calc(40px * var(--f))}
.stat{background:#fff;border-radius:64px;padding:calc(56px * var(--f)) 64px calc(60px * var(--f));box-shadow:0 24px 60px rgba(11,37,69,.14)}
.num{font-size:calc(230px * var(--f));line-height:1;font-weight:850;letter-spacing:-10px;display:inline-block;background:linear-gradient(transparent 62%,#E9F447 62%,#E9F447 92%,transparent 92%)}
.line{margin-top:calc(22px * var(--f));font-size:calc(52px * var(--f));line-height:calc(64px * var(--f));font-weight:650;letter-spacing:-1px;text-wrap:balance}
.foot{display:flex;align-items:center;justify-content:space-between;gap:24px}
.promise{width:620px;background:#0B2545;color:#fff;border-radius:56px;padding:48px 56px;font-size:48px;line-height:62px;font-weight:700;letter-spacing:-.6px;text-wrap:balance}
.promise em{font-family:Georgia,serif;font-style:italic;font-weight:600;color:#E9F447}
.otto{position:static;height:560px;transform:rotate(4deg)}
.src{position:absolute;left:96px;top:2690px;width:1128px;text-align:center;font-size:26px;line-height:34px;font-weight:500;color:#5A6B80}
`, `<h1>Every missed call<br>is a missed <em>job</em></h1><p class=lede>Callers don’t wait for a call back.</p>
<div class=column><div class=stats>${stat("82%", "say they’ll call a competitor if you don’t answer.")}${stat("78%", "have abandoned a business after an unanswered call.")}</div>
<div class=foot><div class=promise>${promise}</div><img class=otto src="file://${OTTO}"></div></div><div class=src>${SOURCE}</div>`,
  // The stats grow until stats + 80 px + the foot fill the column (which ends above the source line).
  fit(".column", 2650, '() => document.querySelector(".stats").getBoundingClientRect().height + 80 + document.querySelector(".foot").getBoundingClientRect().height'));

fs.mkdirSync(SRC, { recursive: true });
fs.writeFileSync(SRC + "07.html", texts);
// 09: Chase. Three made-up moments on a timeline, then what the owner controls. Wording follows the product
// (src/domain/chase.ts: the first try about 2 minutes after, 1 to 3 tries, always within business hours).
const step = (time, text, chip, last) => `<div class="step${last ? " last" : ""}"><div class=rail><span class=dot></span></div><div><div class=time>${time}</div><div class=what>${text}</div>${chip}</div></div>`;
const chase = page(`
:root{--f:1}
.column{position:absolute;left:96px;top:700px;width:1128px;height:1950px;display:flex;flex-direction:column;justify-content:space-between}
:root{--t:min(var(--f), 1.3)}
.timeline{background:#fff;border-radius:64px;box-shadow:0 24px 60px rgba(11,37,69,.14);padding:76px 64px 76px}
.step{display:grid;grid-template-columns:64px 1fr;gap:36px;padding-bottom:calc(44px * var(--f))}
.rail{position:relative;display:flex;justify-content:center}
.rail::after{content:"";position:absolute;top:64px;bottom:calc(-44px * var(--f) + 8px);width:6px;border-radius:3px;background:#E3E7EC}
.step.last{padding-bottom:0}
.step.last .rail::after{display:none}
.dot{width:48px;height:48px;margin-top:6px;border-radius:50%;background:#E9F447;border:8px solid #0B2545;flex:none}
.time{font-size:calc(40px * var(--t));line-height:calc(52px * var(--t));font-weight:700;color:#5A6B80;letter-spacing:-.4px}
.what{font-size:calc(60px * var(--t));line-height:calc(72px * var(--t));font-weight:750;letter-spacing:-1.2px;text-wrap:balance}
.chip{margin-top:calc(22px * var(--t));border-radius:36px;padding:calc(26px * var(--t)) calc(32px * var(--t));font-size:calc(38px * var(--t));line-height:calc(50px * var(--t));font-weight:550;color:#26405F}
.chip.gray{background:#F1F2F4;color:#5A6B80}
.chip.say{background:#F4F8B5;color:#0B2545;font-style:italic}
.chip.text{background:#E9E9EB;color:#0B2545;font-style:normal}
.chip.text b{font-weight:800}
.you{background:#0B2545;color:#fff;border-radius:56px;padding:52px 60px;font-size:48px;line-height:64px;font-weight:650;letter-spacing:-.6px;text-wrap:balance}
.you b{color:#E9F447;font-weight:800}
`, `<h1>They hung up early?<br>Otto calls them <em>back</em></h1><p class=lede>Chase turns a call that dropped into a job.</p>
<div class=column><div class=timeline>
${step("2:14 PM", "Caller hangs up before leaving details", `<div class="chip gray">Call ended, no details left</div>`)}${step("2:16 PM", "Otto calls them back", `<div class="chip say">“Hi, this is Otto from Gulf Coast Air, returning your call from a few minutes ago, what can we help with?”</div>`)}${step("2:19 PM", "Job details land in your texts", `<div class="chip text"><b>Otto: New call - Maria</b><br>Kitchen sink is backing up. Wants someone tomorrow morning.</div>`, true)}
</div><div class=you>You pick how many tries, <b>1 to 3</b>. Otto only calls within your business hours.</div></div>`,
  fit(".column", 2868 - 110, '() => document.querySelector(".timeline").getBoundingClientRect().height + 60 + document.querySelector(".you").getBoundingClientRect().height', 3));

// 08 has no Chase line (Chase has its own card, 09), so no two cards say the same thing.
fs.writeFileSync(SRC + "08.html", missed("Otto answers every call you can’t, <em>day and night</em>."));
fs.writeFileSync(SRC + "09.html", chase);
console.log(`07.html, 08.html, 09.html in ${SRC}`);
