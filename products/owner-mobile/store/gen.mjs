// App Store screenshots (6.9-inch, 1320x2868): caption on top, a real owner-app screen in the iPhone (one size, one
// place on every card: common.mjs), and one callout lifted off a real capture that adds what the screen doesn't show.
// Screens: app-shots/web/*.png, the owner app itself (ai-front-office/web) run against a made-up shop and made-up
// callers (app-shots/seed-server.ts, shoot-all.sh); the lock screen is raw/lock.png from the iPhone 17 Pro simulator.
// Brock 12-05: Otto books jobs and brings in money. No emergency tags, warning triangles or "Emergency" anywhere.
// This writes cards 02, 03, 04, 06 and 07; cards.mjs writes 09 and scenes-1203/scenes.mjs 01, 05 and 08.
// Render: node gen.mjs && node cards.mjs && node scenes-1203/scenes.mjs && sh render.sh
import { HUG, ICON, K, RAW, SH, SW, TEXTS, TWO_LINES, WEB, appScreen, baseCss, phone, pop, writeCard } from "./common.mjs";

const page = (h, s, body, { navy = false, css = "" } = {}) => `<!doctype html><meta charset=utf-8><style>${baseCss}\n${css}</style><div class="b${navy ? " navy" : ""}"><img class=logo src="file://${ICON}"><h1>${h}</h1><p class=lede>${s}</p>${body}</div>${HUG}${TWO_LINES}`;

// 02: the lock screen. Brock 12-05: the alerts sit at or above the middle of the card, five of them, four about jobs
// Otto booked and the last a caller to call back. Each is the push the product sends (app-shots/texts.json, written by
// ownerCallPushMessage), in iOS's lock-screen notification style, drawn in the screen's own pixels (1206x2622).
const esc = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const notification = ({ when, push }, top) => `<div class=note style="top:${top}px"><img src="file://${ICON}"><div><div class=nt><b>${esc(push.title)}</b><span>${when}</span></div><div class=nb>${esc(push.body)}</div></div></div>`;
// Brock 12-05 round 2: the alerts pop out of the phone, lying on top of it and wider than it. In card pixels, the
// first just under the lock-screen clock, the stack above the card's lower third.
const NOTE_TOP = 1232, NOTE_STEP = 252;
const lock = page("You’re always<br>in the <em>loop</em>", "Every job Otto books lands on your phone the moment it’s booked.",
  phone(`<div class=lock><img src="file://${RAW}lock.png" style="left:0;top:0;width:1206px"><div class=patch></div></div><div class=isl></div>`)
  + TEXTS.alerts.map((text, i) => notification(text, NOTE_TOP + i * NOTE_STEP)).join(""),
  { css: `/* Scaled to the screen's full height (the lock screen has no app background to fill a gap with), centred. */
.lock{position:absolute;left:${Math.round((SW - 1206 * SH / 2622) / 2)}px;top:0;width:1206px;height:2622px;transform:scale(${SH / 2622});transform-origin:0 0;overflow:hidden}
.lock img{position:absolute}
/* The simulator's own alert near the bottom is covered by wallpaper from just above it. */
.patch{position:absolute;left:0;top:1960px;width:1206px;height:300px;background:url("file://${RAW}lock.png") 0 -1690px/1206px auto;filter:blur(8px)}
.note{position:absolute;left:40px;width:1240px;height:232px;border-radius:56px;background:rgba(248,249,251,.97);box-shadow:0 18px 50px rgba(4,20,40,.28),0 2px 8px rgba(4,20,40,.12);display:flex;gap:30px;align-items:center;padding:0 44px 0 36px}
.note img{width:108px;height:108px;border-radius:25px;flex:none}
.note>div{flex:1;min-width:0}
.nt{display:flex;justify-content:space-between;align-items:baseline;gap:20px;font-size:44px;line-height:54px;color:#0B0D12}
.nt b{font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.nt span{flex:none;font-size:36px;color:rgba(20,24,32,.55)}
.nb{font-size:40px;line-height:51px;color:#1B1F27;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}` });

// 03: the call screen of a booked job (the Booked badge, the details table with Outcome Booked and Booked for), and the
// call's own transcript lifted off it, hanging off the phone's right side (Brock 12-05 round 2), Otto offering the\n// time and Maria booking it.
const details = page("Every detail captured<br>for <em>you</em>", "Who called, what they need, where, and when Otto booked them.",
  phone(appScreen("call.png")) + pop({ file: WEB + "transcript.png", crop: [48, 2484, 1110, 912], x: 626, y: 2190, k: 0.55, rot: 1.5 }));

// 04: Calls, the home screen: the one caller to call back, with Call and Text right on the card. The callout is what
// Text opens: Messages with the reply already written (the product's own draft, src/domain/owner-text-draft.ts, from
// app-shots/texts.json), sent from the owner's own phone. Navy, so it never reads as card 03 again.
const draft = `<div class=sheet><div class=grab></div><div class=sh><span>Cancel</span><b>New Message</b><span></span></div>
<div class=to><span>To:</span><b>Kevin Brooks</b></div><div class=gap></div>
<div class=cmp><div class=fld>${esc(TEXTS.kevinDraft)}</div><div class=send>↑</div></div></div>`;
const reply = page("Call or text back<br>in one <em>tap</em>", "Your dialer and your messages, with the whole job right there.",
  phone(appScreen("calls.png")) + draft,
  { navy: true, css: `html,body{background:#1D5390}
.sheet{position:absolute;left:90px;top:2150px;width:1140px;background:#F7F7F9;border-radius:40px;box-shadow:0 30px 80px rgba(0,0,0,.45);transform:rotate(1.5deg);padding:18px 0 40px;color:#0B0D12}
.grab{width:90px;height:10px;border-radius:5px;background:#C9C9CF;margin:0 auto 18px}
.sh{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;padding:0 40px 24px;font-size:40px}
.sh span{color:#0A63D8}.sh b{font-weight:650}
.to{display:flex;gap:18px;padding:24px 40px;border-top:2px solid #E3E3E8;border-bottom:2px solid #E3E3E8;font-size:40px;background:#fff}
.to span{color:#8A8A90}.to b{font-weight:500;color:#0A63D8}
.gap{height:40px}
.cmp{display:flex;align-items:flex-end;gap:16px;margin:0 32px;border:2.5px solid #D4D4DA;border-radius:44px;padding:22px 20px 20px 32px;background:#fff}
.fld{flex:1;font-size:40px;line-height:52px}
.send{flex:none;width:68px;height:68px;border-radius:50%;background:#0A84FF;color:#fff;font-size:44px;font-weight:800;display:grid;place-items:center}` });

// 06: Jobs on its Booked tab (Needs reply 1, Waiting 1, Booked 7, Done 3; all seven listed, each with its Booked pill), and
// Maria's job lifted off over the top of the phone, so all seven booked jobs stay in view: what she needs, where, and
// the visit Otto booked.
const jobs = page("Track every job.<br>See where it <em>stands</em>", "Needs reply, waiting, booked, done. Every job Otto books lands here.",
  phone(appScreen("jobs.png")) + pop({ file: WEB + "maria-card.png", crop: [40, 220, 1126, 820], x: 604, y: 664, k: 0.56, rot: 2 }));

// 07: How calls are answered: the steps Otto follows on every call, each one the owner's to switch. The callout is the
// first step of that list (above the screen): the greeting, in the shop's own words.
const rules = page("Your business,<br>your <em>rules</em>", "Pick what Otto asks, offers and answers on every call.",
  phone(appScreen("flow.png")) + pop({ file: WEB + "flow-tall.png", crop: [40, 2254, 1126, 290], x: 120, y: 2470, k: 0.9, rot: -1.5 }));

writeCard(2, lock);
writeCard(3, details);
writeCard(4, reply);
writeCard(6, jobs);
writeCard(7, rules);
console.log("cards 02, 03, 04, 06, 07");
