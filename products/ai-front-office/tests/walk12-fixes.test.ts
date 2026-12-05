import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { asTelnyxConversationEnded, parseTelnyxEnvelope, toTelnyxCallSummary } from "../src/adapters/telnyx.js";
import { CallService, OUTSIDE_AREA_TIMES_MESSAGE } from "../src/application/call-service.js";
import { SnoozeReminders } from "../src/application/snooze-reminders.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { CallSummaryInput, CollectedCallFields } from "../src/domain/models.js";
import { PROBLEM_MAX_CHARS, problemWords } from "../src/domain/intake-extract.js";
import { ownerTaskReason } from "../src/domain/task-reason.js";
import type { Clock } from "../src/ports.js";

/**
 * The owner's real test call on walk 12 (Dec 1), replayed with made-up words: a loose gas-or-smoke smell triaged
 * routine, an address outside the area followed by offered times, every caller line saved as the problem, an internal
 * flag as the follow-up reason, and a "Later" that never came back.
 */

class MutableClock implements Clock {
  constructor(private value: Date) {}
  now(): Date { return new Date(this.value); }
  advance(milliseconds: number): void { this.value = new Date(this.value.getTime() + milliseconds); }
}

const CALLER = "+15555550100";
const fields = (overrides: Partial<CollectedCallFields> = {}): CollectedCallFields => ({
  callerName: "Dana Reyes", companyName: null, callbackNumber: CALLER, address: "100 Main St, Springfield IL", serviceCategory: "HVAC repair",
  serviceCategoryConfidence: 0.9, problemDescription: "Furnace makes a rattling noise", equipmentDetails: null, accessNotes: null, requestedStart: null,
  explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9, ...overrides,
});

describe("walk 12 fixes", () => {
  let store: InMemoryStore;
  let clock: MutableClock;
  let service: CallService;

  beforeEach(async () => {
    store = new InMemoryStore();
    clock = new MutableClock(new Date("2026-01-15T15:00:00.000Z"));
    await store.saveConfig({ ...createDemoConfig(), ownerRealtimeSmsEnabled: true });
    service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example", { speechToSpeech: () => true });
  });

  const start = (id: string) => service.recordStarted({ eventId: `start:${id}`, tenantId: "demo", providerCallId: id, fromNumber: CALLER, startedAt: clock.now().toISOString() });
  const summary = (id: string, overrides: Partial<CallSummaryInput> = {}, fieldOverrides: Partial<CollectedCallFields> = {}): CallSummaryInput => ({
    webhookEventId: `end:${id}`, tenantId: "demo", providerCallId: id, fromNumber: CALLER, startedAt: clock.now().toISOString(), endedAt: clock.now().toISOString(),
    durationSeconds: 120, fields: fields(fieldOverrides), transcript: "Caller: Synthetic.\nOtto: Thanks.", recordingUrl: "https://example.invalid/recording", consentState: "unknown", ...overrides,
  });

  it("V2: the voice's own safety line alerts the owner as an emergency, once, and keeps the problem the caller gave", async () => {
    await start("voice-safety");
    await service.saveIntake({ tenantId: "demo", providerCallId: "voice-safety", fromNumber: CALLER, fields: { problemDescription: "Something in the basement is hissing" } });
    expect((await store.getCallByProviderId("voice-safety"))!.emergency?.emergency).toBe(false);
    await service.raiseSafetyAlert({ tenantId: "demo", providerCallId: "voice-safety", fromNumber: CALLER, problem: "Other words" });
    const call = (await store.getCallByProviderId("voice-safety"))!;
    expect(call.emergency).toMatchObject({ emergency: true, severity: "life_safety" });
    expect(call.fields.problemDescription).toBe("Something in the basement is hissing");
    const texts = (await store.listNotifications(call.id)).filter((item) => item.channel === "sms");
    expect(texts).toHaveLength(1);
    expect(texts[0]!.priority).toBe("high");
    expect(texts[0]!.body).toMatch(/^Otto: EMERGENCY - gas, smoke or fire/);
    expect(ownerTaskReason((await store.getCallbackTaskForCall(call.id))!.reason)).toBe("Emergency: call back now");
    await service.raiseSafetyAlert({ tenantId: "demo", providerCallId: "voice-safety", fromNumber: CALLER, problem: null });
    expect((await store.listNotifications(call.id)).filter((item) => item.channel === "sms")).toHaveLength(1);
  });

  it("V3: once the address is found outside the area (or no area is set), check_availability offers no times", async () => {
    for (const [id, address, area] of [["outside", "100 Main St, Shelbyville IN", ["Springfield IL"]], ["unset", "100 Main St, Springfield IL", []]] as const) {
      await store.saveConfig({ ...createDemoConfig(), serviceAreaTerms: [...area] });
      await start(id);
      expect((await service.checkServiceArea({ tenantId: "demo", providerCallId: id, address })).status).toBe(id === "outside" ? "outside" : "unconfigured");
      const times = await service.checkAvailability({ tenantId: "demo", providerCallId: id, windowStart: "2026-01-16T14:00:00.000Z", windowEnd: "2026-01-17T23:00:00.000Z" });
      expect(times).toMatchObject({ slots: [], status: "pending", message: OUTSIDE_AREA_TIMES_MESSAGE });
    }
    // A corrected address that is covered gets its times.
    await store.saveConfig(createDemoConfig());
    await service.checkServiceArea({ tenantId: "demo", providerCallId: "outside", address: "100 Main St, Springfield IL" });
    const times = await service.checkAvailability({ tenantId: "demo", providerCallId: "outside", windowStart: "2026-01-16T14:00:00.000Z", windowEnd: "2026-01-17T23:00:00.000Z" });
    expect(times.message).not.toBe(OUTSIDE_AREA_TIMES_MESSAGE);
    // The incomplete address's tool answer asks for the city, never "ZIP".
    await start("incomplete");
    expect((await service.checkServiceArea({ tenantId: "demo", providerCallId: "incomplete", address: "" })).message).toBe("The address is incomplete. Ask the caller what city it is in, then check the service area again.");
  });

  it("V8: no time taken is no calendar write to verify; out of the area the owner is asked to confirm coverage, in plain words", async () => {
    await start("no-time");
    const plain = await service.finalize(summary("no-time", {}, { diagnosticFeeAccepted: true }));
    expect(plain.qualityFlags).not.toContain("system_write_not_verified");
    expect(ownerTaskReason((await store.getCallbackTaskForCall(plain.id))!.reason)).toBe("Call back about the job");

    await start("away");
    const away = await service.finalize(summary("away", {}, { address: "205 Oak Ave, Shelbyville IN", diagnosticFeeAccepted: true }));
    expect(away.qualityFlags).toEqual(["outside_service_area"]);
    const reason = (await store.getCallbackTaskForCall(away.id))!.reason;
    expect(reason).toBe("Resolve: outside_service_area");
    expect(ownerTaskReason(reason)).toBe("Confirm you cover their area");
  });

  it("round 2: an emergency or handoff outside the area is flagged too, so the urgent alert says so", async () => {
    await start("gas-away");
    const call = await service.finalize(summary("gas-away", {}, { address: "205 Oak Ave, Shelbyville IN", problemDescription: "I smell gas in the kitchen", diagnosticFeeAccepted: true }));
    expect(call.emergency?.emergency).toBe(true);
    expect(call.qualityFlags).toContain("outside_service_area");
    await start("gas-home");
    const home = await service.finalize(summary("gas-home", {}, { address: "100 Main St, Springfield IL", problemDescription: "I smell gas in the kitchen", diagnosticFeeAccepted: true }));
    expect(home.qualityFlags).not.toContain("outside_service_area");
  });

  it("V7: the problem is the caller's words about it, never every caller line, in the owner's text too", async () => {
    const rawBody = JSON.stringify({ data: { record_type: "event", event_type: "call.conversation.ended", id: "e-w12", occurred_at: "2026-01-15T15:03:00.000Z", payload: {
      assistant_id: "assistant-shop", call_control_id: "w12-problem", from: CALLER, duration_sec: 150,
      messages: [
        { role: "assistant", content: "Thanks for calling North Star Heating. How can I help?" },
        { role: "user", content: "Hi there. I've got a bit of an issue. I need your help soon if possible." },
        { role: "assistant", content: "Sure, what's going on?" },
        { role: "user", content: "Um, the furnace is making a loud banging noise, like, every few minutes or whatever." },
        { role: "assistant", content: "Got it. Can I get your name?" },
        { role: "user", content: "Yeah. It's Dana." },
        { role: "assistant", content: "Is the number you're calling from the best callback number?" },
        { role: "user", content: "Yes." },
        { role: "assistant", content: "Anything I can answer?" },
        { role: "user", content: "How much do you charge for a visit?" },
        { role: "assistant", content: "Anything else?" },
        { role: "user", content: "Nope, all good." },
      ],
    } } });
    const ended = toTelnyxCallSummary(asTelnyxConversationEnded(parseTelnyxEnvelope(rawBody)), rawBody, "demo", clock.now(), null);
    expect(ended.fields.problemDescription).toBe("The furnace is making a loud banging noise every few minutes.");
    expect(ended.problemFromTranscript).toBe(true);
    await start("w12-problem");
    const call = await service.finalize(ended);
    expect(call.fields.problemDescription).toBe("The furnace is making a loud banging noise every few minutes.");
    const text = (await store.listNotifications(call.id)).find((item) => item.channel === "sms")!.body;
    // Line 2 is the blank line after the headline; the problem follows it.
    expect(text.split("\n")[2]).toMatch(/^The furnace is making a loud banging noise/);
    expect(text).not.toMatch(/Hi there|issue|all good|charge/);

    // A problem saved during the call is never replaced by the transcript's opening words.
    await start("saved-first");
    await service.saveIntake({ tenantId: "demo", providerCallId: "saved-first", fromNumber: CALLER, fields: { problemDescription: "Furnace bangs every few minutes" } });
    const kept = await service.finalize({ ...ended, webhookEventId: "end:saved-first", providerCallId: "saved-first" });
    expect(kept.fields.problemDescription).toBe("Furnace bangs every few minutes");
  });

  it("V7: problem words drop greetings, fillers and bare asks, and stop at a word within the cap", () => {
    expect(problemWords(["Hey. Um, hi. I need some help with my furnace, it won't turn on."])).toBe("My furnace, it won't turn on.");
    expect(problemWords(["Yeah. I'm having some trouble. Can you help me quickly?"])).toBe("");
    const long = problemWords([`The AC stopped blowing cold air last night and ${"the upstairs bedrooms are getting really warm ".repeat(5)}`]);
    expect(long.length).toBeLessThanOrEqual(PROBLEM_MAX_CHARS);
    expect(long).toMatch(/[a-z]$/);
    expect(long).not.toMatch(/\s(?:and|the|are)$/);
  });

  it("V1: a loose gas-or-smoke smell in the transcript makes the owner's text an emergency, not a new call", async () => {
    await start("smell");
    const call = await service.finalize(summary("smell", { transcript: "Otto: How can I help?\nCaller: Trying to work out what this smell in the house is. Not sure if it's, like, gas or smoke.\nOtto: Can I get your name?\nCaller: Dana." }, { problemDescription: "Trying to work out what this smell in the house is." }));
    expect(call.emergency).toMatchObject({ emergency: true, severity: "life_safety" });
    const text = (await store.listNotifications(call.id)).find((item) => item.channel === "sms")!.body;
    expect(text).toMatch(/^Otto: EMERGENCY - gas or smoke smell at Dana's/);
  });
});

describe("V10: a call put off with Later comes back when it is due, with one reminder text", () => {
  let store: InMemoryStore;
  let clock: MutableClock;
  let reminders: SnoozeReminders;
  let callId: string;
  const TASK = "33333333-3333-4333-8333-333333333333";

  beforeEach(async () => {
    store = new InMemoryStore();
    clock = new MutableClock(new Date("2026-01-15T15:00:00.000Z"));
    await store.saveConfig({ ...createDemoConfig(), ownerRealtimeSmsEnabled: true });
    await store.saveIntegrationSecret("demo", "notifications", "owner_sms_consent", JSON.stringify({ at: "2026-01-01T00:00:00.000Z", source: "signup" }));
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example");
    await service.recordStarted({ eventId: "start:later", tenantId: "demo", providerCallId: "later", fromNumber: CALLER, startedAt: clock.now().toISOString() });
    const call = (await store.getCallByProviderId("later"))!;
    callId = call.id;
    await store.saveCall({ ...call, fields: fields({ callerName: "Dana Reyes", problemDescription: "No hot water since this morning" }), outcome: "pending_confirmation" });
    await store.saveCallbackTask({
      id: TASK, tenantId: "demo", callId, ownerRef: "owner-primary", reason: "Confirm requested service", priority: "normal", status: "snoozed",
      dueAt: "2026-01-15T16:00:00.000Z", completedAt: null, completionSource: null, ownerOutcome: "callback_later", bookedFor: null,
      createdAt: "2026-01-15T15:00:00.000Z", updatedAt: "2026-01-15T15:00:00.000Z",
    });
    reminders = new SnoozeReminders(store, clock, { publicBaseUrl: "https://front-office.example" });
  });

  const texts = async () => (await store.listNotifications(callId)).filter((item) => item.idempotencyKey.startsWith("snooze-reminder:"));

  it("stays put off until its time, then is back in Needs reply with one text, never two", async () => {
    expect(await reminders.runOnce()).toEqual({ reopened: 0, reminded: 0 });
    expect((await store.getCallbackTaskForCall(callId))!.status).toBe("snoozed");
    clock.advance(60 * 60_000);
    expect(await reminders.runOnce()).toEqual({ reopened: 1, reminded: 1 });
    expect(await store.getCallbackTaskForCall(callId)).toMatchObject({ status: "open", ownerOutcome: null, dueAt: "2026-01-15T16:00:00.000Z" });
    const sent = await texts();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toMatch(/^Otto: Reminder - call Dana back\n\nNo hot water since this morning[^\n]*\n(?:[^\n]+\n)?\nCall back: https:\/\/front-office\.example\/c\/\S+$/);
    expect(sent[0]!.body).not.toMatch(/\d{3}\D?\d{4}/);
    // Again: nothing (the task is open now, and the text is keyed to the task and its time).
    expect(await reminders.runOnce()).toEqual({ reopened: 0, reminded: 0 });
    expect(await texts()).toHaveLength(1);
    // Put off again: one more reminder at the new time.
    await store.saveCallbackTask({ ...(await store.getCallbackTaskForCall(callId))!, status: "snoozed", dueAt: "2026-01-15T17:00:00.000Z" });
    clock.advance(60 * 60_000);
    expect(await reminders.runOnce()).toEqual({ reopened: 1, reminded: 1 });
    expect(await texts()).toHaveLength(2);
  });

  it("comes back without a text when instant texts are off or there is no text consent, and leaves a done task alone", async () => {
    clock.advance(60 * 60_000);
    await store.saveConfig({ ...createDemoConfig(), ownerRealtimeSmsEnabled: false });
    expect(await reminders.runOnce()).toEqual({ reopened: 1, reminded: 0 });
    expect(await texts()).toHaveLength(0);
    await store.saveConfig({ ...createDemoConfig(), ownerRealtimeSmsEnabled: true });
    await store.deleteIntegrationSecret("demo", "notifications", "owner_sms_consent");
    await store.saveCallbackTask({ ...(await store.getCallbackTaskForCall(callId))!, status: "snoozed" });
    expect(await reminders.runOnce()).toEqual({ reopened: 1, reminded: 0 });
    await store.saveCallbackTask({ ...(await store.getCallbackTaskForCall(callId))!, status: "completed" });
    expect(await reminders.runOnce()).toEqual({ reopened: 0, reminded: 0 });
    expect((await store.getCallbackTaskForCall(callId))!.status).toBe("completed");
  });

  it("names \"your caller\" when there is no name", async () => {
    const call = (await store.getCall(callId))!;
    await store.saveCall({ ...call, fields: { ...call.fields, callerName: null } });
    clock.advance(60 * 60_000);
    await reminders.runOnce();
    expect((await texts())[0]!.body).toMatch(/^Otto: Reminder - call your caller back\n\nNo hot water/);
  });

  it("leads with the call's summary when it has one, never the caller's raw words", async () => {
    const call = (await store.getCall(callId))!;
    await store.saveCall({ ...call, fields: { ...call.fields, problemDescription: "Yeah. Hey. Um I need some help I think", summary: "Water heater is leaking in the garage. Wants someone today." } });
    clock.advance(60 * 60_000);
    await reminders.runOnce();
    const body = (await texts())[0]!.body;
    expect(body).toMatch(/^Otto: Reminder - call Dana back\n\nWater heater is leaking in the garage\. Wants someone today\./);
    expect(body).not.toMatch(/\b(Yeah|Hey|Um)\b/);
  });
});
