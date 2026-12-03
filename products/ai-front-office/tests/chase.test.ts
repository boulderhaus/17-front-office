import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { chaseCallClientState, chaseCallState, TelnyxChaseCaller } from "../src/adapters/telnyx-chase-call.js";
import { addDoNotCall, Chase, chaseCallLock, chaseError, readChaseSettings, saveChaseSettings, type ChaseDialInput, type ChaseDialOutcome } from "../src/application/chase.js";
import { DataDeletionService } from "../src/application/data-deletion.js";
import { boundedRequest } from "../src/adapters/telnyx-chase-call.js";
import { CallService } from "../src/application/call-service.js";
import { loadEnvironment, parseChaseLabTenants } from "../src/config/environment.js";
import {
  CHASE_CALL_FLAG, CHASE_START_LEAD_MS, askedNotToBeCalled, chaseOpeningMs, chaseOpening, chaseReason, chaseScheduleLine, chaseSettingsFromInput, chaseStateLine, chaseTryTime, mayCallAt, morningAfter, nextCallTime, parseChaseSettings,
  type ChaseSettings,
} from "../src/domain/chase.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { BusinessConfig, CallRecord, CollectedCallFields } from "../src/domain/models.js";
import { createRequestHandler, createStripeClient } from "../src/http/app.js";
import { buildChasePrompt, chaseToolNames, chaseTools } from "../src/voice/chase-prompt.js";
import { buildLabS2sPrompt } from "../src/voice/lab-s2s.js";
import { leanVoiceFor, leanVoiceSettings } from "../src/voice/lean-voice.js";

// Synthetic shops and 555 numbers only. Wednesday 2026-12-02, 10:00 in New York.
const WED_10AM = Date.parse("2026-12-02T15:00:00.000Z");
let nowMs = WED_10AM;
const clock = { now: () => new Date(nowMs) };
const minutes = (count: number) => { nowMs += count * 60_000; };
const CALLER = "+15555550142";
const OWNER_MOBILE = "+15555550100";
const LINE = "+15555550177";
const ON: ChaseSettings = { on: true, reach: "call", attempts: 1, mode: "intake" };

const EMPTY: CollectedCallFields = {
  callerName: null, companyName: null, callbackNumber: null, address: null, serviceCategory: null, serviceCategoryConfidence: 0,
  problemDescription: "", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0,
};

function shopConfig(tenantId: string): BusinessConfig {
  return { ...createDemoConfig(tenantId), businessName: "Suncoast Plumbing", timezone: "America/New_York", bookableHours: { weekdayStart: "08:00", weekdayEnd: "17:00", weekends: false }, ownerNotificationRefs: ["owner-primary"] };
}

/** A finished call: 8 seconds, no name, no problem, from CALLER (the shape of a hang-up). */
function missedCall(tenantId: string, overrides: Partial<CallRecord> = {}): CallRecord {
  const id = randomUUID();
  const at = new Date(nowMs).toISOString();
  return {
    id, tenantId, providerCallId: `chase-test:${id}`, fromNumber: CALLER, fromNumberVerified: true, startedAt: new Date(nowMs - 8_000).toISOString(), endedAt: at, durationSeconds: 8,
    fields: { ...EMPTY }, emergency: { emergency: false, severity: "routine", score: 0, evidence: [], immediateInstruction: null },
    outcome: "pending_confirmation", transcript: "Otto: Thanks for calling Suncoast Plumbing.\nCaller: Hi, um", recordingUrl: null, consentState: "unknown",
    billingDisposition: "billable", qualityFlags: [], createdAt: at, updatedAt: at, ...overrides,
  };
}

async function rig(settings: ChaseSettings = ON, options: { available?: boolean; dial?: (input: ChaseDialInput) => Promise<ChaseDialOutcome> } = {}) {
  const store = new InMemoryStore();
  const tenantId = `shop_${randomUUID()}`;
  await store.saveConfig(shopConfig(tenantId));
  await store.saveIntegrationSecret(tenantId, "notifications", "owner-primary", OWNER_MOBILE);
  await store.saveIntegrationSecret(tenantId, "telnyx", "inbound_number", LINE);
  await saveChaseSettings(store, tenantId, settings);
  const dials: ChaseDialInput[] = [];
  const dial = options.dial ?? (async (input: ChaseDialInput): Promise<ChaseDialOutcome> => {
    dials.push(input);
    return { kind: "placed", callControlId: `v3:chase-${dials.length}` };
  });
  const chase = new Chase(store, clock, { available: async () => options.available ?? true, dial: async (input) => { if (options.dial) dials.push(input); return dial(input); } });
  const missed = async (overrides: Partial<CallRecord> = {}) => {
    const call = missedCall(tenantId, overrides);
    await store.saveCall(call);
    await chase.afterCall(call);
    return call;
  };
  return { store, tenantId, chase, dials, missed };
}

/** The current dial's webhook reference: what its client_state carries (try and generation). */
async function dialRef(store: InMemoryStore, callId: string) {
  const item = (await store.getChase(callId))!;
  return { tenantId: item.tenantId, callId, attempt: item.dial!.attempt, generation: item.dial!.generation };
}

describe("Chase: which calls are called back", () => {
  it("chases a hang-up, a short call and a dropped call, and nothing else", () => {
    const t = "shop";
    expect(chaseReason(missedCall(t))).toBe("short");
    expect(chaseReason(missedCall(t, { durationSeconds: 40 }))).toBe("no_details");
    expect(chaseReason(missedCall(t, { durationSeconds: 300, qualityFlags: ["call_ended_without_final_provider_payload"] }))).toBe("dropped");
    // Handled: their name and the problem.
    expect(chaseReason(missedCall(t, { durationSeconds: 40, fields: { ...EMPTY, callerName: "Casey", problemDescription: "leaky faucet" } }))).toBeNull();
    // A problem in a long call is handled enough: the owner has it.
    expect(chaseReason(missedCall(t, { durationSeconds: 60, fields: { ...EMPTY, problemDescription: "leaky faucet" } }))).toBeNull();
    // Never: emergencies, spam, bookings, a request for a person, a chase call, no number, "don't call me".
    expect(chaseReason(missedCall(t, { emergency: { emergency: true, severity: "urgent", score: 0.9, evidence: ["gas"], immediateInstruction: null } }))).toBeNull();
    expect(chaseReason(missedCall(t, { outcome: "ignored_spam", billingDisposition: "spam_excluded", qualityFlags: ["spam_excluded"] }))).toBeNull();
    expect(chaseReason(missedCall(t, { outcome: "booked" }))).toBeNull();
    expect(chaseReason(missedCall(t, { fields: { ...EMPTY, humanRequested: true } }))).toBeNull();
    expect(chaseReason(missedCall(t, { qualityFlags: [CHASE_CALL_FLAG] }))).toBeNull();
    expect(chaseReason(missedCall(t, { fromNumber: "unknown" }))).toBeNull();
    expect(chaseReason(missedCall(t, { fromNumber: "+442071234567" }))).toBeNull();
    expect(chaseReason(missedCall(t, { transcript: "Caller: Stop calling me." }))).toBeNull();
    expect(chaseReason(missedCall(t, { outcome: "in_progress" }))).toBeNull();
  });

  it("hears 'don't call me' in the caller's words only", () => {
    expect(askedNotToBeCalled("please don't call me again")).toBe(true);
    expect(askedNotToBeCalled("Take me off your list")).toBe(true);
    expect(askedNotToBeCalled("do not call this number")).toBe(true);
    expect(askedNotToBeCalled("can you call me back after lunch")).toBe(false);
    expect(askedNotToBeCalled("my toilet won't stop running")).toBe(false);
  });

  it("calls only during the shop's hours and never in quiet hours", () => {
    const config = shopConfig("shop");
    expect(mayCallAt(config, new Date("2026-12-02T15:00:00.000Z"))).toBe(true); // Wed 10:00
    expect(mayCallAt(config, new Date("2026-12-02T21:59:00.000Z"))).toBe(true); // Wed 16:59
    expect(mayCallAt(config, new Date("2026-12-02T22:00:00.000Z"))).toBe(false); // Wed 17:00
    expect(mayCallAt(config, new Date("2026-12-05T15:00:00.000Z"))).toBe(false); // Saturday
    expect(mayCallAt(config, new Date("2026-12-02T15:00:00.000Z"))).toBe(true);
    expect(mayCallAt({ ...config, daysOff: [{ start: "2026-12-02", end: "2026-12-02" }] }, new Date("2026-12-02T15:00:00.000Z"))).toBe(false);
    // A shop open 6 AM to 11 PM still never hears from Otto before 8 or from 9 PM on.
    const late = { ...config, bookableHours: { weekdayStart: "06:00", weekdayEnd: "23:00", weekends: true } };
    expect(mayCallAt(late, new Date("2026-12-02T12:30:00.000Z"))).toBe(false); // 7:30
    expect(mayCallAt(late, new Date("2026-12-03T02:30:00.000Z"))).toBe(false); // 21:30
    expect(mayCallAt(late, new Date("2026-12-02T13:00:00.000Z"))).toBe(true); // 8:00
    // Wednesday 11 PM: the next open time is Thursday 8 AM; Friday 6 PM has none within the day after.
    expect(nextCallTime(config, new Date("2026-12-03T04:00:00.000Z"), new Date("2026-12-03T22:00:00.000Z"))?.toISOString()).toBe("2026-12-03T13:00:00.000Z");
    expect(nextCallTime(config, new Date("2026-12-04T23:00:00.000Z"), new Date("2026-12-05T17:00:00.000Z"))).toBeNull();
  });

  it("opens the way Brock wrote it, and says 'earlier' when it isn't a few minutes later", () => {
    const missedAt = "2026-12-02T15:00:00.000Z";
    expect(chaseOpening({ shop: "Suncoast Plumbing", missedAt, now: new Date("2026-12-02T15:05:00.000Z"), mode: "intake" }))
      .toBe("Hi, this is Otto from Suncoast Plumbing, returning your call from a few minutes ago, what can we help with?");
    expect(chaseOpening({ shop: "Suncoast Plumbing", missedAt, now: new Date("2026-12-02T16:05:00.000Z"), mode: "book" }))
      .toBe("Hi, this is Otto from Suncoast Plumbing, returning your call from earlier, what can we help with?");
    expect(chaseOpening({ shop: "Suncoast Plumbing", missedAt, now: new Date("2026-12-02T15:05:00.000Z"), mode: "notify" }))
      .toBe("Hi, this is Otto from Suncoast Plumbing, returning your call from a few minutes ago, just letting you know we got it.");
  });

  it("Otto picks when: about 2 minutes after, an hour later, then the next morning around 9, all in the shop's hours", () => {
    const config = shopConfig("shop");
    const until = (missedAt: string) => new Date(Date.parse(missedAt) + 72 * 60 * 60_000);
    const at = (missedAt: string, attempt: number, lastTryAt: string | null, now = missedAt) => chaseTryTime(config, { attempt, missedAt, lastTryAt, now: new Date(now), until: until(missedAt) })?.toISOString() ?? null;
    // Wednesday 10:00: 10:02, then 11:02, then Thursday 9:00.
    expect(at("2026-12-02T15:00:00.000Z", 1, null)).toBe("2026-12-02T15:02:00.000Z");
    expect(at("2026-12-02T15:00:00.000Z", 2, "2026-12-02T15:02:00.000Z")).toBe("2026-12-02T16:02:00.000Z");
    expect(at("2026-12-02T15:00:00.000Z", 3, "2026-12-02T16:02:00.000Z")).toBe("2026-12-03T14:00:00.000Z");
    // 4:30 PM: 4:32, then 5:32 is after hours so 8:00 Thursday, then Friday at 9.
    expect(at("2026-12-02T21:30:00.000Z", 2, "2026-12-02T21:32:00.000Z")).toBe("2026-12-03T13:00:00.000Z");
    expect(at("2026-12-02T21:30:00.000Z", 3, "2026-12-03T13:00:00.000Z")).toBe("2026-12-04T14:00:00.000Z");
    // Friday 6 PM: Monday at 8 (the weekend is closed); the 3rd try after a Monday 2nd is Tuesday at 9, past 72 hours: none.
    expect(at("2026-12-04T23:00:00.000Z", 1, null)).toBe("2026-12-07T13:00:00.000Z");
    expect(at("2026-12-04T23:00:00.000Z", 3, "2026-12-07T14:00:00.000Z")).toBeNull();
    // A shop that opens at 10: the morning try waits for it.
    expect(chaseTryTime({ ...config, bookableHours: { weekdayStart: "10:00", weekdayEnd: "17:00", weekends: false } }, { attempt: 3, missedAt: "2026-12-02T15:00:00.000Z", lastTryAt: "2026-12-02T16:02:00.000Z", now: new Date("2026-12-02T16:30:00.000Z"), until: until("2026-12-02T15:00:00.000Z") })?.toISOString()).toBe("2026-12-03T15:00:00.000Z");
    // The owner asked: at once, in hours.
    expect(chaseTryTime(config, { attempt: 1, missedAt: "2026-12-01T15:00:00.000Z", lastTryAt: null, now: new Date("2026-12-02T15:00:00.000Z"), until: until("2026-12-02T15:00:00.000Z"), ownerAsked: true })?.toISOString()).toBe("2026-12-02T15:00:00.000Z");
    // 9 AM the next day across a daylight-saving change (Nov 1, 2026 in New York).
    expect(morningAfter(new Date("2026-10-31T20:00:00.000Z"), "America/New_York", 9).toISOString()).toBe("2026-11-01T14:00:00.000Z");
    expect(morningAfter(new Date("2026-12-02T16:00:00.000Z"), "America/New_York", 9).toISOString()).toBe("2026-12-03T14:00:00.000Z");
    const dnd = " If it looks like their phone is on Do Not Disturb, Otto tries once more right away.";
    expect(chaseScheduleLine(3)).toBe(`1st try about 2 minutes after the missed call, 2nd about an hour later, 3rd the next morning around 9, all within your business hours.${dnd}`);
    expect(chaseScheduleLine(2)).toBe(`1st try about 2 minutes after the missed call, 2nd about an hour later, both within your business hours.${dnd}`);
    expect(chaseScheduleLine(1)).toBe(`Otto tries about 2 minutes after the missed call, within your business hours.${dnd}`);
  });

  it("reads and checks the owner's settings; the text options are refused", () => {
    expect(parseChaseSettings(null)).toEqual({ on: false, reach: "call", attempts: 2, mode: "intake" });
    expect(parseChaseSettings("{not json")).toMatchObject({ on: false });
    expect(parseChaseSettings(JSON.stringify({ on: true, attempts: 3, delayMinutes: 15 }))).toEqual({ on: true, reach: "call", attempts: 3, mode: "intake" });
    expect(chaseSettingsFromInput({ on: true, reach: "call", attempts: 3, mode: "book" })).toEqual({ on: true, reach: "call", attempts: 3, mode: "book" });
    expect(chaseSettingsFromInput({ on: true, reach: "text", attempts: 1, mode: "intake" })).toMatch(/Texting callers isn’t available/);
    expect(chaseSettingsFromInput({ on: true, reach: "text_then_call", attempts: 1, mode: "intake" })).toMatch(/Texting callers isn’t available/);
    expect(chaseSettingsFromInput({ on: true, reach: "call", attempts: 4, mode: "intake" })).toMatch(/1, 2 or 3/);
    expect(chaseSettingsFromInput({ on: "yes" })).toMatch(/on or off/);
  });
});

describe("Chase: the queue", () => {
  it("queues a short call for about 2 minutes later, dials from the shop's number, and never before it's due", async () => {
    nowMs = WED_10AM;
    const { store, chase, dials, missed } = await rig({ ...ON, attempts: 3 });
    const call = await missed();
    const item = (await store.getChase(call.id))!;
    expect(item).toMatchObject({ status: "waiting", reason: "short", attempts: 0, maxAttempts: 3, mode: "intake", phone: CALLER });
    expect(item.dueAt).toBe(new Date(WED_10AM + 2 * 60_000).toISOString());
    minutes(1);
    expect(await chase.runOnce()).toEqual({ dialed: 0, stopped: 0 });
    minutes(1);
    expect(await chase.runOnce()).toEqual({ dialed: 1, stopped: 0 });
    expect(dials).toEqual([{ tenantId: item.tenantId, callId: call.id, attempt: 1, generation: 1, to: CALLER, from: LINE }]);
    expect(await store.getChase(call.id)).toMatchObject({ status: "calling", attempts: 1, dial: { attempt: 1, callControlId: "v3:chase-1" } });
  });

  it("moves a call back into the shop's hours, and drops one that can't be made in time", async () => {
    // 4:59 PM: two minutes later is after 5, so Thursday at 8.
    nowMs = Date.parse("2026-12-02T21:59:00.000Z");
    const late = await rig();
    const call = await late.missed();
    expect((await late.store.getChase(call.id))!.dueAt).toBe("2026-12-03T13:00:00.000Z");
    expect((await late.store.getChase(call.id))!.timeline.map((entry) => entry.kind)).toEqual(["queued", "deferred"]);
    // Friday 6 PM: closed all weekend, so Monday at 8.
    nowMs = Date.parse("2026-12-04T23:00:00.000Z");
    const weekend = await rig();
    const friday = await weekend.missed();
    expect((await weekend.store.getChase(friday.id))!.dueAt).toBe("2026-12-07T13:00:00.000Z");
    // A shop closed for the next four days: nothing fits within 72 hours, never queued.
    nowMs = WED_10AM;
    const away = await rig();
    await away.store.saveConfig({ ...shopConfig(away.tenantId), daysOff: [{ start: "2026-12-02", end: "2026-12-07" }] });
    const gone = await away.missed();
    expect(await away.store.getChase(gone.id)).toBeNull();
    // Queued at 4:30 PM, but the shop is set off for the rest of the day meanwhile: deferred to 8 the next morning.
    nowMs = Date.parse("2026-12-02T21:30:00.000Z");
    const off = await rig();
    const wednesday = await off.missed();
    await off.store.saveConfig({ ...shopConfig(off.tenantId), daysOff: [{ start: "2026-12-02", end: "2026-12-02" }] });
    minutes(5);
    expect(await off.chase.runOnce()).toEqual({ dialed: 0, stopped: 0 });
    expect((await off.store.getChase(wednesday.id))!.dueAt).toBe("2026-12-03T13:00:00.000Z");
    expect(off.dials).toHaveLength(0);
    // Days off set meanwhile through the weekend: the next open time is past the 72 hours, so it stops, saying why.
    nowMs = WED_10AM;
    const closed = await rig();
    const morning = await closed.missed();
    await closed.store.saveConfig({ ...shopConfig(closed.tenantId), daysOff: [{ start: "2026-12-02", end: "2026-12-07" }] });
    minutes(5);
    expect(await closed.chase.runOnce()).toEqual({ dialed: 0, stopped: 1 });
    expect(chaseStateLine((await closed.store.getChase(morning.id))!)).toBe("Otto didn’t call them back: your shop was closed.");
  });

  it("tries as many times as the owner picked, on Otto's schedule, and never once more", async () => {
    nowMs = WED_10AM;
    const one = await rig();
    const first = await one.missed();
    minutes(2);
    await one.chase.runOnce();
    await one.chase.hungUp(await dialRef(one.store, first.id));
    expect(await one.store.getChase(first.id)).toMatchObject({ status: "done", outcome: "no_answer", dueAt: null });
    minutes(60);
    await one.chase.runOnce();
    expect(one.dials).toHaveLength(1);

    nowMs = WED_10AM;
    const three = await rig({ ...ON, attempts: 3 });
    const call = await three.missed();
    minutes(2);
    await three.chase.runOnce();
    // Voicemail 20 seconds in: an ordinary miss, not the Do Not Disturb sign.
    nowMs += 20_000;
    const firstDial = await dialRef(three.store, call.id);
    await three.chase.voicemail(firstDial);
    // The hang-up after voicemail changes nothing more.
    await three.chase.hungUp(firstDial);
    expect(await three.store.getChase(call.id)).toMatchObject({ status: "waiting", outcome: "voicemail", attempts: 1, dueAt: "2026-12-02T16:02:00.000Z" });
    minutes(59);
    expect(await three.chase.runOnce()).toEqual({ dialed: 0, stopped: 0 });
    minutes(1);
    expect(await three.chase.runOnce()).toEqual({ dialed: 1, stopped: 0 });
    expect(three.dials.map((dial) => dial.attempt)).toEqual([1, 2]);
    // A late webhook from the first attempt is ignored.
    await three.chase.hungUp(firstDial);
    expect(await three.store.getChase(call.id)).toMatchObject({ status: "calling", attempts: 2 });
    await three.chase.hungUp(await dialRef(three.store, call.id));
    // The third: Thursday around 9.
    expect(await three.store.getChase(call.id)).toMatchObject({ status: "waiting", attempts: 2, dueAt: "2026-12-03T14:00:00.000Z" });
    nowMs = Date.parse("2026-12-03T14:00:00.000Z");
    expect(await three.chase.runOnce()).toEqual({ dialed: 1, stopped: 0 });
    await three.chase.hungUp(await dialRef(three.store, call.id));
    expect(await three.store.getChase(call.id)).toMatchObject({ status: "done", outcome: "no_answer", attempts: 3 });
    expect(chaseStateLine((await three.store.getChase(call.id))!)).toBe("Otto called back 3 times. No answer.");
    minutes(24 * 60);
    await three.chase.runOnce();
    expect(three.dials.map((dial) => dial.attempt)).toEqual([1, 2, 3]);
  });

  it("ends when a person talks with Otto, and links the call back's own record", async () => {
    nowMs = WED_10AM;
    const { store, tenantId, chase, missed } = await rig({ ...ON, attempts: 2 });
    const call = await missed();
    minutes(5);
    await chase.runOnce();
    const ref = await dialRef(store, call.id);
    expect(await chase.answered(ref, "v3:chase-1")).toBe(true);
    const record = missedCall(tenantId, { durationSeconds: 90, qualityFlags: [CHASE_CALL_FLAG] });
    await store.saveCall(record);
    await chase.linkChaseCall(ref, record.id);
    await chase.hungUp(ref);
    const item = (await store.getChase(call.id))!;
    expect(item).toMatchObject({ status: "done", outcome: "talked", chaseCallId: record.id });
    expect(chaseStateLine(item)).toBe("Otto called them back and talked with them.");
    expect((await store.getChaseByChaseCall(record.id))?.callId).toBe(call.id);
    // The call back's record finishing never starts a chase of its own; "don't call me" on it is kept for good.
    await chase.afterCall({ ...record, transcript: "Otto: Hi, this is Otto.\nCaller: Please don't call me again." });
    expect(await store.getChase(record.id)).toBeNull();
    expect((await store.getChase(call.id))!.timeline.some((entry) => entry.kind === "do_not_call")).toBe(true);
    const again = missedCall(tenantId);
    await store.saveCall(again);
    nowMs += 8 * 24 * 60 * 60_000;
    await chase.afterCall({ ...again, endedAt: new Date(nowMs).toISOString() });
    expect(await store.getChase(again.id)).toBeNull();
  });

  it("a refused dial is a failed try; an unconfirmed one is never dialed again", async () => {
    nowMs = WED_10AM;
    const refused = await rig({ ...ON, attempts: 2 }, { dial: async () => ({ kind: "refused", reason: "HTTP 422" }) });
    const call = await refused.missed();
    minutes(5);
    await refused.chase.runOnce();
    expect(await refused.store.getChase(call.id)).toMatchObject({ status: "waiting", attempts: 1 });
    minutes(60);
    await refused.chase.runOnce();
    expect(await refused.store.getChase(call.id)).toMatchObject({ status: "done", attempts: 2, outcome: "no_answer" });
    expect(refused.dials).toHaveLength(2);

    nowMs = WED_10AM;
    const unknown = await rig({ ...ON, attempts: 2 }, { dial: async () => ({ kind: "unknown", reason: "timed out" }) });
    const other = await unknown.missed();
    minutes(5);
    await unknown.chase.runOnce();
    minutes(16);
    await unknown.chase.runOnce();
    expect(await unknown.store.getChase(other.id)).toMatchObject({ status: "done", outcome: "unknown" });
    minutes(60);
    await unknown.chase.runOnce();
    expect(unknown.dials).toHaveLength(1);
  });

  it("never chases the same number twice in a week, however often it calls", async () => {
    nowMs = WED_10AM;
    const { store, chase, dials, missed } = await rig();
    const first = await missed();
    minutes(5);
    await chase.runOnce();
    await chase.hungUp(await dialRef(store, first.id));
    minutes(60);
    const second = await missed();
    expect(await store.getChase(second.id)).toBeNull();
    nowMs += 6 * 24 * 60 * 60_000;
    const third = await missed();
    expect(await store.getChase(third.id)).toBeNull();
    nowMs += 2 * 24 * 60 * 60_000;
    const later = await missed();
    expect(await store.getChase(later.id)).toMatchObject({ status: "waiting" });
    expect(dials).toHaveLength(1);
  });

  it("never chases emergencies, spam, the shop's own numbers, STOP, 'don't call me', or with Chase off", async () => {
    nowMs = WED_10AM;
    const { store, tenantId, missed } = await rig();
    const emergency = await missed({ emergency: { emergency: true, severity: "urgent", score: 0.9, evidence: ["burst pipe"], immediateInstruction: null } });
    const spam = await missed({ fromNumber: "+15555550143", outcome: "ignored_spam", billingDisposition: "spam_excluded", qualityFlags: ["spam_excluded"] });
    const owner = await missed({ fromNumber: OWNER_MOBILE });
    const line = await missed({ fromNumber: LINE });
    await store.setSmsOptOut(tenantId, "+15555550144", true);
    const stop = await missed({ fromNumber: "+15555550144" });
    const asked = await missed({ fromNumber: "+15555550145", transcript: "Caller: hey, take me off your list" });
    const after = await missed({ fromNumber: "+15555550145" });
    await addDoNotCall(store, tenantId, "+15555550146", new Date(nowMs).toISOString());
    const dnc = await missed({ fromNumber: "+15555550146" });
    for (const call of [emergency, spam, owner, line, stop, asked, after, dnc]) expect(await store.getChase(call.id), call.fromNumber).toBeNull();

    const off = await rig({ ...ON, on: false });
    expect(await off.store.getChase((await off.missed()).id)).toBeNull();
    const unavailable = await rig(ON, { available: false });
    expect(await unavailable.store.getChase((await unavailable.missed()).id)).toBeNull();
  });

  it("stops before dialing when the owner already handled it, they called again, or Chase was turned off", async () => {
    nowMs = WED_10AM;
    const handled = await rig();
    const call = await handled.missed();
    const task = { id: randomUUID(), tenantId: handled.tenantId, callId: call.id, ownerRef: "owner-primary", reason: "Call back", priority: "normal" as const, status: "completed" as const, dueAt: new Date(nowMs).toISOString(), completedAt: new Date(nowMs).toISOString(), completionSource: "owner" as const, createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString() };
    await handled.store.saveCallbackTask(task);
    minutes(5);
    expect(await handled.chase.runOnce()).toEqual({ dialed: 0, stopped: 1 });
    expect(chaseStateLine((await handled.store.getChase(call.id))!)).toBe("Otto didn’t call them back: you already handled it.");

    nowMs = WED_10AM;
    const again = await rig();
    const first = await again.missed();
    minutes(2);
    await again.store.saveCall(missedCall(again.tenantId, { durationSeconds: 120, fields: { ...EMPTY, callerName: "Casey", problemDescription: "leak" } }));
    minutes(3);
    await again.chase.runOnce();
    expect(chaseStateLine((await again.store.getChase(first.id))!)).toBe("Otto didn’t call them back: they called again.");

    nowMs = WED_10AM;
    const turnedOff = await rig();
    const pending = await turnedOff.missed();
    await saveChaseSettings(turnedOff.store, turnedOff.tenantId, { ...ON, on: false });
    minutes(5);
    await turnedOff.chase.runOnce();
    expect(await turnedOff.store.getChase(pending.id)).toMatchObject({ status: "stopped" });
    expect(turnedOff.dials).toHaveLength(0);
  });

  it("Do Not Disturb: voicemail within 5 seconds gets one redial of the same try, about 75 seconds later, and only one", async () => {
    nowMs = WED_10AM;
    const { store, tenantId, dials, missed } = await rig({ ...ON, attempts: 2 });
    const logs: Array<Record<string, unknown>> = [];
    const chase = new Chase(store, clock, { available: async () => true, log: (entry) => logs.push(entry), dial: async (input) => { dials.push(input); return { kind: "placed", callControlId: `v3:dnd-${dials.length}` }; } });
    const call = await missed();
    minutes(2);
    await chase.runOnce();
    // Picked up 3 seconds after the dial, and machine detection says voicemail: the DND sign.
    nowMs += 3_000;
    const first = await dialRef(store, call.id);
    expect(first).toEqual({ tenantId, callId: call.id, attempt: 1, generation: 1 });
    await chase.pickedUp(first, "v3:dnd-1");
    nowMs += 2_000;
    await chase.voicemail(first);
    const waiting = (await store.getChase(call.id))!;
    expect(waiting).toMatchObject({ status: "waiting", attempts: 1, redial: { attempt: 1, pending: true, reason: "fast_voicemail" }, dueAt: new Date(nowMs + 75_000).toISOString() });
    expect(chaseStateLine(waiting)).toBe("Their phone may be on Do Not Disturb. Otto is trying once more.");
    expect(logs).toContainEqual(expect.objectContaining({ event: "chase_dnd_redial", reason: "fast_voicemail", attempt: 1 }));
    // The old call's hang-up, late, changes nothing.
    await chase.hungUp(first, "normal_clearing");
    expect(await store.getChase(call.id)).toMatchObject({ status: "waiting", redial: { pending: true } });
    nowMs += 75_000;
    expect(await chase.runOnce()).toEqual({ dialed: 1, stopped: 0 });
    // The same try: attempt 1 again, well within the iPhone's 3 minutes.
    expect(dials.map((dial) => dial.attempt)).toEqual([1, 1]);
    expect(nowMs - (WED_10AM + 2 * 60_000)).toBeLessThan(3 * 60_000);
    expect(await store.getChase(call.id)).toMatchObject({ status: "calling", attempts: 1, redial: { attempt: 1, pending: false } });
    // A late webhook from the first call can't touch the redial (same try, older generation).
    const second = await dialRef(store, call.id);
    expect(second).toEqual({ tenantId, callId: call.id, attempt: 1, generation: 2 });
    await chase.hungUp(first, "normal_clearing");
    await chase.voicemail(first);
    expect(await store.getChase(call.id)).toMatchObject({ status: "calling", dial: { generation: 2 } });
    // Voicemail at once again: no second redial; the try failed and the next one is an hour after it.
    nowMs += 2_000;
    await chase.pickedUp(second, "v3:dnd-2");
    await chase.voicemail(second);
    expect(await store.getChase(call.id)).toMatchObject({ status: "waiting", attempts: 1, outcome: "voicemail", redial: { attempt: 1, pending: false } });
    expect((await store.getChase(call.id))!.dueAt).toBe(new Date(Date.parse("2026-12-02T15:03:20.000Z") + 60 * 60_000).toISOString());
    nowMs = Date.parse("2026-12-02T16:03:20.000Z");
    await chase.runOnce();
    expect(dials.map((dial) => dial.attempt)).toEqual([1, 1, 2]);
    // The second try gets its own one redial.
    nowMs += 1_000;
    await chase.hungUp(await dialRef(store, call.id), "call_rejected");
    expect(await store.getChase(call.id)).toMatchObject({ status: "waiting", attempts: 2, redial: { attempt: 2, pending: true, reason: "rejected" } });
    expect(logs).toContainEqual(expect.objectContaining({ event: "chase_dnd_redial", reason: "rejected", attempt: 2 }));
    nowMs += 75_000;
    await chase.runOnce();
    await chase.hungUp(await dialRef(store, call.id), "timeout");
    expect(await store.getChase(call.id)).toMatchObject({ status: "done", attempts: 2, outcome: "no_answer" });
    expect(dials.map((dial) => dial.attempt)).toEqual([1, 1, 2, 2]);
  });

  it("Do Not Disturb: no redial for a slow voicemail, a slow decline, a ring-out, or one that would land after hours", async () => {
    for (const [name, act] of [
      ["slow voicemail", async (chase: Chase, ref: Awaited<ReturnType<typeof dialRef>>) => { nowMs += 10_000; await chase.pickedUp(ref, "v3:chase-1"); nowMs += 3_000; await chase.voicemail(ref); }],
      ["slow decline", async (chase: Chase, ref: Awaited<ReturnType<typeof dialRef>>) => { nowMs += 10_000; await chase.hungUp(ref, "call_rejected"); }],
      ["ring-out", async (chase: Chase, ref: Awaited<ReturnType<typeof dialRef>>) => { nowMs += 2_000; await chase.hungUp(ref, "timeout"); }],
    ] as const) {
      nowMs = WED_10AM;
      const { store, chase, missed } = await rig({ ...ON, attempts: 2 });
      const call = await missed();
      minutes(2);
      await chase.runOnce();
      await act(chase, await dialRef(store, call.id));
      expect((await store.getChase(call.id))!.redial, name).toBeNull();
      expect((await store.getChase(call.id))!.dueAt, name).toBe("2026-12-02T16:02:00.000Z");
    }
    // Tried at 4:59:30 PM, so the redial would come after 5: none; the next try is Otto's usual one (8 the next morning).
    nowMs = Date.parse("2026-12-02T21:57:30.000Z");
    const late = await rig({ ...ON, attempts: 2 });
    const call = await late.missed();
    minutes(2);
    await late.chase.runOnce();
    nowMs += 2_000;
    await late.chase.hungUp(await dialRef(late.store, call.id), "user_busy");
    expect(await late.store.getChase(call.id)).toMatchObject({ redial: { pending: true } });
    nowMs += 75_000;
    expect(await late.chase.runOnce()).toEqual({ dialed: 0, stopped: 0 });
    expect(late.dials).toHaveLength(1);
    expect(await late.store.getChase(call.id)).toMatchObject({ status: "waiting", attempts: 1, redial: { pending: false }, dueAt: "2026-12-03T13:00:00.000Z" });
  });

  it("a try never confirmed is never dialed again, whatever changed (review P1-1, P1-3)", async () => {
    // The process stopped after claiming the dial, before the provider's answer was saved. Meanwhile Chase was
    // turned off and the number texted STOP; the sweep runs at 2 AM. Nothing is dialed: the try ends unknown.
    nowMs = WED_10AM;
    const { store, tenantId, chase, dials, missed } = await rig({ ...ON, attempts: 3 });
    const call = await missed();
    const item = (await store.getChase(call.id))!;
    await store.saveChase({ ...item, status: "calling", attempts: 1, dials: 1, dial: { attempt: 1, generation: 1, claimedAt: new Date(nowMs + 2 * 60_000).toISOString(), callControlId: null, claims: 1 }, dueAt: new Date(nowMs + 2 * 60_000 + 30_000).toISOString() });
    await saveChaseSettings(store, tenantId, { ...ON, on: false });
    await store.setSmsOptOut(tenantId, CALLER, true);
    nowMs = Date.parse("2026-12-03T07:00:00.000Z");
    expect(await chase.runOnce()).toEqual({ dialed: 0, stopped: 0 });
    expect(dials).toHaveLength(0);
    expect(await store.getChase(call.id)).toMatchObject({ status: "done", outcome: "unknown", dueAt: null });
    nowMs += 24 * 60 * 60_000;
    await chase.runOnce();
    expect(dials).toHaveLength(0);
  });

  it("checks everything again right before each dial: off, STOP, do-not-call, unpaid, hours (review P1-1)", async () => {
    for (const change of ["off", "stop", "dnc", "unpaid"] as const) {
      nowMs = WED_10AM;
      let paid = true;
      const shop = await rig({ ...ON, attempts: 2 });
      const gated = new Chase(shop.store, clock, { available: async () => paid, dial: async (input) => { shop.dials.push(input); return { kind: "placed", callControlId: "v3:x" }; } });
      const call = missedCall(shop.tenantId);
      await shop.store.saveCall(call);
      await gated.afterCall(call);
      if (change === "off") await saveChaseSettings(shop.store, shop.tenantId, { ...ON, on: false });
      if (change === "stop") await shop.store.setSmsOptOut(shop.tenantId, CALLER, true);
      if (change === "dnc") await addDoNotCall(shop.store, shop.tenantId, CALLER, new Date(nowMs).toISOString());
      if (change === "unpaid") paid = false;
      minutes(2);
      expect(await gated.runOnce(), change).toEqual({ dialed: 0, stopped: 1 });
      expect(shop.dials, change).toHaveLength(0);
    }
    // A second try that comes due after hours waits for the morning.
    nowMs = Date.parse("2026-12-02T21:30:00.000Z");
    const late = await rig({ ...ON, attempts: 2 });
    const call = await late.missed();
    minutes(2);
    await late.chase.runOnce();
    await late.chase.hungUp(await dialRef(late.store, call.id));
    const waiting = (await late.store.getChase(call.id))!;
    expect(waiting.dueAt).toBe("2026-12-03T13:00:00.000Z");
    // Even if the sweep reaches it early (a stale due time), it is moved, not dialed.
    await late.store.saveChase({ ...waiting, dueAt: "2026-12-03T02:00:00.000Z" });
    nowMs = Date.parse("2026-12-03T02:00:00.000Z");
    expect(await late.chase.runOnce()).toEqual({ dialed: 0, stopped: 0 });
    expect(late.dials).toHaveLength(1);
    expect((await late.store.getChase(call.id))!.dueAt).toBe("2026-12-03T13:00:00.000Z");
  });

  it("a queued call repaired into an emergency or spam is never called (review P1-2)", async () => {
    for (const repair of ["emergency", "spam"] as const) {
      nowMs = WED_10AM;
      const { store, chase, dials, missed } = await rig();
      const call = await missed();
      expect(await store.getChase(call.id)).toMatchObject({ status: "waiting" });
      await store.saveCall(repair === "emergency"
        ? { ...call, emergency: { emergency: true, severity: "life_safety", score: 0.95, evidence: ["gas smell"], immediateInstruction: null } }
        : { ...call, outcome: "ignored_spam", billingDisposition: "spam_excluded", qualityFlags: ["spam_excluded"] });
      minutes(2);
      expect(await chase.runOnce(), repair).toEqual({ dialed: 0, stopped: 1 });
      expect(dials, repair).toHaveLength(0);
      expect(chaseStateLine((await store.getChase(call.id))!)).toBe(repair === "emergency" ? "Otto didn’t call them back: it turned out to be an emergency." : "Otto didn’t call them back: it looks like spam.");
    }
  });

  it("the owner can ask Otto to call back (at once, in hours), once", async () => {
    nowMs = WED_10AM;
    const { store, tenantId, chase, dials } = await rig({ ...ON, attempts: 2 });
    const call = missedCall(tenantId, { durationSeconds: 200, fields: { ...EMPTY, callerName: "Casey", problemDescription: "water heater" } });
    await store.saveCall(call);
    await chase.afterCall(call);
    expect(await store.getChase(call.id)).toBeNull();
    expect(await chase.canAsk(call)).toBe(true);
    const asked = await chase.ownerAsked(tenantId, call.id);
    expect(asked).toMatchObject({ reason: "owner_asked", dueAt: new Date(nowMs).toISOString() });
    expect(await chase.canAsk(call)).toBe(false);
    await chase.runOnce();
    expect(dials).toHaveLength(1);
    const emergency = missedCall(tenantId, { emergency: { emergency: true, severity: "urgent", score: 0.9, evidence: [], immediateInstruction: null } });
    await store.saveCall(emergency);
    expect(await chase.ownerAsked(tenantId, emergency.id)).toBe("Emergencies have their own follow-up.");
  });
});

describe("Chase: the call's prompt, opening and tools", () => {
  const config = shopConfig("shop");
  const base = (mode: "intake" | "book" | "notify", times: boolean) => buildLabS2sPrompt(config,
    { callAccess: "allowed", callerPhone: CALLER, localDate: "2026-12-02", localTime: "10:05", timezone: config.timezone, ownerName: "Sam" },
    { openTimes: times ? { spoken: "tomorrow at nine or two", starts: ["2026-12-03T14:00:00.000Z", "2026-12-03T19:00:00.000Z"] } : null, towns: config.serviceAreaTerms },
    chaseToolNames(config, "https://front-office.example", mode));
  const opening = "Hi, this is Otto from Suncoast Plumbing, returning your call from a few minutes ago, what can we help with?";

  it("intake: the incoming-call goals, turned around, with no times and nothing to book", () => {
    const prompt = buildChasePrompt(base("intake", false), { shop: "Suncoast Plumbing", owner: "Sam", opening, mode: "intake", openTimes: false });
    expect(prompt).toContain("You are calling back for Suncoast Plumbing");
    expect(prompt).not.toMatch(/answer(?:ing)? the phone/);
    expect(prompt).not.toContain("Thanks for calling");
    expect(prompt).toContain("# This call: you are calling them back");
    expect(prompt).toContain(`You already opened with: "${opening}"`);
    expect(prompt).toContain("Don't offer or book a time: say Sam will call them to set it up.");
    expect(prompt).toContain("You called them on this number, so it's the best one unless they say otherwise.");
    expect(prompt).not.toContain("Whether the number they're calling from is the best one");
    expect(prompt).toContain("# Find out");
    expect(prompt).toContain("If they ask not to be called again");
    expect(prompt).toContain("hang up without leaving a message");
    expect(prompt.indexOf("# This call")).toBeLessThan(prompt.indexOf("# Rules"));
    expect(prompt.indexOf("# You are Otto")).toBe(0);
    expect(chaseToolNames(config, "https://front-office.example", "intake")).toEqual(expect.not.arrayContaining(["book_slot", "request_human", "mark_spam_call"]));
    // The same address help as an incoming call, for a shop that asks for an address.
    expect(chaseToolNames(config, "https://front-office.example", "intake")).toContain("find_address");
  });

  it("book: the open times and book_slot when the calendar has times, else the intake", () => {
    const withTimes = buildChasePrompt(base("book", true), { shop: "Suncoast Plumbing", owner: "Sam", opening, mode: "book", openTimes: true });
    expect(withTimes).toContain("offer two of the open times below and book the one they pick");
    expect(withTimes).toContain("tomorrow at nine or two");
    expect(chaseToolNames(config, "https://front-office.example", "book")).toContain("book_slot");
    const none = buildChasePrompt(base("book", false), { shop: "Suncoast Plumbing", owner: "Sam", opening, mode: "book", openTimes: false });
    expect(none).toContain("Don't offer or book a time");
  });

  it("notify: only that the owner will call back, with no goals list or booking", () => {
    const prompt = buildChasePrompt(base("notify", false), { shop: "Suncoast Plumbing", owner: "Sam", opening, mode: "notify", openTimes: false });
    expect(prompt).toContain("Only let them know Sam got their call and will call them back soon.");
    expect(prompt).not.toContain("# Find out");
    expect(prompt).not.toContain("# Booking");
    expect(prompt).toContain("Gas, smoke, carbon monoxide or fire");
    expect(chaseToolNames(config, "https://front-office.example", "notify").sort()).toEqual(["save_intake", "triage_call"]);
  });

  it("keeps the shop's own tools (same webhooks) plus hang-up, never a transfer", () => {
    for (const mode of ["intake", "book", "notify"] as const) {
      const tools = chaseTools(config, "https://front-office.example", mode);
      expect(tools.some((tool) => tool.type === "hangup")).toBe(true);
      expect(tools.some((tool) => tool.type === "transfer")).toBe(false);
      for (const tool of tools.filter((item) => item.type === "webhook")) expect(String((tool.webhook as { url?: string }).url)).toMatch(/^https:\/\/front-office\.example\//);
    }
  });

  it("carries its state in client_state and reads back only its own", () => {
    const callId = randomUUID();
    const state = chaseCallClientState({ tenantId: "shop_1", callId, attempt: 2, generation: 3 });
    expect(chaseCallState(state)).toEqual({ tenantId: "shop_1", callId, attempt: 2, generation: 3 });
    // Without its dial's generation, a state is never read (it could move any dial).
    expect(chaseCallState(Buffer.from(`chase-call:${JSON.stringify({ t: "shop_1", c: callId, a: 2 })}`).toString("base64"))).toBeNull();
    expect(chaseCallState(Buffer.from("backup-call:{}").toString("base64"))).toBeNull();
    expect(chaseCallState(chaseCallClientState({ tenantId: "shop_1", callId, attempt: 3, generation: 4 }))).toEqual({ tenantId: "shop_1", callId, attempt: 3, generation: 4 });
    expect(chaseCallState(Buffer.from(`chase-call:${JSON.stringify({ t: "shop_1", c: callId, a: 4, g: 4 })}`).toString("base64"))).toBeNull();
  });

  it("dials with machine detection and the shop's number, and refuses a bad number without a request", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const caller = new TelnyxChaseCaller({
      apiKey: "KEY_synthetic", connectionId: "check-connection", webhookUrl: "https://front-office.example/webhooks/telnyx",
      fetcher: (async (input: string | URL, init?: RequestInit) => {
        requests.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return new Response(JSON.stringify({ data: { call_control_id: "v3:dialed" } }), { status: 200 });
      }) as typeof fetch,
    });
    const callId = randomUUID();
    expect(await caller.dial({ tenantId: "shop_1", callId, attempt: 1, generation: 1, to: CALLER, from: LINE })).toEqual({ kind: "placed", callControlId: "v3:dialed" });
    expect(requests[0]!.url).toBe("https://api.telnyx.com/v2/calls");
    expect(requests[0]!.body).toMatchObject({ connection_id: "check-connection", to: CALLER, from: LINE, answering_machine_detection: "premium", webhook_url: "https://front-office.example/webhooks/telnyx" });
    expect(chaseCallState(requests[0]!.body.client_state)).toEqual({ tenantId: "shop_1", callId, attempt: 1, generation: 1 });
    expect(await caller.dial({ tenantId: "shop_1", callId, attempt: 1, generation: 1, to: "+4420", from: LINE })).toMatchObject({ kind: "refused" });
    expect(requests).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ End to end over HTTP */

const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_WEBHOOK_SECRET: "whsec_synthetic_abcdefghijklmnopqrstuvwxyz",
  STRIPE_PRICE_ID_SOLO: "price_solo_synthetic", STRIPE_PRICE_ID_TEAM: "price_team_synthetic", STRIPE_PRICE_ID_FLEET: "price_fleet_synthetic",
};
const CHASE_PRICES = { STRIPE_PRICE_ID_CHASE_SOLO: "price_chase_solo", STRIPE_PRICE_ID_CHASE_TEAM: "price_chase_team" };

let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

async function app(flag: boolean, extraEnv: Record<string, string> = {}, options: { lab?: boolean } = {}) {
  nowMs = WED_10AM;
  const keys = generateKeyPairSync("ed25519");
  const rawPublicKey = (keys.publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(-32).toString("base64");
  const telnyx: Array<{ url: string; body: Record<string, unknown> }> = [];
  /** Telnyx requests whose URL matches this answer HTTP 500 (an outage). */
  let telnyxFailing: RegExp | null = null;
  const stripe: Array<{ method: string; url: string; body: string }> = [];
  let items: Array<{ id: string; price: { id: string }; metadata?: Record<string, string> }> = [{ id: "si_plan", price: { id: "price_solo_synthetic" } }];
  let deleteFailures = 0;
  // Stripe's idempotency: a create repeated with the same key replays the first answer and adds nothing.
  const createdByKey = new Map<string, string>();
  const createKeys: Array<string | null> = [];
  let lostCreateAnswers = 0;
  let created = 0;
  // A create held "in flight" at Stripe: the app's request times out; the same key meanwhile answers 409; it lands later.
  let holdNext = false;
  let held: { key: string; price: string } | null = null;
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.stripe.com/")) {
      const method = init?.method ?? "GET";
      stripe.push({ method, url, body: init?.body ? String(init.body) : "" });
      if (method === "GET" && url.includes("/v1/subscriptions/sub_synthetic")) return new Response(JSON.stringify({ id: "sub_synthetic", status: "active", customer: "cus_synthetic", items: { data: items } }), { status: 200 });
      if (method === "POST" && url.endsWith("/v1/subscription_items")) {
        const key = ((init?.headers ?? {}) as Record<string, string>)["idempotency-key"] ?? null;
        createKeys.push(key);
        if (key && createdByKey.has(key)) return new Response(JSON.stringify({ id: createdByKey.get(key) }), { status: 200 });
        if (key && held?.key === key) return new Response(JSON.stringify({ error: { message: "idempotency key in use by a request in progress" } }), { status: 409 });
        const form = new URLSearchParams(String(init?.body));
        if (holdNext && key) {
          holdNext = false;
          held = { key, price: form.get("price")! };
          return new Response(JSON.stringify({ error: { message: "synthetic timeout" } }), { status: 504 });
        }
        const id = created === 0 ? "si_chase" : `si_chase_${created}`;
        created += 1;
        items = [...items, { id, price: { id: form.get("price")! }, metadata: { otto_addon: form.get("metadata[otto_addon]") ?? "" } }];
        if (key) createdByKey.set(key, id);
        // Added, but the answer never reaches us (a timeout): the app can't tell it worked.
        if (lostCreateAnswers > 0) {
          lostCreateAnswers -= 1;
          return new Response(JSON.stringify({ error: { message: "synthetic timeout" } }), { status: 504 });
        }
        return new Response(JSON.stringify({ id }), { status: 200 });
      }
      const removed = method === "DELETE" ? /\/v1\/subscription_items\/([^/?]+)/.exec(url)?.[1] : undefined;
      if (removed) {
        if (deleteFailures > 0) {
          deleteFailures -= 1;
          return new Response(JSON.stringify({ error: { message: "synthetic outage" } }), { status: 500 });
        }
        items = items.filter((item) => item.id !== removed);
        return new Response(JSON.stringify({ id: removed, deleted: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "cs_synthetic", url: "https://checkout.stripe.com/c/pay/cs_synthetic" }), { status: 200 });
    }
    telnyx.push({ url, body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {} });
    if (telnyxFailing && telnyxFailing.test(url)) return new Response(JSON.stringify({ errors: [{ detail: "synthetic outage" }] }), { status: 500 });
    return new Response(JSON.stringify({ data: { call_control_id: `v3:chase-${telnyx.length}`, result: "ok" } }), { status: 200 });
  }) as typeof fetch;
  const envInput: Record<string, string> = {
    NODE_ENV: "production", DEMO_MODE: "false", PUBLIC_BASE_URL: "https://front-office.example",
    ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", SESSION_SIGNING_KEY: "session-signing-key-abcdefghijklmnopqrstuvwxyz",
    DATABASE_URL: "postgresql://synthetic", DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
    TELNYX_API_KEY: "KEY_synthetic", TELNYX_PUBLIC_KEY: rawPublicKey, TELNYX_FROM_NUMBER: "+15555550199", TELNYX_CHECK_CONNECTION_ID: "check-connection",
    RESEND_API_KEY: "re_synthetic_abcdefghijklmnopqrstuvwxyz", RESEND_FROM_EMAIL: "hello@front-office.example",
    LEAN_VOICE_TENANT_IDS: "*", ...STRIPE_ENV, ...CHASE_PRICES, ...(flag ? { CHASE_ENABLED: "true" } : {}), ...extraEnv,
  };
  let env = loadEnvironment(envInput);
  const store = new InMemoryStore();
  await store.saveConfig(createDemoConfig());
  const logs: Array<Record<string, unknown>> = [];
  const build = () => createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: (entry) => { logs.push(entry); }, fetcher, callSummarizer: null });
  let handler = build();
  server = createServer((request, response) => handler(request, response));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const base = `http://127.0.0.1:${address.port}`;
  const signup = await fetch(`${base}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Suncoast Plumbing", email: "chase@owner.example", password: "synthetic-password-42", consent: "yes", phone: "5555550100" }) });
  const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
  const account = (await store.getOwnerAccountByEmail("chase@owner.example"))!;
  const tenantId = account.tenantId;
  await store.saveConfig({ ...await store.getConfig(tenantId), businessName: "Suncoast Plumbing", timezone: "America/New_York", bookableHours: { weekdayStart: "08:00", weekdayEnd: "17:00", weekends: false }, planId: "solo" });
  await store.saveIntegrationSecret(tenantId, "telnyx", "inbound_number", LINE);
  await store.saveProviderRoute({ provider: "telnyx", externalId: "assistant-shop", tenantId, createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString() });
  if (options.lab) {
    // The lab list names this shop (CHASE_LAB_TENANT_IDS), as the env would on a deploy.
    env = loadEnvironment({ ...envInput, CHASE_LAB_TENANT_IDS: `shop_unrelated, ${tenantId}` });
    handler = build();
  }
  const settings = async () => (await fetch(`${base}/api/app/settings`, { headers: { cookie } })).json() as Promise<Record<string, unknown> & { csrf: string }>;
  const csrf = (await settings()).csrf;
  const api = (path: string, body: unknown = {}) => fetch(`${base}${path}`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body) });
  const webhook = (eventType: string, id: string, payload: Record<string, unknown>) => {
    const body = JSON.stringify({ data: { record_type: "event", event_type: eventType, id, occurred_at: new Date(nowMs).toISOString(), payload } });
    const timestamp = String(Math.floor(nowMs / 1_000));
    return fetch(`${base}/webhooks/telnyx`, { method: "POST", headers: { "content-type": "application/json", "telnyx-timestamp": timestamp, "telnyx-signature-ed25519": sign(null, Buffer.from(`${timestamp}|${body}`), keys.privateKey).toString("base64") }, body });
  };
  /** A voice tool request from the provider (signed like its webhooks), for the call it names. */
  const tool = (path: string, args: Record<string, unknown>) => {
    const body = JSON.stringify(args);
    const timestamp = String(Math.floor(nowMs / 1_000));
    return fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", "telnyx-timestamp": timestamp, "telnyx-signature-ed25519": sign(null, Buffer.from(`${timestamp}|${body}`), keys.privateKey).toString("base64"), "x-telnyx-call-control-id": String(args.provider_call_id) }, body });
  };
  /** An incoming call that hangs up after 8 seconds having said only "Hi, um". */
  const hangUp = async (callControlId: string, from = CALLER) => {
    const response = await webhook("call.conversation.ended", `evt-end-${callControlId}`, {
      assistant_id: "assistant-shop", call_control_id: callControlId, from, duration_sec: 8,
      messages: [{ role: "assistant", content: "Thanks for calling Suncoast Plumbing.", timestamp: new Date(nowMs - 8_000).toISOString() }, { role: "user", content: "Hi, um", timestamp: new Date(nowMs - 4_000).toISOString() }],
    });
    expect(response.status).toBe(200);
    return (await store.getCallByProviderId(callControlId))!;
  };
  const paid = async () => store.saveSubscription({ tenantId, providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", status: "active", currentPeriodEnd: "2027-01-01T00:00:00.000Z", providerEventCreatedAt: "2026-12-01T00:00:00.000Z", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" });
  const billing = {
    items: () => items, setItems: (next: typeof items) => { items = next; }, failNextDeletes: (count: number) => { deleteFailures = count; },
    loseNextCreateAnswers: (count: number) => { lostCreateAnswers = count; }, createKeys: () => createKeys,
    holdNextCreate: () => { holdNext = true; },
    /** The held create lands at Stripe now: the item is added under its key. */
    landHeldCreate: () => {
      if (!held) throw new Error("nothing held");
      const id = created === 0 ? "si_chase" : `si_chase_${created}`;
      created += 1;
      items = [...items, { id, price: { id: held.price }, metadata: { otto_addon: "chase" } }];
      createdByKey.set(held.key, id);
      held = null;
    },
  };
  return { base, cookie, store, tenantId, handler, telnyx, stripe, settings, api, webhook, hangUp, paid, env, billing, logs, tool, failTelnyx: (pattern: RegExp | null) => { telnyxFailing = pattern; } };
}

describe("Chase over HTTP (CHASE_ENABLED)", () => {
  it("Settings card, billing on and off, a hang-up called back, the assistant started, and the call card linked", async () => {
    const shop = await app(true);
    // The card: the Solo price in words, off, calls only.
    expect((await shop.settings()).chase).toEqual({
      available: true, on: false, reach: "call", attempts: 2, attemptChoices: [1, 2, 3], mode: "intake", priceCents: 2_000,
      schedule: "1st try about 2 minutes after the missed call, 2nd about an hour later, both within your business hours. If it looks like their phone is on Do Not Disturb, Otto tries once more right away.",
      priceLine: "$20 a month, added to your plan. Turn it off anytime.", reachAllowed: ["call"], textNote: expect.stringContaining("Texting callers"),
    });
    // No card on file yet: nothing is added.
    expect((await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" })).status).toBe(402);
    await shop.paid();
    // The text options are refused; a bad choice names the fix.
    const text = await shop.api("/api/app/chase", { on: true, reach: "text_then_call", attempts: 1, mode: "intake" });
    expect(text.status).toBe(400);
    expect(((await text.json()) as { error: string }).error).toMatch(/Texting callers/);
    // On: the add-on goes on the subscription at the Solo Chase price, then Chase is on.
    const on = await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 2, mode: "intake" });
    expect(on.status).toBe(200);
    expect(((await on.json()) as { chase: { on: boolean } }).chase.on).toBe(true);
    const added = shop.stripe.filter((request) => request.method === "POST" && request.url.endsWith("/v1/subscription_items"));
    expect(added).toHaveLength(1);
    expect(new URLSearchParams(added[0]!.body).get("price")).toBe("price_chase_solo");
    // Changing only the options never touches the bill.
    const writes = shop.stripe.filter((request) => request.method !== "GET").length;
    expect((await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 3, mode: "intake" })).status).toBe(200);
    expect(shop.stripe.filter((request) => request.method !== "GET")).toHaveLength(writes);
    // Off: Chase stops, then the item comes off.
    expect((await shop.api("/api/app/chase", { on: false, reach: "call", attempts: 3, mode: "intake" })).status).toBe(200);
    expect(shop.stripe.some((request) => request.method === "DELETE" && request.url.includes("/v1/subscription_items/si_chase"))).toBe(true);
    expect((await readChaseSettings(shop.store, shop.tenantId)).on).toBe(false);
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 2, mode: "intake" });

    // A caller hangs up after 8 seconds: queued for about two minutes later.
    const missed = await shop.hangUp("v3:incoming-1");
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "waiting", reason: "short", maxAttempts: 2, dueAt: new Date(nowMs + 2 * 60_000).toISOString() });
    // A member can't change Chase; the owner's card on the call says what's next.
    const card = await (await fetch(`${shop.base}/api/app/calls/${missed.id}`, { headers: { cookie: shop.cookie } })).json() as { chase: { line: string; state: string } | null; canAskChase: boolean };
    expect(card.chase).toMatchObject({ state: "waiting", line: "Otto will call them back." });
    expect(card.canAskChase).toBe(false);

    // Due: Otto dials from the shop's own number, with machine detection, over the Call Control connection.
    minutes(2);
    expect(await shop.handler.runChase()).toEqual({ dialed: 1, stopped: 0 });
    const dial = shop.telnyx.at(-1)!;
    expect(dial.url).toBe("https://api.telnyx.com/v2/calls");
    expect(dial.body).toMatchObject({ connection_id: "check-connection", to: CALLER, from: LINE, answering_machine_detection: "premium" });
    const callControlId = `v3:chase-${shop.telnyx.length}`;
    const state = String(dial.body.client_state);
    expect(chaseCallState(state)).toEqual({ tenantId: shop.tenantId, callId: missed.id, attempt: 1, generation: 1 });

    // Picked up: its checks, then the call itself speaks the opening line in Otto's voice (nothing listening yet).
    expect((await shop.webhook("call.answered", "evt-chase-answered", { call_control_id: callControlId, client_state: state })).status).toBe(200);
    const spoken = shop.telnyx.at(-1)!;
    expect(spoken.url).toBe(`https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/speak`);
    expect(spoken.body).toMatchObject({ payload: "Hi, this is Otto from Suncoast Plumbing, returning your call from a few minutes ago.", voice: expect.stringMatching(/^Telnyx\./) });
    // The line ends; a person is confirmed: Otto's assistant starts, carrying on the opening.
    await shop.webhook("call.speak.ended", "evt-chase-spoken", { call_control_id: callControlId, client_state: state });
    expect(shop.telnyx.at(-1)!.url).toContain("/actions/speak");
    expect((await shop.webhook("call.machine.premium.detection.ended", "evt-chase-human", { call_control_id: callControlId, client_state: state, result: "human_residence" })).status).toBe(200);
    const start = shop.telnyx.at(-1)!;
    expect(start.url).toBe(`https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/ai_assistant_start`);
    const opening = "What can we help with?";
    expect(start.body.greeting).toBe(opening);
    const assistant = start.body.assistant as { id: string; instructions: string; greeting: string; tools: Array<{ type: string; webhook?: { name?: string } }>; dynamic_variables: Record<string, string>; model?: unknown; voice_settings?: unknown };
    expect(assistant.id).toBe("assistant-shop");
    // The shop's own model and voice (the lean setup): never overridden.
    expect(assistant.model).toBeUndefined();
    expect(assistant.voice_settings).toBeUndefined();
    expect(assistant.greeting).toBe(opening);
    expect(assistant.instructions).toContain("# This call: you are calling them back");
    expect(assistant.instructions).toContain("You are calling back for Suncoast Plumbing");
    expect(assistant.instructions).toContain("Hi, this is Otto from Suncoast Plumbing, returning your call from a few minutes ago. What can we help with?");
    expect(assistant.tools.map((tool) => tool.type === "webhook" ? tool.webhook!.name : tool.type)).toEqual(expect.not.arrayContaining(["book_slot", "request_human", "transfer"]));
    expect(assistant.dynamic_variables).toMatchObject({ call_direction: "outbound_chase", opening_greeting: opening, caller_phone: CALLER, call_access: "allowed" });
    // The call back has its own record, flagged and linked.
    const record = (await shop.store.getCallByProviderId(callControlId))!;
    expect(record.qualityFlags).toContain(CHASE_CALL_FLAG);
    expect((await shop.store.getChase(missed.id))!.chaseCallId).toBe(record.id);
    // The assistant's call-start webhook gets the chase's variables, never an incoming call's admission.
    const init = await shop.webhook("assistant.initialization", "evt-chase-init", { assistant_id: "assistant-shop", call_control_id: callControlId, telnyx_end_user_target: CALLER });
    expect(((await init.json()) as { dynamic_variables: Record<string, string> }).dynamic_variables).toMatchObject({ call_direction: "outbound_chase", opening_greeting: opening });

    // They talk, then hang up; the conversation's end finishes the call back's record like any call.
    minutes(2);
    await shop.webhook("call.hangup", "evt-chase-hangup", { call_control_id: callControlId, client_state: state, hangup_cause: "normal_clearing" });
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "done", outcome: "talked" });
    expect((await shop.webhook("call.conversation.ended", "evt-chase-ended", {
      assistant_id: "assistant-shop", call_control_id: callControlId, from: CALLER, duration_sec: 95, client_state: state,
      messages: [
        { role: "assistant", content: opening, timestamp: new Date(nowMs - 95_000).toISOString() },
        { role: "user", content: "Oh hey, yeah, my kitchen sink is backed up.", timestamp: new Date(nowMs - 90_000).toISOString() },
        { role: "assistant", timestamp: new Date(nowMs - 10_000).toISOString(), tool_calls: [{ id: "tool-1", type: "function", function: { name: "save_intake", arguments: JSON.stringify({ caller_name: "Casey", callback_number: CALLER, problem_description: "Kitchen sink backed up" }) } }] },
      ],
    })).status).toBe(200);
    const finished = (await shop.store.getCallByProviderId(callControlId))!;
    expect(finished).toMatchObject({ billingDisposition: "not_billable", fields: { callerName: "Casey", problemDescription: "Kitchen sink backed up" } });
    expect(finished.qualityFlags).toContain(CHASE_CALL_FLAG);
    // The owner gets the normal summary for the call back.
    expect((await shop.store.listNotifications(finished.id)).length).toBeGreaterThan(0);
    // Both cards link to each other.
    const missedCard = await (await fetch(`${shop.base}/api/app/calls/${missed.id}`, { headers: { cookie: shop.cookie } })).json() as { chase: { line: string; chaseCallId: string } };
    expect(missedCard.chase).toMatchObject({ line: "Otto called them back and talked with them.", chaseCallId: finished.id });
    const chaseCard = await (await fetch(`${shop.base}/api/app/calls/${finished.id}`, { headers: { cookie: shop.cookie } })).json() as { chaseOf: string; chase: unknown; canAskChase: boolean };
    expect(chaseCard).toMatchObject({ chaseOf: missed.id, chase: null, canAskChase: false });
    // The call back never starts a chase of its own, and the same number isn't chased again this week.
    expect(await shop.store.getChase(finished.id)).toBeNull();
    minutes(30);
    const again = await shop.hangUp("v3:incoming-2");
    expect(await shop.store.getChase(again.id)).toBeNull();
  });

  it("voicemail: the opening line was spoken, the machine is hung up on, and no assistant or record ever exists", async () => {
    const shop = await app(true);
    await shop.paid();
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "notify" });
    const missed = await shop.hangUp("v3:incoming-vm", "+15555550150");
    minutes(5);
    await shop.handler.runChase();
    const state = String(shop.telnyx.at(-1)!.body.client_state);
    const callControlId = `v3:chase-${shop.telnyx.length}`;
    // Voicemail after 20 seconds of ringing: an ordinary miss (no Do Not Disturb redial).
    nowMs += 20_000;
    await shop.webhook("call.answered", "evt-vm-answered", { call_control_id: callControlId, client_state: state });
    expect(shop.telnyx.at(-1)!.url).toBe(`https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/speak`);
    await shop.webhook("call.speak.ended", "evt-vm-spoken", { call_control_id: callControlId, client_state: state });
    nowMs += 3_000;
    await shop.webhook("call.machine.premium.detection.ended", "evt-vm-machine", { call_control_id: callControlId, client_state: state, result: "machine" });
    expect(shop.telnyx.at(-1)!.url).toBe(`https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/hangup`);
    expect(shop.telnyx.some((request) => request.url.endsWith("/actions/ai_assistant_start"))).toBe(false);
    await shop.webhook("call.hangup", "evt-vm-hangup", { call_control_id: callControlId, client_state: state });
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "done", outcome: "voicemail", chaseCallId: null });
    expect(await shop.store.getCallByProviderId(callControlId)).toBeNull();
  });

  it("a plan without a Chase price shows the card with no switch, and can't turn it on", async () => {
    const shop = await app(true, { STRIPE_PRICE_ID_CHASE_SOLO: "" });
    await shop.paid();
    expect((await shop.settings()).chase).toMatchObject({ available: false, priceCents: null, priceLine: null });
    expect((await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" })).status).toBe(409);
    expect(shop.stripe.filter((request) => request.url.includes("/v1/subscription_items"))).toHaveLength(0);
  });

  it("off always takes Chase off the bill: a failed removal is finished by the next off, found by its tag (review P1-4)", async () => {
    const shop = await app(true);
    await shop.paid();
    expect((await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" })).status).toBe(200);
    expect(shop.billing.items().find((item) => item.id === "si_chase")).toMatchObject({ price: { id: "price_chase_solo" }, metadata: { otto_addon: "chase" } });
    // Stripe fails the removal: Chase is off at once, the bill isn't yet, and the owner is told.
    shop.billing.failNextDeletes(1);
    const failed = await shop.api("/api/app/chase", { on: false, reach: "call", attempts: 1, mode: "intake" });
    expect(failed.status).toBe(502);
    expect((await readChaseSettings(shop.store, shop.tenantId)).on).toBe(false);
    expect(shop.billing.items().some((item) => item.id === "si_chase")).toBe(true);
    // Saving off again (the setting is already off) finishes it.
    expect((await shop.api("/api/app/chase", { on: false, reach: "call", attempts: 1, mode: "intake" })).status).toBe(200);
    expect(shop.billing.items().some((item) => item.id === "si_chase")).toBe(false);
    // An item tagged as ours at a price we no longer know (a changed price id) is still found and removed.
    shop.billing.setItems([...shop.billing.items(), { id: "si_chase_old", price: { id: "price_chase_retired" }, metadata: { otto_addon: "chase" } }]);
    expect((await shop.api("/api/app/chase", { on: false, reach: "call", attempts: 1, mode: "intake" })).status).toBe(200);
    expect(shop.billing.items().map((item) => item.id)).toEqual(["si_plan"]);
    // Off with nothing on the bill writes nothing.
    const writes = shop.stripe.filter((request) => request.method !== "GET").length;
    expect((await shop.api("/api/app/chase", { on: false, reach: "call", attempts: 1, mode: "intake" })).status).toBe(200);
    expect(shop.stripe.filter((request) => request.method !== "GET")).toHaveLength(writes);
  });

  it("Do Not Disturb over the webhooks: voicemail at once is hung up on and redialed once, same try", async () => {
    const shop = await app(true);
    await shop.paid();
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" });
    const missed = await shop.hangUp("v3:incoming-dnd", "+15555550152");
    minutes(2);
    await shop.handler.runChase();
    const state = String(shop.telnyx.at(-1)!.body.client_state);
    const first = `v3:chase-${shop.telnyx.length}`;
    nowMs += 2_000;
    await shop.webhook("call.answered", "evt-dnd-answered", { call_control_id: first, client_state: state });
    nowMs += 2_000;
    await shop.webhook("call.machine.premium.detection.ended", "evt-dnd-machine", { call_control_id: first, client_state: state, result: "machine" });
    expect(shop.telnyx.at(-1)!.url).toBe(`https://api.telnyx.com/v2/calls/${encodeURIComponent(first)}/actions/hangup`);
    await shop.webhook("call.hangup", "evt-dnd-hangup", { call_control_id: first, client_state: state, hangup_cause: "normal_clearing" });
    const card = await (await fetch(`${shop.base}/api/app/calls/${missed.id}`, { headers: { cookie: shop.cookie } })).json() as { chase: { line: string } };
    expect(card.chase.line).toBe("Their phone may be on Do Not Disturb. Otto is trying once more.");
    nowMs += 75_000;
    expect(await shop.handler.runChase()).toEqual({ dialed: 1, stopped: 0 });
    expect(chaseCallState(shop.telnyx.at(-1)!.body.client_state)).toEqual({ tenantId: shop.tenantId, callId: missed.id, attempt: 1, generation: 2 });
    expect(shop.telnyx.filter((request) => request.url === "https://api.telnyx.com/v2/calls")).toHaveLength(2);
  });

  it("on never adds a second Chase item: one idempotency key per on, reused on retry; duplicates are removed (review r2 P1-3)", async () => {
    const shop = await app(true);
    await shop.paid();
    const chaseItems = () => shop.billing.items().filter((item) => item.metadata?.otto_addon === "chase");
    // Stripe adds the item but the answer is lost: the owner sees an error and Chase stays off.
    shop.billing.loseNextCreateAnswers(1);
    expect((await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" })).status).toBe(502);
    expect((await readChaseSettings(shop.store, shop.tenantId)).on).toBe(false);
    expect(chaseItems()).toHaveLength(1);
    // The retry finds it and adds nothing; Chase is on with one item.
    expect((await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" })).status).toBe(200);
    expect(chaseItems()).toHaveLength(1);
    expect((await readChaseSettings(shop.store, shop.tenantId)).on).toBe(true);
    // An add whose answer was lost is settled with its own key before anything else (Stripe replays it, adding
    // nothing); only then is a new add made, with a new key (here the item had been removed in Stripe meanwhile).
    await shop.api("/api/app/chase", { on: false, reach: "call", attempts: 1, mode: "intake" });
    expect(chaseItems()).toHaveLength(0);
    const before = shop.billing.createKeys().length;
    shop.billing.loseNextCreateAnswers(1);
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" });
    shop.billing.setItems(shop.billing.items().filter((item) => item.metadata?.otto_addon !== "chase"));
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" });
    const keys = shop.billing.createKeys().slice(before);
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(/^chase-on:/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(chaseItems()).toHaveLength(1);
    // Every "on" after a finished one or an "off" uses a new key.
    await shop.api("/api/app/chase", { on: false, reach: "call", attempts: 1, mode: "intake" });
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" });
    expect(shop.billing.createKeys().at(-1)).not.toBe(keys[0]);
    // Two Chase items on the bill (an earlier double add): the next on keeps one.
    shop.billing.setItems([...shop.billing.items(), { id: "si_chase_dup", price: { id: "price_chase_solo" }, metadata: { otto_addon: "chase" } }]);
    await saveChaseSettings(shop.store, shop.tenantId, { ...ON, on: false });
    expect((await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" })).status).toBe(200);
    expect(chaseItems()).toHaveLength(1);
  });

  it("an add that times out, then Off, then On, then lands: one item or none, as the last request asked (r3 D)", async () => {
    for (const last of ["on", "off"] as const) {
      const shop = await app(true);
      await shop.paid();
      const chaseItems = () => shop.billing.items().filter((item) => item.metadata?.otto_addon === "chase");
      const turn = (on: boolean) => shop.api("/api/app/chase", { on, reach: "call", attempts: 1, mode: "intake" });
      // On: Stripe has the add in flight and our request times out.
      shop.billing.holdNextCreate();
      expect((await turn(true)).status).toBe(502);
      // Off: the add can't be settled while it is in flight, so it is kept on record (never thrown away), and Chase is off.
      expect((await turn(false)).status).toBe(502);
      expect((await readChaseSettings(shop.store, shop.tenantId)).on).toBe(false);
      if (last === "on") {
        // On again: the same add is still in flight; nothing new is created.
        expect((await turn(true)).status).toBe(502);
      }
      // The original add lands.
      shop.billing.landHeldCreate();
      expect(chaseItems()).toHaveLength(1);
      // The last request, retried, settles it: one item for "on", none for "off". Never two.
      expect((await turn(last === "on")).status).toBe(200);
      expect(chaseItems(), last).toHaveLength(last === "on" ? 1 : 0);
      expect((await readChaseSettings(shop.store, shop.tenantId)).on).toBe(last === "on");
      const keys = shop.billing.createKeys().filter((key): key is string => Boolean(key));
      // One add, one key, through every retry (until Stripe confirmed it).
      expect(new Set(keys).size, last).toBe(1);
    }
  });

  it("a STOP is saved before its webhook is marked done: a failed save is redelivered, and a live call back is hung up (r3 B)", async () => {
    const shop = await app(true);
    await shop.paid();
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" });
    const missed = await shop.hangUp("v3:incoming-stop", "+15555550160");
    minutes(2);
    await shop.handler.runChase();
    const state = String(shop.telnyx.at(-1)!.body.client_state);
    const callControlId = `v3:chase-${shop.telnyx.length}`;
    await shop.webhook("call.initiated", "evt-stop-init", { call_control_id: callControlId, client_state: state });
    const stopText = (id: string) => shop.webhook("message.received", id, { id: `msg-${id}`, autoresponse_type: "stop", from: { phone_number: "+15555550160" }, to: [{ phone_number: LINE }], text: "STOP" });
    const save = shop.store.setSmsOptOut.bind(shop.store);
    let failing = true;
    shop.store.setSmsOptOut = async (...args) => { if (failing) throw new Error("synthetic database outage"); return save(...args); };
    const first = await stopText("evt-stop-1");
    expect(first.status).toBeGreaterThanOrEqual(500);
    expect(await shop.store.isSmsOptedOut(shop.tenantId, "+15555550160")).toBe(false);
    failing = false;
    // Telnyx redelivers the same event: it is not a "duplicate" (it was never marked done), and the opt-out is saved.
    const again = await stopText("evt-stop-1");
    expect(again.status).toBe(200);
    expect(await again.json()).not.toHaveProperty("duplicate");
    expect(await shop.store.isSmsOptedOut(shop.tenantId, "+15555550160")).toBe(true);
    // The call back ringing that number was hung up, and the chase stopped.
    expect(shop.telnyx.some((request) => request.url === `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/hangup`)).toBe(true);
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "stopped" });
    // A third delivery is a duplicate.
    expect(await (await stopText("evt-stop-1")).json()).toMatchObject({ duplicate: true });
  });

  it("deleting the call from any route stops and hangs up its call back (r3 A)", async () => {
    const shop = await app(true);
    await shop.paid();
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" });
    const missed = await shop.hangUp("v3:incoming-del", "+15555550161");
    minutes(2);
    await shop.handler.runChase();
    const state = String(shop.telnyx.at(-1)!.body.client_state);
    const callControlId = `v3:chase-${shop.telnyx.length}`;
    await shop.webhook("call.initiated", "evt-del-init", { call_control_id: callControlId, client_state: state });
    const { csrf } = await shop.settings();
    const removed = await fetch(`${shop.base}/api/app/calls/${missed.id}`, { method: "DELETE", headers: { cookie: shop.cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ confirm: "delete" }) });
    expect(removed.status).toBe(200);
    expect(shop.telnyx.some((request) => request.url === `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/hangup`)).toBe(true);
    // A person picking up anyway is never talked to: hung up before Otto speaks.
    const before = shop.telnyx.length;
    await shop.webhook("call.machine.premium.detection.ended", "evt-del-human", { call_control_id: callControlId, client_state: state, result: "human_residence" });
    expect(shop.telnyx.slice(before).some((request) => request.url.endsWith("/actions/ai_assistant_start"))).toBe(false);
  });

  it("the third try goes out the next morning and runs end to end through the webhooks (review P2-6)", async () => {
    const shop = await app(true);
    await shop.paid();
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 3, mode: "intake" });
    const missed = await shop.hangUp("v3:incoming-3x", "+15555550151");
    const tryOnce = async (attempt: number, answer: boolean) => {
      expect(await shop.handler.runChase(), `try ${attempt}`).toEqual({ dialed: 1, stopped: 0 });
      const dial = shop.telnyx.at(-1)!;
      expect(dial.url).toBe("https://api.telnyx.com/v2/calls");
      const state = String(dial.body.client_state);
      expect(chaseCallState(state)).toEqual({ tenantId: shop.tenantId, callId: missed.id, attempt, generation: attempt });
      const callControlId = `v3:chase-${shop.telnyx.length}`;
      expect((await shop.webhook("call.initiated", `evt-${attempt}-init`, { call_control_id: callControlId, client_state: state })).status).toBe(200);
      if (answer) {
        await shop.webhook("call.answered", `evt-${attempt}-answered`, { call_control_id: callControlId, client_state: state });
        await shop.webhook("call.speak.ended", `evt-${attempt}-spoken`, { call_control_id: callControlId, client_state: state });
        expect((await shop.webhook("call.machine.premium.detection.ended", `evt-${attempt}-human`, { call_control_id: callControlId, client_state: state, result: "human_business" })).status).toBe(200);
        expect(shop.telnyx.at(-1)!.url).toBe(`https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/ai_assistant_start`);
        expect(chaseCallState(shop.telnyx.at(-1)!.body.client_state)).toEqual({ tenantId: shop.tenantId, callId: missed.id, attempt, generation: attempt });
      }
      expect((await shop.webhook("call.hangup", `evt-${attempt}-hangup`, { call_control_id: callControlId, client_state: state, hangup_cause: answer ? "normal_clearing" : "timeout" })).status).toBe(200);
      return callControlId;
    };
    minutes(2);
    await tryOnce(1, false);
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "waiting", attempts: 1, dueAt: new Date(nowMs + 60 * 60_000).toISOString() });
    minutes(60);
    await tryOnce(2, false);
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "waiting", attempts: 2, dueAt: "2026-12-03T14:00:00.000Z" });
    nowMs = Date.parse("2026-12-03T14:00:00.000Z");
    const third = await tryOnce(3, true);
    const record = (await shop.store.getCallByProviderId(third))!;
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "done", outcome: "talked", attempts: 3, chaseCallId: record.id });
    nowMs += 24 * 60 * 60_000;
    expect(await shop.handler.runChase()).toEqual({ dialed: 0, stopped: 0 });
  });

  it("Stripe dropping the add-on turns Chase off; Stripe never turns it on", async () => {
    const shop = await app(true);
    await shop.paid();
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" });
    expect((await readChaseSettings(shop.store, shop.tenantId)).on).toBe(true);
    const client = createStripeClient(shop.env, fetch)!;
    expect(client.chasePrices().sort()).toEqual(["price_chase_solo", "price_chase_team"]);
    expect(client.chasePrice("fleet")).toBeUndefined();
  });
});

describe("Chase off (CHASE_ENABLED unset): nothing changes", () => {
  it("no card, no route, no queue, no Stripe price and no sweep", async () => {
    const shop = await app(false);
    await shop.paid();
    // Even a shop that had Chase on before the flag went off.
    await saveChaseSettings(shop.store, shop.tenantId, ON);
    const settings = await shop.settings();
    expect(settings).not.toHaveProperty("chase");
    expect((await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" })).status).toBe(404);
    const missed = await shop.hangUp("v3:incoming-off");
    expect(shop.store.chases.size).toBe(0);
    expect((await shop.api(`/api/app/calls/${missed.id}/chase`)).status).toBe(404);
    const card = await (await fetch(`${shop.base}/api/app/calls/${missed.id}`, { headers: { cookie: shop.cookie } })).json() as Record<string, unknown>;
    for (const key of ["chase", "chaseOf", "canAskChase"]) expect(card).not.toHaveProperty(key);
    expect(await shop.handler.runChase()).toEqual({ dialed: 0, stopped: 0 });
    expect(shop.handler.chaseAfterCall).toBeNull();
    expect(createStripeClient(shop.env, fetch)!.chasePrices()).toEqual([]);
    expect(shop.telnyx.filter((request) => request.url.includes("/v2/calls"))).toHaveLength(0);
    expect(shop.stripe.filter((request) => request.url.includes("/v1/subscription_items"))).toHaveLength(0);
    // The shop's incoming call is billed and recorded exactly as before.
    expect(missed).toMatchObject({ billingDisposition: "billable" });
    expect(missed.qualityFlags).not.toContain(CHASE_CALL_FLAG);
  });

  it("CallService without the hook finishes a call exactly as before", async () => {
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    await store.saveConfig(shopConfig("shop"));
    await saveChaseSettings(store, "shop", ON);
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example");
    const call = await service.finalize({
      webhookEventId: "evt-off", tenantId: "shop", providerCallId: "v3:off", fromNumber: CALLER, startedAt: new Date(nowMs - 8_000).toISOString(), endedAt: new Date(nowMs).toISOString(),
      durationSeconds: 8, fields: { ...EMPTY, callbackNumber: CALLER }, transcript: "Caller: Hi, um", recordingUrl: null, consentState: "unknown",
    });
    expect(call.billingDisposition).toBe("billable");
    expect(store.chases.size).toBe(0);
  });
});

describe("Chase calls never text the caller (review P2-5)", () => {
  async function service(customerSmsEnabled: boolean) {
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    await store.saveConfig({ ...shopConfig("shop"), customerSmsEnabled });
    return { store, calls: new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example") };
  }
  const confirmed = (callId: string) => ({
    id: randomUUID(), tenantId: "shop", callId, requestedStart: "2026-12-03T15:00:00.000Z", requestedEnd: "2026-12-03T16:00:00.000Z", status: "confirmed" as const,
    providerEventId: "evt", writeVerifiedAt: new Date(nowMs).toISOString(), confirmationNotificationId: null, verificationFailures: [], failureReason: null,
    createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString(),
  });
  const finish = (calls: CallService, providerCallId: string) => calls.finalize({
    webhookEventId: `evt-${providerCallId}`, tenantId: "shop", providerCallId, fromNumber: CALLER, startedAt: new Date(nowMs - 90_000).toISOString(), endedAt: new Date(nowMs).toISOString(),
    durationSeconds: 90, fields: { ...EMPTY, callerName: "Casey", callbackNumber: CALLER, problemDescription: "Kitchen sink backed up" }, transcript: "Caller: my sink is backed up", recordingUrl: null, consentState: "unknown",
  });

  it("no booking confirmation text for a booked call back; an incoming call still gets one", async () => {
    const { store, calls } = await service(true);
    const chaseRecord = await calls.recordStarted({ eventId: "start-chase", tenantId: "shop", providerCallId: "v3:chase-sms", fromNumber: CALLER, startedAt: new Date(nowMs - 90_000).toISOString(), chase: true });
    await store.saveBooking(confirmed(chaseRecord.id));
    const finished = await finish(calls, "v3:chase-sms");
    expect(finished.qualityFlags).toContain(CHASE_CALL_FLAG);
    expect(finished.qualityFlags).not.toContain("customer_confirmation_not_queued");
    expect((await store.listNotifications(finished.id)).filter((item) => item.destinationRef.startsWith("tel:"))).toHaveLength(0);
    // The control: the same on an incoming call texts the caller.
    const incoming = await calls.recordStarted({ eventId: "start-in", tenantId: "shop", providerCallId: "v3:in-sms", fromNumber: CALLER, startedAt: new Date(nowMs - 90_000).toISOString() });
    await store.saveBooking(confirmed(incoming.id));
    const control = await finish(calls, "v3:in-sms");
    expect((await store.listNotifications(control.id)).some((item) => item.idempotencyKey === `customer-confirmation:${control.id}`)).toBe(true);
  });

  it("no 'we may have been disconnected' text when a call back is closed blind", async () => {
    const { store, calls } = await service(true);
    const chaseRecord = await calls.recordStarted({ eventId: "start-blind", tenantId: "shop", providerCallId: "v3:chase-blind", fromNumber: CALLER, startedAt: new Date(nowMs).toISOString(), chase: true });
    const incoming = await calls.recordStarted({ eventId: "start-blind-in", tenantId: "shop", providerCallId: "v3:in-blind", fromNumber: "+15555550143", startedAt: new Date(nowMs).toISOString() });
    nowMs += 40 * 60_000;
    expect(await calls.recoverStaleCalls("shop")).toBe(2);
    const closed = (await store.getCall(chaseRecord.id))!;
    expect(closed.qualityFlags).toEqual(expect.arrayContaining([CHASE_CALL_FLAG, "call_ended_without_final_provider_payload"]));
    expect((await store.listNotifications(chaseRecord.id)).filter((item) => item.idempotencyKey.startsWith("missed-call-text:"))).toHaveLength(0);
    expect((await store.listNotifications(incoming.id)).some((item) => item.idempotencyKey.startsWith("missed-call-text:"))).toBe(true);
  });
});

describe("Chase review round 2", () => {
  it("a 'don't call me' that a repair adds to the call stops the dial and is kept for good (r2 P1-1)", async () => {
    nowMs = WED_10AM;
    const { store, tenantId, chase, dials, missed } = await rig();
    const call = await missed();
    // The record is repaired from the provider: the caller's last words, missed before, ask not to be called.
    await store.saveCall({ ...call, transcript: "Otto: Thanks for calling.\nCaller: Hi, um, actually please don't call me back." });
    minutes(2);
    expect(await chase.runOnce()).toEqual({ dialed: 0, stopped: 1 });
    expect(dials).toHaveLength(0);
    expect(await store.isChaseDoNotCall(tenantId, CALLER)).toBe(true);
    expect(chaseStateLine((await store.getChase(call.id))!)).toBe("Otto didn’t call them back: they asked not to be called.");
  });

  it("CallService's repair keeps the opt-out and never starts a call back (r2 P1-1)", async () => {
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    await store.saveConfig({ ...shopConfig("shop") });
    await saveChaseSettings(store, "shop", ON);
    const chase = new Chase(store, clock, { available: async () => true, dial: async () => ({ kind: "placed", callControlId: "v3:x" }) });
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example", { afterCall: (call, how) => chase.afterCall(call, how) });
    // An incoming call closed blind (dropped): queued for a call back.
    const started = await service.recordStarted({ eventId: "evt-start", tenantId: "shop", providerCallId: "v3:repair", fromNumber: CALLER, startedAt: new Date(nowMs).toISOString() });
    nowMs += 40 * 60_000;
    expect(await service.recoverStaleCalls("shop")).toBe(1);
    const queued = await store.getChase(started.id);
    // The provider's history then repairs it: the caller said not to call.
    await service.finalizeFromProviderHistory({
      webhookEventId: "evt-repair", tenantId: "shop", providerCallId: "v3:repair", fromNumber: CALLER, startedAt: started.startedAt, endedAt: new Date(nowMs).toISOString(),
      durationSeconds: 20, fields: { ...EMPTY, callbackNumber: CALLER }, transcript: "Caller: wrong number, don't call me again", recordingUrl: null, consentState: "unknown",
    }, { mode: "repair" });
    expect(await store.isChaseDoNotCall("shop", CALLER)).toBe(true);
    // Whatever was queued for it never dials.
    if (queued) {
      nowMs += 5 * 60_000;
      await chase.runOnce();
      expect((await store.getChase(started.id))!.status).toBe("stopped");
    }
  });

  it("no lock is held across the dial: STOP, Off and deletion land at once and the call is hung up as soon as it exists (r3 A)", async () => {
    for (const change of ["stop", "off", "delete", "dnc"] as const) {
      nowMs = WED_10AM;
      const store = new InMemoryStore();
      await store.saveConfig(shopConfig("shop"));
      await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", LINE);
      await saveChaseSettings(store, "shop", ON);
      const hangups: string[] = [];
      let release!: () => void;
      const dialing = new Promise<void>((resolve) => { release = resolve; });
      let started!: () => void;
      const inFlight = new Promise<void>((resolve) => { started = resolve; });
      const chase = new Chase(store, clock, {
        available: async () => true, hangUp: async (id) => { hangups.push(id); },
        dial: async () => { started(); await dialing; return { kind: "placed", callControlId: "v3:in-flight" }; },
      });
      const deletion = new DataDeletionService(store, null, clock, { beforeCallDeleted: (_tenantId, callId) => chase.cancel({ callId }, "the call was deleted").then(() => undefined) });
      const call = missedCall("shop");
      await store.saveCall(call);
      await chase.afterCall(call);
      minutes(2);
      const sweep = chase.runOnce();
      await inFlight;
      // While Telnyx is still answering the dial, the stop lands at once (nothing waits on the dial)...
      if (change === "stop") { await store.setSmsOptOut("shop", CALLER, true); await chase.cancel({ phone: CALLER }, "they texted STOP"); }
      if (change === "off") { await saveChaseSettings(store, "shop", { ...ON, on: false }); await chase.cancel({ tenantId: "shop" }, "Chase is off"); }
      if (change === "delete") expect(await deletion.deleteCall("shop", call.id)).toBe(true);
      if (change === "dnc") await chase.doNotCall("shop", CALLER);
      expect(hangups, change).toEqual([]);
      // ...and the call is hung up the moment it exists.
      release();
      await sweep;
      expect(hangups, change).toEqual(["v3:in-flight"]);
      const after = await store.getChase(call.id);
      if (change === "delete") expect(after).toBeNull();
      else expect(after, change).toMatchObject({ status: "stopped" });
    }
  });

  it("a STOP, Off or deletion after the call is placed hangs it up now; picking up re-checks first (r3 A)", async () => {
    nowMs = WED_10AM;
    const hangups: string[] = [];
    const { store, tenantId, missed } = await rig({ ...ON, attempts: 2 });
    const chase = new Chase(store, clock, { available: async () => true, hangUp: async (id) => { hangups.push(id); }, dial: async () => ({ kind: "placed", callControlId: "v3:live" }) });
    const call = await missed();
    minutes(2);
    await chase.runOnce();
    const ref = await dialRef(store, call.id);
    expect(await chase.seen(ref, "v3:live")).toBe(true);
    await store.setSmsOptOut(tenantId, CALLER, true);
    expect(await chase.cancel({ phone: CALLER }, "they texted STOP")).toBe(1);
    expect(hangups).toEqual(["v3:live"]);
    expect(await store.getChase(call.id)).toMatchObject({ status: "stopped" });
    // A suppression the cancel missed is caught when the phone picks up, and again when a person answers.
    nowMs = WED_10AM;
    const second = await rig({ ...ON, attempts: 2 });
    const quiet = new Chase(second.store, clock, { available: async () => true, dial: async () => ({ kind: "placed", callControlId: "v3:ring" }) });
    const other = await second.missed();
    minutes(2);
    await quiet.runOnce();
    const ring = await dialRef(second.store, other.id);
    await second.store.addChaseDoNotCall(second.tenantId, CALLER, new Date(nowMs).toISOString());
    expect(await quiet.pickedUp(ring, "v3:ring")).toBe(false);
    expect(await quiet.answered(ring, "v3:ring")).toBe(false);
    expect(await second.store.getChase(other.id)).toMatchObject({ status: "stopped" });
  });

  it("the clock is read again right before the request: a claim that ran past closing is un-claimed, never dialed (r3 A)", async () => {
    nowMs = Date.parse("2026-12-02T21:57:30.000Z"); // 4:57:30 PM
    const { store, chase, dials, missed } = await rig({ ...ON, attempts: 2 });
    const call = await missed();
    minutes(2); // 4:59:30, due
    // Saving the claim is slow: by the time it is done it's past 5.
    const save = store.saveChase.bind(store);
    store.saveChase = async (item) => { if (item.status === "calling") nowMs = Date.parse("2026-12-02T22:00:30.000Z"); return save(item); };
    expect(await chase.runOnce()).toEqual({ dialed: 0, stopped: 0 });
    expect(dials).toHaveLength(0);
    expect(await store.getChase(call.id)).toMatchObject({ status: "waiting", attempts: 0, dueAt: "2026-12-03T13:00:00.000Z" });
    // The next morning it goes out as the first try, with a new dial generation.
    store.saveChase = save;
    nowMs = Date.parse("2026-12-03T13:00:00.000Z");
    await chase.runOnce();
    expect(dials.map((dial) => [dial.attempt, dial.generation])).toEqual([[1, 2]]);
  });

  it("every provider request is bounded end to end: a body that never ends is 'unknown' at the deadline (r3 C)", async () => {
    const stalled = (async () => new Response(new ReadableStream({ start() { /* headers sent, the body never comes */ } }), { status: 200 })) as unknown as typeof fetch;
    const started = Date.now();
    await expect(boundedRequest(stalled, "https://api.telnyx.com/v2/calls", { method: "POST" }, 50)).rejects.toThrow(/no answer within 50 ms/);
    expect(Date.now() - started).toBeLessThan(2_000);
    const caller = new TelnyxChaseCaller({ apiKey: "KEY_synthetic", connectionId: "check-connection", webhookUrl: "https://front-office.example/webhooks/telnyx", fetcher: stalled, deadlineMs: 50 });
    expect(await caller.dial({ tenantId: "shop_1", callId: randomUUID(), attempt: 1, generation: 1, to: CALLER, from: LINE })).toMatchObject({ kind: "unknown" });
    await expect(caller.hangUp("v3:x", "cmd")).rejects.toThrow(/no answer within/);
  });

  it("the time is read again right before the dial: a check that runs past closing never dials (r2 P1-2)", async () => {
    nowMs = Date.parse("2026-12-02T21:57:30.000Z"); // 4:57:30 PM
    const { store, chase, dials, missed } = await rig();
    const call = await missed();
    minutes(2); // 4:59:30, due
    // The checks take a while (a slow database): by the time they finish it's past 5.
    const slow = store.getCallbackTaskForCall.bind(store);
    store.getCallbackTaskForCall = async (callId: string) => { nowMs = Date.parse("2026-12-02T22:00:30.000Z"); return slow(callId); };
    expect(await chase.runOnce()).toEqual({ dialed: 0, stopped: 0 });
    expect(dials).toHaveLength(0);
    expect((await store.getChase(call.id))!.dueAt).toBe("2026-12-03T13:00:00.000Z");
  });

  it("an earlier dial's webhooks never move the current dial: answered, detection and hang-up (r2 P2-4)", async () => {
    nowMs = WED_10AM;
    const { store, tenantId, chase, missed } = await rig({ ...ON, attempts: 2 });
    const call = await missed();
    minutes(2);
    await chase.runOnce();
    const first = await dialRef(store, call.id);
    nowMs += 2_000;
    await chase.hungUp(first, "call_rejected");
    nowMs += 75_000;
    await chase.runOnce();
    const second = await dialRef(store, call.id);
    expect(second).toEqual({ tenantId, callId: call.id, attempt: 1, generation: 2 });
    // The first call's late answer is not the redial's answer, and doesn't block it.
    expect(await chase.answered(first, "v3:old")).toBe(false);
    await chase.pickedUp(first, "v3:old");
    expect(await store.getChase(call.id)).toMatchObject({ answered: false, dial: { generation: 2, pickedUpAt: null } });
    expect(await chase.answered(second, "v3:chase-2")).toBe(true);
    // An old hang-up can't end the call that's talking.
    await chase.hungUp(first, "normal_clearing");
    expect(await store.getChase(call.id)).toMatchObject({ status: "calling", answered: true });
    await chase.hungUp(second, "normal_clearing");
    expect(await store.getChase(call.id)).toMatchObject({ status: "done", outcome: "talked" });
  });

  it("a call back's record carries its flag from its very first write (r2 P2-5)", async () => {
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    await store.saveConfig({ ...shopConfig("shop"), customerSmsEnabled: true });
    const writes: string[][] = [];
    const save = store.saveCall.bind(store);
    store.saveCall = async (call: CallRecord) => { if (call.providerCallId === "v3:flagged") writes.push([...call.qualityFlags]); return save(call); };
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example");
    const record = await service.recordStarted({ eventId: "evt-flag", tenantId: "shop", providerCallId: "v3:flagged", fromNumber: CALLER, startedAt: new Date(nowMs).toISOString(), chase: true });
    expect(record.qualityFlags).toContain(CHASE_CALL_FLAG);
    expect(writes.length).toBeGreaterThan(0);
    for (const flags of writes) expect(flags).toContain(CHASE_CALL_FLAG);
    // A retried start (the same event) returns the flagged record, never an unflagged one.
    expect((await service.recordStarted({ eventId: "evt-flag", tenantId: "shop", providerCallId: "v3:flagged", fromNumber: CALLER, startedAt: new Date(nowMs).toISOString(), chase: true })).qualityFlags).toContain(CHASE_CALL_FLAG);
  });

  it("a DND redial the worker missed expires with the iPhone's 3 minutes, and the normal schedule resumes (r2 P2-6)", async () => {
    nowMs = WED_10AM;
    const { store, tenantId, chase, dials, missed } = await rig({ ...ON, attempts: 2 });
    const call = await missed();
    minutes(2);
    await chase.runOnce();
    nowMs += 2_000;
    await chase.hungUp(await dialRef(store, call.id), "call_rejected");
    expect(await store.getChase(call.id)).toMatchObject({ redial: { pending: true, expiresAt: new Date(WED_10AM + 2 * 60_000 + 3 * 60_000).toISOString() } });
    // The worker was down for a day; it's 10 AM again, in hours.
    nowMs = WED_10AM + 24 * 60 * 60_000;
    expect(await chase.runOnce()).toEqual({ dialed: 0, stopped: 0 });
    expect(dials).toHaveLength(1);
    const after = (await store.getChase(call.id))!;
    expect(after).toMatchObject({ status: "waiting", attempts: 1, redial: { pending: false } });
    // The second try is on its own schedule: an hour from now, as a new try.
    expect(after.dueAt).toBe(new Date(nowMs + 60 * 60_000).toISOString());
    nowMs += 60 * 60_000;
    await chase.runOnce();
    expect(dials.map((dial) => [dial.attempt, dial.generation])).toEqual([[1, 1], [2, 2]]);
    expect(tenantId).toBeTruthy();
  });

  it("the do-not-call list never forgets anyone (r2 P2-7)", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(shopConfig("shop"));
    const at = new Date(WED_10AM).toISOString();
    expect(await addDoNotCall(store, "shop", "+15555550100", at)).toBe(true);
    expect(await addDoNotCall(store, "shop", "+15555550100", at)).toBe(false);
    for (let index = 0; index < 6_000; index += 1) await store.addChaseDoNotCall("shop", `+1555${String(2_000_000 + index).padStart(7, "0")}`, at);
    expect(await store.isChaseDoNotCall("shop", "+15555550100")).toBe(true);
    // Kept when calls are deleted; another shop's list is its own; gone with the shop.
    expect(await store.isChaseDoNotCall("other", "+15555550100")).toBe(false);
    await store.deleteWorkspace("shop");
    expect(await store.isChaseDoNotCall("shop", "+15555550100")).toBe(false);
  });
});

describe("Chase review round 4", () => {
  const consentText = (shop: Awaited<ReturnType<typeof app>>, id: string, action: "stop" | "start", phone = "+15555550170") =>
    shop.webhook("message.received", id, { id: `msg-${id}`, autoresponse_type: action, from: { phone_number: phone }, to: [{ phone_number: LINE }], text: action.toUpperCase() });

  for (const flag of [false, true]) {
    it(`STOP and START apply exactly once: a redelivered START never undoes a later STOP; a duplicate STOP changes nothing (Chase ${flag ? "on" : "off"}) (r4 P1)`, async () => {
      const shop = await app(flag);
      const phone = "+15555550170";
      expect((await consentText(shop, "evt-start-1", "start")).status).toBe(200);
      expect(await shop.store.isSmsOptedOut(shop.tenantId, phone)).toBe(false);
      expect((await consentText(shop, "evt-stop-1", "stop")).status).toBe(200);
      expect(await shop.store.isSmsOptedOut(shop.tenantId, phone)).toBe(true);
      // Telnyx redelivers the first START: it is a duplicate and changes nothing.
      const again = await consentText(shop, "evt-start-1", "start");
      expect(await again.json()).toMatchObject({ duplicate: true });
      expect(await shop.store.isSmsOptedOut(shop.tenantId, phone)).toBe(true);
      // A redelivered STOP: a duplicate, still opted out.
      expect(await (await consentText(shop, "evt-stop-1", "stop")).json()).toMatchObject({ duplicate: true });
      expect(await shop.store.isSmsOptedOut(shop.tenantId, phone)).toBe(true);
      // A failure records nothing (not the opt-out, not the event): the redelivery applies it.
      const save = shop.store.setSmsOptOut.bind(shop.store);
      let failing = true;
      shop.store.setSmsOptOut = async (...args) => { if (failing) throw new Error("synthetic database outage"); return save(...args); };
      expect((await consentText(shop, "evt-start-2", "start")).status).toBeGreaterThanOrEqual(500);
      expect(await shop.store.isSmsOptedOut(shop.tenantId, phone)).toBe(true);
      failing = false;
      const redelivered = await consentText(shop, "evt-start-2", "start");
      expect(await redelivered.json()).not.toHaveProperty("duplicate");
      expect(await shop.store.isSmsOptedOut(shop.tenantId, phone)).toBe(false);
    });
  }

  for (const state of ["on", "sync-pending"] as const) {
    it(`the call back's opening carries the recording notice while recordings are ${state} (r4 P1)`, async () => {
      const shop = await app(true);
      await shop.paid();
      await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" });
      const config = await shop.store.getConfig(shop.tenantId);
      await shop.store.saveConfig(state === "on" ? { ...config, callRecordings: true } : { ...config, callRecordings: false, callRecordingsSyncPending: true });
      await shop.hangUp(`v3:incoming-rec-${state}`, "+15555550171");
      minutes(2);
      await shop.handler.runChase();
      const dial = shop.telnyx.findLast((request) => request.url === "https://api.telnyx.com/v2/calls")!;
      const callControlId = `v3:chase-${shop.telnyx.indexOf(dial) + 1}`;
      const clientState = String(dial.body.client_state);
      await shop.webhook("call.answered", `evt-rec-${state}-answered`, { call_control_id: callControlId, client_state: clientState });
      await shop.webhook("call.speak.ended", `evt-rec-${state}-spoken`, { call_control_id: callControlId, client_state: clientState });
      await shop.webhook("call.machine.premium.detection.ended", `evt-rec-${state}-human`, { call_control_id: callControlId, client_state: clientState, result: "human_residence" });
      const start = shop.telnyx.findLast((request) => request.url.endsWith("/actions/ai_assistant_start"))!;
      const opening = "Calls are recorded. What can we help with?";
      expect(start.body.greeting).toBe(opening);
      expect((start.body.assistant as { greeting: string; dynamic_variables: Record<string, string> }).dynamic_variables.opening_greeting).toBe(opening);
      // The call back is registered for the recording rules (kept 90 days, or deleted) like any call.
      const record = (await shop.store.getCallByProviderId(callControlId))!;
      expect(await shop.store.getCallRecordingTrack(record.id)).toMatchObject({ state: "open" });
    });
  }

  it("deleting a call stops its waiting chase before cleanup starts: nothing dials during the recording cleanup (r4 P2)", async () => {
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    await store.saveConfig(shopConfig("shop"));
    await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", LINE);
    await saveChaseSettings(store, "shop", ON);
    const dials: ChaseDialInput[] = [];
    const chase = new Chase(store, clock, { available: async () => true, dial: async (input) => { dials.push(input); return { kind: "placed", callControlId: "v3:x" }; } });
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => { release = resolve; });
    let cleaning!: () => void;
    const started = new Promise<void>((resolve) => { cleaning = resolve; });
    const deletion = new DataDeletionService(store, { deleteForCall: async () => { cleaning(); await cleanup; } }, clock, { beforeCallDeleted: (_tenantId, callId) => chase.cancel({ callId }, "the call was deleted").then(() => undefined) });
    const call = missedCall("shop", { recordingUrl: "https://front-office.example/app/provider/telnyx/recordings/x" });
    await store.saveCall(call);
    await chase.afterCall(call);
    expect(await store.getChase(call.id)).toMatchObject({ status: "waiting" });
    minutes(2);
    const removing = deletion.deleteCall("shop", call.id);
    await started;
    // The recordings are still being deleted and the chase is due: it was stopped first, so it never dials.
    expect(await store.getChase(call.id)).toMatchObject({ status: "stopped" });
    expect(await chase.runOnce()).toEqual({ dialed: 0, stopped: 0 });
    expect(dials).toHaveLength(0);
    release();
    expect(await removing).toBe(true);
    expect(await store.getChase(call.id)).toBeNull();
  });
});

describe("Chase review round 5: dispatch and cancellation take turns on the same row", () => {
  async function racing() {
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    await store.saveConfig(shopConfig("shop"));
    await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", LINE);
    await saveChaseSettings(store, "shop", ON);
    const dials: ChaseDialInput[] = [];
    const hangups: string[] = [];
    const chase = new Chase(store, clock, {
      available: async () => true, hangUp: async (id) => { hangups.push(id); },
      dial: async (input) => { dials.push(input); return { kind: "placed", callControlId: "v3:race" }; },
    });
    const call = missedCall("shop");
    await store.saveCall(call);
    await chase.afterCall(call);
    minutes(2);
    // The claim's save is slow: held until the test lets it finish.
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    let saving!: () => void;
    const inSave = new Promise<void>((resolve) => { saving = resolve; });
    const save = store.saveChase.bind(store);
    store.saveChase = async (item) => {
      if (item.status === "calling" && !item.dial?.callControlId) { saving(); await saveGate; }
      return save(item);
    };
    return { store, chase, call, dials, hangups, inSave, releaseSave };
  }

  it("a STOP that commits while the claim is still being saved: its cancel waits for the claim, stops it, and nothing is dialed (r5 P1)", async () => {
    const { store, chase, call, dials, hangups, inSave, releaseSave } = await racing();
    const sweep = chase.runOnce();
    await inSave;
    // The claim passed its checks and is saving "calling"; the row still reads "waiting". STOP commits now and its
    // cancel starts: it finds the waiting row and takes its turn on it after the claim.
    expect((await store.getChase(call.id))!.status).toBe("waiting");
    await store.setSmsOptOut("shop", CALLER, true);
    const cancelling = chase.cancel({ phone: CALLER }, "they texted STOP");
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseSave();
    await Promise.all([sweep, cancelling]);
    expect(dials).toHaveLength(0);
    expect(hangups).toHaveLength(0);
    expect(await store.getChase(call.id)).toMatchObject({ status: "stopped" });
  });

  it("an opt-out that lands while the claim is being saved, with no cancel at all, is caught by the last check before the request (r5 P1)", async () => {
    for (const change of ["stop", "dnc", "off"] as const) {
      const { store, chase, call, dials, inSave, releaseSave } = await racing();
      const sweep = chase.runOnce();
      await inSave;
      if (change === "stop") await store.setSmsOptOut("shop", CALLER, true);
      if (change === "dnc") await store.addChaseDoNotCall("shop", CALLER, new Date(nowMs).toISOString());
      if (change === "off") await store.saveIntegrationSecret("shop", "chase", "settings", JSON.stringify({ ...ON, on: false }));
      releaseSave();
      await sweep;
      expect(dials, change).toHaveLength(0);
      expect(await store.getChase(call.id), change).toMatchObject({ status: "stopped" });
    }
  });

  it("a cancel that comes after the last check finds it dialing, stops it, and the call is hung up the moment it exists (r5 P1)", async () => {
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    await store.saveConfig(shopConfig("shop"));
    await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", LINE);
    await saveChaseSettings(store, "shop", ON);
    const hangups: string[] = [];
    let release!: () => void;
    const dialing = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const inFlight = new Promise<void>((resolve) => { started = resolve; });
    const chase = new Chase(store, clock, {
      available: async () => true, hangUp: async (id) => { hangups.push(id); },
      dial: async () => { started(); await dialing; return { kind: "placed", callControlId: "v3:late" }; },
    });
    const call = missedCall("shop");
    await store.saveCall(call);
    await chase.afterCall(call);
    minutes(2);
    const sweep = chase.runOnce();
    await inFlight;
    await store.setSmsOptOut("shop", CALLER, true);
    // Not blocked by the request in flight: no lock is held across it.
    await chase.cancel({ phone: CALLER }, "they texted STOP");
    expect(await store.getChase(call.id)).toMatchObject({ status: "stopped" });
    expect(hangups).toEqual([]);
    release();
    await sweep;
    expect(hangups).toEqual(["v3:late"]);
  });
});

describe("Chase review round 6: the clock is read at the moment the request starts", () => {
  it("closing time passes between the claim and the request: the claim goes back to waiting for the morning and nothing is dialed (r6 P2)", async () => {
    // Open till 11 p.m., so Otto's 9 p.m. quiet hour is the limit. Wednesday 8:55 p.m. in New York.
    nowMs = Date.parse("2026-12-03T01:55:00.000Z");
    const store = new InMemoryStore();
    await store.saveConfig({ ...shopConfig("shop"), bookableHours: { weekdayStart: "08:00", weekdayEnd: "23:00", weekends: false } });
    await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", LINE);
    await saveChaseSettings(store, "shop", ON);
    const dials: ChaseDialInput[] = [];
    const chase = new Chase(store, clock, {
      available: async () => true, hangUp: async () => {},
      dial: async (input) => { dials.push(input); return { kind: "placed", callControlId: "v3:late-night" }; },
    });
    const call = missedCall("shop");
    await store.saveCall(call);
    await chase.afterCall(call);
    minutes(3);
    // The claim passes at 8:58 p.m.; releasing its lock (a Postgres round trip) takes long enough that it is
    // 9:00:30 p.m. when the last check before the request runs.
    const lock = store.withLock.bind(store);
    let crossed = false;
    store.withLock = (async (key: string, task: () => Promise<unknown>) => {
      const result = await lock(key, task);
      if (key === chaseCallLock(call.id) && !crossed && result && typeof result === "object" && "from" in result) {
        crossed = true;
        nowMs = Date.parse("2026-12-03T02:00:30.000Z");
      }
      return result;
    }) as typeof store.withLock;
    await chase.runOnce();
    expect(crossed).toBe(true);
    expect(dials).toHaveLength(0);
    const item = (await store.getChase(call.id))!;
    // Un-claimed, not spent: the try is still to come, at 8 a.m. Thursday.
    expect(item).toMatchObject({ status: "waiting", attempts: 0, dial: null, dueAt: "2026-12-03T13:00:00.000Z" });
    expect(item.timeline.at(-1)).toMatchObject({ kind: "deferred" });
    // And the morning sweep dials it.
    nowMs = Date.parse("2026-12-03T13:00:00.000Z");
    await chase.runOnce();
    expect(dials).toHaveLength(1);
    expect((await store.getChase(call.id))!).toMatchObject({ status: "calling", attempts: 1 });
  });
});

describe("Chase review round 7: the last check and the start of the request share one lock", () => {
  /**
   * A sweep whose chase lock, on its `hold`-th acquisition for this call (1 = the claim, 2 = the last check and the
   * request), is slow to release: while the release is out, STOP commits and its cancel runs to the end. Every dial
   * records the row's status at the moment its request started.
   */
  async function stopDuringUnlock(hold: 1 | 2) {
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    await store.saveConfig(shopConfig("shop"));
    await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", LINE);
    await saveChaseSettings(store, "shop", ON);
    const startedOn: string[] = [];
    const hangups: string[] = [];
    const chase = new Chase(store, clock, {
      available: async () => true, hangUp: async (id) => { hangups.push(id); },
      dial: async (input) => { startedOn.push(store.chases.get(input.callId)?.status ?? "gone"); return { kind: "placed", callControlId: "v3:unlock-race" }; },
    });
    const call = missedCall("shop");
    await store.saveCall(call);
    await chase.afterCall(call);
    minutes(2);
    const lock = store.withLock.bind(store);
    let acquisitions = 0;
    let cancelled = false;
    store.withLock = (async (key: string, task: () => Promise<unknown>) => {
      const mine = key === chaseCallLock(call.id) ? ++acquisitions : 0;
      const result = await lock(key, task);
      if (mine === hold) {
        // The lock is free on the server; the sweep is still waiting for the release to come back.
        await store.setSmsOptOut("shop", CALLER, true);
        await chase.cancel({ phone: CALLER }, "they texted STOP");
        cancelled = (await store.getChase(call.id))!.status === "stopped";
      }
      return result;
    }) as typeof store.withLock;
    await chase.runOnce();
    expect(cancelled).toBe(true);
    return { store, chase, call, startedOn, hangups };
  }

  it("Codex's repro: STOP commits and its cancel completes while the last check's lock is being released; no request starts after the stop, and the one already started is hung up (r7 P1)", async () => {
    const { store, chase, call, startedOn, hangups } = await stopDuringUnlock(2);
    // The request started under the lock, before the STOP existed (the row read "calling"). No request ever started on
    // a stopped row: before the fix, the dial went out after the cancel had already stopped it.
    expect(startedOn).toEqual(["calling"]);
    expect(startedOn).not.toContain("stopped");
    // The cancel found it in flight; the call is hung up the moment the provider's answer comes back.
    expect(hangups).toEqual(["v3:unlock-race"]);
    expect(await store.getChase(call.id)).toMatchObject({ status: "stopped" });
    // And it is never dialed again.
    minutes(120);
    await chase.runOnce();
    expect(startedOn).toHaveLength(1);
  });

  it("STOP commits and its cancel completes before the last check takes the lock: zero dials (r7 P1)", async () => {
    const { store, chase, call, startedOn, hangups } = await stopDuringUnlock(1);
    expect(startedOn).toEqual([]);
    expect(hangups).toEqual([]);
    expect(await store.getChase(call.id)).toMatchObject({ status: "stopped" });
    minutes(120);
    await chase.runOnce();
    expect(startedOn).toEqual([]);
  });

  it("the request is started before the lock is released, and its answer is awaited after: a slow provider never holds the lock (r7 P1)", async () => {
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    await store.saveConfig(shopConfig("shop"));
    await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", LINE);
    await saveChaseSettings(store, "shop", ON);
    let inLock = false;
    const startedInLock: boolean[] = [];
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    const chase = new Chase(store, clock, {
      available: async () => true, hangUp: async () => {},
      dial: async () => { startedInLock.push(inLock); await answered; return { kind: "placed", callControlId: "v3:slow" }; },
    });
    const call = missedCall("shop");
    await store.saveCall(call);
    await chase.afterCall(call);
    minutes(2);
    const lock = store.withLock.bind(store);
    store.withLock = (async (key: string, task: () => Promise<unknown>) => lock(key, async () => {
      inLock = true;
      try { return await task(); } finally { inLock = false; }
    })) as typeof store.withLock;
    const sweep = chase.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(startedInLock).toEqual([true]);
    // The provider hasn't answered, and the chase's lock is free: anyone else gets it at once.
    await store.withLock(chaseCallLock(call.id), async () => {});
    answer();
    await sweep;
    expect((await store.getChase(call.id))!.dial).toMatchObject({ callControlId: "v3:slow" });
  });

  it("a request that throws before returning a promise, or rejects, reads as unknown and is never dialed again (r7 P1)", async () => {
    for (const failure of ["throws", "rejects"] as const) {
      nowMs = WED_10AM;
      const store = new InMemoryStore();
      await store.saveConfig(shopConfig("shop"));
      await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", LINE);
      await saveChaseSettings(store, "shop", ON);
      let tries = 0;
      const chase = new Chase(store, clock, {
        available: async () => true, hangUp: async () => {},
        dial: ((() => {
          tries += 1;
          if (failure === "throws") throw new Error("socket closed");
          return Promise.reject(new Error("no answer within 8000 ms"));
        }) as unknown) as (input: ChaseDialInput) => Promise<ChaseDialOutcome>,
      });
      const call = missedCall("shop");
      await store.saveCall(call);
      await chase.afterCall(call);
      minutes(2);
      await chase.runOnce();
      expect((await store.getChase(call.id))!.dial, failure).toMatchObject({ callControlId: "unknown" });
      minutes(60);
      await chase.runOnce();
      expect(tries, failure).toBe(1);
    }
  });
});

describe("Chase lab shops (CHASE_LAB_TENANT_IDS, CHASE_ENABLED off): one shop, a real call back, no Stripe", () => {
  const labLines = (logs: Array<Record<string, unknown>>) => logs.filter((entry) => entry.event === "chase_lab");
  const dials = <T extends { url: string }>(telnyx: T[]): T[] => telnyx.filter((request) => request.url === "https://api.telnyx.com/v2/calls");

  it("an empty list is exactly today's Chase off: no hook, no sweep, nothing queued", async () => {
    const shop = await app(false, { CHASE_LAB_TENANT_IDS: " , " });
    expect(shop.env.CHASE_LAB_TENANT_IDS).toEqual([]);
    await shop.hangUp("v3:incoming-empty");
    expect(shop.store.chases.size).toBe(0);
    expect(shop.handler.chaseAfterCall).toBeNull();
    expect(await shop.handler.runChase()).toEqual({ dialed: 0, stopped: 0 });
    expect(labLines(shop.logs)).toEqual([]);
  });

  it("a listed shop that isn't paying, with no Chase saved, is called back end to end: no Stripe call, no card, no switch, no price", async () => {
    const shop = await app(false, {}, { lab: true });
    // Whatever sign-up asked Stripe for (its card page), nothing from here on.
    const stripeBefore = shop.stripe.length;
    // Nothing buyable anywhere.
    expect(await shop.settings()).not.toHaveProperty("chase");
    expect((await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" })).status).toBe(404);
    expect(createStripeClient(shop.env, fetch)!.chasePrices()).toEqual([]);
    // A hang-up after 8 seconds: queued two minutes on, with the default settings (2 tries, take details).
    const missed = await shop.hangUp("v3:incoming-lab");
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "waiting", reason: "short", maxAttempts: 2, mode: "intake", dueAt: new Date(nowMs + 2 * 60_000).toISOString() });
    expect(await shop.handler.runChase()).toEqual({ dialed: 0, stopped: 0 });
    minutes(2);
    expect(await shop.handler.runChase()).toEqual({ dialed: 1, stopped: 0 });
    const dial = dials(shop.telnyx).at(-1)!;
    expect(dial.body).toMatchObject({ connection_id: "check-connection", to: CALLER, from: LINE, answering_machine_detection: "premium" });
    const callControlId = `v3:chase-${shop.telnyx.length}`;
    const state = String(dial.body.client_state);
    await shop.webhook("call.initiated", "evt-lab-init", { call_control_id: callControlId, client_state: state });
    await shop.webhook("call.answered", "evt-lab-answered", { call_control_id: callControlId, client_state: state });
    await shop.webhook("call.speak.ended", "evt-lab-spoken", { call_control_id: callControlId, client_state: state });
    await shop.webhook("call.machine.premium.detection.ended", "evt-lab-human", { call_control_id: callControlId, client_state: state, result: "human_residence" });
    const start = shop.telnyx.at(-1)!;
    expect(start.url).toContain("/actions/ai_assistant_start");
    expect(start.body.greeting).toBe("What can we help with?");
    minutes(1);
    await shop.webhook("call.hangup", "evt-lab-hangup", { call_control_id: callControlId, client_state: state, hangup_cause: "normal_clearing" });
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "done", outcome: "talked" });
    // Never a Stripe request, and the shop isn't paying.
    expect(shop.stripe.slice(stripeBefore)).toEqual([]);
    expect(await shop.store.getSubscription(shop.tenantId)).toBeNull();
    // Every decision is one chase_lab line with the shop and call ids; never a number or what was said.
    const steps = labLines(shop.logs).map((entry) => entry.step);
    expect(steps).toEqual(expect.arrayContaining(["queued", "state", "ringing", "picked_up", "answered", "hung_up"]));
    for (const entry of labLines(shop.logs)) expect(entry).toMatchObject({ tenantId: shop.tenantId });
    expect(labLines(shop.logs).find((entry) => entry.step === "queued")).toMatchObject({ callId: missed.id, reason: "short", dueAt: new Date(WED_10AM + 2 * 60_000).toISOString() });
    const text = JSON.stringify(labLines(shop.logs));
    for (const secret of [CALLER, LINE, "5555550142", "Hi, um"]) expect(text).not.toContain(secret);
  });

  it("a shop not on the list is never chased: no queue, its due rows aren't stepped, no card", async () => {
    const shop = await app(false, { CHASE_LAB_TENANT_IDS: "shop_somebody_else" });
    await shop.paid();
    await saveChaseSettings(shop.store, shop.tenantId, ON);
    const missed = await shop.hangUp("v3:incoming-unlisted");
    expect(shop.store.chases.size).toBe(0);
    expect(await shop.settings()).not.toHaveProperty("chase");
    // A row left from before (say, CHASE_ENABLED was on once): the lab sweep never touches it.
    await shop.store.insertChase({ callId: missed.id, tenantId: shop.tenantId, phone: CALLER, status: "waiting", reason: "short", mode: "intake", maxAttempts: 1, attempts: 0, dueAt: new Date(nowMs).toISOString(), chaseCallId: null, outcome: null, dial: null, dials: 0, answered: false, redial: null, timeline: [], createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString() });
    minutes(5);
    expect(await shop.handler.runChase()).toEqual({ dialed: 0, stopped: 0 });
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "waiting" });
    expect(dials(shop.telnyx)).toEqual([]);
    expect(labLines(shop.logs)).toEqual([]);
  });

  it("every rule still stops a lab chase: after hours waits for opening, do-not-call, STOP, a call again, the owner's own off, no lean voice", async () => {
    // After hours (9:30 PM in New York): queued for 8 AM, and nothing is dialed before then.
    {
      const shop = await app(false, {}, { lab: true });
      nowMs = Date.parse("2026-12-03T02:30:00.000Z");
      const missed = await shop.hangUp("v3:incoming-late");
      expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "waiting", dueAt: "2026-12-03T13:00:00.000Z" });
      expect(labLines(shop.logs).find((entry) => entry.step === "queued")).toMatchObject({ deferred: true, dueAt: "2026-12-03T13:00:00.000Z" });
      minutes(30);
      expect(await shop.handler.runChase()).toEqual({ dialed: 0, stopped: 0 });
      expect(dials(shop.telnyx)).toEqual([]);
      server?.close();
    }
    // Do-not-call: never queued, and the line says which rule.
    {
      const shop = await app(false, {}, { lab: true });
      await shop.store.addChaseDoNotCall(shop.tenantId, CALLER, new Date(nowMs).toISOString());
      await shop.hangUp("v3:incoming-dnc");
      expect(shop.store.chases.size).toBe(0);
      expect(labLines(shop.logs).find((entry) => entry.step === "skipped")).toMatchObject({ rule: "They asked not to be called again." });
      server?.close();
    }
    // STOP after it was queued: stopped at the sweep, never dialed.
    {
      const shop = await app(false, {}, { lab: true });
      const missed = await shop.hangUp("v3:incoming-stop");
      await shop.store.setSmsOptOut(shop.tenantId, CALLER, true);
      minutes(2);
      expect(await shop.handler.runChase()).toEqual({ dialed: 0, stopped: 1 });
      expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "stopped" });
      expect(dials(shop.telnyx)).toEqual([]);
      server?.close();
    }
    // They called again before the try: stopped.
    {
      const shop = await app(false, {}, { lab: true });
      const missed = await shop.hangUp("v3:incoming-first");
      minutes(1);
      await shop.hangUp("v3:incoming-again");
      minutes(1);
      expect(await shop.handler.runChase()).toEqual({ dialed: 0, stopped: 1 });
      expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "stopped" });
      server?.close();
    }
    // The owner saved Chase off: the lab default never overrides a saved choice.
    {
      const shop = await app(false, {}, { lab: true });
      await saveChaseSettings(shop.store, shop.tenantId, { ...ON, on: false });
      await shop.hangUp("v3:incoming-off");
      expect(shop.store.chases.size).toBe(0);
      server?.close();
    }
    // Not on the lean voice: not available, never queued.
    {
      const shop = await app(false, { LEAN_VOICE_TENANT_IDS: "" }, { lab: true });
      await shop.hangUp("v3:incoming-not-lean");
      expect(shop.store.chases.size).toBe(0);
      expect(labLines(shop.logs).find((entry) => entry.step === "skipped")).toMatchObject({ rule: "Chase is off." });
    }
  });

  it("the checks at pick-up still stop a lab call back: a STOP while it rings hangs up before Otto speaks; an old dial's webhook changes nothing", async () => {
    const shop = await app(false, {}, { lab: true });
    const missed = await shop.hangUp("v3:incoming-ring");
    minutes(2);
    expect(await shop.handler.runChase()).toEqual({ dialed: 1, stopped: 0 });
    const dial = dials(shop.telnyx).at(-1)!;
    const callControlId = `v3:chase-${shop.telnyx.length}`;
    const state = String(dial.body.client_state);
    // A webhook from another generation of this chase: ignored.
    const stale = chaseCallClientState({ ...chaseCallState(state)!, generation: 2 });
    await shop.webhook("call.answered", "evt-ring-stale", { call_control_id: "v3:other", client_state: stale });
    expect((await shop.store.getChase(missed.id))!.dial?.pickedUpAt).toBeNull();
    await shop.store.setSmsOptOut(shop.tenantId, CALLER, true);
    const before = shop.telnyx.length;
    await shop.webhook("call.answered", "evt-ring-answered", { call_control_id: callControlId, client_state: state });
    expect(shop.telnyx.slice(before).map((request) => request.url)).toEqual([`https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/hangup`]);
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "stopped" });
    expect(labLines(shop.logs).find((entry) => entry.step === "suppressed")).toMatchObject({ callId: missed.id, rule: expect.any(String) });
  });
});

describe("Chase lab shops, review round 1: only listed shops, fail closed, no starving, no free text", () => {
  /** A chase row on Otto's first dial for this shop's missed call (as if Chase had dialed it earlier). */
  const callingRow = (tenantId: string, callId: string) => ({
    callId, tenantId, phone: CALLER, status: "calling" as const, reason: "short" as const, mode: "intake" as const, maxAttempts: 1 as const, attempts: 1,
    dueAt: new Date(nowMs + 60_000).toISOString(), chaseCallId: null, outcome: null,
    dial: { attempt: 1, generation: 1, claimedAt: new Date(nowMs).toISOString(), callControlId: "v3:old-dial", claims: 1, pickedUpAt: null },
    dials: 1, answered: false, redial: null, timeline: [], createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString(),
  });

  it("with only the lab list set, a signed webhook for an unlisted shop asks the provider for nothing and writes nothing, with or without a chase row", async () => {
    const shop = await app(false, { CHASE_LAB_TENANT_IDS: "shop_somebody_else" });
    const missed = await shop.hangUp("v3:incoming-unlisted-webhook");
    const events = (state: string, callControlId: string) => [
      ["call.initiated", { call_control_id: callControlId, client_state: state }],
      ["call.answered", { call_control_id: callControlId, client_state: state }],
      ["call.machine.premium.detection.ended", { call_control_id: callControlId, client_state: state, result: "human_residence" }],
      ["call.machine.premium.detection.ended", { call_control_id: callControlId, client_state: state, result: "machine" }],
      ["call.hangup", { call_control_id: callControlId, client_state: state, hangup_cause: "normal_clearing" }],
    ] as const;
    for (const withRow of [false, true]) {
      if (withRow) await shop.store.insertChase(callingRow(shop.tenantId, missed.id));
      const state = chaseCallClientState({ tenantId: shop.tenantId, callId: missed.id, attempt: 1, generation: 1 });
      const before = { telnyx: shop.telnyx.length, chases: JSON.stringify([...shop.store.chases.values()]), calls: shop.store.calls.size };
      let index = 0;
      for (const [type, payload] of events(state, "v3:old-dial")) {
        expect((await shop.webhook(type, `evt-unlisted-${withRow}-${index++}`, payload)).status, type).toBe(200);
      }
      expect(shop.telnyx.length, `row ${withRow}`).toBe(before.telnyx);
      expect(JSON.stringify([...shop.store.chases.values()]), `row ${withRow}`).toBe(before.chases);
      expect(shop.store.calls.size, `row ${withRow}`).toBe(before.calls);
    }
    expect(shop.logs.filter((entry) => entry.event === "chase_call_webhook_ignored").length).toBeGreaterThan(0);
  });

  it("a cancel (STOP, do-not-call, a deletion) never touches a shop Chase doesn't run for", async () => {
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    const hangups: string[] = [];
    const chase = new Chase(store, clock, { available: async () => true, hangUp: async (id) => { hangups.push(id); }, onlyTenants: ["shop_lab"] });
    const other = missedCall("shop_other");
    await store.saveCall(other);
    await store.insertChase(callingRow("shop_other", other.id));
    expect(await chase.cancel({ phone: CALLER }, "they texted STOP")).toBe(0);
    expect([...store.chases.values()][0]).toMatchObject({ status: "calling" });
    expect(hangups).toEqual([]);
  });

  it("a malformed list enables nothing: any bad entry empties it, and \"*\" alone starts no engine", async () => {
    expect(parseChaseLabTenants("*,shop_valid")).toEqual([]);
    expect(parseChaseLabTenants("shop_valid,broken value")).toEqual([]);
    expect(parseChaseLabTenants("*")).toEqual([]);
    expect(parseChaseLabTenants("")).toEqual([]);
    expect(parseChaseLabTenants(" shop_a , shop_b,shop_a ")).toEqual(["shop_a", "shop_b"]);
    for (const value of ["*", "*,shop_valid", "shop_valid,broken value"]) {
      const shop = await app(false, { CHASE_LAB_TENANT_IDS: value });
      expect(shop.env.CHASE_LAB_TENANT_IDS, value).toEqual([]);
      expect(shop.handler.chaseAfterCall, value).toBeNull();
      await shop.hangUp(`v3:incoming-${value.length}`);
      expect(shop.store.chases.size, value).toBe(0);
      expect(await shop.handler.runChase(), value).toEqual({ dialed: 0, stopped: 0 });
      server?.close();
      server = null;
    }
  });

  it("25 older due rows of an unlisted shop never starve a listed shop's row: the sweep reaches it at once", async () => {
    const { store, tenantId, missed } = await rig();
    const call = await missed();
    for (let index = 0; index < 25; index += 1) {
      const older = missedCall("shop_unlisted");
      await store.saveCall(older);
      await store.insertChase({ ...callingRow("shop_unlisted", older.id), status: "waiting", attempts: 0, dial: null, dials: 0, dueAt: new Date(nowMs - 60 * 60_000 + index).toISOString() });
    }
    const dialed: string[] = [];
    const logs: Array<Record<string, unknown>> = [];
    const chase = new Chase(store, clock, {
      available: async () => true, onlyTenants: [tenantId], lab: (id) => id === tenantId, log: (entry) => { logs.push(entry); },
      dial: async (input) => { dialed.push(input.tenantId); return { kind: "placed", callControlId: "v3:lab-dial" }; },
    });
    minutes(2);
    expect(await chase.runOnce()).toEqual({ dialed: 1, stopped: 0 });
    expect(dialed).toEqual([tenantId]);
    // The provider's hangup cause reaches the log only from a fixed set: anything else is "other".
    const ref = await dialRef(store, call.id);
    await chase.hungUp(ref, "user said: call me at 555-0142");
    expect(logs.find((entry) => entry.event === "chase_lab" && entry.step === "hung_up")).toMatchObject({ cause: "other" });
    expect(JSON.stringify(logs)).not.toContain("555-0142");
  });
});

describe("Chase: nothing listens before a person is confirmed (the opening is spoken by the call; Otto starts after)", () => {
  type Shop = Awaited<ReturnType<typeof app>>;
  async function dialed(attempts: 1 | 2 = 1) {
    const shop = await app(true);
    await shop.paid();
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts, mode: "intake" });
    const missed = await shop.hangUp(`v3:incoming-${randomUUID()}`);
    minutes(2);
    expect(await shop.handler.runChase()).toEqual({ dialed: 1, stopped: 0 });
    const dial = shop.telnyx.at(-1)!;
    return { shop, missed, callControlId: `v3:chase-${shop.telnyx.length}`, state: String(dial.body.client_state) };
  }
  const actions = (shop: Shop, callControlId: string, action: string) => shop.telnyx.filter((request) => request.url === `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/${action}`);

  it("at pickup the opening line is spoken in Otto's own voice, and no assistant starts (nothing is listening)", async () => {
    const { shop, callControlId, state } = await dialed();
    nowMs += 1_000;
    await shop.webhook("call.answered", "evt-o-answered", { call_control_id: callControlId, client_state: state });
    const spoken = actions(shop, callControlId, "speak");
    expect(spoken).toHaveLength(1);
    expect(spoken[0]!.body).toMatchObject({ payload: "Hi, this is Otto from Suncoast Plumbing, returning your call from a few minutes ago.", voice: leanVoiceFor(await shop.store.getConfig(shop.tenantId), leanVoiceSettings(shop.env)) });
    expect(actions(shop, callControlId, "ai_assistant_start")).toEqual([]);
    expect(await shop.store.getCallByProviderId(callControlId)).toBeNull();
    expect(shop.logs.find((entry) => entry.event === "chase_opening_sent")).toMatchObject({ sentSincePickupMs: expect.any(Number) });
    // A duplicate pickup webhook speaks nothing twice.
    await shop.webhook("call.answered", "evt-o-answered-again", { call_control_id: callControlId, client_state: state });
    expect(actions(shop, callControlId, "speak")).toHaveLength(1);
  });

  for (const verdict of ["machine", "fax", "beep"] as const) {
    it(`a ${verdict} ends the call with no assistant ever started and no record`, async () => {
      const { shop, missed, callControlId, state } = await dialed();
      await shop.webhook("call.answered", `evt-m-answered-${verdict}`, { call_control_id: callControlId, client_state: state });
      await shop.webhook("call.speak.ended", `evt-m-spoken-${verdict}`, { call_control_id: callControlId, client_state: state });
      nowMs += 3_000;
      if (verdict === "beep") await shop.webhook("call.machine.premium.greeting.ended", "evt-m-beep", { call_control_id: callControlId, client_state: state, result: "beep_detected" });
      else await shop.webhook("call.machine.premium.detection.ended", `evt-m-${verdict}`, { call_control_id: callControlId, client_state: state, result: verdict === "fax" ? "fax_detected" : "machine" });
      expect(actions(shop, callControlId, "hangup")).toHaveLength(1);
      // Late webhooks change nothing: no start, no record.
      await shop.webhook("call.machine.premium.detection.ended", `evt-m-late-${verdict}`, { call_control_id: callControlId, client_state: state, result: "human_residence" });
      nowMs += 30_000;
      await shop.handler.runChase();
      expect(actions(shop, callControlId, "ai_assistant_start")).toEqual([]);
      expect(await shop.store.getCallByProviderId(callControlId)).toBeNull();
      expect((await shop.store.getChase(missed.id))!.chaseCallId).toBeNull();
    });
  }

  for (const verdict of ["human_residence", "not_sure"] as const) {
    for (const order of ["verdict, then the line ends", "the line ends, then the verdict", "at once"] as const) {
      it(`${verdict}: Otto starts exactly once (${order})`, async () => {
        const { shop, callControlId, state } = await dialed();
        await shop.webhook("call.answered", `evt-v-answered-${verdict}-${order}`, { call_control_id: callControlId, client_state: state });
        const ended = () => shop.webhook("call.speak.ended", `evt-v-spoken-${verdict}-${order}`, { call_control_id: callControlId, client_state: state });
        const decided = () => shop.webhook("call.machine.premium.detection.ended", `evt-v-${verdict}-${order}`, { call_control_id: callControlId, client_state: state, result: verdict });
        if (order === "verdict, then the line ends") {
          await decided();
          expect(actions(shop, callControlId, "ai_assistant_start")).toEqual([]);
          await ended();
        } else if (order === "the line ends, then the verdict") {
          await ended();
          expect(actions(shop, callControlId, "ai_assistant_start")).toEqual([]);
          await decided();
        } else {
          await Promise.all([ended(), decided(), decided()]);
        }
        expect(actions(shop, callControlId, "ai_assistant_start")).toHaveLength(1);
        expect(actions(shop, callControlId, "ai_assistant_start")[0]!.body.greeting).toBe("What can we help with?");
        expect(shop.logs.find((entry) => entry.event === "chase_call_started")).toMatchObject({ startSentSincePickupMs: expect.any(Number), oursMs: expect.any(Number), startRequestMs: expect.any(Number) });
        // Later webhooks (a duplicate verdict, the sweep) start nothing more.
        await decided();
        nowMs += 30_000;
        await shop.handler.runChase();
        expect(actions(shop, callControlId, "ai_assistant_start")).toHaveLength(1);
      });
    }
  }

  it("no verdict ever comes: the sweep's watchdog starts Otto as for not sure, once", async () => {
    const { shop, missed, callControlId, state } = await dialed();
    await shop.webhook("call.answered", "evt-w-answered", { call_control_id: callControlId, client_state: state });
    await shop.webhook("call.speak.ended", "evt-w-spoken", { call_control_id: callControlId, client_state: state });
    nowMs += 3_000;
    await shop.handler.runChase();
    expect(actions(shop, callControlId, "ai_assistant_start")).toEqual([]);
    nowMs += 3_500;
    await shop.handler.runChase();
    expect(actions(shop, callControlId, "ai_assistant_start")).toHaveLength(1);
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "calling", answered: true });
    await shop.handler.runChase();
    expect(actions(shop, callControlId, "ai_assistant_start")).toHaveLength(1);
  });

  it("a start that fails is hung up at once and the try fails; a claim never confirmed (a crash) is hung up by the sweep within the bound", async () => {
    const { shop, missed, callControlId, state } = await dialed();
    shop.failTelnyx(/ai_assistant_start/);
    await shop.webhook("call.answered", "evt-f-answered", { call_control_id: callControlId, client_state: state });
    await shop.webhook("call.speak.ended", "evt-f-spoken", { call_control_id: callControlId, client_state: state });
    await shop.webhook("call.machine.premium.detection.ended", "evt-f-human", { call_control_id: callControlId, client_state: state, result: "human_residence" });
    expect(actions(shop, callControlId, "hangup")).toHaveLength(1);
    expect((await shop.store.getChase(missed.id))!.status).not.toBe("calling");

    // A crash after claiming (nothing hung it up): the sweep does, within CHASE_START_BOUND_MS.
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    await store.saveConfig(shopConfig("shop"));
    await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", LINE);
    await saveChaseSettings(store, "shop", ON);
    const hangups: string[] = [];
    const chase = new Chase(store, clock, { available: async () => true, hangUp: async (id) => { hangups.push(id); }, dial: async () => ({ kind: "placed", callControlId: "v3:crash" }) });
    const call = missedCall("shop");
    await store.saveCall(call);
    await chase.afterCall(call);
    minutes(2);
    await chase.runOnce();
    const ref = await dialRef(store, call.id);
    expect(await chase.pickedUp(ref, "v3:crash")).toBe(true);
    expect((await chase.claimAssistant(ref, "v3:crash", true)).claimed).toBe(true);
    nowMs += 19_000;
    await chase.runOnce();
    expect(hangups).toEqual([]);
    nowMs += 2_000;
    await chase.runOnce();
    expect(hangups).toEqual(["v3:crash"]);
    expect((await store.getChase(call.id))!.status).not.toBe("calling");
  });

  it("a stop that lands before the command's last check is honoured: the opening (or start) is never sent", async () => {
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    await store.saveConfig(shopConfig("shop"));
    await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", LINE);
    await saveChaseSettings(store, "shop", ON);
    const chase = new Chase(store, clock, { available: async () => true, hangUp: async () => undefined, dial: async () => ({ kind: "placed", callControlId: "v3:race" }) });
    const call = missedCall("shop");
    await store.saveCall(call);
    await chase.afterCall(call);
    minutes(2);
    await chase.runOnce();
    const ref = await dialRef(store, call.id);
    expect(await chase.pickedUp(ref, "v3:race")).toBe(true);
    // A cancel holds the chase's lock and stops it; the opening, waiting on that lock, then finds it stopped.
    let release!: () => void;
    const holding = store.withLock(chaseCallLock(call.id), async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      const item = (await store.getChase(call.id))!;
      await store.saveChase({ ...item, status: "stopped", dueAt: null });
    });
    let sent = 0;
    const opening = chase.sendOpening(ref, "v3:race", async () => { sent += 1; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await holding;
    expect(await opening).toBe("blocked");
    expect(sent).toBe(0);
    // And a STOP that landed just before the start's last check: blocked, the chase stopped.
    const second = missedCall("shop", { fromNumber: "+15555550153" });
    await store.saveCall(second);
    await chase.afterCall(second);
    minutes(2);
    await chase.runOnce();
    const ref2 = await dialRef(store, second.id);
    expect(await chase.pickedUp(ref2, "v3:race")).toBe(true);
    expect((await chase.claimAssistant(ref2, "v3:race", true)).claimed).toBe(true);
    await store.setSmsOptOut("shop", "+15555550153", true);
    expect(await chase.sendStart(ref2, "v3:race", async () => { sent += 1; })).toBe("blocked");
    expect(sent).toBe(0);
    expect((await store.getChase(second.id))!.status).toBe("stopped");
  });

  it("recordings switched on at any point before Otto's start: the greeting carries the notice and the record expects a recording", async () => {
    for (const when of ["while it rings", "after the line ends", "after the verdict, before the line ends"] as const) {
      const { shop, callControlId, state } = await dialed();
      const switchOn = async () => shop.store.saveConfig({ ...await shop.store.getConfig(shop.tenantId), callRecordings: true });
      const ended = () => shop.webhook("call.speak.ended", `evt-r-spoken-${when}`, { call_control_id: callControlId, client_state: state });
      const human = () => shop.webhook("call.machine.premium.detection.ended", `evt-r-human-${when}`, { call_control_id: callControlId, client_state: state, result: "human_residence" });
      if (when === "while it rings") await switchOn();
      await shop.webhook("call.answered", `evt-r-answered-${when}`, { call_control_id: callControlId, client_state: state });
      if (when === "after the verdict, before the line ends") {
        await human();
        await switchOn();
        await ended();
      } else {
        await ended();
        if (when === "after the line ends") await switchOn();
        await human();
      }
      const start = actions(shop, callControlId, "ai_assistant_start")[0]!;
      expect(start.body.greeting, when).toBe("Calls are recorded. What can we help with?");
      expect((await shop.store.getCallByProviderId(callControlId))!, when).toMatchObject({ recordingExpected: true });
      server?.close();
      server = null;
    }
  });

  it("a stale verdict or line end from an earlier dial changes nothing on the retry", async () => {
    const { shop, missed, callControlId: first, state: firstState } = await dialed();
    nowMs += 2_000;
    await shop.webhook("call.answered", "evt-s-answered-1", { call_control_id: first, client_state: firstState });
    await shop.webhook("call.machine.premium.detection.ended", "evt-s-machine-1", { call_control_id: first, client_state: firstState, result: "machine" });
    await shop.webhook("call.hangup", "evt-s-hangup-1", { call_control_id: first, client_state: firstState, hangup_cause: "normal_clearing" });
    nowMs += 75_000;
    expect(await shop.handler.runChase()).toEqual({ dialed: 1, stopped: 0 });
    const second = `v3:chase-${shop.telnyx.length}`;
    const secondState = String(shop.telnyx.at(-1)!.body.client_state);
    await shop.webhook("call.answered", "evt-s-answered-2", { call_control_id: second, client_state: secondState });
    const before = shop.telnyx.length;
    await shop.webhook("call.speak.ended", "evt-s-spoken-old", { call_control_id: first, client_state: firstState });
    await shop.webhook("call.machine.premium.detection.ended", "evt-s-human-old", { call_control_id: first, client_state: firstState, result: "human_residence" });
    await shop.webhook("call.machine.premium.detection.ended", "evt-s-machine-old", { call_control_id: first, client_state: firstState, result: "machine" });
    expect(shop.telnyx.slice(before)).toEqual([]);
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "calling", dial: expect.objectContaining({ generation: 2 }) });
    // The retry's own line and verdict start it.
    await shop.webhook("call.speak.ended", "evt-s-spoken-2", { call_control_id: second, client_state: secondState });
    await shop.webhook("call.machine.premium.detection.ended", "evt-s-human-2", { call_control_id: second, client_state: secondState, result: "human_residence" });
    expect(actions(shop, second, "ai_assistant_start")).toHaveLength(1);
  });

  it("a call back's intake answer never sends Otto to a tool the call back doesn't have; Otto's own call back never counts as them calling again", async () => {
    const store = new InMemoryStore();
    const base = createDemoConfig();
    await store.saveConfig(base);
    const now = new Date("2026-01-15T15:00:00.000Z");
    const service = new CallService(store, new InMemoryCalendar(), { now: () => now }, "https://front-office.example");
    const fields = { problemDescription: "The kitchen faucet drips a little.", callerName: "Sam Carter", address: `100 Main Street, ${base.serviceAreaTerms[0]}` };
    await service.recordStarted({ eventId: "start:incoming-intake", tenantId: "demo", providerCallId: "incoming-intake", fromNumber: "+15555550100", startedAt: now.toISOString() });
    expect((await service.saveIntake({ tenantId: "demo", providerCallId: "incoming-intake", fromNumber: "+15555550100", fields })).next_step).toContain("check_service_area");
    await service.recordStarted({ eventId: "start:chase-intake", tenantId: "demo", providerCallId: "chase-intake", fromNumber: "+15555550100", startedAt: now.toISOString(), chase: true });
    const answer = await service.saveIntake({ tenantId: "demo", providerCallId: "chase-intake", fromNumber: "+15555550100", fields });
    expect(answer.next_step).toBeUndefined();
    expect(JSON.stringify(answer)).not.toMatch(/check_service_area|check_availability/);
    // Otto's own call back (flagged) isn't them calling; a real call is.
    expect(await store.countCallsFromNumberSince("demo", "+15555550100", "2026-01-15T00:00:00.000Z", CHASE_CALL_FLAG)).toBe(1);
  });
});

describe("Chase review round 3 (#196): ordering and recovery edges", () => {
  type Shop = Awaited<ReturnType<typeof app>>;
  async function dialed() {
    const shop = await app(true);
    await shop.paid();
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" });
    const missed = await shop.hangUp(`v3:incoming-${randomUUID()}`);
    minutes(2);
    expect(await shop.handler.runChase()).toEqual({ dialed: 1, stopped: 0 });
    const dial = shop.telnyx.at(-1)!;
    return { shop, missed, callControlId: `v3:chase-${shop.telnyx.length}`, state: String(dial.body.client_state) };
  }
  const actions = (shop: Shop, callControlId: string, action: string) => shop.telnyx.filter((request) => request.url === `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/${action}`);
  /** Counts store reads and writes once armed, and runs `at` on the k-th (not awaited: it races the start). */
  function injectAt(shop: Shop, k: number, at: () => Promise<unknown>): { armed: () => void; fired: () => boolean; done: Promise<unknown>[] } {
    let armed = false;
    let count = 0;
    let fired = false;
    const done: Promise<unknown>[] = [];
    const store = shop.store as unknown as Record<string, unknown>;
    for (const name of ["getChase", "getConfig", "getCall", "getProviderRouteForTenant", "getCallByProviderId", "claimWebhook", "saveCall", "trackCallRecording", "getIntegrationSecret", "saveChase", "isProviderCallDeleted", "getCallbackTaskForCall", "countCallsFromNumberSince", "isChaseDoNotCall", "isSmsOptedOut"]) {
      const original = store[name] as ((...args: unknown[]) => Promise<unknown>) | undefined;
      if (typeof original !== "function") continue;
      store[name] = async (...args: unknown[]) => {
        if (armed && !fired && ++count === k) {
          fired = true;
          done.push(at());
        }
        return original.apply(shop.store, args);
      };
    }
    return { armed: () => { armed = true; }, fired: () => fired, done };
  }

  it("P1 (Brock accepted the risk, cheapest fix): the recording state is read last, right before the record and the request; a switch before that read always reaches the greeting, and greeting and record always agree", async () => {
    let missedWindow = 0;
    for (let k = 1; k <= 30; k += 1) {
      const { shop, callControlId, state } = await dialed();
      await shop.webhook("call.answered", `evt-p1-answered-${k}`, { call_control_id: callControlId, client_state: state });
      await shop.webhook("call.speak.ended", `evt-p1-spoken-${k}`, { call_control_id: callControlId, client_state: state });
      // Every store call in order; the start's config reads and the switch's commit are placed in that order.
      let seq = 0;
      let flipping = false;
      let lastRead = -1;
      let switchedSeq = -1;
      let fired = false;
      const done: Promise<unknown>[] = [];
      const store = shop.store as unknown as Record<string, unknown>;
      const restore: Array<() => void> = [];
      for (const name of ["getChase", "getConfig", "getCall", "getProviderRouteForTenant", "getCallByProviderId", "claimWebhook", "saveCall", "trackCallRecording", "getIntegrationSecret", "saveChase", "isProviderCallDeleted", "getCallbackTaskForCall", "countCallsFromNumberSince", "isChaseDoNotCall", "isSmsOptedOut"]) {
        const original = store[name] as ((...args: unknown[]) => Promise<unknown>) | undefined;
        if (typeof original !== "function") continue;
        restore.push(() => { store[name] = original; });
        store[name] = async (...args: unknown[]) => {
          seq += 1;
          // The start's own reads of the shop's settings (not the suppression checks'), before its request.
          if (name === "getConfig" && !flipping && actions(shop, callControlId, "ai_assistant_start").length === 0 && String(new Error().stack).split("\n")[2]?.includes("startChaseAssistant")) lastRead = seq;
          if (!fired && seq === k) {
            fired = true;
            // The recordings switch, as setCallRecordings does it (under the shop's config lock), racing the start.
            done.push(Promise.resolve().then(() => shop.store.withLock(`config:${shop.tenantId}`, async () => {
              flipping = true;
              const config = await shop.store.getConfig(shop.tenantId);
              flipping = false;
              await shop.store.saveConfig({ ...config, callRecordings: true, callRecordingsSyncPending: true });
              switchedSeq = seq;
            })));
          }
          return original.apply(shop.store, args);
        };
      }
      await shop.webhook("call.machine.premium.detection.ended", `evt-p1-human-${k}`, { call_control_id: callControlId, client_state: state, result: "human_residence" });
      const readBeforeStart = lastRead;
      await Promise.all(done);
      for (const undo of restore) undo();
      const starts = actions(shop, callControlId, "ai_assistant_start");
      expect(starts, `k=${k}`).toHaveLength(1);
      const noticed = String(starts[0]!.body.greeting).startsWith("Calls are recorded.");
      // Without the notice only when the switch committed after the start's last read of the recording state.
      if (!noticed && fired) {
        expect(switchedSeq, `k=${k}: a switch before the last read was missed`).toBeGreaterThan(readBeforeStart);
        missedWindow += 1;
      }
      // Greeting, record and registration come from that one read: they never disagree.
      const record = (await shop.store.getCallByProviderId(callControlId))!;
      expect(Boolean(record.recordingExpected), `k=${k}`).toBe(noticed);
      server?.close();
      server = null;
    }
    // The accepted window is a handful of store calls (the record, its registration, the last check), not the setup.
    expect(missedWindow).toBeLessThanOrEqual(12);
  });

  it("early start: a person confirmed within the lead of the line's estimated end starts Otto before the line ends, once, with the timestamps logged", async () => {
    const { shop, callControlId, state } = await dialed();
    const pickup = nowMs;
    await shop.webhook("call.answered", "evt-e1-answered", { call_control_id: callControlId, client_state: state });
    const line = String(actions(shop, callControlId, "speak")[0]!.body.payload);
    const endsBy = pickup + chaseOpeningMs(line);
    // Measured call: a 76-character line ends 5.47 s after its send; the estimate matches it within 0.1 s.
    expect(Math.abs(chaseOpeningMs("x".repeat(76)) - 5_470)).toBeLessThan(100);
    nowMs = endsBy - CHASE_START_LEAD_MS + 100;
    await shop.webhook("call.machine.premium.detection.ended", "evt-e1-human", { call_control_id: callControlId, client_state: state, result: "human_residence" });
    const starts = actions(shop, callControlId, "ai_assistant_start");
    expect(starts).toHaveLength(1);
    expect(starts[0]!.body.greeting).toBe("What can we help with?");
    expect(shop.logs.find((entry) => entry.event === "chase_call_started")).toMatchObject({ sentBeforeEstimatedEndMs: CHASE_START_LEAD_MS - 100, startSentSincePickupMs: endsBy - CHASE_START_LEAD_MS + 100 - pickup, startConfirmedSincePickupMs: expect.any(Number) });
    // The line's end then starts nothing more, and logs its own timing against the pickup and the estimate.
    nowMs = endsBy + 300;
    await shop.webhook("call.speak.ended", "evt-e1-spoken", { call_control_id: callControlId, client_state: state });
    expect(actions(shop, callControlId, "ai_assistant_start")).toHaveLength(1);
    expect(shop.logs.find((entry) => entry.event === "chase_opening_ended")).toMatchObject({ endedSincePickupMs: endsBy + 300 - pickup, pastEstimateMs: 300, startClaimedSincePickupMs: endsBy - CHASE_START_LEAD_MS + 100 - pickup });
  });

  it("early start: a person confirmed too early in the line waits; a timer starts Otto at the lead point, and the line's end (if first) starts it instead, never twice", async () => {
    // Timer first.
    {
      const { shop, callControlId, state } = await dialed();
      const pickup = nowMs;
      await shop.webhook("call.answered", "evt-e2-answered", { call_control_id: callControlId, client_state: state });
      const startFrom = pickup + chaseOpeningMs(String(actions(shop, callControlId, "speak")[0]!.body.payload)) - CHASE_START_LEAD_MS;
      nowMs = startFrom - 150;
      await shop.webhook("call.machine.premium.detection.ended", "evt-e2-human", { call_control_id: callControlId, client_state: state, result: "human_residence" });
      expect(actions(shop, callControlId, "ai_assistant_start")).toEqual([]);
      nowMs = startFrom + 50;
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(actions(shop, callControlId, "ai_assistant_start")).toHaveLength(1);
      await shop.webhook("call.speak.ended", "evt-e2-spoken", { call_control_id: callControlId, client_state: state });
      expect(actions(shop, callControlId, "ai_assistant_start")).toHaveLength(1);
      server?.close();
      server = null;
    }
    // Verdict far too early (1 s in): nothing until the line ends; then exactly one start.
    {
      const { shop, callControlId, state } = await dialed();
      await shop.webhook("call.answered", "evt-e3-answered", { call_control_id: callControlId, client_state: state });
      nowMs += 1_000;
      await shop.webhook("call.machine.premium.detection.ended", "evt-e3-human", { call_control_id: callControlId, client_state: state, result: "human_residence" });
      expect(actions(shop, callControlId, "ai_assistant_start")).toEqual([]);
      nowMs += 1_000;
      await shop.webhook("call.speak.ended", "evt-e3-spoken", { call_control_id: callControlId, client_state: state });
      expect(actions(shop, callControlId, "ai_assistant_start")).toHaveLength(1);
    }
  });

  it("P2-2: a machine verdict while the start is being prepared: no start, no record, and nothing for recovery 36 minutes later", async () => {
    const { shop, callControlId, state } = await dialed();
    await shop.webhook("call.answered", "evt-22-answered", { call_control_id: callControlId, client_state: state });
    await shop.webhook("call.speak.ended", "evt-22-spoken", { call_control_id: callControlId, client_state: state });
    const original = shop.store.claimWebhook.bind(shop.store);
    let machine: Promise<unknown> | null = null;
    shop.store.claimWebhook = async (key: string) => {
      const claimed = await original(key);
      if (key.startsWith("chase-call:") && !machine) {
        machine = shop.webhook("call.machine.premium.detection.ended", "evt-22-machine", { call_control_id: callControlId, client_state: state, result: "machine" });
        await machine;
      }
      return claimed;
    };
    const before = { notifications: shop.store.notifications.size, tasks: (await shop.store.listCallbackTasks(shop.tenantId, 100)).length };
    await shop.webhook("call.machine.premium.detection.ended", "evt-22-human", { call_control_id: callControlId, client_state: state, result: "human_residence" });
    expect(machine).not.toBeNull();
    expect(actions(shop, callControlId, "ai_assistant_start")).toEqual([]);
    expect(await shop.store.getCallByProviderId(callControlId)).toBeNull();
    nowMs += 36 * 60_000;
    await new CallService(shop.store, new InMemoryCalendar(), clock, "https://front-office.example").recoverStaleCalls(shop.tenantId);
    expect({ notifications: shop.store.notifications.size, tasks: (await shop.store.listCallbackTasks(shop.tenantId, 100)).length }).toEqual(before);
  });

  it("P2-3: a STOP committing while the opening's claim is being written is seen by the last check: nothing is spoken", async () => {
    const { shop, missed, callControlId, state } = await dialed();
    const original = shop.store.saveChase.bind(shop.store);
    shop.store.saveChase = async (item) => {
      if (item.dial?.openingAt && !(await shop.store.getChase(item.callId))?.dial?.openingAt) await shop.store.setSmsOptOut(shop.tenantId, CALLER, true);
      return original(item);
    };
    await shop.webhook("call.answered", "evt-23-answered", { call_control_id: callControlId, client_state: state });
    expect(actions(shop, callControlId, "speak")).toEqual([]);
    expect(actions(shop, callControlId, "hangup")).toHaveLength(1);
    expect(await shop.store.getChase(missed.id)).toMatchObject({ status: "stopped" });
  });

  it("P2-4: a failed hang-up is kept and retried by the sweep until it goes through (or the call's own hang-up says it's gone), with a cap", async () => {
    const { shop, missed, callControlId, state } = await dialed();
    shop.failTelnyx(/\/actions\/hangup$/);
    await shop.webhook("call.answered", "evt-24-answered", { call_control_id: callControlId, client_state: state });
    await shop.webhook("call.machine.premium.detection.ended", "evt-24-machine", { call_control_id: callControlId, client_state: state, result: "machine" });
    expect(actions(shop, callControlId, "hangup")).toHaveLength(1);
    expect((await shop.store.getChase(missed.id))!.hangUps).toMatchObject([{ callControlId, attempts: 1 }]);
    // Still failing: tried again at each retry.
    nowMs += 10_000;
    await shop.handler.runChase();
    expect(actions(shop, callControlId, "hangup")).toHaveLength(2);
    // Then the provider accepts it: still kept (an accepted request is not proof), until the call's hang-up webhook.
    shop.failTelnyx(null);
    nowMs += 10_000;
    await shop.handler.runChase();
    expect(actions(shop, callControlId, "hangup")).toHaveLength(3);
    expect((await shop.store.getChase(missed.id))!.hangUps).toMatchObject([{ callControlId, attempts: 3 }]);
    await shop.webhook("call.hangup", "evt-24-hangup", { call_control_id: callControlId, client_state: state, hangup_cause: "normal_clearing" });
    const done = (await shop.store.getChase(missed.id))!;
    expect(done.hangUps ?? []).toEqual([]);
    // Another: the call's own hang-up webhook clears it without a retry.
    const second = await dialed();
    second.shop.failTelnyx(/\/actions\/hangup$/);
    await second.shop.webhook("call.answered", "evt-24b-answered", { call_control_id: second.callControlId, client_state: second.state });
    await second.shop.webhook("call.machine.premium.detection.ended", "evt-24b-machine", { call_control_id: second.callControlId, client_state: second.state, result: "machine" });
    await second.shop.webhook("call.hangup", "evt-24b-hangup", { call_control_id: second.callControlId, client_state: second.state, hangup_cause: "normal_clearing" });
    expect((await second.shop.store.getChase(second.missed.id))!.hangUps ?? []).toEqual([]);
    // The cap: five tries in all, then logged and dropped (the call's own time limit ends it).
    const third = await dialed();
    third.shop.failTelnyx(/\/actions\/hangup$/);
    await third.shop.webhook("call.answered", "evt-24c-answered", { call_control_id: third.callControlId, client_state: third.state });
    await third.shop.webhook("call.machine.premium.detection.ended", "evt-24c-machine", { call_control_id: third.callControlId, client_state: third.state, result: "machine" });
    for (let tries = 0; tries < 6; tries += 1) {
      nowMs += 10_000;
      await third.shop.handler.runChase();
    }
    expect(actions(third.shop, third.callControlId, "hangup")).toHaveLength(5);
    expect((await third.shop.store.getChase(third.missed.id))!.hangUps ?? []).toEqual([]);
    expect(third.shop.logs.some((entry) => entry.event === "chase_hangup_gave_up")).toBe(true);
  });

  it("P2-5: a dial answer that arrives after the pickup and the start's claim never pushes their deadlines out", async () => {
    nowMs = WED_10AM;
    const store = new InMemoryStore();
    await store.saveConfig(shopConfig("shop"));
    await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", LINE);
    await saveChaseSettings(store, "shop", ON);
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    const chase = new Chase(store, clock, { available: async () => true, hangUp: async () => undefined, dial: async () => { await answered; return { kind: "placed", callControlId: "v3:late-answer" }; } });
    const call = missedCall("shop");
    await store.saveCall(call);
    await chase.afterCall(call);
    minutes(2);
    const sweep = chase.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const ref = await dialRef(store, call.id);
    expect(await chase.pickedUp(ref, "v3:late-answer")).toBe(true);
    expect((await chase.claimAssistant(ref, "v3:late-answer", true)).claimed).toBe(true);
    const bound = (await store.getChase(call.id))!.dueAt;
    expect(Date.parse(bound!) - nowMs).toBe(20_000);
    answer();
    await sweep;
    expect((await store.getChase(call.id))!.dueAt).toBe(bound);
  });

  it("P2-6: the pickup's webhook is lost: the verdict counts as the pickup, the watchdogs hold, and Otto says the whole opening itself", async () => {
    const { shop, missed, callControlId, state } = await dialed();
    await shop.webhook("call.initiated", "evt-26-init", { call_control_id: callControlId, client_state: state });
    // No call.answered. The verdict arrives: no opening was spoken, so the start doesn't wait for one.
    await shop.webhook("call.machine.premium.detection.ended", "evt-26-human", { call_control_id: callControlId, client_state: state, result: "human_residence" });
    expect((await shop.store.getChase(missed.id))!.dial?.pickedUpAt).toBeTruthy();
    const starts = actions(shop, callControlId, "ai_assistant_start");
    expect(starts).toHaveLength(1);
    expect(starts[0]!.body.greeting).toBe("Hi, this is Otto from Suncoast Plumbing, returning your call from a few minutes ago. What can we help with?");
    // A late pickup webhook speaks nothing over Otto.
    await shop.webhook("call.answered", "evt-26-answered-late", { call_control_id: callControlId, client_state: state });
    expect(actions(shop, callControlId, "speak")).toEqual([]);
  });

  it("P2-6: the pickup's webhook lost, a not-sure verdict, and a start that fails: hung up, and the try failed", async () => {
    const { shop, missed, callControlId, state } = await dialed();
    shop.failTelnyx(/ai_assistant_start/);
    await shop.webhook("call.machine.premium.detection.ended", "evt-26b-unsure", { call_control_id: callControlId, client_state: state, result: "not_sure" });
    expect(actions(shop, callControlId, "hangup")).toHaveLength(1);
    expect((await shop.store.getChase(missed.id))!.status).not.toBe("calling");
  });

  it("(g, f) errors on these paths are logged as a fixed code, never the exception's own text", () => {
    expect(chaseError(new Error("Telnyx refused +15555550142 for Sam Carter: my kitchen is flooding"))).toBe("error:Error");
    expect(chaseError(new Error("Telnyx chase request failed with HTTP 422"))).toBe("http_422");
    expect(chaseError(new Error("no answer within 8000 ms"))).toBe("timeout");
    expect(chaseError(Object.assign(new Error("Sam Carter hung up"), { name: "AbortError" }))).toBe("aborted");
    expect(chaseError(new TypeError("fetch failed"))).toBe("network");
    expect(chaseError("+15555550142 Sam")).toBe("error:string");
  });
});

describe("Chase review of #198: tombstones, hang-up deadlines, and durable hang-ups", () => {
  type Shop = Awaited<ReturnType<typeof app>>;
  async function dialed() {
    const shop = await app(true);
    await shop.paid();
    await shop.api("/api/app/chase", { on: true, reach: "call", attempts: 2, mode: "intake" });
    const missed = await shop.hangUp(`v3:incoming-${randomUUID()}`);
    minutes(2);
    expect(await shop.handler.runChase()).toEqual({ dialed: 1, stopped: 0 });
    const dial = shop.telnyx.at(-1)!;
    return { shop, missed, callControlId: `v3:chase-${shop.telnyx.length}`, state: String(dial.body.client_state) };
  }
  const actions = (shop: Shop, callControlId: string, action: string) => shop.telnyx.filter((request) => request.url === `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/${action}`);
  /** Every chase row written, in order. */
  function writes(store: InMemoryStore): ChaseItemWrite[] {
    const saved: ChaseItemWrite[] = [];
    const original = store.saveChase.bind(store);
    store.saveChase = async (item) => {
      saved.push(structuredClone(item));
      return original(item);
    };
    return saved;
  }
  type ChaseItemWrite = Parameters<InMemoryStore["saveChase"]>[0];

  it("Codex's repro 1: recovery reads the call back's record, the record is dropped meanwhile; it is never saved back and no callback task is made", async () => {
    const { shop, callControlId, state } = await dialed();
    await shop.webhook("call.answered", "evt-41-answered", { call_control_id: callControlId, client_state: state });
    await shop.webhook("call.speak.ended", "evt-41-spoken", { call_control_id: callControlId, client_state: state });
    await shop.webhook("call.machine.premium.detection.ended", "evt-41-human", { call_control_id: callControlId, client_state: state, result: "human_residence" });
    const record = (await shop.store.getCallByProviderId(callControlId))!;
    expect(record).toBeTruthy();
    nowMs += 36 * 60_000;
    // Recovery's read of the record (under the call's lock) lets the drop in: a late machine verdict drops the record.
    let fire!: () => void;
    const dropping = new Promise<void>((resolve) => { fire = resolve; }).then(() => shop.webhook("call.machine.premium.detection.ended", "evt-41-machine", { call_control_id: callControlId, client_state: state, result: "machine" }));
    const original = shop.store.getCall.bind(shop.store);
    let armed = true;
    shop.store.getCall = async (id: string) => {
      const read = await original(id);
      if (armed && id === record.id) {
        armed = false;
        fire();
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return read;
    };
    await new CallService(shop.store, new InMemoryCalendar(), clock, "https://front-office.example").recoverStaleCalls(shop.tenantId);
    expect((await dropping).status).toBe(200);
    expect(await shop.store.getCallByProviderId(callControlId)).toBeNull();
    expect(await shop.store.isProviderCallDeleted(callControlId)).toBe(true);
    expect((await shop.store.listCallbackTasks(shop.tenantId, 100)).filter((task) => task.callId === record.id)).toEqual([]);
    // And once dropped, a later recovery or end never brings it back.
    await new CallService(shop.store, new InMemoryCalendar(), clock, "https://front-office.example").recoverStaleCalls(shop.tenantId);
    expect(await shop.store.getCallByProviderId(callControlId)).toBeNull();
  });

  it("Codex's repro 2: hang-up retries never stand in for the call back's own time (16:00 stays 16:00)", async () => {
    for (const how of ["every try fails, to the cap", "accepted, then the call's hang-up webhook"] as const) {
      nowMs = WED_10AM;
      const store = new InMemoryStore();
      await store.saveConfig(shopConfig("shop"));
      await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", LINE);
      await saveChaseSettings(store, "shop", ON);
      const chase = new Chase(store, clock, { available: async () => true, hangUp: async () => { if (how === "every try fails, to the cap") throw new Error("outage"); }, dial: async () => ({ kind: "placed", callControlId: "v3:next" }) });
      const call = missedCall("shop");
      await store.saveCall(call);
      await chase.afterCall(call);
      const at16 = new Date(WED_10AM + 60 * 60_000).toISOString();
      await store.saveChase({ ...(await store.getChase(call.id))!, dueAt: at16 });
      // An earlier dial's call must still be hung up.
      await chase.mustHangUp(call.id, "v3:earlier", "test");
      // Accepted tries count too (only the webhook confirms): two here, well inside the cap.
      for (let step = 0; step < (how === "every try fails, to the cap" ? 4 : 2); step += 1) {
        expect((await store.getChase(call.id))!.hangUpResumeAt, `${how}, step ${step}`).toBe(at16);
        nowMs += 10_000;
        await chase.runOnce();
      }
      if (how === "accepted, then the call's hang-up webhook") {
        expect((await store.getChase(call.id))!.hangUps).toHaveLength(1);
        await chase.callGone(call.id, "v3:earlier");
      }
      const after = (await store.getChase(call.id))!;
      expect(after.hangUps ?? [], how).toEqual([]);
      expect(after.dueAt, how).toBe(at16);
      expect(after.status, how).toBe("waiting");
    }
  });

  it("a machine, a failed start, and a STOP while calling: the chase's change and the hang-up work are one write", async () => {
    for (const what of ["machine", "failed start", "stop"] as const) {
      const { shop, missed, callControlId, state } = await dialed();
      await shop.webhook("call.answered", `evt-43-answered-${what}`, { call_control_id: callControlId, client_state: state });
      await shop.webhook("call.speak.ended", `evt-43-spoken-${what}`, { call_control_id: callControlId, client_state: state });
      const saved = writes(shop.store);
      if (what === "machine") {
        await shop.webhook("call.machine.premium.detection.ended", "evt-43-machine", { call_control_id: callControlId, client_state: state, result: "machine" });
      } else if (what === "failed start") {
        shop.failTelnyx(/ai_assistant_start/);
        await shop.webhook("call.machine.premium.detection.ended", "evt-43-human", { call_control_id: callControlId, client_state: state, result: "human_residence" });
      } else {
        await shop.webhook("message.received", "evt-43-stop", { id: "msg-evt-43-stop", autoresponse_type: "stop", from: { phone_number: CALLER }, to: [{ phone_number: LINE }], text: "STOP" });
      }
      // The first write that takes the chase off this call already carries the call to hang up.
      const transition = saved.find((item) => item.callId === missed.id && item.status !== "calling");
      expect(transition, what).toBeTruthy();
      expect(transition!.hangUps?.map((entry) => entry.callControlId), what).toEqual([callControlId]);
      expect(actions(shop, callControlId, "hangup").length, what).toBeGreaterThan(0);
      server?.close();
      server = null;
    }
  });

  it("(e) a deleted (non-Chase) call's end: 200, nothing recreated, and any audio the provider kept for it is deleted", async () => {
    const shop = await app(false);
    const id = `v3:incoming-${randomUUID()}`;
    const call = await shop.hangUp(id);
    await shop.store.deleteCall(shop.tenantId, call.id);
    const before = shop.telnyx.length;
    const response = await shop.webhook("call.conversation.ended", "evt-44-end-again", { assistant_id: "assistant-shop", call_control_id: id, from: CALLER, duration_sec: 8, messages: [] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ deleted: true });
    expect(await shop.store.getCallByProviderId(id)).toBeNull();
    expect(shop.telnyx.slice(before).some((request) => request.url.startsWith("https://api.telnyx.com/v2/recordings?") && request.url.includes(encodeURIComponent(id)))).toBe(true);
  });
});
