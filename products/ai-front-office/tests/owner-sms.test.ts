import { createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { TelnyxSmsAdapter } from "../src/adapters/telnyx.js";
import { ownerCallLink } from "../src/application/call-links.js";
import { CallService } from "../src/application/call-service.js";
import { ownerCallEmail, ownerCallPushMessage } from "../src/application/owner-alerts.js";
import { demoEnvironment } from "../src/config/environment.js";
import { CALL_LINK_LENGTH, newCallLinkCode } from "../src/domain/call-links.js";
import { createDemoConfig } from "../src/domain/config.js";
import { forwardingStopCode } from "../src/domain/forwarding.js";
import type { CollectedCallFields, EmergencyDecision } from "../src/domain/models.js";
import {
  callbackLinkToken, callerFirstName, DETAILS_IN_THE_CALL, customerTextFailedSms, dailyRecapSms, gsm7, LINE_LIVE_NAME_MAX, lineLiveSms, ownerCallNews, ownerCallSms, ownerCallUpdateSms,
  OWNER_SMS_STOP_LINE, pausedVoicemailNote, shortWhen, streetAndCity, voicemailSms, withoutPhoneNumbers, withOwnerSmsCompliance,
} from "../src/domain/owner-sms.js";
import { createRequestHandler } from "../src/http/app.js";

/** Synthetic data only: 555 numbers, example.test addresses. Nothing leaves the process. */
const fields: CollectedCallFields = {
  callerName: "María Gonzalez", companyName: null, callbackNumber: "+19295550123", address: "41 Palm Ave, Sarasota, FL 34236",
  serviceCategory: "Plumbing", serviceCategoryConfidence: 0.9, problemDescription: "No hot water since this morning", equipmentDetails: null,
  accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9,
};
const call = { fields, emergency: null };
const gasLeak: EmergencyDecision = { emergency: true, severity: "life_safety", score: 1, evidence: ["possible gas leak"], immediateInstruction: null };
const noHeat: EmergencyDecision = { emergency: true, severity: "urgent", score: 0.9, evidence: ["loss of heat", "vulnerable occupant"], immediateInstruction: null };
const LINK = "https://callotto.co/c/xK9pQ2mT1a";
const APP = "https://callotto.co/app";
const START = "https://callotto.co/app/start?step=forward";
/** Longer than any link a text carries (the short link, or /app or /admin when one can't be saved): the old 68-character admin page link. */
const LONGEST_LINK = "https://callotto.co/admin/calls/0f8fad5b-d9cb-469f-a165-7a8b6c7d2e9f";
/** Plain GSM-7 (no emoji, no curly quotes, no em dash): anything else turns the text into 70-character segments. */
const GSM7 = /^[A-Za-z0-9 !"#%&'()*+,\-./:;<=>?@$_\n]+$/;
/** SMS segments for a GSM-7 text (none of our characters are 2-byte escapes): 160 fits one, then 153 per part. */
const segments = (text: string): number => text.length <= 160 ? 1 : Math.ceil(text.length / 153);
/** Anything a person or a carrier filter would read as a phone number. */
const PHONE = /\+\d[\d\s().-]{7,}\d|\(?\b\d{3}\)?[\s.\-/,_]{0,5}\d{3}[\s.\-/,_]{0,5}\d{4}\b|\b\d{3}\s*[.-]\s*\d{4}\b|\d{7,}|\b\d(?:\s\d){6,}\b/;
/** Every check a text must pass, with the STOP line the first text to a number carries. */
function expectSendable(text: string, name = text): void {
  const first = withOwnerSmsCompliance(text, true);
  expect(first, name).toMatch(GSM7);
  expect(first, name).toMatch(/^Otto: /);
  expect(first.endsWith(`\n${OWNER_SMS_STOP_LINE}`), name).toBe(true);
  expect(segments(first), name).toBeLessThanOrEqual(2);
  expect(text, name).not.toMatch(PHONE);
  expect(text, name).not.toMatch(/Unknown caller|Problem not captured|^- /m);
  // The send-time scrub changes nothing in it.
  expect(withoutPhoneNumbers(text, { keepLinks: ["https://callotto.co"] }), name).toBe(text);
}

describe("owner texts, exactly as they read", () => {
  it("new call: who, the problem, the place, what they want, then one link", () => {
    const text = ownerCallSms({ call, wants: "Wants someone today", link: LINK });
    expect(text).toBe([
      "Otto: New call - Maria",
      "",
      "No hot water since this morning",
      "41 Palm Ave, Sarasota",
      "Wants someone today",
      "",
      `Call back: ${LINK}`,
    ].join("\n"));
    expect(segments(text)).toBe(1);
    // No name: just "New call", never "Unknown caller" and never the number. Unknown lines are left out.
    expect(ownerCallSms({ call: { fields: { ...fields, callerName: null, address: null }, emergency: null }, link: LINK }))
      .toBe(["Otto: New call", "", "No hot water since this morning", "", `Call back: ${LINK}`].join("\n"));
    expect(ownerCallSms({ call: { fields: { ...fields, callerName: "941-555-0123", callbackNumber: null }, emergency: null }, link: LINK }))
      .toBe(["Otto: New call", "", "No hot water since this morning", "41 Palm Ave, Sarasota", "", `Call back: ${LINK}`].join("\n"));
  });

  it("the caller asked for the owner: URGENT, who, and what they said", () => {
    const asked = { ...fields, callerName: "Claire", problemDescription: "", address: null, humanRequested: true };
    expect(ownerCallSms({ call: { fields: asked, emergency: null }, callerQuote: "May I please speak to Brock?", link: LINK }))
      .toBe(["Otto: URGENT - Claire wants you", "", '"May I please speak to Brock?"', "", `Call back: ${LINK}`].join("\n"));
    // The problem the model wrote starts with the caller's words: line 2 is what it says past them.
    expect(ownerCallSms({ call: { fields: { ...asked, problemDescription: "May I please speak to Brock? Claire from Acme Water" }, emergency: null }, callerQuote: "May I please speak to Brock?", link: LINK }))
      .toBe(["Otto: URGENT - Claire wants you", "", "Claire from Acme Water", "", `Call back: ${LINK}`].join("\n"));
    expect(ownerCallSms({ call: { fields: { ...asked, problemDescription: "Hi, it's Claire. Can I talk to the owner? No hot water" }, emergency: null }, link: LINK }))
      .toBe(["Otto: URGENT - Claire wants you", "", "No hot water", "", `Call back: ${LINK}`].join("\n"));
    // A real problem beats the ask; the place and the time follow it.
    expect(ownerCallSms({ call: { fields: { ...fields, humanRequested: true }, emergency: null }, callerQuote: "Can I talk to the owner?", wants: "Wants someone today", link: LINK }))
      .toBe(["Otto: URGENT - Maria wants you", "", "No hot water since this morning", "41 Palm Ave, Sarasota", "Wants someone today", "", `Call back: ${LINK}`].join("\n"));
    // Nothing known: still says who and links the call.
    expect(ownerCallSms({ call: { fields: { ...asked, callerName: null }, emergency: null }, link: LINK }))
      .toBe(["Otto: URGENT - a caller wants you", "", `Call back: ${LINK}`].join("\n"));
    // A problem that is itself the ask is shown as the caller's words.
    expect(ownerCallSms({ call: { fields: { ...asked, problemDescription: "I want to talk to the owner" }, emergency: null }, link: LINK }))
      .toBe(["Otto: URGENT - Claire wants you", "", '"I want to talk to the owner"', "", `Call back: ${LINK}`].join("\n"));
  });

  it("emergency: EMERGENCY, what and where, then Call now; other emergencies read URGENT", () => {
    const dana = { ...fields, callerName: "Dana", problemDescription: "Smells gas in the kitchen", address: "8 Bay St, Venice, FL 34285" };
    expect(ownerCallSms({ call: { fields: dana, emergency: gasLeak }, link: LINK }))
      .toBe(["Otto: EMERGENCY - gas leak at Dana's", "", "Smells gas in the kitchen", "8 Bay St, Venice", "", `Call now: ${LINK}`].join("\n"));
    expect(ownerCallSms({ call: { fields: { ...dana, callerName: null }, emergency: { ...gasLeak, evidence: ["possible carbon monoxide exposure"] } }, link: LINK }))
      .toBe(["Otto: EMERGENCY - carbon monoxide", "", "Smells gas in the kitchen", "8 Bay St, Venice", "", `Call now: ${LINK}`].join("\n"));
    expect(ownerCallSms({ call: { fields: { ...fields, problemDescription: "Furnace out, baby at home" }, emergency: noHeat }, wants: "Wants someone today", link: LINK }))
      .toBe(["Otto: URGENT - no heat at Maria's", "", "Furnace out, baby at home", "41 Palm Ave, Sarasota", "Wants someone today", "", `Call back: ${LINK}`].join("\n"));
    // The owner's own emergency words, and no evidence at all.
    expect(ownerCallSms({ call: { fields, emergency: { ...noHeat, evidence: ["configured keyword: no hot water"] } }, link: LINK }).split("\n")[0]).toBe("Otto: URGENT - no hot water at Maria's");
    expect(ownerCallSms({ call: { fields, emergency: { ...gasLeak, evidence: [] } }, link: LINK }).split("\n")[0]).toBe("Otto: EMERGENCY - safety risk at Maria's");
    // An emergency outranks the caller asking for the owner.
    expect(ownerCallSms({ call: { fields: { ...dana, humanRequested: true }, emergency: gasLeak }, callerQuote: "Get me the owner", link: LINK }).split("\n")[0]).toBe("Otto: EMERGENCY - gas leak at Dana's");
  });

  it("line 2 never repeats the headline, and an ask for the owner told about the caller is dropped like the caller's own (review)", () => {
    // (a) The problem in the headline's words, give or take "possible", "reported" and a full stop.
    expect(ownerCallSms({ call: { fields: { ...fields, problemDescription: "No heat." }, emergency: noHeat }, link: LINK }))
      .toBe(["Otto: URGENT - no heat at Maria's", "", "41 Palm Ave, Sarasota", "", `Call back: ${LINK}`].join("\n"));
    expect(ownerCallSms({ call: { fields: { ...fields, problemDescription: "Possible gas leak" }, emergency: gasLeak }, link: LINK }))
      .toBe(["Otto: EMERGENCY - gas leak at Maria's", "", "41 Palm Ave, Sarasota", "", `Call now: ${LINK}`].join("\n"));
    expect(ownerCallSms({ call: { fields: { ...fields, problemDescription: "Reported gas leak!" }, emergency: gasLeak }, link: LINK }).split("\n")[2]).toBe("41 Palm Ave, Sarasota");
    // A problem that says more stays.
    expect(ownerCallSms({ call: { fields: { ...fields, problemDescription: "Possible gas leak in the garage" }, emergency: gasLeak }, link: LINK }).split("\n")[2]).toBe("Possible gas leak in the garage");
    // And the end of the call doesn't send the headline back as news.
    const gas = { ...fields, problemDescription: "Possible gas leak", address: null };
    expect(ownerCallNews({ call: { fields: gas, emergency: gasLeak }, told: ownerCallSms({ call: { fields: gas, emergency: gasLeak }, link: LINK }) })).toBeNull();
    const cold = { ...fields, problemDescription: "No heat.", address: null };
    expect(ownerCallNews({ call: { fields: cold, emergency: noHeat }, told: ownerCallSms({ call: { fields: cold, emergency: noHeat }, link: LINK }) })).toBeNull();

    // (b) "Caller wants to speak with the owner": the ask goes, what it's about stays.
    const asked = { ...fields, callerName: "Claire", address: null, humanRequested: true };
    expect(ownerCallSms({ call: { fields: { ...asked, problemDescription: "Caller wants to speak with the owner about a quote" }, emergency: null }, link: LINK }))
      .toBe(["Otto: URGENT - Claire wants you", "", "About a quote", "", `Call back: ${LINK}`].join("\n"));
    expect(ownerCallSms({ call: { fields: { ...asked, problemDescription: "Customer would like to talk to Brock regarding the bill" }, emergency: null }, link: LINK }).split("\n")[2]).toBe("Regarding the bill");
    // Only the ask: nothing under the headline, and never quoted as if the caller said it.
    expect(ownerCallSms({ call: { fields: { ...asked, problemDescription: "Caller wants to talk to someone." }, emergency: null }, link: LINK }))
      .toBe(["Otto: URGENT - Claire wants you", "", `Call back: ${LINK}`].join("\n"));
    expect(ownerCallSms({ call: { fields: { ...asked, problemDescription: "Caller asked to speak with Brock" }, emergency: null }, callerQuote: "Is Brock there?", link: LINK }).split("\n")[2]).toBe('"Is Brock there?"');
    // The end of the call: only what's new, never the ask told back.
    const told = ownerCallSms({ call: { fields: { ...asked, problemDescription: "" }, emergency: null }, callerQuote: "May I please speak to Brock?", link: LINK });
    const update = (problemDescription: string) => {
      const news = ownerCallNews({ call: { fields: { ...asked, problemDescription }, emergency: null }, told });
      return news && ownerCallUpdateSms({ call: { fields: asked }, news, toldKind: "owner", link: LINK }).split("\n")[0];
    };
    expect(update("Caller wants to speak with the owner, wants a quote")).toBe("Otto: Claire's call ended - wants a quote");
    expect(update("Caller wants to speak with the owner about a quote")).toBe("Otto: Claire's call ended - about a quote");
    expect(update("Caller wants to speak with the owner")).toBeNull();
    expect(update("She wanted to talk to Brock.")).toBeNull();
    // Someone else entirely is not an ask for the owner.
    expect(update("Wants to talk to her insurance first")).toBe("Otto: Claire's call ended - wants to talk to her insurance first");
  });

  it("an ask told about the caller keeps the rest of what was said with it (Codex review)", () => {
    const asked = { ...fields, callerName: "Claire", address: null, humanRequested: true };
    const line2 = (problemDescription: string, callerQuote?: string) => ownerCallSms({ call: { fields: { ...asked, problemDescription }, emergency: null }, ...(callerQuote ? { callerQuote } : {}), link: LINK }).split("\n")[2];
    expect(line2("Caller wants to talk to the owner and has no hot water")).toBe("Has no hot water");
    expect(line2("Caller wants to speak with the owner to schedule a repair")).toBe("To schedule a repair");
    expect(line2("No hot water and caller wants to talk to the owner")).toBe("No hot water");
    expect(line2("Caller wants to talk to the owner please")).toBe(`Call back: ${LINK}`);
    // The caller's own words are still quoted when nothing else is known.
    expect(line2("I want to talk to Brock")).toBe('"I want to talk to Brock"');
    // Not wanting the owner is not an ask (second Codex review).
    expect(line2("Caller does not want to talk to the owner about the billing dispute")).toBe("Caller does not want to talk to the owner about the billing dispute");
    expect(line2("She doesn't want to speak with Brock, just a quote")).toBe("She doesn't want to speak with Brock, just a quote");
    const told = ownerCallSms({ call: { fields: { ...asked, problemDescription: "" }, emergency: null }, callerQuote: "Can I talk to the owner?", link: LINK });
    const news = ownerCallNews({ call: { fields: { ...asked, problemDescription: "Caller wants to talk to the owner and has no hot water" }, emergency: null }, told })!;
    expect(ownerCallUpdateSms({ call: { fields: asked }, news, toldKind: "owner", link: LINK }).split("\n")[0]).toBe("Otto: Claire's call ended - has no hot water");
  });

  it("a placeholder is not a name:\"Unknown caller\", \"Caller\" and \"Not provided\" read as no name (review)", () => {
    const placeholders = ["Unknown caller", "Caller", "Not provided", "unknown", "UNKNOWN", "N/A", "n/a", "NA", "None", "Anonymous", "No name", "no name given", "Name not provided", "Not given", "The caller", "Customer", "Unknown name", "Private caller", "Blocked", "Restricted", "-", "?", "null", "undefined", "Unknown Caller.", "Unknown caller 941-555-0123"];
    for (const callerName of placeholders) {
      expect(callerFirstName(callerName), callerName).toBeNull();
      expect(ownerCallSms({ call: { fields: { ...fields, callerName }, emergency: null }, link: LINK }).split("\n")[0], callerName).toBe("Otto: New call");
    }
    expect(ownerCallSms({ call: { fields: { ...fields, callerName: "Unknown caller", humanRequested: true }, emergency: null }, link: LINK }).split("\n")[0]).toBe("Otto: URGENT - a caller wants you");
    expect(customerTextFailedSms({ fields: { ...fields, callerName: "Not provided" } }, LINK).split("\n")[0]).toBe("Otto: A caller didn't get our text");
    expect(voicemailSms({ callerName: "Caller", transcript: null, transcribed: false, link: LINK }).split("\n")[0]).toBe("Otto: New voicemail");
    // Real names stay, even ones that start like a placeholder.
    for (const [name, first] of [["Callie Nguyen", "Callie"], ["Nona Price", "Nona"], ["Una", "Una"], ["Noel", "Noel"]] as const) expect(callerFirstName(name), name).toBe(first);
  });

  it("booked by Otto: Booked, who and when, then Details", () => {
    expect(ownerCallSms({ call, booked: "Tue 10am", wants: "Wants Tue 10am", link: LINK }))
      .toBe(["Otto: Booked - Maria, Tue 10am", "", "No hot water since this morning", "41 Palm Ave, Sarasota", "", `Details: ${LINK}`].join("\n"));
  });

  it("nothing usable: Call ended, then See the call (walk 12: \"Missed call\" read as Otto not answering)", () => {
    const empty = { ...fields, callerName: null, problemDescription: "", address: null };
    expect(ownerCallSms({ call: { fields: empty, emergency: null }, link: LINK })).toBe(["Otto: Call ended - no details left", "", `See the call: ${LINK}`].join("\n"));
    expect(ownerCallSms({ call: { fields: { ...empty, callerName: "Maria" }, emergency: null }, link: LINK })).toBe(["Otto: Call ended - Maria left no details", "", `See the call: ${LINK}`].join("\n"));
    // Otto answered: never "Missed call", and never a claim that they hung up (the call may have dropped).
    expect(ownerCallSms({ call: { fields: empty, emergency: null, qualityFlags: ["call_ended_without_final_provider_payload"] }, link: LINK })).not.toMatch(/missed|hung up/i);
  });

  it("end of an urgent call: only what's new, worded as an update", () => {
    const asked = { ...fields, callerName: "Claire", problemDescription: "", address: null, humanRequested: true };
    const told = ownerCallSms({ call: { fields: asked, emergency: null }, callerQuote: "May I please speak to Brock?", link: LINK });
    const ended = { ...asked, callerName: "Claire Dunn", problemDescription: "Wants a quote for a water heater", address: "12 Gulf Dr, Venice, FL 34285" };
    const news = ownerCallNews({ call: { fields: ended, emergency: null }, told })!;
    expect(news).toEqual({ problem: "Wants a quote for a water heater", place: "12 Gulf Dr, Venice", when: null });
    expect(ownerCallUpdateSms({ call: { fields: ended }, news, toldKind: "owner", link: LINK }))
      .toBe(["Otto: Claire's call ended - wants a quote for a water heater", "", "12 Gulf Dr, Venice", "", `See the call: ${LINK}`].join("\n"));
    // Only the place is new, and there's no name: it says which alert it follows.
    const dana = { ...fields, callerName: null, problemDescription: "Smells gas in the kitchen", address: null };
    const emergencyTold = ownerCallSms({ call: { fields: dana, emergency: gasLeak }, link: LINK });
    const placeOnly = ownerCallNews({ call: { fields: { ...dana, address: "8 Bay St, Venice, FL" }, emergency: gasLeak }, told: emergencyTold })!;
    expect(ownerCallUpdateSms({ call: { fields: dana }, news: placeOnly, toldKind: "emergency", link: LINK }))
      .toBe(["Otto: Emergency call ended", "", "8 Bay St, Venice", "", `See the call: ${LINK}`].join("\n"));
    // Nothing new (the same problem, the ask again, the quote again): no second text.
    expect(ownerCallNews({ call: { fields: dana, emergency: gasLeak }, told: emergencyTold })).toBeNull();
    expect(ownerCallNews({ call: { fields: asked, emergency: null }, told })).toBeNull();
    expect(ownerCallNews({ call: { fields: { ...asked, problemDescription: "Can I talk to the owner please" }, emergency: null }, told })).toBeNull();
    expect(ownerCallNews({ call: { fields: { ...asked, problemDescription: "May I please speak to Brock? It's Claire" }, emergency: null }, told })).toBeNull();
    // The ask said again with something new: only the new part is news (review: a quote request was dropped).
    expect(ownerCallNews({ call: { fields: { ...asked, problemDescription: "I want to talk to the owner; I need a water-heater quote" }, emergency: null }, told })?.problem).toBe("I need a water-heater quote");
    expect(ownerCallNews({ call: { fields: { ...asked, problemDescription: "May I please speak to Brock? I need a quote for a water heater" }, emergency: null }, told })?.problem).toBe("I need a quote for a water heater");
    // What the ask is about stays (second review).
    const about = { ...asked, problemDescription: "Can I talk to the owner about a leaking water heater?" };
    expect(ownerCallSms({ call: { fields: about, emergency: null }, link: LINK }).split("\n")[2]).toBe("About a leaking water heater");
    const aboutNews = ownerCallNews({ call: { fields: about, emergency: null }, told })!;
    expect(ownerCallUpdateSms({ call: { fields: about }, news: aboutNews, toldKind: "owner", link: LINK }).split("\n")[0]).toBe("Otto: Claire's call ended - about a leaking water heater");
    // A problem the alert already showed, past the ask, is not news.
    const toldProblem = ownerCallSms({ call: { fields: { ...asked, problemDescription: "Can I talk to the owner? AC out. Water leaking" }, emergency: null }, link: LINK });
    expect(toldProblem.split("\n")[2]).toBe("AC out, Water leaking");
    expect(ownerCallNews({ call: { fields: { ...asked, problemDescription: "Can I talk to the owner? AC out. Water leaking" }, emergency: null }, told: toldProblem })).toBeNull();
    expect(ownerCallNews({ call: { fields: { ...dana, problemDescription: "Smells gas in the kitchen. Can I talk to the owner" }, emergency: gasLeak }, told: ownerCallSms({ call: { fields: { ...dana, problemDescription: "Smells gas in the kitchen. Can I talk to the owner" }, emergency: gasLeak }, link: LINK }) })).toBeNull();
    // A time is news too.
    expect(ownerCallNews({ call: { fields: asked, emergency: null }, wants: "Wants Tue 10am", told })).toEqual({ problem: null, place: null, when: "Wants Tue 10am" });
  });

  it("voicemail/recap/callback texts: blank line after headline and before link", () => {
    const at = new Date("2026-11-30T12:05:00Z");
    const texts = [
      dailyRecapSms({ callsToReturn: 3, urgent: 1, visitsBooked: 2, link: APP, now: at, timeZone: "America/New_York" }),
      voicemailSms({ callerName: "Maria Gonzalez", transcript: "AC is out, please call me back.", transcribed: true, link: LINK }),
      voicemailSms({ callerName: null, transcript: null, transcribed: false, note: "Plan paused: update billing", link: LINK }),
      customerTextFailedSms(call, LINK),
    ];
    for (const text of texts) {
      const lines = text.split("\n");
      expect(lines[1], text).toBe("");
      expect(lines.at(-2), text).toBe("");
      expect(lines.at(-1)).toMatch(/^[A-Za-z ]+: https:\/\//);
    }
  });

  it("morning recap, customer text failed, line live and voicemail", () => {
    const at = new Date("2026-11-30T12:05:00Z"); // 7:05 AM in New York
    const tz = "America/New_York";
    expect(dailyRecapSms({ callsToReturn: 3, urgent: 1, visitsBooked: 2, link: APP, now: at, timeZone: tz }))
      .toBe(["Otto: Your morning recap", "", "3 to call back (1 urgent)", "2 visits in the next 24 hrs", "", `Open Otto: ${APP}`].join("\n"));
    expect(dailyRecapSms({ callsToReturn: 0, urgent: 0, visitsBooked: 0, link: APP, now: at, timeZone: tz }))
      .toBe(["Otto: Your morning recap", "", "Nothing to call back", "No visits in the next 24 hrs", "", `Open Otto: ${APP}`].join("\n"));
    expect(dailyRecapSms({ callsToReturn: 1, urgent: 0, visitsBooked: 1, link: APP, now: new Date("2026-11-30T19:00:00Z"), timeZone: tz }))
      .toBe(["Otto: Your daily recap", "", "1 to call back", "1 visit in the next 24 hrs", "", `Open Otto: ${APP}`].join("\n"));

    expect(customerTextFailedSms(call, LINK)).toBe(["Otto: Maria didn't get our text", "", `Call them back: ${LINK}`].join("\n"));
    expect(customerTextFailedSms({ fields: { ...fields, callerName: null } }, LINK)).toBe(["Otto: A caller didn't get our text", "", `Call them back: ${LINK}`].join("\n"));
    expect(customerTextFailedSms(call, null)).toBe("Otto: Maria didn't get our text\n\nCall them back from the Call Otto app");

    // Headline, a blank line, what happened, then the one step left with the link straight to it. "Finish forwarding",
    // never "forward missed calls" (the owner may pick every call), and a name too long to fit is left out, never cut
    // mid-sentence with "..." (walk 12: "Otto: Suncoast Heating... is set up.").
    expect(lineLiveSms("Suncoast Heating", START)).toBe(["Otto: Your Otto line is ready", "", "Suncoast Heating is set up.", "", `Finish forwarding: ${START}`].join("\n"));
    expect(lineLiveSms("Call 941-555-0100 Plumbing", START).split("\n")[2]).toBe("Call (number) Plumbing is set up.");
    expect(lineLiveSms("", START).split("\n")[2]).toBe("Your shop is set up.");
    const long = lineLiveSms("Suncoast Heating, Cooling & Plumbing", START);
    expect(long.split("\n")[2]).toBe("Your shop is set up.");
    expect(long).not.toContain("...");
    expect(long).not.toMatch(/missed calls/);

    expect(voicemailSms({ callerName: "Maria Gonzalez", transcript: "AC is out, please call me back.", transcribed: true, note: pausedVoicemailNote(forwardingStopCode("verizon")), link: LINK }))
      .toBe(["Otto: New voicemail - Maria", "", '"AC is out, please call me back"', "Plan paused: update billing, or dial *73 to stop forwarding", "", `Call back: ${LINK}`].join("\n"));
    expect(voicemailSms({ callerName: null, transcript: "“AC is out”, call me at 941 555 0123…", transcribed: true, link: LINK }))
      // It trailed off in its only sentence, so nothing is quoted (Codex on #183: never a cut inside a sentence).
      .toBe(["Otto: New voicemail", "", DETAILS_IN_THE_CALL, "", `Call back: ${LINK}`].join("\n"));
    expect(voicemailSms({ callerName: null, transcript: null, transcribed: true, link: LINK })).toBe(["Otto: New voicemail", "", "No words we could make out", "", `Call back: ${LINK}`].join("\n"));
    expect(voicemailSms({ callerName: "941 555 0123", transcript: null, transcribed: false, note: pausedVoicemailNote(forwardingStopCode(null)), link: LINK }))
      .toBe(["Otto: New voicemail", "", "We couldn't transcribe it", "Plan paused: update billing, or turn off call forwarding", "", `Call back: ${LINK}`].join("\n"));
    expect(pausedVoicemailNote(forwardingStopCode("gsm"))).toBe("Plan paused: update billing, or dial ##002# to stop forwarding");
  });

  it("every template is GSM-7, has no phone number, and fits two segments with the STOP line at its longest", () => {
    const longest: CollectedCallFields = {
      ...fields,
      callerName: "Bartholomewalexanderson Smith",
      problemDescription: "Upstairs unit blowing warm air since Tuesday, thermostat says “cool” — maybe refrigerant, call 941-555-0123",
      address: "12345 North Tamiami Trail Extension Unit 4B, North Port Charlotte Village, FL 34287",
      humanRequested: true,
    };
    const lifeSafety: EmergencyDecision = { ...gasLeak, evidence: ["model judgment: water coming through the ceiling onto the electrical panel"] };
    const quote = "Could I please speak with the owner right now, it’s about the bill from 941-555-0123 and the leak";
    const told = ownerCallSms({ call: { fields: { ...longest, problemDescription: "", address: null }, emergency: null }, callerQuote: quote, link: LONGEST_LINK });
    const news = ownerCallNews({ call: { fields: longest, emergency: null }, booked: "Dec 14 10:30am", told })!;
    const templates: Record<string, string> = {
      newCall: ownerCallSms({ call: { fields: { ...longest, humanRequested: false }, emergency: null }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      owner: ownerCallSms({ call: { fields: longest, emergency: null }, callerQuote: quote, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      ownerQuote: told,
      emergency: ownerCallSms({ call: { fields: longest, emergency: lifeSafety }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      urgent: ownerCallSms({ call: { fields: longest, emergency: noHeat }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      booked: ownerCallSms({ call: { fields: { ...longest, humanRequested: false }, emergency: null }, booked: "Dec 14 10:30am", link: LONGEST_LINK }),
      missed: ownerCallSms({ call: { fields: { ...longest, humanRequested: false, problemDescription: "", address: null }, emergency: null }, link: LONGEST_LINK }),
      update: ownerCallUpdateSms({ call: { fields: longest }, news, toldKind: "owner", link: LONGEST_LINK }),
      recap: dailyRecapSms({ callsToReturn: 120, urgent: 45, visitsBooked: 30, link: LONGEST_LINK, now: new Date("2026-12-01T14:05:00.000Z"), timeZone: "America/New_York" }),
      customerTextFailed: customerTextFailedSms({ fields: longest }, LONGEST_LINK),
      lineLive: lineLiveSms("Toto’s Tomatoes & Sons Plumbing, Heating and Air Conditioning", LONGEST_LINK),
      voicemail: voicemailSms({ callerName: longest.callerName, transcript: `${longest.problemDescription} ${longest.problemDescription}`, transcribed: true, note: pausedVoicemailNote("##002#"), link: LONGEST_LINK }),
    };
    expect(news.when).toBe("Booked Dec 14 10:30am");
    for (const [name, text] of Object.entries(templates)) expectSendable(text, name);
    // With the short link a typical new call is one segment, and stays one with its STOP line when it is a little shorter.
    expectSendable(ownerCallSms({ call, wants: "Wants someone today", link: LINK }));
    expect(segments(withOwnerSmsCompliance(ownerCallSms({ call: { fields: { ...fields, problemDescription: "AC not cooling" }, emergency: null }, wants: "Wants someone today", link: LINK }), true))).toBe(1);
    expect(segments(withOwnerSmsCompliance(lineLiveSms("Toto’s Tomatoes & Sons Plumbing, Heating and Air Conditioning", START), true))).toBe(1);
    expect(lineLiveSms("Toto’s Tomatoes & Sons Plumbing, Heating and Air Conditioning", START).split("\n").slice(0, 3)).toEqual(["Otto: Your Otto line is ready", "", "Your shop is set up."]);
    // The longest name that is still said fits one segment with the STOP line too.
    expect(segments(withOwnerSmsCompliance(lineLiveSms("x".repeat(LINE_LIVE_NAME_MAX), START), true))).toBe(1);
    expect(gsm7("75¢ “quote” – Ñandú")).toBe('75 "quote" - Nandu');
    expect(callerFirstName("  josé  maría lópez ")).toBe("jose");
    expect(streetAndCity("")).toBeNull();
  });

  it("drops a phone number the caller said from the problem and the address", () => {
    const said = { ...fields, problemDescription: "Leak, call me at 929-555-0123", address: "Apt 2, call (929) 555-0188 at gate, Sarasota" };
    const text = ownerCallSms({ call: { fields: said, emergency: null }, link: LINK });
    expect(text.split("\n").slice(0, 4)).toEqual(["Otto: New call - Maria", "", "Leak, call me at (number)", "Apt 2, call (number) at gate"]);
    expectSendable(text);
  });

  it("drops seven to nine digits in any grouping of spaces, dashes and dots, at write time and at send time (review: odd groupings got through)", async () => {
    const shapes = ["555 01 23", "55 50 123", "5 55 0123", "12 34 567", "5555-0123", "9415 5501", "941 555 012", "5555.0123", "55-50-123", "941 55 501"];
    for (const shape of shapes) {
      expect(withoutPhoneNumbers(`Leak, call me at ${shape} please`), shape).toBe("Leak, call me at (number) please");
      expect(withoutPhoneNumbers(shape), shape).toBe("(number)");
    }
    const text = ownerCallSms({ call: { fields: { ...fields, problemDescription: "Leak, call me at 555 01 23 please" }, emergency: null }, link: LINK });
    expect(text.split("\n")[2]).toBe("Leak, call me at (number) please");
    expectSendable(text);
    // At send time: the one scrub every text passes (TelnyxSmsAdapter), whoever wrote the text.
    const sent: string[] = [];
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push((JSON.parse(String(init!.body)) as { text: string }).text);
      return new Response(JSON.stringify({ data: { id: `message-${sent.length}` } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const adapter = new TelnyxSmsAdapter({ apiKey: "synthetic-key", fromNumber: "+15555550199", founderFromNumber: "+15555550198", textingApproved: true, resolveDestination: async () => "+15555550100", keepLinks: ["https://callotto.co"], fetcher });
    const at = "2026-11-30T12:00:00.000Z";
    await adapter.send({ id: randomUUID(), tenantId: "demo", callId: null, channel: "sms", destinationRef: "owner-primary", body: `Otto: New call - Maria\nLeak, call 5555-0123 or 9415 5501\n\nCall back: ${LINK}`, priority: "normal", state: "pending", attempts: 2, nextAttemptAt: at, idempotencyKey: "k", providerReceipt: null, lastError: null, createdAt: at, sentAt: null });
    expect(sent).toEqual([`Otto: New call - Maria\nLeak, call (number) or (number)\n\nCall back: ${LINK}`]);
    // Still kept: street and suite numbers, prices and quotes, dates and times, ZIP and ZIP+4.
    const kept = [
      "2100 Main St", "Suite 300 2100 Main St", "1200 2100 34th St", "Unit 4500 2100 Main St", "PO Box 1200 34236", "41 Palm Ave, Sarasota, FL 34236-1234", "FL 34236",
      "$450-1200", "quote was 450-1200", "$4500-12000", "quote was 4500-12000", "4500-12000 dollars", "$12500.00",
      "11-30-2026", "11.30.2026", "2026-11-30", "11/30/2026 9:00 - 11:00", "9:00 - 11:00", "Booked 11/30 9:00", "$149.00 by 11-30-2026 at 10:30",
    ];
    for (const value of kept) expect(withoutPhoneNumbers(value), value).toBe(value);
  });

  it("writes times short, in the shop's timezone, by weekday: never today or tomorrow, which go stale on a lock screen", () => {
    const now = new Date("2026-11-23T15:00:00Z"); // Monday 10 AM in New York
    const tz = "America/New_York";
    expect(shortWhen("2026-11-23T20:00:00Z", now, tz)).toBe("Mon 3pm");
    expect(shortWhen("2026-11-24T15:00:00Z", now, tz)).toBe("Tue 10am");
    expect(shortWhen("2026-11-24T15:30:00Z", now, tz)).toBe("Tue 10:30am");
    expect(shortWhen("2026-11-25T19:00:00Z", now, tz)).toBe("Wed 2pm");
    expect(shortWhen("2026-11-29T19:00:00Z", now, tz)).toBe("Sun 2pm");
    // A week out says the date, so "Mon" never means next Monday.
    expect(shortWhen("2026-11-30T15:00:00Z", now, tz)).toBe("Nov 30 10am");
    expect(shortWhen("2026-12-04T17:00:00Z", now, tz)).toBe("Dec 4 12pm");
    // The shop's day, not the server's: 8 PM Monday in Los Angeles is Tuesday in UTC.
    expect(shortWhen("2026-11-24T04:00:00Z", new Date("2026-11-23T20:00:00Z"), "America/Los_Angeles")).toBe("Mon 8pm");
    expect(ownerCallSms({ call: { fields, emergency: null }, booked: shortWhen("2026-11-24T16:00:00Z", now, tz), link: LINK }).split("\n")[0]).toBe("Otto: Booked - Maria, Tue 11am");
  });

  it("push and email carry the same words", () => {
    const text = ownerCallSms({ call: { fields: { ...fields, humanRequested: true }, emergency: null }, wants: "Wants someone today", link: LINK });
    expect(ownerCallPushMessage(text, "11111111-1111-4111-8111-111111111111", true)).toEqual({
      title: "URGENT - Maria wants you", body: "No hot water since this morning · 41 Palm Ave, Sarasota · Wants someone today",
      url: "/app/calls/11111111-1111-4111-8111-111111111111", tag: "call:11111111-1111-4111-8111-111111111111", urgent: true,
    });
    const email = ownerCallEmail(text, "https://callotto.co/app/settings", [{ question: "Gate code", answer: "Ask at the desk" }]);
    expect(email.split("\n")).toEqual([
      "Subject: Otto: URGENT - Maria wants you", "",
      "URGENT - Maria wants you", "", "No hot water since this morning", "41 Palm Ave, Sarasota", "Wants someone today", "Gate code: Ask at the desk", "",
      `Call back: ${LINK}`, "", "Change your call alerts in Settings: https://callotto.co/app/settings",
    ]);
  });
});

/** A shop with the owner app and texts on, at a clock the test moves. */
async function ownerShop(options: { ownerEmailAvailable?: boolean } = {}) {
  const store = new InMemoryStore();
  const tenantId = `shop_${randomUUID().slice(0, 8)}`;
  let now = new Date("2026-01-15T14:00:00.000Z");
  const clock = { now: () => now };
  await store.createOwnerWorkspace({
    account: { id: randomUUID(), tenantId, email: "owner@example.test", displayName: "Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() },
    config: { ...createDemoConfig(tenantId), businessName: "Suncoast Heating", timezone: "America/New_York", ownerNotificationRefs: ["owner-primary"], ownerRealtimeSmsEnabled: true },
    ownerPhone: "+15555550100",
  });
  const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example", { ownerEmailAvailable: options.ownerEmailAvailable ?? false });
  const texts = (callId: string) => [...store.notifications.values()].filter((item) => item.channel === "sms" && item.callId === callId).map((item) => item.body);
  const finish = (providerCallId: string, extra: Partial<CollectedCallFields>, transcript = "Synthetic") => service.finalize({
    webhookEventId: `end:${providerCallId}`, tenantId, providerCallId, fromNumber: "+15555550142", startedAt: "2026-01-15T13:55:00.000Z", endedAt: now.toISOString(), durationSeconds: 95,
    fields: { ...fields, ...extra }, transcript, recordingUrl: null, consentState: "disclosed",
  });
  return { store, tenantId, service, clock, texts, finish, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}
const SHORT = String.raw`https:\/\/front-office\.example\/c\/[0-9A-Za-z]{10}`;
/** A call text's lines as a pattern: the blank line after the headline is added here (a missed call's text has only that one). */
const lines = (...parts: string[]) => new RegExp(`^${(parts[1] === "" ? parts : [parts[0], "", ...parts.slice(1)]).join("\\n")}$`);

describe("one call, one text", () => {
  const asked = { callerName: "Claire", problemDescription: "", address: null, humanRequested: true };

  it("the urgent alert goes out at once; the end of the call adds only what's new, as an update", async () => {
    const shop = await ownerShop({ ownerEmailAvailable: true });
    await shop.service.queueHumanHandoff({ tenantId: shop.tenantId, providerCallId: "ask-1", fromNumber: "+15555550142", callerName: "Claire", callerQuote: "May I please speak to Brock?", reason: "explicit_request" });
    const call = (await shop.store.getCallByProviderId("ask-1"))!;
    expect(shop.texts(call.id)).toHaveLength(1);
    expect(shop.texts(call.id)[0]).toMatch(lines("Otto: URGENT - Claire wants you", '"May I please speak to Brock\\?"', "", `Call back: ${SHORT}`));
    await shop.finish("ask-1", { ...asked, callerName: "Claire Dunn", problemDescription: "Wants a quote for a water heater", address: "12 Gulf Dr, Venice, FL 34285" });
    const sent = shop.texts(call.id);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatch(lines("Otto: Claire's call ended - wants a quote for a water heater", "12 Gulf Dr, Venice", "", `See the call: ${SHORT}`));
    // The email follows the same rule: the alert, then the update.
    const emails = [...shop.store.notifications.values()].filter((item) => item.channel === "email" && item.callId === call.id);
    expect(emails.map((item) => item.body.split("\n")[0])).toEqual(["Subject: Otto: URGENT - Claire wants you", "Subject: Otto: Claire's call ended - wants a quote for a water heater"]);
    for (const text of sent) expectSendable(text);
  });

  it("an urgent call that ends with nothing new sends nothing more, by text, email or push", async () => {
    const shop = await ownerShop({ ownerEmailAvailable: true });
    await shop.service.queueHumanHandoff({ tenantId: shop.tenantId, providerCallId: "ask-2", fromNumber: "+15555550142", callerName: "Claire", callerQuote: "May I please speak to Brock?", reason: "explicit_request" });
    const ended = await shop.finish("ask-2", asked);
    expect(shop.texts(ended.id)).toHaveLength(1);
    expect([...shop.store.notifications.values()].filter((item) => item.callId === ended.id && item.idempotencyKey.startsWith("call-summary:"))).toEqual([]);
    expect(ended.outcome).toBe("handoff_queued");
    // A replayed end of call changes nothing.
    await shop.finish("ask-2", asked);
    expect(shop.texts(ended.id)).toHaveLength(1);
  });

  it("the same for an emergency alert: nothing repeated, only the place it learned", async () => {
    const shop = await ownerShop();
    await shop.service.triageCall({ tenantId: shop.tenantId, providerCallId: "gas-1", fromNumber: "+15555550142", callerName: "Dana", problemDescription: "I smell gas in the kitchen" });
    const call = (await shop.store.getCallByProviderId("gas-1"))!;
    expect(shop.texts(call.id)).toHaveLength(1);
    expect(shop.texts(call.id)[0]).toMatch(lines("Otto: EMERGENCY - gas leak at Dana's", "I smell gas in the kitchen", "", `Call now: ${SHORT}`));
    await shop.finish("gas-1", { callerName: "Dana", problemDescription: "I smell gas in the kitchen", address: "8 Bay St, Venice, FL 34285" }, "I smell gas in the kitchen");
    expect(shop.texts(call.id)).toHaveLength(2);
    expect(shop.texts(call.id)[1]).toMatch(lines("Otto: Dana's call ended", "8 Bay St, Venice", "", `See the call: ${SHORT}`));

    await shop.service.triageCall({ tenantId: shop.tenantId, providerCallId: "gas-2", fromNumber: "+15555550142", callerName: "Dana", problemDescription: "I smell gas in the kitchen" });
    const quiet = await shop.finish("gas-2", { callerName: "Dana", problemDescription: "I smell gas in the kitchen", address: null }, "I smell gas in the kitchen");
    expect(shop.texts(quiet.id)).toHaveLength(1);
  });

  it("never drops an alert that matters: an emergency after the ask for the owner goes out at once, once", async () => {
    const shop = await ownerShop();
    await shop.service.queueHumanHandoff({ tenantId: shop.tenantId, providerCallId: "both", fromNumber: "+15555550142", callerName: "Claire", callerQuote: "Can I talk to the owner?", reason: "explicit_request" });
    await shop.service.triageCall({ tenantId: shop.tenantId, providerCallId: "both", fromNumber: "+15555550142", problemDescription: "Now I smell gas by the water heater" });
    // request_human again for the same emergency, and another triage: no repeat.
    await shop.service.queueHumanHandoff({ tenantId: shop.tenantId, providerCallId: "both", fromNumber: "+15555550142", reason: "emergency" });
    await shop.service.triageCall({ tenantId: shop.tenantId, providerCallId: "both", fromNumber: "+15555550142", problemDescription: "Now I smell gas by the water heater" });
    const call = (await shop.store.getCallByProviderId("both"))!;
    const sent = shop.texts(call.id);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(/^Otto: URGENT - Claire wants you\n\n"Can I talk to the owner\?"\n\n/);
    expect(sent[1]).toMatch(lines("Otto: EMERGENCY - gas leak at Claire's", "Now I smell gas by the water heater", "", `Call now: ${SHORT}`));
    expect([...shop.store.notifications.values()].filter((item) => item.callId === call.id && item.channel === "sms").every((item) => item.priority === "high")).toBe(true);
    await shop.finish("both", { callerName: "Claire", problemDescription: "Now I smell gas by the water heater", address: null, humanRequested: true }, "Now I smell gas by the water heater");
    expect(shop.texts(call.id)).toHaveLength(2);
  });

  it("a call the transcript shows was an emergency gets the full emergency text at its end, even after an ask for the owner", async () => {
    const shop = await ownerShop();
    await shop.service.queueHumanHandoff({ tenantId: shop.tenantId, providerCallId: "late-gas", fromNumber: "+15555550142", callerName: "Claire", callerQuote: "Can I talk to the owner?", reason: "explicit_request" });
    const ended = await shop.finish("late-gas", { ...asked, problemDescription: "Water heater issue" }, "Caller: Can I talk to the owner? Also I smell gas near the water heater.");
    expect(ended.emergency?.severity).toBe("life_safety");
    const sent = shop.texts(ended.id);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatch(lines("Otto: EMERGENCY - gas leak at Claire's", "Water heater issue", "", `Call now: ${SHORT}`));
  });

  it("a retry after a failure part-way through an alert queues the copies still missing, never a second alert", async () => {
    const shop = await ownerShop({ ownerEmailAvailable: true });
    const enqueue = shop.store.enqueueNotification.bind(shop.store);
    let failed = false;
    shop.store.enqueueNotification = async (notification) => {
      if (notification.channel === "sms" && !failed) { failed = true; throw new Error("outbox unavailable"); }
      return enqueue(notification);
    };
    const ask = { tenantId: shop.tenantId, providerCallId: "retry-1", fromNumber: "+15555550142", callerName: "Claire", callerQuote: "May I please speak to Brock?", reason: "explicit_request" as const };
    await expect(shop.service.queueHumanHandoff(ask)).rejects.toThrow("outbox unavailable");
    const call = (await shop.store.getCallByProviderId("retry-1"))!;
    expect(shop.texts(call.id)).toHaveLength(0);
    await shop.service.queueHumanHandoff(ask);
    expect(shop.texts(call.id)).toHaveLength(1);
    expect([...shop.store.notifications.values()].filter((item) => item.callId === call.id && item.channel === "email")).toHaveLength(1);
    await shop.service.queueHumanHandoff(ask);
    expect(shop.texts(call.id)).toHaveLength(1);
  });

  it("a phone whose alert copy never got queued gets the full text at the end; the one that got it, only what's new", async () => {
    const shop = await ownerShop();
    await shop.store.saveConfig({ ...(await shop.store.getConfig(shop.tenantId)), ownerNotificationRefs: ["owner-primary", "owner-second"] });
    const enqueue = shop.store.enqueueNotification.bind(shop.store);
    shop.store.enqueueNotification = async (notification) => {
      if (notification.destinationRef === "owner-second") throw new Error("outbox unavailable");
      return enqueue(notification);
    };
    await expect(shop.service.queueHumanHandoff({ tenantId: shop.tenantId, providerCallId: "split", fromNumber: "+15555550142", callerName: "Claire", callerQuote: "May I please speak to Brock?", reason: "explicit_request" })).rejects.toThrow();
    shop.store.enqueueNotification = enqueue;
    const ended = await shop.finish("split", asked);
    const sms = [...shop.store.notifications.values()].filter((item) => item.channel === "sms" && item.callId === ended.id);
    expect(sms.map((item) => [item.destinationRef, item.body.split("\n")[0]])).toEqual([
      ["owner-primary", "Otto: URGENT - Claire wants you"],
      ["owner-second", "Otto: URGENT - Claire wants you"],
    ]);
    expect(sms[1]!.idempotencyKey).toMatch(/^call-summary:/);
  });

  it("a phone that got only the ask for the owner, never the gas alert, gets the full emergency text at the end (review: a phone could miss an emergency)", async () => {
    const shop = await ownerShop();
    await shop.store.saveConfig({ ...(await shop.store.getConfig(shop.tenantId)), ownerNotificationRefs: ["owner-primary", "owner-second"] });
    await shop.service.queueHumanHandoff({ tenantId: shop.tenantId, providerCallId: "gas-split", fromNumber: "+15555550142", callerName: "Claire", callerQuote: "Can I talk to the owner?", reason: "explicit_request" });
    const enqueue = shop.store.enqueueNotification.bind(shop.store);
    shop.store.enqueueNotification = async (notification) => {
      if (notification.destinationRef === "owner-second" && notification.idempotencyKey.includes(":emergency:")) throw new Error("outbox unavailable");
      return enqueue(notification);
    };
    await expect(shop.service.triageCall({ tenantId: shop.tenantId, providerCallId: "gas-split", fromNumber: "+15555550142", problemDescription: "I smell gas by the water heater" })).rejects.toThrow("outbox unavailable");
    shop.store.enqueueNotification = enqueue;
    const ended = await shop.finish("gas-split", { callerName: "Claire", problemDescription: "I smell gas by the water heater", address: null, humanRequested: true }, "I smell gas by the water heater");
    const sms = () => [...shop.store.notifications.values()].filter((item) => item.channel === "sms" && item.callId === ended.id);
    expect(sms().map((item) => [item.destinationRef, item.body.split("\n")[0]])).toEqual([
      ["owner-primary", "Otto: URGENT - Claire wants you"],
      ["owner-second", "Otto: URGENT - Claire wants you"],
      ["owner-primary", "Otto: EMERGENCY - gas leak at Claire's"],
      ["owner-second", "Otto: EMERGENCY - gas leak at Claire's"],
    ]);
    expect(sms()[3]!.body).toMatch(lines("Otto: EMERGENCY - gas leak at Claire's", "I smell gas by the water heater", "", `Call now: ${SHORT}`));
    expect(sms()[3]!.idempotencyKey).toMatch(/^call-summary:/);
    // A replayed end of call sends nothing more to either phone.
    await shop.finish("gas-split", { callerName: "Claire", problemDescription: "I smell gas by the water heater", address: null, humanRequested: true }, "I smell gas by the water heater");
    expect(sms()).toHaveLength(4);
  });

  it("an alert queued before alert keys named their kind still counts as told (second Codex review)", async () => {
    const shop = await ownerShop();
    await shop.service.queueHumanHandoff({ tenantId: shop.tenantId, providerCallId: "legacy-1", fromNumber: "+15555550142", callerName: "Claire", callerQuote: "May I please speak to Brock?", reason: "explicit_request" });
    const call = (await shop.store.getCallByProviderId("legacy-1"))!;
    // As the alert read before 11-30: "human-handoff:<call>:sms:<phone>", no kind in the key.
    for (const item of shop.store.notifications.values()) if (item.callId === call.id) item.idempotencyKey = item.idempotencyKey.replace(":owner:", ":");
    expect(shop.texts(call.id)).toHaveLength(1);
    await shop.finish("legacy-1", asked);
    expect(shop.texts(call.id)).toHaveLength(1);
  });

  it("a routine call still gets one full text at its end", async () => {
    const shop = await ownerShop();
    const ended = await shop.finish("routine-1", { requestedStart: "2026-01-15T19:00:00.000Z" });
    expect(shop.texts(ended.id)).toHaveLength(1);
    // The demo shop serves Springfield IL, so a Sarasota address says it is outside the area.
    expect(shop.texts(ended.id)[0]).toMatch(lines("Otto: New call - Maria", "No hot water since this morning", "41 Palm Ave, Sarasota", "Outside your area", "Wants someone today", "", `Call back: ${SHORT}`));
  });
});

describe("short call-back links", () => {
  const key = "callback-link-key-abcdefghijklmnopqrstuvwxyz";
  let server: Server | null = null;
  afterEach(async () => { if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); server = null; });

  async function serve(store: InMemoryStore, clock: { now: () => Date }): Promise<string> {
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", SESSION_SIGNING_KEY: key });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    return `http://127.0.0.1:${address.port}`;
  }

  it("codes are 10 base62 characters from crypto, at least 59 bits, never four digits in a row", () => {
    const codes = Array.from({ length: 3_000 }, () => newCallLinkCode());
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) {
      expect(code).toMatch(/^[0-9A-Za-z]{10}$/);
      expect(code).not.toMatch(/\d{4}/);
    }
    // All 62 symbols turn up.
    expect(new Set(codes.join("")).size).toBe(62);
    // A draw with four digits in a row is thrown away.
    let draws = 0;
    expect(newCallLinkCode(() => (draws++ < CALL_LINK_LENGTH ? 5 : 20))).toBe("KKKKKKKKKK");
    // Entropy: count the 10-symbol strings with no run of four digits (10 digits, 52 letters).
    let runs = [1, 0, 0, 0];
    for (let index = 0; index < CALL_LINK_LENGTH; index += 1) {
      const total = runs.reduce((sum, count) => sum + count, 0);
      runs = [total * 52, runs[0]! * 10, runs[1]! * 10, runs[2]! * 10];
    }
    expect(Math.log2(runs.reduce((sum, count) => sum + count, 0))).toBeGreaterThan(59);
  });

  it("an owner text links a short code that opens the call-back page with no sign-in, for 7 days", async () => {
    const shop = await ownerShop();
    const ended = await shop.finish("link-1", {});
    const text = shop.texts(ended.id)[0]!;
    const link = text.split("\n").at(-1)!.replace(/^Call back: /, "");
    expect(link).toMatch(new RegExp(`^${SHORT}$`));
    expect(link.length).toBe("https://front-office.example/c/".length + 10);
    const code = link.slice(link.lastIndexOf("/") + 1);
    expect(await shop.store.getCallLink(code)).toEqual({ code, tenantId: shop.tenantId, callId: ended.id, createdAt: "2026-01-15T14:00:00.000Z", expiresAt: "2026-01-22T14:00:00.000Z" });
    const origin = await serve(shop.store, shop.clock);
    const page = await fetch(`${origin}/c/${code}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toContain("no-store");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await page.text();
    expect(html).toContain('href="tel:+19295550123"');
    expect(html).toContain("Call back María Gonzalez");
    expect(html).toContain(`href="/app/calls/${ended.id}">See the full transcript in Call Otto</a>`);
    shop.advance(6.9 * 86_400_000);
    expect((await fetch(`${origin}/c/${code}`)).status).toBe(200);
    shop.advance(0.2 * 86_400_000);
    expect((await fetch(`${origin}/c/${code}`)).status).toBe(404);
  });

  it("opens one call only: a code whose call is gone, or one stored for another shop, is not found", async () => {
    const shop = await ownerShop();
    const ended = await shop.finish("link-2", {});
    const code = shop.texts(ended.id)[0]!.slice(-10);
    const origin = await serve(shop.store, shop.clock);
    const link = (await shop.store.getCallLink(code))!;
    shop.store.callLinks.set("WrongShop1", { ...link, code: "WrongShop1", tenantId: "shop_other" });
    expect((await fetch(`${origin}/c/WrongShop1`)).status).toBe(404);
    await shop.store.deleteCall(shop.tenantId, ended.id);
    expect(await shop.store.getCallLink(code)).toBeNull();
    expect((await fetch(`${origin}/c/${code}`)).status).toBe(404);
  });

  it("stops a connection that keeps trying unknown codes, its good links too, but no one else", async () => {
    const shop = await ownerShop();
    const ended = await shop.finish("link-3", {});
    const code = shop.texts(ended.id)[0]!.slice(-10);
    const origin = await serve(shop.store, shop.clock);
    const from = (ip: string) => ({ headers: { "x-forwarded-for": ip } });
    for (let miss = 0; miss < 20; miss += 1) expect((await fetch(`${origin}/c/Guess${String(miss).padStart(5, "x")}`, from("203.0.113.7"))).status).toBe(404);
    expect((await fetch(`${origin}/c/${code}`, from("203.0.113.7"))).status).toBe(429);
    expect((await fetch(`${origin}/c/Guessxxxxx`, from("203.0.113.7"))).status).toBe(429);
    expect((await fetch(`${origin}/c/${code}`, from("198.51.100.4"))).status).toBe(200);
    // Good links never count against a connection.
    for (let hit = 0; hit < 25; hit += 1) expect((await fetch(`${origin}/c/${code}`, from("198.51.100.5"))).status).toBe(200);
  });

  it("keeps the long signed links from texts already sent working until they expire", async () => {
    const shop = await ownerShop();
    const ended = await shop.finish("link-4", {});
    const now = shop.clock.now();
    const origin = await serve(shop.store, shop.clock);
    const hours = callbackLinkToken({ tenantId: shop.tenantId, callId: ended.id, now, key });
    expect(hours).toHaveLength(48);
    expect((await fetch(`${origin}/c/${hours}`)).status).toBe(200);
    const expires = Math.floor(now.getTime() / 1_000 + 7 * 86_400).toString(36);
    const id = Buffer.from(ended.id.replace(/-/g, ""), "hex").toString("base64url");
    const seconds = `${id}.${expires}.${createHmac("sha256", key).update(`callback-link:${shop.tenantId}:${ended.id}:${expires}`).digest().subarray(0, 16).toString("base64url")}`;
    expect((await fetch(`${origin}/c/${seconds}`)).status).toBe(200);
    // Tampered, or signed for another shop: not found.
    expect((await fetch(`${origin}/c/${hours.replace(/^./, (c) => (c === "A" ? "B" : "A"))}`)).status).toBe(404);
    expect((await fetch(`${origin}/c/${callbackLinkToken({ tenantId: "shop_other", callId: ended.id, now, key })}`)).status).toBe(404);
    shop.advance(7.1 * 86_400_000);
    expect((await fetch(`${origin}/c/${hours}`)).status).toBe(404);
    expect((await fetch(`${origin}/c/${seconds}`)).status).toBe(404);
  });

  it("never holds up an alert, and never puts a call id in a text: a link that can't be stored opens the app (review: a UUID is a digit run)", async () => {
    const shop = await ownerShop();
    const save = shop.store.saveCallLink.bind(shop.store);
    shop.store.saveCallLink = async () => { throw new Error("call_links unavailable"); };
    const ended = await shop.finish("link-5", {});
    const text = shop.texts(ended.id)[0]!;
    expect(text.split("\n").at(-1)).toBe("Call back: https://front-office.example/app");
    expectSendable(text);
    const base = { publicBaseUrl: "https://callotto.co/", tenantId: shop.tenantId, callId: ended.id, now: shop.clock.now() };
    expect(await ownerCallLink(shop.store, base)).toBe("https://callotto.co/app");
    expect(await ownerCallLink(shop.store, { ...base, callId: "not-a-call-id" })).toBe("https://callotto.co/app");
    shop.store.saveCallLink = save;
    expect(await ownerCallLink(shop.store, base)).toMatch(/^https:\/\/callotto\.co\/c\/[0-9A-Za-z]{10}$/);
  });

  it("one short link per call: five intakes on an emergency call at a shop with no text phones save one link (review: each made a row)", async () => {
    const shop = await ownerShop({ ownerEmailAvailable: true });
    await shop.store.saveConfig({ ...(await shop.store.getConfig(shop.tenantId)), ownerNotificationRefs: [] });
    const intakes = [{ problemDescription: "I smell gas in the kitchen" }, { callerName: "Dana" }, { address: "8 Bay St, Venice, FL 34285" }, { accessNotes: "Side door" }, { problemDescription: "I smell gas in the kitchen, it's strong" }];
    for (const intake of intakes) {
      await shop.service.saveIntake({ tenantId: shop.tenantId, providerCallId: "gas-links", fromNumber: "+15555550142", fields: intake });
      shop.advance(60_000);
    }
    const call = (await shop.store.getCallByProviderId("gas-links"))!;
    expect(call.emergency?.emergency).toBe(true);
    const links = [...shop.store.callLinks.values()].filter((link) => link.callId === call.id);
    expect(links).toHaveLength(1);
    // The end of the call links the same code.
    await shop.finish("gas-links", { callerName: "Dana", problemDescription: "I smell gas in the kitchen", address: "8 Bay St, Venice, FL 34285" }, "I smell gas in the kitchen");
    expect([...shop.store.callLinks.values()].filter((link) => link.callId === call.id)).toHaveLength(1);
    const emails = [...shop.store.notifications.values()].filter((item) => item.channel === "email" && item.callId === call.id);
    expect(emails.length).toBeGreaterThan(0);
    for (const email of emails) expect(email.body).toContain(`/c/${links[0]!.code}`);
  });

  it("a shop with no owner app gets a short link too, whose page opens the call in the admin portal; failing that, the portal", async () => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig("demo"), ownerNotificationRefs: ["owner-primary"], ownerRealtimeSmsEnabled: true });
    const clock = { now: () => new Date("2026-01-15T14:00:00.000Z") };
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example");
    const ended = await service.finalize({
      webhookEventId: "end:admin-1", tenantId: "demo", providerCallId: "admin-1", fromNumber: "+15555550142", startedAt: "2026-01-15T13:55:00.000Z", endedAt: "2026-01-15T14:00:00.000Z", durationSeconds: 95,
      fields, transcript: "Synthetic", recordingUrl: null, consentState: "disclosed",
    });
    const text = [...store.notifications.values()].find((item) => item.channel === "sms" && item.callId === ended.id)!.body;
    expect(text.split("\n").at(-1)).toMatch(new RegExp(`^Call back: ${SHORT}$`));
    expectSendable(text);
    const origin = await serve(store, clock);
    const html = await (await fetch(`${origin}/c/${text.slice(-10)}`)).text();
    expect(html).toContain(`href="/admin/calls/${ended.id}">See the full transcript in Call Otto</a>`);
    store.saveCallLink = async () => { throw new Error("call_links unavailable"); };
    const other = { ...ended, id: randomUUID(), providerCallId: "admin-2" };
    await store.saveCall(other);
    expect(await ownerCallLink(store, { publicBaseUrl: "https://callotto.co", tenantId: "demo", callId: other.id, now: clock.now() })).toBe("https://callotto.co/admin");
  });
});

describe("owner lead email", () => {
  it("emails the owner's sign-in address the same words as the owner text, even without a text opt-in", async () => {
    const shop = await ownerShop({ ownerEmailAvailable: true });
    await shop.store.saveConfig({ ...(await shop.store.getConfig(shop.tenantId)), ownerNotificationRefs: [] });
    const ended = await shop.finish("email-1", {});
    const emails = [...shop.store.notifications.values()].filter((item) => item.channel === "email" && item.callId === ended.id);
    expect(emails).toHaveLength(1);
    expect(emails[0]!.destinationRef).toBe("email:owner@example.test");
    const [subject, , ...rest] = emails[0]!.body.split("\n");
    expect(subject).toBe("Subject: Otto: New call - Maria");
    expect(rest.slice(0, 4)).toEqual(["New call - Maria", "", "No hot water since this morning", "41 Palm Ave, Sarasota"]);
    expect(emails[0]!.body).toMatch(new RegExp(`\\nCall back: ${SHORT}\\n`));
    expect(emails[0]!.body).toContain("https://front-office.example/app/settings");
    // A replayed end-of-call webhook never sends a second email.
    await shop.finish("email-1", {});
    expect([...shop.store.notifications.values()].filter((item) => item.channel === "email")).toHaveLength(1);
  });

  it("sends nothing by email when email isn't configured, and follows the instant-alerts switch for routine leads", async () => {
    const off = await ownerShop({ ownerEmailAvailable: false });
    await off.finish("email-2", {});
    expect([...off.store.notifications.values()].some((item) => item.channel === "email")).toBe(false);
    const quiet = await ownerShop({ ownerEmailAvailable: true });
    await quiet.store.saveConfig({ ...(await quiet.store.getConfig(quiet.tenantId)), ownerRealtimeSmsEnabled: false });
    await quiet.finish("email-3", {});
    expect([...quiet.store.notifications.values()].some((item) => item.channel === "email")).toBe(false);
  });
});
