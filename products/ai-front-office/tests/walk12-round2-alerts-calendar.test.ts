import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ownerCallPushMessage } from "../src/application/owner-alerts.js";
import type { CollectedCallFields } from "../src/domain/models.js";
import { ownerCallEmailContent, type OwnerEmailCall } from "../src/domain/owner-email.js";
import {
  DETAILS_IN_THE_CALL, OUTSIDE_AREA_LINE, OWNER_SMS_STOP_LINE, ownerCallSms, snoozeReminderSms, withoutPhoneNumbers, withOwnerSmsCompliance,
} from "../src/domain/owner-sms.js";

// Walk 12, round 2: owner texts, pushes and emails, and the calendar. Made-up callers, 555 numbers.
const BASE = "https://callotto.co";
const LINK = `${BASE}/c/xK9pQ2mT1a`;
const GSM7 = /^[A-Za-z0-9 !"#%&'()*+,\-./:;<=>?@$_\n]+$/;
const segments = (text: string): number => text.length <= 160 ? 1 : Math.ceil(text.length / 153);
const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");

/** Every owner text: "Otto:" first, a blank line after the headline, GSM-7, two segments with the STOP line, no phone number. */
function expectSendable(text: string): void {
  const first = withOwnerSmsCompliance(text, true);
  expect(first).toMatch(/^Otto: [^\n]+\n\n/);
  expect(first).toMatch(GSM7);
  expect(first.endsWith(`\n${OWNER_SMS_STOP_LINE}`)).toBe(true);
  expect(segments(first)).toBeLessThanOrEqual(2);
  expect(withoutPhoneNumbers(text, { keepLinks: [BASE] })).toBe(text);
}

const fields: CollectedCallFields = {
  callerName: "Wendy Cole", companyName: null, callbackNumber: "+15555550142", address: "900 Ocean Blvd, Far Town, FL 34200",
  serviceCategory: "HVAC", serviceCategoryConfidence: 0.9, problemDescription: "AC not cooling, wants a tune-up", equipmentDetails: null,
  accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9,
};
const OUTSIDE = ["outside_service_area"];

function email(call: Partial<OwnerEmailCall> & { fields: CollectedCallFields }, smsBody: string) {
  return ownerCallEmailContent({
    baseUrl: BASE, shop: "Gulf Air & Heat", timeZone: "America/New_York", smsBody, update: false, link: LINK, when: null, settingsUrl: `${BASE}/app/settings`,
    call: { fromNumber: "+15555550142", startedAt: "2026-11-30T19:00:00.000Z", emergency: null, outcome: "pending_confirmation", durationSeconds: 140, transcript: "Otto: Hi.\nCaller: Hi.", qualityFlags: [], ...call },
  });
}

describe("P4. an address outside the area says so in the text, the push and the email, from the call's flag", () => {
  it("adds \"Outside your area\" under the place, with or without a summary", () => {
    const text = ownerCallSms({ call: { fields, emergency: null, qualityFlags: OUTSIDE }, wants: "Wants Wed 10am", link: LINK });
    expect(text).toBe(["Otto: New call - Wendy", "", "AC not cooling, wants a tune-up", "900 Ocean Blvd, Far Town", OUTSIDE_AREA_LINE, "Wants Wed 10am", "", `Call back: ${LINK}`].join("\n"));
    expectSendable(text);
    const summed = ownerCallSms({ call: { fields: { ...fields, summary: "AC is not cooling. Wants a tune-up this week." }, emergency: null, qualityFlags: OUTSIDE }, link: LINK });
    expect(summed.split("\n").slice(2, 5)).toEqual(["AC is not cooling. Wants a tune-up this week.", "900 Ocean Blvd, Far Town", OUTSIDE_AREA_LINE]);
    expectSendable(summed);
  });

  it("says it once: not when the summary already does, and never without the flag", () => {
    const said = ownerCallSms({ call: { fields: { ...fields, summary: "AC is not cooling. Address is outside your area." }, emergency: null, qualityFlags: OUTSIDE }, link: LINK });
    expect(said.match(/outside your area/gi)).toHaveLength(1);
    expect(ownerCallSms({ call: { fields, emergency: null, qualityFlags: [] }, link: LINK })).not.toContain(OUTSIDE_AREA_LINE);
    expect(ownerCallSms({ call: { fields, emergency: null }, link: LINK })).not.toContain(OUTSIDE_AREA_LINE);
  });

  it("fits two segments with the STOP line even with a long summary, a long place and a time", () => {
    const long = { ...fields, callerName: "Bartholomew Featherstonehaugh", address: "12345 North Tamiami Trail Apartment 1200, Port Charlotte Heights, FL 33980",
      summary: "AC stopped cooling overnight and the upstairs is 88 degrees with a newborn at home. Wants someone first thing tomorrow, before 9 if possible." };
    const text = ownerCallSms({ call: { fields: long, emergency: null, qualityFlags: OUTSIDE }, wants: "Wants Dec 14 10:30am", link: `${BASE}/c/ABCDEFGHIJ` });
    expect(text).toContain(`\n${OUTSIDE_AREA_LINE}\n`);
    expectSendable(text);
  });

  it("the push carries it in its body; the reminder text after Later does too", () => {
    const text = ownerCallSms({ call: { fields, emergency: null, qualityFlags: OUTSIDE }, link: LINK });
    expect(ownerCallPushMessage(text, "call-1", false).body).toBe(`AC not cooling, wants a tune-up · 900 Ocean Blvd, Far Town · ${OUTSIDE_AREA_LINE}`);
    const reminder = snoozeReminderSms({ fields, qualityFlags: OUTSIDE }, LINK);
    expect(reminder).toBe(["Otto: Reminder - call Wendy back", "", "AC not cooling, wants a tune-up", "900 Ocean Blvd, Far Town", OUTSIDE_AREA_LINE, "", `Call back: ${LINK}`].join("\n"));
    expectSendable(reminder);
  });

  it("the email has a Service area row, unless its lead line already says so", () => {
    const flagged = email({ fields, qualityFlags: OUTSIDE }, ownerCallSms({ call: { fields, emergency: null, qualityFlags: OUTSIDE }, link: LINK }));
    expect(flagged.html).toMatch(/>Service area<\/td><td [^>]*>Outside your area<\/td>/);
    expect(flagged.text).toContain(`900 Ocean Blvd, Far Town\n${OUTSIDE_AREA_LINE}\n`);
    expect(flagged.text.match(/outside your area/gi)).toHaveLength(1);
    const summed = { ...fields, summary: "AC is not cooling. Address is outside your area." };
    const said = email({ fields: summed, qualityFlags: OUTSIDE }, ownerCallSms({ call: { fields: summed, emergency: null, qualityFlags: OUTSIDE }, link: LINK }));
    expect(said.html).not.toContain(">Service area</td>");
    expect(email({ fields }, ownerCallSms({ call: { fields, emergency: null }, link: LINK })).html).not.toContain("Service area");
  });
});

describe("D19. the emergency email says the problem once", () => {
  const gas = { ...fields, callerName: "Jordan Lee", problemDescription: "Smells gas near the furnace and the pilot light is out", address: "18 Maple St, Springfield",
    summary: "Smells gas near the furnace and the pilot is out. Wants someone fast." };
  const emergency = { score: 0.95, evidence: ["smells gas"], severity: "life_safety" as const, emergency: true, immediateInstruction: "Leave the house and call 911 or the gas company from outside." };
  it("drops the saved problem's row when the summary leads, in the HTML and the plain text", () => {
    const sms = ownerCallSms({ call: { fields: gas, emergency }, link: LINK });
    const content = email({ fields: gas, emergency, outcome: "handoff_queued" }, sms);
    // The hazard in the owner's words (Codex on #183, round 2).
    expect(content.subject).toBe("Otto: EMERGENCY - gas smell at Jordan's");
    expect(content.html).toContain("Smells gas near the furnace and the pilot is out. Wants someone fast.");
    expect(content.html).not.toContain(">Problem</td>");
    expect(content.html).not.toContain("pilot light is out");
    expect(content.text).not.toContain("Problem:");
    // The safety step and the call-back stay.
    expect(content.html).toContain("Otto told the caller: Leave the house");
    expect(content.html).toContain("Call now");
  });
  it("keeps the problem in the plain text when the text had to cut the summary", () => {
    const long = { ...gas, summary: `${"Smells gas near the furnace in the basement and the pilot is out. ".repeat(3)}A child feels dizzy.` };
    const sms = ownerCallSms({ call: { fields: long, emergency }, link: LINK });
    expect(sms).not.toContain("A child feels dizzy");
    const content = email({ fields: long, emergency, outcome: "handoff_queued" }, sms);
    expect(content.html).toContain("A child feels dizzy");
    expect(content.text).toContain(`Problem: ${gas.problemDescription}`);
  });
});

describe("P19. a cut never leaves a joining word hanging", () => {
  it("cuts a long problem at a word that ends the thought", () => {
    // Dec 2 (Brock, no cliffhangers): a problem gets the room two segments leave, so these fit whole...
    const grace = { ...fields, callerName: "Grace Kim", address: "71 Lake Rd, Springfield", problemDescription: "Low water pressure in the shower and the kitchen sink too" };
    const reminder = snoozeReminderSms({ fields: grace }, LINK);
    expect(reminder.split("\n")[2]).toBe("Low water pressure in the shower and the kitchen sink too");
    expectSendable(reminder);
    const heater = ownerCallSms({ call: { fields: { ...grace, problemDescription: "Water heater is leaking from the bottom of the tank onto the garage floor" }, emergency: null }, link: LINK });
    expect(heater.split("\n")[2]).toBe("Water heater is leaking from the bottom of the tank onto the garage floor");
    // ...and a longer one is never cut into a claim: a sentence with an "after" or a "so" anywhere in it is whole or not
    // used (Codex on #183, round 2), so this one reads "Details in the call.".
    const long = snoozeReminderSms({ fields: { ...grace, problemDescription: "Low water pressure in the shower and the kitchen sink too, and it started after the city did work on the main line out front last Tuesday, so the neighbors have it as well and the toilet takes forever to fill back up after every flush" } }, LINK);
    expect(long.split("\n")[2]).toBe(DETAILS_IN_THE_CALL);
    expectSendable(long);
    for (const text of [reminder, heater, long]) expect(text).not.toMatch(/\.\.\.|\b(?:and|or|the|of|a|to|in|for|from|with|is|after)\.$/im);
  });
});

describe("D11 and D22. the calendar", () => {
  const calendar = web("pages/calendar.tsx");
  it("opens a visit over the calendar, never beside it, and another visit in view opens with one click", () => {
    expect(calendar).not.toContain("lg:grid-cols-[minmax(0,1fr)_400px]");
    expect(calendar).not.toContain("<aside");
    expect(calendar).toContain('<Sheet open={Boolean(selected)} onOpenChange={(open) => { if (!open) close() }} modal={false}>');
    expect(calendar).toContain('const KEEP_OPEN = "[data-visit], [role=dialog], [role=alertdialog], [role=menu], [data-sonner-toaster]"');
    // A press on another visit, or on the week's scrollbar (it scrolls sideways beside the panel), keeps it open.
    expect(calendar).toContain("closest?.(KEEP_OPEN) || onScrollbar(original)) event.preventDefault()");
    // Done asks what happened in a dialog outside the panel: focus moving there must not close the panel under it.
    expect(calendar).toContain("onFocusOutside={(event) => event.preventDefault()}");
    expect(calendar.match(/callId=\{visit\.call\.id\} aria-current=\{selectedId === visit\.call\.id\} data-visit/g)).toHaveLength(2);
  });
  it("marks a closed visit apart from a booked one", () => {
    expect(calendar).toContain('const MARK: Record<VisitState, string> = { booked: "✓", confirm: "?", done: "–" }');
    expect(calendar).toContain("{MARK.done}</i>Closed, no visit");
  });
});
