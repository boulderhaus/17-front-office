import { describe, expect, it } from "vitest";
import { callbackLines, spokenOwnerName, type CallbackReason } from "../src/voice/owner-words.js";
import { pipelineSay, spokenSlotLines } from "../src/voice/pipeline-say.js";
import { CALENDAR_UNAVAILABLE_MESSAGE, NO_SLOTS_MESSAGE, OUTSIDE_AREA_TIMES_MESSAGE, TIMES_OFF_MESSAGE } from "../src/application/call-service.js";
import { toolFailure, toolLimitReached, toolSwitchedOff } from "../src/voice/tool-results.js";
import { buildPipelinePrompt, PIPELINE_PROMPT_TARGET_CHARS } from "../src/voice/pipeline-prompt.js";
import { createDemoConfig } from "../src/domain/config.js";

const REASONS: CallbackReason[] = ["no_times", "times_off", "price_off", "answer_off", "calendar_down", "booking_failed", "booking_pending", "area_unconfirmed", "outside_area", "no_answer", "handoff", "limit", "routine_close", "emergency_close"];

describe("the owner's name on the call", () => {
  it("uses a real-looking first name and falls back to the owner", () => {
    expect(spokenOwnerName("Dale Hartley", "Maple Leaf Plumbing")).toBe("Dale");
    expect(spokenOwnerName("dale", "Maple Leaf Plumbing")).toBe("Dale");
    expect(spokenOwnerName("Maple Leaf", "Maple Leaf Plumbing")).toBeNull();
    expect(spokenOwnerName("Acme", "Acme")).toBeNull();
    expect(spokenOwnerName("Owner", "Shop")).toBeNull();
    expect(spokenOwnerName("J", "Shop")).toBeNull();
    expect(spokenOwnerName("Bartholomewsonian", "Shop")).toBeNull();
    expect(spokenOwnerName("D'Angelo", "Shop")).toBeNull();
    expect(spokenOwnerName("", "Shop")).toBeNull();
    expect(spokenOwnerName(null, "Shop")).toBeNull();
    // A shop named after its owner keeps the name.
    expect(spokenOwnerName("Mike Dunn", "Mike's Plumbing")).toBe("Mike");
  });

  it("every callback line names who calls, carries a reason and never says he or she", () => {
    for (const reason of REASONS) {
      for (const owner of ["Dale", null]) {
        const lines = callbackLines(reason, owner);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(line.toLowerCase(), line).toContain((owner ?? "the owner").toLowerCase());
          expect(line, line).not.toMatch(/\b(he|she|him|her|his)\b/i);
          // No pronoun after the name ("Mike sets the schedule, so they'll call you" read wrong on a call).
          expect(line, line).not.toMatch(/\b(they|they'll|them|their)\b/i);
          if (reason !== "emergency_close" && reason !== "handoff" && reason !== "limit") expect(line, line).toMatch(/\bso\b|depends|sets the schedule|confirms every visit|right now|in a minute|can answer that best|that's one for|full for now|pricing|the price/i);
        }
      }
    }
  });

  it("tool answers say the name and the reason when they have one", () => {
    expect(toolFailure("check_availability", { owner: "Dale", pipeline: true }).say).toBe("I can't pull up the calendar right now, so Dale will call you to set a time.");
    expect(toolSwitchedOff("offerTimes", { owner: "Dale", pipeline: true }).say).toBe("Dale sets the schedule and will call you to pick a time that works.");
    expect(toolSwitchedOff("quotePrices", { pipeline: true }).say).toBe("The owner goes over pricing on the call back.");
    expect(toolLimitReached("check_availability", { owner: "Dale", pipeline: true }).say).toBe("Let me have Dale follow up on that on the call back.");
  });
});

describe("pipeline say lines (the voice's fast path)", () => {
  const now = new Date("2026-12-01T15:00:00.000Z");
  const slot = (iso: string) => ({ start: iso, end: new Date(Date.parse(iso) + 2 * 3_600_000).toISOString() });

  it("offers exactly two open times as a choice, like a person reads them", () => {
    const lines = spokenSlotLines([slot("2026-12-02T14:00:00.000Z"), slot("2026-12-02T19:30:00.000Z"), slot("2026-12-03T14:00:00.000Z")], "America/Chicago", now);
    expect(lines[0]).toBe("Okay, I've got tomorrow at 8 AM or 1:30 PM.");
    expect(new Set(lines).size).toBe(lines.length);
    for (const line of lines) expect(line).not.toMatch(/CST|:00|Thursday|\?/);
    // Two on different days name both days; one is offered as it is.
    const split = spokenSlotLines([slot("2026-12-03T14:00:00.000Z"), slot("2026-12-02T19:30:00.000Z")], "America/Chicago", now);
    expect(split[0]).toBe("Okay, I've got tomorrow at 1:30 PM, or Thursday at 8 AM.");
    expect(spokenSlotLines([slot("2026-12-02T14:00:00.000Z")], "America/Chicago", now)[0]).toBe("Okay, I've got tomorrow at 8 AM.");
  });

  it("says tomorrow by the calendar across a daylight-saving night", () => {
    // 11:30 PM on Saturday March 13, 2027 in Chicago; the clocks spring forward that night.
    const lateNight = new Date("2027-03-14T05:30:00.000Z");
    const sunday = slot("2027-03-14T15:00:00.000Z");
    const monday = slot("2027-03-15T14:00:00.000Z");
    expect(spokenSlotLines([sunday], "America/Chicago", lateNight)[0]).toBe("Okay, I've got tomorrow at 10 AM.");
    expect(spokenSlotLines([monday], "America/Chicago", lateNight)[0]).toBe("Okay, I've got Monday at 9 AM.");
  });

  it("only says what the tool returned: covered, outside, times, or why the owner calls", () => {
    const opts = { owner: "Dale", timeZone: "America/Chicago", now };
    expect(pipelineSay("check_service_area", { status: "covered" }, opts)?.say).toMatch(/in our area/);
    expect(pipelineSay("check_service_area", { status: "outside" }, opts)?.say).toMatch(/outside where we usually go, so Dale will check/);
    expect(pipelineSay("check_service_area", { status: "incomplete" }, opts)).toBeNull();
    expect(pipelineSay("check_availability", { status: "available", slots: [slot("2026-12-02T14:00:00.000Z")] }, opts)?.say).toBe("Okay, I've got tomorrow at 8 AM.");
    expect(pipelineSay("check_availability", { status: "pending", message: CALENDAR_UNAVAILABLE_MESSAGE }, opts)?.say).toMatch(/calendar.*so Dale/);
    expect(pipelineSay("check_availability", { status: "pending", message: TIMES_OFF_MESSAGE }, opts)?.say).toMatch(/Dale sets the schedule/);
    expect(pipelineSay("check_availability", { status: "pending", message: OUTSIDE_AREA_TIMES_MESSAGE }, opts)?.say).toMatch(/so Dale will check/);
    // No open times on the first look: the model checks a wider window first, so it words that one itself.
    expect(pipelineSay("check_availability", { status: "pending", message: NO_SLOTS_MESSAGE }, opts)).toBeNull();
    // Nothing on the wider look either: the reason and the owner's name, and no callback promise (the goodbye has it).
    const none = pipelineSay("check_availability", { status: "pending", message: NO_SLOTS_MESSAGE }, { ...opts, widened: true });
    expect(none?.say).toMatch(/nothing's open.*so Dale/i);
    for (const line of none?.say_variants ?? []) expect(line).not.toMatch(/call you|\?/);
    // Variants for a second lookup on the same call.
    expect(pipelineSay("check_service_area", { status: "covered" }, opts)?.say_variants.length).toBeGreaterThan(1);
  });
});

describe("pipeline prompt with the owner's name", () => {
  const context = { callAccess: "allowed" as const, callerPhone: "+15550100188", localDate: "Tuesday, December 1, 2026", localTime: "9:00 AM CST", timezone: "America/Chicago" };

  it("names the owner, asks for a reason on every callback and stays near its target", () => {
    const named = buildPipelinePrompt(createDemoConfig("shop"), { ...context, ownerName: "Dale" });
    expect(named).toContain("The owner is Dale");
    expect(named).toMatch(/the reason goes in the same sentence/);
    expect(named).toMatch(/ask what day is best so Dale knows/);
    expect(named).not.toMatch(/Call the owner "the owner"/);
    expect(named.length).toBeLessThanOrEqual(PIPELINE_PROMPT_TARGET_CHARS);
    const plain = buildPipelinePrompt(createDemoConfig("shop"), context);
    expect(plain).toContain('Call the owner "the owner", never he or she.');
    expect(plain).not.toContain("Dale");
  });
});

describe("review V4/V5", () => {
  const now = new Date("2026-12-01T15:00:00.000Z");
  it("V5: no word of the shop's name and no trade or office word becomes the owner's name", () => {
    expect(spokenOwnerName("Acme Plumbing", "The Acme Plumbing")).toBeNull();
    expect(spokenOwnerName("Office", "Shop")).toBeNull();
    expect(spokenOwnerName("Admin Team", "Shop")).toBeNull();
    expect(spokenOwnerName("Roofing Pros", "Shop")).toBeNull();
    expect(spokenOwnerName("Dale Hartley", "Maple Leaf Plumbing")).toBe("Dale");
    expect(spokenOwnerName("Mike Dunn", "Mike's Plumbing")).toBe("Mike");
  });

  it("V4: a shop with no area set is never 'outside our usual area'", () => {
    const opts = { owner: "Dale", timeZone: "America/Chicago", now };
    expect(pipelineSay("check_availability", { status: "pending", message: OUTSIDE_AREA_TIMES_MESSAGE }, { ...opts, coverage: "unconfigured" })?.say).not.toMatch(/outside/);
    expect(pipelineSay("check_availability", { status: "pending", message: OUTSIDE_AREA_TIMES_MESSAGE }, { ...opts, coverage: null })?.say).not.toMatch(/outside/);
    expect(pipelineSay("check_availability", { status: "pending", message: OUTSIDE_AREA_TIMES_MESSAGE }, { ...opts, coverage: "outside" })?.say).toMatch(/outside/);
    expect(pipelineSay("check_service_area", { status: "unconfigured" }, opts)?.say).not.toMatch(/outside/);
  });
});

describe("review T7: no calendar connected is not a failure", () => {
  const now = new Date("2026-12-01T15:00:00.000Z");
  it("says the owner sets the time, never that the calendar failed", () => {
    const opts = { owner: "Dale", timeZone: "America/Chicago", now };
    const none = pipelineSay("check_availability", { status: "pending", message: CALENDAR_UNAVAILABLE_MESSAGE }, { ...opts, calendarError: "Calendar integration is not configured" });
    expect(none?.say).toMatch(/Dale sets the visit times/);
    for (const line of none?.say_variants ?? []) expect(line).not.toMatch(/can't|calendar isn't|pull up|loading/i);
    expect(pipelineSay("check_availability", { status: "pending", message: CALENDAR_UNAVAILABLE_MESSAGE }, { ...opts, calendarError: "Google Calendar is not connected" })?.say).toMatch(/sets the visit times/);
    // A real failure still says so, with the reason.
    expect(pipelineSay("check_availability", { status: "pending", message: CALENDAR_UNAVAILABLE_MESSAGE }, { ...opts, calendarError: "Google Calendar freeBusy failed with HTTP 500" })?.say).toMatch(/calendar/);
  });
});
