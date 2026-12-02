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
          if (reason !== "emergency_close" && reason !== "handoff" && reason !== "limit") expect(line, line).toMatch(/\bso\b|depends|sets the schedule|confirms every visit|right now|in a minute|can answer that best|that's one for|full for now|once they know/i);
        }
      }
    }
  });

  it("tool answers say the name and the reason when they have one", () => {
    expect(toolFailure("check_availability", { owner: "Dale" }).say).toBe("I can't pull up the calendar right now, so Dale will call you to set a time.");
    expect(toolSwitchedOff("offerTimes", { owner: "Dale" }).say).toBe("Dale sets the schedule, so they'll call you to pick a time that works.");
    expect(toolSwitchedOff("quotePrices").say).toBe("Price depends on the job, so the owner will go over it when they call you.");
    expect(toolLimitReached("check_availability", { owner: "Dale" }).say).toBe("Let me have Dale follow up on that when they call you.");
  });
});

describe("pipeline say lines (the voice's fast path)", () => {
  const now = new Date("2026-12-01T15:00:00.000Z");
  const slot = (iso: string) => ({ start: iso, end: new Date(Date.parse(iso) + 2 * 3_600_000).toISOString() });

  it("reads open times like a person, from the first open day", () => {
    const lines = spokenSlotLines([slot("2026-12-02T14:00:00.000Z"), slot("2026-12-02T19:30:00.000Z"), slot("2026-12-03T14:00:00.000Z")], "America/Chicago", now);
    expect(lines[0]).toBe("Okay, I've got tomorrow at 8 AM or 1:30 PM.");
    expect(new Set(lines).size).toBe(lines.length);
    for (const line of lines) expect(line).not.toMatch(/CST|:00|Thursday/);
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
    // No open times yet: the model may check a wider window first, so it words that one itself.
    expect(pipelineSay("check_availability", { status: "pending", message: NO_SLOTS_MESSAGE }, opts)).toBeNull();
    // Variants for a second lookup on the same call.
    expect(pipelineSay("check_service_area", { status: "covered" }, opts)?.say_variants.length).toBeGreaterThan(1);
  });
});

describe("pipeline prompt with the owner's name", () => {
  const context = { callAccess: "allowed" as const, callerPhone: "+15550100188", localDate: "Tuesday, December 1, 2026", localTime: "9:00 AM CST", timezone: "America/Chicago" };

  it("names the owner, asks for a reason on every callback and stays near its target", () => {
    const named = buildPipelinePrompt(createDemoConfig("shop"), { ...context, ownerName: "Dale" });
    expect(named).toContain("The owner is Dale");
    expect(named).toMatch(/say why in the same sentence/);
    expect(named).toMatch(/Never the same acknowledgement twice/);
    expect(named).not.toMatch(/Call the owner "the owner"/);
    expect(named.length).toBeLessThanOrEqual(PIPELINE_PROMPT_TARGET_CHARS);
    const plain = buildPipelinePrompt(createDemoConfig("shop"), context);
    expect(plain).toContain('Call the owner "the owner", never he or she.');
    expect(plain).not.toContain("Dale");
  });
});
