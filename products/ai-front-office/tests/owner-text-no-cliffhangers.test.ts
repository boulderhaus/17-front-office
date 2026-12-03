import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { InMemoryStore } from "../src/adapters/in-memory.js";
import { ownerCallLink } from "../src/application/call-links.js";
import { ownerCallEmail } from "../src/application/owner-alerts.js";
import { SMS_CONSENT_VERSION } from "../src/admin/footer.js";
import type { CollectedCallFields, EmergencyDecision } from "../src/domain/models.js";
import {
  alertPhrase, callerFirstName, customerTextFailedSms, dailyRecapSms, DETAILS_IN_THE_CALL, fitSentences, lineLiveSms, OWNER_SMS_OPT_IN_CONFIRMATION, OWNER_SMS_STOP_LINE, ownerCallSms,
  ownerCallUpdateSms, pausedVoicemailNote, sentencesOf, snoozeReminderSms, streetAndCity, voicemailSms, wholeWords, withoutPhoneNumbers, withOwnerSmsCompliance,
} from "../src/domain/owner-sms.js";

/**
 * Brock, Dec 2 (ad review of the owner texts): "no cliffhangers". No text Otto writes ends a line with "..." or "…".
 * A line too long keeps its whole sentences, or is cut only where nothing it depends on is dropped (Codex on #183),
 * else says "Details in the call.". Two segments is a hard limit. Synthetic data only.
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

/**
 * The line as written, the neutral line, or whole sentences of it from the start: never a cut inside a sentence (Codex
 * on #183, round 3).
 */
function expectCompleteLine(line: string, problem: string): void {
  if (line === problem || line === DETAILS_IN_THE_CALL) return;
  expect(problem.startsWith(line), `${problem}\n=> ${line}`).toBe(true);
  expect(line, problem).toMatch(/[.!?]$/);
  expect(problem.charAt(line.length), `${problem}\n=> ${line}`).toMatch(/^\s$/);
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
  it("keeps whole sentences only, never a cut inside one, and otherwise says \"Details in the call.\"", () => {
    expect(fitSentences("Thermostat screen is blank. Replaced the batteries already. Still nothing.", 60)).toBe("Thermostat screen is blank. Replaced the batteries already.");
    // Never a cut inside a sentence (Codex on #183, round 3): a single long sentence that doesn't fit is the neutral line.
    expect(fitSentences("Kitchen sink is backing up, the disposal hums and the dishwasher won't drain", 40, DETAILS_IN_THE_CALL)).toBe(DETAILS_IN_THE_CALL);
    expect(fitSentences("Kitchen sink is backing up, the disposal hums and the dishwasher is full of water", 40, DETAILS_IN_THE_CALL)).toBe(DETAILS_IN_THE_CALL);
    const conditional = [
      "It is safe to enter the basement, assuming the utility company has disconnected the power",
      "It is safe to enter the basement, given that the breaker is off",
      "Fine to run the dryer, subject to the vent being cleared first",
      "It is safe to enter the basement and touch the breaker panel after the utility company has disconnected the power",
      "It is safe to enter the basement after the utility company has disconnected the gas line to the water heater",
      "Water heater is leaking, the garage floor is wet and the drain is fine unless the softener runs",
      "Do not come before 9, the dog bites",
      "No water unless the pump is reset",
      "Fine to wait until Monday if the leak stays slow",
      "Furnace keeps shutting off after a few minutes and the house is getting cold",
      "The upstairs AC works, but not the one in the garage office",
      "Gas smell only when the dryer runs, otherwise nothing",
      "Leave the water on, except at night when the pipes knock",
    ];
    for (const text of conditional) {
      for (const max of [16, 20, 25, 30, 40, 60, text.length - 1].filter((n) => n < text.length)) {
        const fitted = fitSentences(text, max, DETAILS_IN_THE_CALL);
        expect([DETAILS_IN_THE_CALL], `${text} @${max} => ${fitted}`).toContain(fitted);
      }
      expect(fitSentences(text, text.length, DETAILS_IN_THE_CALL)).toBe(text);
    }
    expect(fitSentences("It is safe to enter the basement after the utility company has disconnected the gas line", 60, DETAILS_IN_THE_CALL)).not.toBe("It is safe to enter the basement.");
    // The condition deep in the dropped part (round 2): never "It is safe to enter the basement."
    const deep = "It is safe to enter the basement and touch the breaker panel after the utility company has disconnected the power";
    for (let max = 20; max < deep.length; max += 1) expect(fitSentences(deep, max, DETAILS_IN_THE_CALL), `@${max}`).toBe(DETAILS_IN_THE_CALL);
    // The sentence before it is whole, so it stays; the conditional one goes whole or not at all.
    expect(fitSentences(`Breaker keeps tripping. ${deep}.`, 80, DETAILS_IN_THE_CALL)).toBe("Breaker keeps tripping.");
    // In a text: a single long sentence that doesn't fit is "Details in the call.", never "It is safe to enter the basement."
    const assuming = `It is safe to enter the basement, assuming ${"the utility company has disconnected the power and the gas and the water heater and the dryer, ".repeat(3)}and the dog is out back`;
    const text = ownerCallSms({ call: { fields: crowded(assuming), emergency: null }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK });
    expect(text.split("\n")[2]).toBe(DETAILS_IN_THE_CALL);
    expect(text).not.toContain("It is safe to enter the basement.");
    // A summary has no neutral line: nothing rather than a false one.
    expect(fitSentences("No water unless the pump is reset", 20)).toBe("");
  });

  it("in a text: the conditional problem that doesn't fit reads \"Details in the call.\", never a claim; the email agrees", () => {
    const basement = "It is safe to enter the basement after the utility company has disconnected the gas line to the water heater, the meter and the dryer in the laundry room, and the dog has been put in the back yard so the tech can work, and the side gate code is the same as before";
    const text = ownerCallSms({ call: { fields: crowded(basement), emergency: null }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK });
    expectSendable(text);
    expect(text).not.toMatch(/It is safe to enter the basement\./);
    expect(text.split("\n")[2]).toBe(DETAILS_IN_THE_CALL);
    const email = ownerCallEmail(text, "https://callotto.co/app/settings");
    expect(email).not.toMatch(/It is safe to enter the basement\./);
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

  it("a place too long drops the city before it cuts the street; a name is never cut mid-word", () => {
    expect(streetAndCity("12345 North Tamiami Trail Extension Unit 4B, North Port Charlotte Village, FL 34287")).toBe("12345 North Tamiami Trail Extension Unit 4B");
    const street = streetAndCity("4500 South Washington Boulevard Building C Suite 1200 Rear Entrance, Venice, FL")!;
    expect(street.length).toBeLessThanOrEqual(44);
    expect(street).not.toMatch(/\.\.\.|,/);
    expect("4500 South Washington Boulevard Building C Suite 1200 Rear Entrance".startsWith(street)).toBe(true);
    // A first name too long is left out (the headline reads without it), never cut mid-word.
    expect(callerFirstName("Bartholomewalexanderson Smith")).toBeNull();
    expect(callerFirstName("Maria Gonzalez")).toBe("Maria");
    // An email has the room: the whole name, cut only between words.
    expect(wholeWords("Mary Ann Elizabeth Gonzalez", 20)).toBe("Mary Ann Elizabeth");
    expect(wholeWords("Bartholomewalexanderson", 20)).toBe("");
    expect(ownerCallSms({ call: { fields: { ...fields, callerName: "Bartholomewalexanderson Smith", problemDescription: "AC out" }, emergency: null }, link: LINK }).split("\n")[0]).toBe("Otto: New call");
  });

  it("a voicemail quote is cut at a sentence or clause and closes cleanly; one that trailed off goes back to its last sentence", () => {
    // Whole sentences only: the long second one is left for the call.
    const long = voicemailSms({ callerName: "Maria", transcript: "Hi this is Maria. My AC stopped working this morning and the house is getting really hot, please call me back, thanks so much", transcribed: true, link: LINK });
    expect(long.split("\n")[1]).toBe('"Hi this is Maria."');
    expectSendable(long);
    const both = voicemailSms({ callerName: "Maria", transcript: "Hi this is Maria. My AC stopped working this morning. Please call me back.", transcribed: true, link: LINK });
    expect(both.split("\n")[1]).toBe('"Hi this is Maria. My AC stopped working this morning. Please call me back"');
    // One long sentence: nothing to quote whole, so the line points to the call.
    const run = voicemailSms({ callerName: "Maria", transcript: "Hi this is Maria and my AC stopped working this morning and the house is getting really hot so please call me back as soon as you can", transcribed: true, link: LINK });
    expect(run.split("\n")[1]).toBe(DETAILS_IN_THE_CALL);
    const trailed = voicemailSms({ callerName: "Maria", transcript: "Yeah hi. I'm having some trouble with the furnace. I I need...", transcribed: true, link: LINK });
    expect(trailed.split("\n")[1]).toBe('"Yeah hi. I\'m having some trouble with the furnace"');
    const short = voicemailSms({ callerName: "Maria", transcript: "AC is out, please call me back.", transcribed: true, link: LINK });
    expect(short.split("\n")[1]).toBe('"AC is out, please call me back"');
    // A problem or summary that trailed off where it came from never brings its dots along.
    const problem = ownerCallSms({ call: { fields: { ...fields, problemDescription: "Yeah. Hey. I'm having some trouble. I I need..." }, emergency: null }, link: LINK });
    expect(problem.split("\n")[2]).toBe("Yeah. Hey. I'm having some trouble.");
    // The sentence it trailed off in is never finished for it: a summary with no whole sentence gives way to the problem.
    const summary = ownerCallSms({ call: { fields: { ...fields, problemDescription: "Sink backing up", summary: "Kitchen sink is backing up and the disposal hums…" }, emergency: null }, link: LINK });
    expect(summary.split("\n")[2]).toBe("Sink backing up");
    // A problem that trailed off in its only sentence: the neutral line, never "no details".
    const only = ownerCallSms({ call: { fields: { ...fields, problemDescription: "Yeah I need someone to come look at the..." }, emergency: null }, link: LINK });
    expect(only.split("\n")[2]).toBe(DETAILS_IN_THE_CALL);
    const trailedSummary = ownerCallSms({ call: { fields: { ...fields, summary: "Kitchen sink is backing up. The disposal hums and…" }, emergency: null }, link: LINK });
    expect(trailedSummary.split("\n")[2]).toBe("Kitchen sink is backing up.");
    for (const text of [trailed, short, problem, summary]) expectSendable(text);
  });

  it("the update after an urgent alert, and its headline, never trail off either", () => {
    const text = ownerCallUpdateSms({ call: { fields: crowded("") }, news: { problem: "wants a quote for a new water heater and a second one for the softener", place: "12345 North Tamiami Trail Extension Unit 4B", when: null }, toldKind: "owner", link: LONGEST_LINK });
    expectSendable(text);
  });

  it("an emergency or urgent headline always names the hazard triage found, never only \"safety risk\" (Codex on #183, round 2)", () => {
    const life = (evidence: string[]): EmergencyDecision => ({ emergency: true, severity: "life_safety", score: 1, evidence, immediateInstruction: null });
    const urgent = (evidence: string[]): EmergencyDecision => ({ emergency: true, severity: "urgent", score: 0.9, evidence, immediateInstruction: null });
    // Every hazard triage writes, in the owner's words.
    const triage: Array<[string, string]> = [
      ["possible gas leak", "gas leak"], ["possible gas smell", "gas smell"], ["reported smoke", "smoke"], ["possible smoke smell", "smoke smell"],
      ["possible gas or smoke smell", "gas or smoke smell"], ["possible carbon monoxide exposure", "carbon monoxide"], ["possible fire", "fire"],
      ["reported immediate danger", "immediate danger"], ["possible gas, smoke or fire", "gas, smoke or fire"], ["loss of heat", "no heat"], ["loss of cooling", "no AC"],
    ];
    for (const [evidence, word] of triage) expect(alertPhrase([evidence], "emergency"), evidence).toBe(word);
    // Active water says which, from the caller's words.
    expect(alertPhrase(["active water or sewage damage"], "urgent", "Toilet backed up, sewage all over the floor")).toBe("sewage backup");
    expect(alertPhrase(["active water or sewage damage"], "urgent", "A pipe burst in the wall")).toBe("burst pipe");
    expect(alertPhrase(["active water or sewage damage"], "urgent", "Basement is flooding")).toBe("flooding");
    expect(alertPhrase(["active water or sewage damage"], "urgent", "Water everywhere")).toBe("water leak");
    // The owner's own keyword, whole; a hazard named in a long one, or in the voice's or the model's reason.
    expect(alertPhrase(["configured keyword: frozen pipes"], "urgent")).toBe("frozen pipes");
    expect(alertPhrase(["configured keyword: gas smell in the basement near the water heater unless the window is open"], "emergency")).toBe("gas smell");
    expect(alertPhrase(["voice judged it emergency: Caller smells gas near the water heater"], "urgent")).toBe("gas smell");
    expect(alertPhrase(["model judgment: water coming through the ceiling onto the electrical panel"], "emergency")).toBe("water leak");
    expect(alertPhrase(["voice judged it urgent"], "urgent", "There's no gas smell. The furnace is out.")).toBe("no heat");
    // A negation rules out only the hazard in its own clause (Codex on #189).
    expect(alertPhrase(["voice judged it urgent"], "urgent", "There's no gas smell, but the furnace is out")).toBe("no heat");
    expect(alertPhrase(["no cooling", "elderly resident"], "urgent")).toBe("no AC");
    expect(alertPhrase(["caller asked for it to be urgent"], "urgent", "Needs the quote today")).toBe("caller says it's urgent");
    // A hazard is only named from a sentence with no negation anywhere in it (Codex on #183, round 3).
    expect(alertPhrase(["voice judged it urgent"], "urgent", "No gas smell and no smoke, just a loud bang")).toBe("urgent problem");
    expect(alertPhrase(["active water or sewage damage"], "urgent", "Sewage is not backing up. A pipe burst in the kitchen.")).toBe("burst pipe");
    expect(ownerCallSms({ call: { fields: { ...fields, callerName: null, problemDescription: "Sewage is not backing up. A pipe burst in the kitchen." }, emergency: urgent(["active water or sewage damage"]) }, link: LINK }).split("\n")[0])
      .toBe("Otto: URGENT - burst pipe");
    expect(alertPhrase(["active water or sewage damage"], "urgent", "It isn't sewage. The basement is flooding.")).toBe("flooding");
    expect(alertPhrase(["active water or sewage damage"], "urgent", "The pipe burst was fixed last week. Sewage is coming up through the floor drain.")).toBe("sewage backup");
    // Every mention negated: triage's own category.
    expect(alertPhrase(["active water or sewage damage"], "urgent", "There is no sewage. The flooding stopped. The pipe never burst.")).toBe("water leak");
    expect(alertPhrase(["voice judged it urgent: the gas smell is gone now"], "urgent", "No smoke and no fire.")).toBe("urgent problem");
    // A hazard's own words aren't a negation, and a toilet "stopped up" is a clog.
    expect(alertPhrase(["voice judged it urgent"], "urgent", "No heat since Friday.")).toBe("no heat");
    expect(alertPhrase(["active water or sewage damage"], "urgent", "Toilet stopped up and sewage is on the floor.")).toBe("sewage backup");
    // Only when triage knows nothing at all.
    expect(alertPhrase([], "emergency", "No hot water since this morning")).toBe("safety risk");

    // Codex's case: a conditional gas problem that can't be shortened reads "Details in the call." under a headline
    // that still says what it is.
    const gas = { ...fields, callerName: "Maximiliana Fitzgerald", address: "12345 North Tamiami Trail Extension Unit 4B, North Port",
      problemDescription: "Smells gas in the basement near the water heater but only when the dryer runs, and the pilot light keeps going out, and the kids are home, and we opened all the windows already and turned off the dryer and the water heater too" };
    for (const evidence of [["possible gas smell"], ["model judgment: the caller smells gas only when the dryer runs"], ["voice judged it emergency"]]) {
      const text = ownerCallSms({ call: { fields: gas, emergency: life(evidence) }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK });
      expect(text.split("\n")[0], evidence[0]).toBe("Otto: EMERGENCY - gas smell at Maximiliana's");
      expect(text.split("\n")[2]).toBe(DETAILS_IN_THE_CALL);
      expectSendable(text);
      expect(segments(withOwnerSmsCompliance(text, true))).toBeLessThanOrEqual(2);
    }
    expect(ownerCallSms({ call: { fields: { ...fields, callerName: "Dana Lee", problemDescription: "Smells gas" }, emergency: urgent(["voice judged it urgent"]) }, link: LINK }).split("\n")[0])
      .toBe("Otto: URGENT - gas smell at Dana's");
  });

  it("an emergency or urgent text gives the problem the room first: the city, the name and the place go before it is shortened", () => {
    const emergency: EmergencyDecision = { emergency: true, severity: "life_safety", score: 1, evidence: ["possible gas leak"], immediateInstruction: null };
    const problem = "Gas smell is strong in the whole downstairs and the kitchen, the hallway and the laundry room. The family is outside now. Three kids and two dogs are with them on the lawn.";
    const busy = { ...fields, callerName: "Maximiliana Fitzgerald", address: "12345 North Tamiami Trail Extension Unit 4B, North Port Charlotte Village", problemDescription: problem };
    const text = ownerCallSms({ call: { fields: busy, emergency }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK });
    expect(text.split("\n")[0]).toMatch(/^Otto: EMERGENCY - gas leak/);
    expect(text).toContain(problem);
    expect(text).not.toContain("North Port Charlotte Village");
    expectSendable(text);
    expect(segments(withOwnerSmsCompliance(text, true))).toBeLessThanOrEqual(2);
    // A routine call keeps the name and the street and shortens the problem instead.
    const routine = ownerCallSms({ call: { fields: busy, emergency: null }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK });
    expect(routine.split("\n")[0]).toBe("Otto: New call - Maximiliana");
    expect(routine).toContain("12345 North Tamiami Trail Extension Unit 4B\n");
    expect(routine).not.toContain(problem);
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

  it("two segments is a hard limit: the worst case of every text type, with the STOP line", () => {
    const worstProblem = `${"Water is pouring through the upstairs ceiling onto the electrical panel and the breaker keeps tripping ".repeat(3)}`.trim();
    const worst = crowded(worstProblem);
    const withSummary = { ...worst, summary: `${"Water is pouring through the upstairs ceiling onto the panel, breakers tripping. ".repeat(3)}`.trim() };
    const lifeSafety: EmergencyDecision = { emergency: true, severity: "life_safety", score: 1, evidence: ["model judgment: water coming through the ceiling onto the electrical panel"], immediateInstruction: null };
    const urgent: EmergencyDecision = { emergency: true, severity: "urgent", score: 0.9, evidence: ["configured keyword: no heat with a newborn in the house"], immediateInstruction: null };
    const outside = ["outside_service_area"];
    const texts: Record<string, string> = {
      newCall: ownerCallSms({ call: { fields: worst, emergency: null, qualityFlags: outside }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      newCallSummary: ownerCallSms({ call: { fields: withSummary, emergency: null, qualityFlags: outside }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      emergency: ownerCallSms({ call: { fields: worst, emergency: lifeSafety, qualityFlags: outside }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      emergencySummary: ownerCallSms({ call: { fields: withSummary, emergency: lifeSafety, qualityFlags: outside }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      urgent: ownerCallSms({ call: { fields: worst, emergency: urgent, qualityFlags: outside }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      ownerAsk: ownerCallSms({ call: { fields: { ...worst, humanRequested: true }, emergency: null, qualityFlags: outside }, callerQuote: "May I please speak to the owner about the water pouring through the ceiling?", wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      booked: ownerCallSms({ call: { fields: worst, emergency: null, qualityFlags: outside }, booked: "Dec 14 10:30am", link: LONGEST_LINK }),
      noDetails: ownerCallSms({ call: { fields: { ...worst, problemDescription: "", address: null }, emergency: null }, link: LONGEST_LINK }),
      update: ownerCallUpdateSms({ call: { fields: worst }, news: { problem: worstProblem, place: "12345 North Tamiami Trail Extension Unit 4B, North Port", when: "Booked Dec 14 10:30am" }, toldKind: "emergency", link: LONGEST_LINK }),
      updateSummary: ownerCallUpdateSms({ call: { fields: withSummary }, news: { problem: null, place: "12345 North Tamiami Trail Extension Unit 4B, North Port", when: "Booked Dec 14 10:30am" }, toldKind: "owner", link: LONGEST_LINK }),
      reminder: snoozeReminderSms({ fields: worst, qualityFlags: outside }, LONGEST_LINK),
      voicemail: voicemailSms({ callerName: "Bartholomewalexander Smith", transcript: worstProblem, transcribed: true, note: pausedVoicemailNote("*73"), link: LONGEST_LINK }),
      textFailed: customerTextFailedSms({ fields: worst }, LONGEST_LINK),
      lineLive: lineLiveSms("Suncoast Heating and Air Conditioning", "https://callotto.co/app/start?step=forward"),
      recap: dailyRecapSms({ callsToReturn: 120, urgent: 40, visitsBooked: 35, link: "https://callotto.co/app", now: new Date("2026-12-02T14:00:00.000Z"), timeZone: "America/New_York" }),
    };
    for (const [name, text] of Object.entries(texts)) {
      expectSendable(text, name);
      expect(segments(withOwnerSmsCompliance(text, true)), name).toBeLessThanOrEqual(2);
    }
    // The order it shrinks in: the city goes first, the name only when nothing else is left to give.
    expect(texts.newCall).toContain("12345 North Tamiami Trail Extension Unit 4B\n");
    expect(texts.emergency!.split("\n")[0]).toMatch(/^Otto: EMERGENCY - /);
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

describe("owner texts: where a sentence really ends, and hazards that were fixed (Codex on #183, final review)", () => {
  it("never ends a sentence at an abbreviation or an initial, so \"3 p.m.\" never cuts a condition off", () => {
    const pm = "The basement is safe to enter at 3 p.m. only if the power is off";
    expect(sentencesOf(pm)).toEqual([pm]);
    for (let max = 20; max < pm.length; max += 1) expect(fitSentences(pm, max, DETAILS_IN_THE_CALL), `@${max}`).toBe(DETAILS_IN_THE_CALL);
    expect(fitSentences(`${pm}.`, 60, DETAILS_IN_THE_CALL)).not.toContain("3 p.m.");
    const text = ownerCallSms({ call: { fields: { ...fields, callerName: "Bartholomewalexander Smith", address: "12345 North Tamiami Trail Extension Unit 4B, North Port", problemDescription: `${pm}, and the dog is in the back yard so the tech should use the side gate by the garage and knock twice before coming in, then go down the stairs past the laundry room to the panel on the far wall next to the water heater` }, emergency: null }, wants: "Wants Dec 14 10:30am", link: LINK });
    expect(text).not.toMatch(/3 p\.m\.\n/);
    // Every listed abbreviation and a single initial keep the sentence whole.
    for (const words of ["Meet at 8 a.m. tomorrow", "Ask for Mr. Lee", "Ask for Mrs. Lee", "Ask for Ms. Lee", "Dr. Patel referred us", "On Main St. Unit 4 is fine", "41 Palm Ave. Apt. 2 is ours",
      "Off Lake Rd. Near the school", "4 Ocean Blvd. Behind the gate", "Pipes, fittings etc. All of it leaks", "Carrier vs. Trane units", "A leak, e.g. Under the sink", "The unit, i.e. The one upstairs",
      "Ask for J. Smith at the door"]) {
      expect(sentencesOf(words), words).toEqual([words]);
    }
    // "No." is an abbreviation only before a number.
    expect(sentencesOf("Unit No. 5 is leaking")).toEqual(["Unit No. 5 is leaking"]);
    expect(sentencesOf("Is anyone hurt? No. The pipe burst.")).toEqual(["Is anyone hurt?", "No.", "The pipe burst."]);
    // A real sentence end splits; one followed by a lowercase word doesn't.
    expect(sentencesOf("Call Dr. Lee back. She is home after 5 p.m. Thanks.")).toEqual(["Call Dr. Lee back.", "She is home after 5 p.m. Thanks."]);
    expect(sentencesOf("Heat is out. then the pilot went out")).toEqual(["Heat is out. then the pilot went out"]);
    expect(fitSentences("Call Dr. Lee back about the leak. She is home all day.", 40)).toBe("Call Dr. Lee back about the leak.");
    // A voicemail that trailed off goes back to its last real sentence, never to "3 p.m.".
    const voicemail = voicemailSms({ callerName: "Maria", transcript: "Hi it's Maria. Come by at 3 p.m. I I need...", transcribed: true, link: LINK });
    expect(voicemail.split("\n")[1]).toBe('"Hi it\'s Maria"');
  });

  it("a semicolon ends the thought for hazards, and a hazard that was repaired, resolved, replaced or taken care of isn't named", () => {
    const urgent = (evidence: string[]): EmergencyDecision => ({ emergency: true, severity: "urgent", score: 0.9, evidence, immediateInstruction: null });
    expect(alertPhrase(["voice judged it urgent"], "urgent", "The gas leak was repaired; smoke is coming out.")).toBe("smoke");
    expect(ownerCallSms({ call: { fields: { ...fields, callerName: null, problemDescription: "The gas leak was repaired; smoke is coming out." }, emergency: urgent(["voice judged it urgent"]) }, link: LINK }).split("\n")[0])
      .toBe("Otto: URGENT - smoke");
    for (const ruledOut of ["repaired", "resolved", "replaced", "taken care of", "no longer an issue"]) {
      const words = ruledOut === "no longer an issue" ? "The gas leak is no longer an issue; the basement is flooding." : `The gas leak was ${ruledOut}; the basement is flooding.`;
      expect(alertPhrase(["voice judged it urgent"], "urgent", words), ruledOut).toBe("flooding");
      expect(alertPhrase(["voice judged it urgent"], "urgent", `The gas leak was ${ruledOut}.`), ruledOut).toBe("urgent problem");
    }
    // An "it's over" word rules out only the hazard before it in its clause (Codex on #189).
    expect(alertPhrase(["voice judged it urgent"], "urgent", "I replaced the filter and smoke is coming out")).toBe("smoke");
    expect(ownerCallSms({ call: { fields: { ...fields, callerName: null, problemDescription: "I replaced the filter and smoke is coming out" }, emergency: urgent(["voice judged it urgent"]) }, link: LINK }).split("\n")[0])
      .toBe("Otto: URGENT - smoke");
    expect(alertPhrase(["voice judged it urgent"], "urgent", "The repaired pipe burst again")).toBe("burst pipe");
    expect(alertPhrase(["voice judged it urgent"], "urgent", "Fixed the vent, now there is smoke in the attic")).toBe("smoke");
    // Both hazards over: triage's own category, never a hazard name.
    expect(alertPhrase(["voice judged it urgent"], "urgent", "The gas leak was repaired and the smoke has stopped")).toBe("urgent problem");
    expect(alertPhrase(["reported smoke"], "emergency", "The gas leak was repaired and the smoke has stopped")).toBe("smoke");
    expect(alertPhrase(["active water or sewage damage"], "urgent", "The pipe burst was fixed and the flooding has stopped")).toBe("water leak");
    // A plain negation still rules out the hazard in its clause, before or after it, and only there.
    expect(alertPhrase(["voice judged it urgent"], "urgent", "No gas smell, but water is pouring out")).toBe("water leak");
    expect(alertPhrase(["active water or sewage damage"], "urgent", "No gas smell, but water is pouring out")).toBe("water leak");
    expect(alertPhrase(["active water or sewage damage"], "urgent", "Not flooding, but sewage is coming up the drain")).toBe("sewage backup");
    // Water: a burst pipe that was repaired falls to the next hazard, else triage's own category.
    expect(alertPhrase(["active water or sewage damage"], "urgent", "The burst pipe was repaired; sewage is coming up the drain.")).toBe("sewage backup");
    expect(alertPhrase(["active water or sewage damage"], "urgent", "The burst pipe was repaired; water is still on the floor.")).toBe("water leak");
  });
});
