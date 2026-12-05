// The owner's texts and lock-screen alerts on the store cards, written by the product's own formatters
// (ai-front-office src/domain/owner-sms.ts ownerCallSms, src/application/owner-alerts.ts ownerCallPushMessage) from
// made-up calls. Writes app-shots/texts.json. Run from products/ai-front-office:
// node --import tsx ../owner-mobile/store/app-shots/texts.ts
import fs from "node:fs";
import { brandOwnerSms, ownerCallSms } from "../../../ai-front-office/src/domain/owner-sms.js";
import { ownerCallPushMessage } from "../../../ai-front-office/src/application/owner-alerts.js";
import { ownerTextDraft } from "../../../ai-front-office/src/domain/owner-text-draft.js";
const link = "https://callotto.co/c/k7Qm2xT9aB"; // a made-up call link
const call = (name: string, address: string, summary: string) => ({ fields: { callerName: name, problemDescription: summary, address, summary } as never, emergency: null });
const calls = [
  { key: "maria", when: "now", sms: ownerCallSms({ call: call("Maria Gonzalez", "41 Palm Ave, Sarasota, FL 34236", "AC is running but blowing warm air. House is at 85."), link, booked: "Mon 1pm" }) },
  { key: "dan", when: "18m ago", sms: ownerCallSms({ call: call("Dan Whitaker", "1208 Bay Rd, Venice, FL 34285", "Wants a furnace tune-up before the cold snap."), link, booked: "Mon 3:30pm" }) },
  { key: "priya", when: "1h ago", sms: ownerCallSms({ call: call("Priya Shah", "77 Gulf Stream Ave, Sarasota, FL 34236", "Wants her yearly AC tune-up."), link, booked: "Tue 9am" }) },
  { key: "james", when: "2h ago", sms: ownerCallSms({ call: call("James Carter", "310 Siesta Dr, Sarasota, FL 34242", "Wants a quote for a new heat pump."), link, booked: "Tue 2pm" }) },
  { key: "kevin", when: "3h ago", sms: ownerCallSms({ call: call("Kevin Brooks", "640 Hudson Ave, Sarasota, FL 34236", "Asked if you offer financing on a new AC. Wants a call back."), link }) },
];
const out = calls.map(({ key, when, sms }) => ({ key, when, sms: brandOwnerSms(sms), push: ownerCallPushMessage(brandOwnerSms(sms), key, false) }));
// Kevin's Text button: the draft the owner sends from their own phone (src/domain/owner-text-draft.ts), as Calls has it.
const kevin = { outcome: "handoff_queued", durationSeconds: 97, emergency: null, fields: { callerName: "Kevin Brooks", problemDescription: "Upstairs AC blowing warm air", address: "640 Hudson Ave, Sarasota, FL 34236", requestedStart: null } } as never;
const draft = ownerTextDraft({ shop: "Gulf Coast Air", timeZone: "America/New_York", now: new Date("2026-12-07T14:41:00Z"), phone: "+19415550186", call: kevin, task: { status: "open" } });
// Brock 12-05 round 2: on the card, the question reads "a good time to come out and fix it" (card only; the product's
// draft is unchanged).
const kevinDraft = (draft?.body ?? "").replace("a good time to call you back?", "a good time to come out and fix it?");
if (!kevinDraft.endsWith("come out and fix it?")) throw new Error(`unexpected draft: ${draft?.body}`);
fs.writeFileSync(new URL("texts.json", import.meta.url), JSON.stringify({ alerts: out, kevinDraft }, null, 2) + "\n");
console.log(draft?.body);
console.log(JSON.stringify(out.map((t) => [t.sms, t.push.title, t.push.body]), null, 1));
