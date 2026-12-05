// Card 09 of the store set (6.9-inch, 1320x2868), in the same visual system as gen.mjs but not an app screen: the
// texts Otto sends the owner, on the same iPhone at the same size and place. Each text is the product's own (written by
// ownerCallSms in ai-front-office src/domain/owner-sms.ts, from made-up calls: app-shots/texts.json), with its parts
// apart on blank lines as the owner gets them (Brock 12-05: never "--" dividers). The link is a made-up call link.
// Render: node gen.mjs && node cards.mjs && node scenes-1203/scenes.mjs && sh render.sh
import { HUG, ICON, K, OTTO, RAW, SW, TEXTS, TWO_LINES, baseCss, phone, writeCard } from "./common.mjs";

const esc = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
// One text as Messages shows it: the lines as sent, blank lines kept, the link blue and underlined.
const bubble = (sms) => `<div class="bub hug">${sms.split("\n").map((line) => {
  if (!line) return "<i></i>";
  const link = /^([^:]{1,20}: )(https?:\/\/\S+)$/.exec(line);
  return link ? `<span>${esc(link[1])}<u>${esc(link[2])}</u></span>` : `<span>${esc(line)}</span>`;
}).join("")}</div>`;
// Brock 12-05 round 2: the bubbles drop the "Otto: " the product puts in front (the thread is already Otto's). Card
// only; owner-sms.ts is unchanged.
const pick = (key) => TEXTS.alerts.find((text) => text.key === key).sms.replace(/^Otto: /, "");
const BAR = Math.round(160 * K);
const texts = `<!doctype html><meta charset=utf-8><style>${baseCss}
.bar{position:absolute;left:0;top:0;width:${SW}px;height:${BAR}px;overflow:hidden;background:#fff}
.bar img{position:absolute;left:0;top:0;width:${SW}px;height:${Math.round(2622 * K)}px;max-width:none;filter:brightness(1.06)}
.scr{background:#fff}
.thread{position:absolute;left:0;top:${BAR}px;width:${SW}px;padding:0 28px}
.who{display:flex;flex-direction:column;align-items:center;gap:8px;padding:10px 0 18px;border-bottom:2px solid #ECEEF1}
.who img{position:static;width:100px;height:100px;border-radius:50%;background:#E9F447;object-fit:contain;padding:8px}
.who div{font-size:30px;font-weight:600}
.when{text-align:center;color:#8A94A3;font-size:26px;font-weight:600;margin:26px 0 12px}
.bub{width:90%;background:#E9E9EB;border-radius:40px;padding:24px 32px;font-size:37px;line-height:48px;font-weight:450;display:grid;color:#0B0D12}
.bub span:first-child{font-weight:700}
.bub i{display:block;height:24px}
.bub u{color:#0A63D8;text-decoration-thickness:2px;word-break:break-all}
.compose{position:absolute;left:0;right:0;bottom:0;padding:18px 26px 70px;display:flex;align-items:center;gap:18px;background:#fff;border-top:2px solid #F1F1F3}
.plus{width:74px;height:74px;border-radius:50%;background:#EFEFF2;color:#7C7C82;font-size:56px;line-height:74px;text-align:center;font-weight:300;flex:none}
.field{flex:1;height:80px;border:2.5px solid #D9D9DE;border-radius:40px;padding:0 30px;display:flex;align-items:center;color:#A2A2A8;font-size:34px;font-weight:450}
</style><div class=b><img class=logo src="file://${ICON}"><h1>Texts that tell you<br>the <em>whole job</em></h1><p class=lede>Who called, what they need and where. Right in the text.</p>
${phone(`<div class=bar><img src="file://${RAW}calls.png"></div><div class=isl></div>
<div class=thread><div class=who><img src="file://${OTTO}"><div>Otto</div></div>
<div class=when>Today 9:12 AM</div>${bubble(pick("maria"))}
<div class=when>Today 10:05 AM</div>${bubble(pick("priya"))}
<div class=when>Today 11:48 AM</div>${bubble(pick("kevin"))}
</div><div class=compose><div class=plus>+</div><div class=field>Text Message · SMS</div></div>`)}</div>${HUG}${TWO_LINES}`;

writeCard(9, texts);
console.log("card 09");
