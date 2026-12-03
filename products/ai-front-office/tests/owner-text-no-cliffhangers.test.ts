import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { InMemoryStore } from "../src/adapters/in-memory.js";
import { ownerCallLink } from "../src/application/call-links.js";
import { ownerCallEmail } from "../src/application/owner-alerts.js";
import { SMS_CONSENT_VERSION } from "../src/admin/footer.js";
import type { CollectedCallFields, EmergencyDecision } from "../src/domain/models.js";
import {
  callerFirstName, fitSentences, OWNER_SMS_OPT_IN_CONFIRMATION, OWNER_SMS_STOP_LINE, ownerCallSms, ownerCallUpdateSms, snoozeReminderSms, streetAndCity, voicemailSms,
  withoutPhoneNumbers, withOwnerSmsCompliance,
} from "../src/domain/owner-sms.js";

/**
 * Brock, Dec 2 (ad review of the owner texts): "no cliffhangers". No text Otto writes ends a line with "..." or "…": a
 * long line is cut at a clause or a word and ends with a full stop. Synthetic data only.
 */
const fields: CollectedCallFields = {
  callerName: "Maria Gonzalez", companyName: null, callbackNumber: "+19295550123", address: "41 Palm Ave, Sarasota, FL 34236",
  serviceCategory: "HVAC", serviceCategoryConfidence: 0.9, problemDescription: "", equipmentDetails: null,
  accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9,
};
const LINK = "https://callotto.co/c/xK9pQ2mT1a";
/** Longer than any link a text carries: leaves the least room for the problem. */
const LONGEST_LINK = "https://callotto.co/admin/calls/0f8fad5b-d9cb-469f-a165-7a8b6c7d2e9f";
const GSM7 = /^[A-Za-z0-9 !"#%&'()*+,\-./:;<=>?@$_\n]+$/;
const segments = (text: string): number => text.length <= 160 ? 1 : Math.ceil(text.length / 153);
const PHONE = /\+\d[\d\s().-]{7,}\d|\(?\b\d{3}\)?[\s.\-/,_]{0,5}\d{3}[\s.\-/,_]{0,5}\d{4}\b|\d{7,}/;
/** A word a cut must never end on. */
const DANGLING_END = /\b(?:and|or|but|so|then|the|a|an|of|to|in|on|at|by|for|from|with|after|before|that|is|was|my|your|their)\.$/i;

/** Every rule a text keeps, with the STOP line the first text to a number carries. */
function expectSendable(text: string, name = text): void {
  const first = withOwnerSmsCompliance(text, true);
  expect(first, name).toMatch(GSM7);
  expect(first, name).toMatch(/^Otto: /);
  expect(segments(first), name).toBeLessThanOrEqual(2);
  expect(text, name).not.toMatch(PHONE);
  expect(text, name).not.toMatch(/\.\.\.|…|—/);
  expect(text, name).not.toMatch(/configured keyword|model judgment/i);
}

/** The line as written, or a cut of it that reads as a complete phrase: whole words from the start, ending with a full stop. */
function expectCompleteLine(line: string, problem: string): void {
  if (line === problem) return;
  expect(line, problem).toMatch(/[a-z0-9')]\.$/i);
  expect(line, problem).not.toMatch(DANGLING_END);
  const kept = line.slice(0, -1);
  expect(problem.startsWith(kept), `${problem}\n=> ${line}`).toBe(true);
  // The cut falls on a boundary: the next character of the original is a space or punctuation, never a letter.
  expect(problem.charAt(kept.length), `${problem}\n=> ${line}`).toMatch(/^[\s,.;:!?]$/);
}

/** Thirty-plus problems as callers say them and Otto saves them: short, long, run-on, with and without stops. */
const PROBLEMS = [
  "No hot water since this morning",
  "AC not cooling",
  "Furnace keeps shutting off after a few minutes and the house is getting cold",
  "Water heater is leaking from the bottom of the tank onto the garage floor",
  "Kitchen sink is backing up into the dishwasher and the garbage disposal just hums when I turn it on",
  "Low water pressure in the shower and the kitchen sink too, and it started after the city did work on the main line out front last Tuesday",
  "Breaker keeps tripping whenever we run the microwave and the toaster at the same time, so we lose power to half the kitchen",
  "Toilet in the upstairs bathroom runs constantly and now there is water on the floor around the base",
  "The AC unit in the upstairs bedroom started making a grinding noise last night and now it won't turn on at all",
  "Smells like something electrical is burning near the panel in the basement",
  "Outlet in the living room sparked when I plugged in the vacuum, nothing works on that wall now",
  "Need a quote to replace a 50 gallon gas water heater with a tankless unit before the holidays",
  "Heat pump is blowing cold air even though the thermostat is set to heat at 72",
  "Roof is leaking into the hallway closet every time it rains; the ceiling drywall is starting to sag",
  "Garbage disposal is jammed and the sink won't drain",
  "There's a gurgling sound in the drains and the basement floor drain backed up with sewage this morning",
  "Thermostat screen is blank. Replaced the batteries already. Still nothing.",
  "Water softener is beeping and showing an error code E3, the water tastes salty",
  "Ceiling fan wobbles badly on high speed and the light kit flickers",
  "Dryer vent is clogged, clothes take two cycles to dry and the laundry room gets really hot",
  "Sump pump stopped running during the storm and water is coming up through the floor in the basement where the boxes are",
  "Want to schedule the yearly furnace tune-up sometime next week, mornings are best because I work afternoons",
  "Pipe under the bathroom sink burst and I turned off the valve but there's still water everywhere",
  "The gas fireplace won't light, the pilot clicks but never catches",
  "Mini split in the garage office is dripping water down the wall onto the carpet",
  "Need a new GFCI outlet in the bathroom, the old one won't reset",
  "Upstairs is 85 degrees while downstairs is fine, the vents upstairs barely blow anything and the system runs all day long without stopping",
  "Shower valve is stuck on hot and won't turn off all the way, it just keeps dripping scalding water",
  "Our tenant says the heat has been out since Friday and there's a newborn in the unit",
  "Main line clog. Toilets, tubs and the kitchen all backing up at once after we had guests over for Thanksgiving dinner",
  "Hi yes um I'm calling because the the furnace is making this loud banging sound when it kicks on and then it shuts off and it smells kind of like dust burning which I read is normal the first time but it's been a week",
  "Panel upgrade quote",
  "Sewer smell in the downstairs bathroom",
  "Wants someone to look at a leak.",
];

/** Long name, place and link: the least room a problem ever gets. */
const crowded = (problem: string): CollectedCallFields => ({
  ...fields, callerName: "Bartholomewalexanderson Smith", problemDescription: problem,
  address: "12345 North Tamiami Trail Extension Unit 4B, North Port Charlotte Village, FL 34287",
});

describe("no cliffhangers in owner texts (Brock, Dec 2)", () => {
  it("cuts a phrase at a clause, else at a word, and ends it with a full stop", () => {
    const furnace = "Furnace keeps shutting off after a few minutes and the house is getting cold";
    expect(fitSentences(furnace, 30)).toBe("Furnace keeps shutting off.");
    expect(fitSentences(furnace, 50)).toBe("Furnace keeps shutting off after a few minutes.");
    expect(fitSentences(furnace, 200)).toBe(furnace);
    // Whole sentences first.
    expect(fitSentences("Thermostat screen is blank. Replaced the batteries already. Still nothing.", 60)).toBe("Thermostat screen is blank. Replaced the batteries already.");
    // No clause break that fits: a word, without the joining word it would end on.
    expect(fitSentences("Water heater is leaking from the bottom of the tank onto the garage floor", 40)).toBe("Water heater is leaking from the bottom.");
  });

  it.each(PROBLEMS.map((problem) => [problem]))("%s", (problem) => {
    const texts = [
      ownerCallSms({ call: { fields: { ...fields, problemDescription: problem }, emergency: null }, link: LINK }),
      ownerCallSms({ call: { fields: crowded(problem), emergency: null }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      ownerCallSms({ call: { fields: crowded(problem), emergency: null }, booked: "Dec 14 10:30am", link: LONGEST_LINK }),
      snoozeReminderSms({ fields: crowded(problem) }, LONGEST_LINK),
    ];
    for (const text of texts) {
      expectSendable(text);
      expectCompleteLine(text.split("\n")[2]!, problem);
    }
  });

  it("most problems now fit whole: the problem line has the room two segments leave", () => {
    const whole = PROBLEMS.filter((problem) => ownerCallSms({ call: { fields: { ...fields, problemDescription: problem }, emergency: null }, link: LINK }).split("\n")[2] === problem);
    expect(whole.length).toBeGreaterThanOrEqual(PROBLEMS.length - 2);
  });

  it("a place too long drops the city before it cuts the street; a long name is cut at a word, never with dots", () => {
    expect(streetAndCity("12345 North Tamiami Trail Extension Unit 4B, North Port Charlotte Village, FL 34287")).toBe("12345 North Tamiami Trail Extension Unit 4B");
    const street = streetAndCity("4500 South Washington Boulevard Building C Suite 1200 Rear Entrance, Venice, FL")!;
    expect(street.length).toBeLessThanOrEqual(44);
    expect(street).not.toMatch(/\.\.\.|,/);
    expect("4500 South Washington Boulevard Building C Suite 1200 Rear Entrance".startsWith(street)).toBe(true);
    expect(callerFirstName("Bartholomewalexanderson Smith")).toBe("Bartholomewalexander");
  });

  it("a voicemail quote is cut at a sentence or clause and closes cleanly; one that trailed off goes back to its last sentence", () => {
    const long = voicemailSms({ callerName: "Maria", transcript: "Hi this is Maria. My AC stopped working this morning and the house is getting really hot, can you please call me back as soon as you can, thanks so much", transcribed: true, link: LINK });
    expect(long.split("\n")[1]).toBe('"Hi this is Maria. My AC stopped working this morning."');
    expectSendable(long);
    const trailed = voicemailSms({ callerName: "Maria", transcript: "Yeah hi. I'm having some trouble with the furnace. I I need...", transcribed: true, link: LINK });
    expect(trailed.split("\n")[1]).toBe('"Yeah hi. I\'m having some trouble with the furnace"');
    const short = voicemailSms({ callerName: "Maria", transcript: "AC is out, please call me back.", transcribed: true, link: LINK });
    expect(short.split("\n")[1]).toBe('"AC is out, please call me back"');
    // A problem or summary that trailed off where it came from never brings its dots along.
    const problem = ownerCallSms({ call: { fields: { ...fields, problemDescription: "Yeah. Hey. I'm having some trouble. I I need..." }, emergency: null }, link: LINK });
    expect(problem.split("\n")[2]).toBe("Yeah. Hey. I'm having some trouble.");
    const summary = ownerCallSms({ call: { fields: { ...fields, summary: "Kitchen sink is backing up and the disposal hums…" }, emergency: null }, link: LINK });
    expect(summary.split("\n")[2]).toBe("Kitchen sink is backing up and the disposal hums.");
    for (const text of [trailed, short, problem, summary]) expectSendable(text);
  });

  it("the update after an urgent alert, and its headline, never trail off either", () => {
    const text = ownerCallUpdateSms({ call: { fields: crowded("") }, news: { problem: "wants a quote for a new water heater and a second one for the softener", place: "12345 North Tamiami Trail Extension Unit 4B", when: null }, toldKind: "owner", link: LONGEST_LINK });
    expectSendable(text);
  });

  it("emergency and urgent headlines read plainly: no triage labels, ever", () => {
    const burst: EmergencyDecision = { emergency: true, severity: "urgent", score: 0.9, evidence: ["configured keyword: burst pipe"], immediateInstruction: null };
    const gas: EmergencyDecision = { emergency: true, severity: "life_safety", score: 1, evidence: ["model judgment: possible gas leak"], immediateInstruction: null };
    const urgent = ownerCallSms({ call: { fields: { ...fields, callerName: null, problemDescription: "Pipe burst in the garage" }, emergency: burst }, link: LINK });
    const emergency = ownerCallSms({ call: { fields: { ...fields, callerName: "Dana Lee", problemDescription: "Smells gas in the kitchen" }, emergency: gas }, link: LINK });
    expect(urgent.split("\n")[0]).toBe("Otto: URGENT - burst pipe");
    expect(emergency.split("\n")[0]).toBe("Otto: EMERGENCY - gas leak at Dana's");
    for (const text of [urgent, emergency]) expectSendable(text);
  });

  it("every call text links to the short call page, never /app/calls/<id>", async () => {
    const store = new InMemoryStore();
    const callId = "0f8fad5b-d9cb-469f-a165-7a8b6c7d2e9f";
    await store.saveCall({ id: callId, tenantId: "shop", providerCallId: "v3:links", fromNumber: "+15555550123", fromNumberVerified: true, startedAt: "2026-12-02T15:00:00.000Z", endedAt: null, durationSeconds: 0, fields, emergency: null, outcome: "message_taken", transcript: "", recordingUrl: null, consentState: "unknown", billingDisposition: "billable", qualityFlags: [], createdAt: "2026-12-02T15:00:00.000Z", updatedAt: "2026-12-02T15:00:00.000Z" } as never);
    const link = await ownerCallLink(store, { publicBaseUrl: "https://callotto.co/", tenantId: "shop", callId, now: new Date("2026-12-02T15:00:00.000Z") });
    expect(link).toMatch(/^https:\/\/callotto\.co\/c\/[0-9A-Za-z]{10}$/);
    // Each path that texts an owner about a call takes its link from ownerCallLink, and none writes /app/calls/ into a text.
    const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    expect(read("application/call-service.ts")).toMatch(/ownerCallLink\(this\.store/);
    expect(read("application/snooze-reminders.ts")).toContain("const link = await ownerCallLink(this.store");
    expect(read("application/outbox-worker.ts")).toContain("await ownerCallLink(this.store");
    expect(read("http/app.ts")).toMatch(/const link = await ownerCallLink\(dependencies\.store, \{ publicBaseUrl: dependencies\.env\.PUBLIC_BASE_URL, tenantId, callId: call\.id/);
    expect(read("domain/owner-sms.ts")).not.toContain("/app/calls/");
  });

  it("the email that reuses a text's lines reads the same whole line, and nothing on consent moved", () => {
    const problem = "Breaker keeps tripping whenever we run the microwave and the toaster at the same time, so we lose power to half the kitchen";
    const text = ownerCallSms({ call: { fields: { ...fields, problemDescription: problem }, emergency: null }, link: LINK });
    const email = ownerCallEmail(text, "https://callotto.co/app/settings");
    expect(email).toContain(problem);
    expect(email).not.toMatch(/\.\.\.|…/);
    expect(OWNER_SMS_STOP_LINE).toBe("Reply STOP to opt out");
    expect(OWNER_SMS_OPT_IN_CONFIRMATION).toBe("Call Otto by Dutchworks: You're subscribed to Call Otto account notifications. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel.");
    expect(SMS_CONSENT_VERSION).toBe("2026-11-23.2");
    expect(withoutPhoneNumbers(text, { keepLinks: ["https://callotto.co"] })).toBe(text);
  });
});
