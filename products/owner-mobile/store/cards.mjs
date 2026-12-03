// Extra App Store cards (6.9-inch, 1320x2868) in the same visual system as gen.mjs, but not app screens:
//   07           the texts Otto sends the owner (real layout from src/domain/owner-sms.ts, made-up names, no numbers,
//                prices or links)
//   08           missed calls are missed jobs: two sourced numbers, plus Chase
//   08-nochase   the same without Chase (Chase is built but off; Apple wants screenshots to match what a reviewer sees)
// Every number is quoted as its source words it; the source is printed on the card. Render: node cards.mjs && sh render.sh
import fs from "node:fs";
const HERE = new URL(".", import.meta.url).pathname;
const FONT = HERE + "../../ai-front-office/web/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2";
const ICON = HERE + "../assets/icon-1024.png";
const OTTO = HERE + "src/otto-mascot.png";

const base = `@font-face{font-family:Geist;src:url("file://${FONT}") format("woff2");font-weight:100 900}
*{margin:0;box-sizing:border-box}html,body{width:1320px;height:2868px;overflow:hidden}
.b{position:relative;width:1320px;height:2868px;overflow:hidden;font-family:Geist,-apple-system,sans-serif;color:#0B2545;background:linear-gradient(180deg,#E9F447 0%,#F2F79A 30%,#FAF8F1 62%)}
.logo{position:absolute;left:606px;top:144px;width:108px;height:108px;border-radius:28px;border:5px solid #0B2545;box-shadow:0 6px 18px rgba(11,37,69,.18)}
h1{position:absolute;left:40px;top:282px;width:1240px;text-align:center;font-weight:800;font-size:80px;line-height:90px;letter-spacing:-2.4px;text-wrap:balance}
h1 em{font-family:Georgia,serif;font-style:italic;font-weight:600;letter-spacing:-1.5px}
.lede{position:absolute;left:110px;top:490px;width:1100px;text-align:center;font-size:36px;line-height:46px;font-weight:500;color:#26405F;text-wrap:balance}
.otto{position:absolute;filter:drop-shadow(0 26px 40px rgba(11,37,69,.22))}`;

const page = (css, body) => `<!doctype html><meta charset=utf-8><style>${base}\n${css}</style><div class=b><img class=logo src="file://${ICON}">${body}</div>`;

// 07: the owner's texts. A Messages-style thread from "Otto", the mascot holding the phone beside it.
const bubble = (head, lines) => `<div class=bub><b>${head}</b>${lines.map((line) => `<span>${line}</span>`).join("")}</div>`;
const texts = page(`
.thread{position:absolute;left:96px;top:690px;width:1128px;border-radius:72px;background:#fff;box-shadow:0 30px 70px rgba(11,37,69,.18);padding:56px 56px 40px}
.who{display:flex;flex-direction:column;align-items:center;gap:14px;padding-bottom:36px;border-bottom:2px solid #ECEEF1}
.who img{width:120px;height:120px;border-radius:60px;background:#E9F447;object-fit:contain;padding:8px}
.who div{font-size:36px;font-weight:700}
.when{text-align:center;color:#8A94A3;font-size:28px;font-weight:600;margin:40px 0 24px}
.bub{width:940px;background:#E9E9EB;border-radius:48px;padding:36px 44px;font-size:46px;line-height:60px;font-weight:500;margin-bottom:28px;display:grid}
.bub b{font-weight:800}
.otto{left:380px;top:1960px;height:740px;transform:rotate(-4deg)}
`, `<h1>Texts that tell you<br>the <em>whole job</em></h1><p class=lede>Who called, what they need and where. Right in the text.</p>
<div class=thread><div class=who><img src="file://${OTTO}"><div>Otto</div></div>
<div class=when>Today 9:12 AM</div>
${bubble("Otto: New call - Maria", ["Kitchen sink is backing up. Wants someone tomorrow morning.", "41 Palm Ave, Sarasota"])}
<div class=when>Today 11:48 AM</div>
${bubble("Otto: EMERGENCY - gas leak at Dana’s", ["Smells gas at home and wants help fast.", "8 Bay St, Venice"])}
</div><img class=otto src="file://${OTTO}">`);

// 08: missed calls are missed jobs. Two numbers from one survey, worded as the source words them.
const SOURCE = "Source: CallRail survey of 1,000 U.S. consumers, 2025.";
const stat = (number, line) => `<div class=stat><div class=num>${number}</div><div class=line>${line}</div></div>`;
const missed = (promise) => page(`
.stats{position:absolute;left:96px;top:700px;width:1128px;display:grid;gap:40px}
.stat{background:#fff;border-radius:64px;padding:56px 64px 60px;box-shadow:0 24px 60px rgba(11,37,69,.14)}
.num{font-size:230px;line-height:1;font-weight:850;letter-spacing:-10px;display:inline-block;background:linear-gradient(transparent 62%,#E9F447 62%,#E9F447 92%,transparent 92%)}
.line{margin-top:22px;font-size:52px;line-height:64px;font-weight:650;letter-spacing:-1px;text-wrap:balance}
.promise{position:absolute;left:96px;top:1930px;width:620px;background:#0B2545;color:#fff;border-radius:56px;padding:48px 56px;font-size:48px;line-height:62px;font-weight:700;letter-spacing:-.6px;text-wrap:balance}
.promise em{font-family:Georgia,serif;font-style:italic;font-weight:600;color:#E9F447}
.otto{left:735px;top:1860px;height:580px;transform:rotate(4deg)}
.src{position:absolute;left:96px;top:2690px;width:1128px;text-align:center;font-size:26px;line-height:34px;font-weight:500;color:#5A6B80}
`, `<h1>Every missed call<br>is a missed <em>job</em></h1><p class=lede>Callers don’t wait for a call back.</p>
<div class=stats>${stat("82%", "say they’ll call a competitor if you don’t answer.")}${stat("78%", "have abandoned a business after an unanswered call.")}</div>
<div class=promise>${promise}</div><img class=otto src="file://${OTTO}"><div class=src>${SOURCE}</div>`);

fs.mkdirSync(HERE + "src", { recursive: true });
fs.writeFileSync(HERE + "src/07.html", texts);
fs.writeFileSync(HERE + "src/08.html", missed("Otto answers when you can’t. Hung up early? <em>Chase</em> calls them back."));
fs.writeFileSync(HERE + "src/08-nochase.html", missed("Otto answers every call you can’t, <em>day and night</em>."));
console.log("src/07.html, src/08.html, src/08-nochase.html");
