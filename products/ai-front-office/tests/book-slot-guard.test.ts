import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { CALL_CLOSING_MESSAGE, CallService } from "../src/application/call-service.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { AvailabilitySlot, CallSummaryInput, CollectedCallFields } from "../src/domain/models.js";
import { createRequestHandler } from "../src/http/app.js";
import { apiCall } from "../src/http/owner-api-model.js";
import { OWNER_SMS_STOP_LINE, ownerCallSms } from "../src/domain/owner-sms.js";
import type { Clock } from "../src/ports.js";

// The server-side guard on book_slot (follow-up to #182): once per call, and never once the call is closing, whatever
// the voice model does. Made-up callers and addresses only.

const toolToken = "tool-token-abcdefghijklmnopqrstuvwxyz";
const clock: Clock = { now: () => new Date("2026-01-15T08:00:00.000Z") };
const bearer = { authorization: `Bearer ${toolToken}`, "content-type": "application/json" };
const CALLER = "+15555550110";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function app(options: { bookingMode?: "direct" | "confirm"; lean?: boolean } = {}) {
  const store = new InMemoryStore();
  const config = { ...createDemoConfig(), bookingMode: options.bookingMode ?? "direct", requireDiagnosticFeeAcceptance: false };
  await store.saveConfig(config);
  const calendar = new InMemoryCalendar();
  const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: toolToken, PUBLIC_BASE_URL: "http://127.0.0.1:8787", ...(options.lean ? { LEAN_VOICE_TENANT_IDS: config.tenantId } : {}) });
  const server = createServer(createRequestHandler({ env, store, calendar, clock, integrations: {}, logger: () => undefined }));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const post = async (path: string, body: unknown) => await (await fetch(`http://127.0.0.1:${address.port}${path}`, { method: "POST", headers: bearer, body: JSON.stringify(body) })).json() as Record<string, unknown>;
  const offer = async (callId: string, windowStart: string, windowEnd: string) =>
    ((await post("/tools/check-availability", { provider_call_id: callId, window_start: windowStart, window_end: windowEnd })).slots as AvailabilitySlot[])[0]!.start;
  const book = (callId: string, slotStart: string, address = "100 Main St, Springfield IL 62701") => post("/tools/book", {
    provider_call_id: callId, slot_start: slotStart, caller_name: "Synthetic Caller", callback_number: CALLER, address,
    service_category: "HVAC maintenance", problem_description: "Furnace check", explicit_confirmation: true, diagnostic_fee_accepted: true,
  });
  const intake = (callId: string, serviceAddress: string) => post("/tools/save-intake", {
    provider_call_id: callId, from_number: CALLER, caller_name: "Synthetic Caller", problem_description: "Furnace check", service_address: serviceAddress,
  });
  const bookingsFor = async (callId: string) => {
    const call = (await store.getCallByProviderId(callId))!;
    return [...store.bookings.values()].filter((item) => item.callId === call.id);
  };
  return { store, calendar, post, offer, book, intake, bookingsFor };
}

describe("book_slot guard: once per call", () => {
  it("a second time on a call already waiting for the owner books nothing new and says the time is already in", async () => {
    const { offer, book, bookingsFor } = await app({ bookingMode: "confirm" });
    const first = await offer("guard-twice", "2026-01-15T15:00:00Z", "2026-01-15T18:00:00Z");
    expect(await book("guard-twice", first)).toMatchObject({ status: "pending" });
    const second = await offer("guard-twice", "2026-01-16T15:00:00Z", "2026-01-16T18:00:00Z");
    expect(second).not.toBe(first);
    const again = await book("guard-twice", second);
    expect(again).toMatchObject({ status: "pending" });
    expect(String(again.message)).toMatch(/^That time is already in: .+\. Do not book again; the owner will sort out any change when they call\.$/);
    const bookings = await bookingsFor("guard-twice");
    expect(bookings).toHaveLength(1);
    expect(Date.parse(bookings[0]!.requestedStart!)).toBe(Date.parse(first));
  });

  it("a normal first booking is unchanged", async () => {
    const { offer, book, calendar } = await app();
    const slot = await offer("guard-first", "2026-01-15T15:00:00Z", "2026-01-15T18:00:00Z");
    expect(await book("guard-first", slot)).toMatchObject({ status: "confirmed" });
    expect(calendar.events).toHaveLength(1);
  });
});

describe("book_slot guard: never once the call is over", () => {
  it("a save_intake mid-call (lean voice too) never blocks the first booking", async () => {
    const { offer, book, intake, calendar } = await app({ lean: true });
    const slot = await offer("guard-midcall", "2026-01-15T15:00:00Z", "2026-01-15T18:00:00Z");
    await intake("guard-midcall", "100 Main St, Springfield IL 62701");
    expect(await book("guard-midcall", slot)).toMatchObject({ status: "confirmed" });
    expect(calendar.events).toHaveLength(1);
  });

  it("once the call has ended, book_slot books nothing", async () => {
    const { offer, book, store, bookingsFor } = await app();
    const slot = await offer("guard-ended", "2026-01-15T15:00:00Z", "2026-01-15T18:00:00Z");
    const call = (await store.getCallByProviderId("guard-ended"))!;
    await store.saveCall({ ...call, endedAt: "2026-01-15T08:00:00.000Z" });
    expect(await book("guard-ended", slot)).toMatchObject({ status: "pending", message: CALL_CLOSING_MESSAGE });
    expect(await bookingsFor("guard-ended")).toHaveLength(0);
  });

  it("a confirmed call asked again for another time after it ended gets the existing booking, not 'call is closing'", async () => {
    const { offer, book, store, calendar } = await app();
    const first = await offer("guard-confirmed", "2026-01-15T15:00:00Z", "2026-01-15T18:00:00Z");
    expect(await book("guard-confirmed", first)).toMatchObject({ status: "confirmed" });
    const call = (await store.getCallByProviderId("guard-confirmed"))!;
    await store.saveCall({ ...call, endedAt: "2026-01-15T08:00:00.000Z" });
    const again = await book("guard-confirmed", "2026-01-19T15:00:00.000Z");
    expect(again).toMatchObject({ status: "confirmed" });
    expect(String(again.message)).toMatch(/^Already booked for .+\. Do not book again\.$/);
    expect(calendar.events).toHaveLength(1);
  });
});

describe("a refused time is never booked at finalize, and the owner still hears it", () => {
  const summaryFor = (id: string, requestedStart: string): CallSummaryInput => ({
    webhookEventId: `end:${id}`, tenantId: "demo", providerCallId: id, fromNumber: CALLER, startedAt: clock.now().toISOString(), endedAt: clock.now().toISOString(),
    durationSeconds: 120, transcript: "Caller: Synthetic.\nOtto: Thanks.", recordingUrl: null, consentState: "unknown",
    fields: {
      callerName: "Sam Carter", companyName: null, callbackNumber: CALLER, address: "100 Main St, Springfield IL 62701", serviceCategory: "HVAC maintenance",
      serviceCategoryConfidence: 1, problemDescription: "Furnace check", equipmentDetails: null, accessNotes: null, requestedStart,
      explicitSlotConfirmation: true, diagnosticFeeAccepted: true, humanRequested: false, confidence: 0.9,
    },
  });

  it("a time refused after the call ended stays the wanted time, with no calendar event", async () => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig(), bookingMode: "direct", requireDiagnosticFeeAcceptance: false, ownerRealtimeSmsEnabled: true });
    const calendar = new InMemoryCalendar();
    const service = new CallService(store, calendar, clock, "https://front-office.example");
    const id = "refused-finalize";
    await service.recordStarted({ eventId: `start:${id}`, tenantId: "demo", providerCallId: id, fromNumber: CALLER, startedAt: clock.now().toISOString() });
    const slots = await service.checkAvailability({ tenantId: "demo", providerCallId: id, windowStart: "2026-01-15T15:00:00Z", windowEnd: "2026-01-15T18:00:00Z" });
    const slot = slots.slots[0]!.start;
    const call = (await store.getCallByProviderId(id))!;
    await store.saveCall({ ...call, endedAt: clock.now().toISOString() });
    const refused = await service.bookConfirmedSlot({
      tenantId: "demo", providerCallId: id, slotStart: slot, callerName: "Sam Carter", callbackNumber: CALLER, address: "100 Main St, Springfield IL 62701",
      serviceCategory: "HVAC maintenance", problemDescription: "Furnace check", explicitConfirmation: true, diagnosticFeeAccepted: true,
    });
    expect(refused).toEqual({ status: "pending", message: CALL_CLOSING_MESSAGE });
    // The call history still carries the refused book_slot: finalization must not book it.
    const done = await service.finalize(summaryFor(id, slot));
    expect(calendar.events).toHaveLength(0);
    expect((await store.getBookingForCall(done.id))?.status ?? "none").not.toBe("confirmed");
    const text = (await store.listNotifications(done.id)).find((item) => item.channel === "sms")!.body;
    expect(text).toMatch(/Wants /);
  });

  it("a second time next to one already in is kept apart as alsoAskedFor, never a booking, and a later save_intake keeps it", async () => {
    const { offer, book, store, bookingsFor, intake } = await app({ bookingMode: "confirm" });
    const first = await offer("guard-also", "2026-01-15T15:00:00Z", "2026-01-15T18:00:00Z");
    await book("guard-also", first);
    const second = await offer("guard-also", "2026-01-16T15:00:00Z", "2026-01-16T18:00:00Z");
    await book("guard-also", second);
    // A later save_intake with its own access notes overwrites nothing about it.
    await store.saveCall({ ...(await store.getCallByProviderId("guard-also"))!, fields: { ...(await store.getCallByProviderId("guard-also"))!.fields, accessNotes: "Side gate code 4411" } });
    await intake("guard-also", "100 Main St, Springfield IL 62701");
    const call = (await store.getCallByProviderId("guard-also"))!;
    expect(call.fields.alsoAskedFor).toEqual([new Date(second).toISOString()]);
    expect(call.fields.accessNotes).toBe("Side gate code 4411");
    expect(await bookingsFor("guard-also")).toHaveLength(1);
    // The call page and card get it from the API.
    expect(apiCall(call).fields.alsoAskedFor).toEqual([new Date(second).toISOString()]);
  });

  it("the owner text says 'Also asked about', GSM-7, and drops that line first when the text would run past two segments", () => {
    const fields = {
      callerName: "Sam Carter", companyName: null, callbackNumber: CALLER, address: "100 Main St, Springfield IL", serviceCategory: "HVAC repair",
      serviceCategoryConfidence: 1, problemDescription: "Furnace check", equipmentDetails: null, accessNotes: null, requestedStart: null,
      explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9,
    };
    const call = { fields, emergency: null };
    const short = ownerCallSms({ call, wants: "Wants Tue 10am", alsoAsked: "Also asked about Mon 10am", link: "https://x.example/c/abc" });
    expect(short).toContain("\nWants Tue 10am\nAlso asked about Mon 10am\n");
    expect(short).not.toMatch(/[^\x20-\x7E\n]/);
    expect(short).not.toContain("...");
    expect(ownerCallSms({ call, wants: "Wants Tue 10am", link: "https://x.example/c/abc" })).toBe(short.replace("\nAlso asked about Mon 10am", ""));
    const budget = 2 * 153 - `\n${OWNER_SMS_STOP_LINE}`.length;
    // A long summary kept to its whole sentences leaves room: the line goes in only when nothing else gets shorter for
    // it (owner texts never cut a sentence into a claim, #183), and the text still fits.
    const long = { ...fields, summary: "Furnace makes a loud banging noise every few minutes and the house is getting cold. ".repeat(4).trim() };
    const roomy = ownerCallSms({ call: { fields: long, emergency: null }, wants: "Wants Tue 10am", alsoAsked: "Also asked about Mon 10am", link: "https://x.example/c/abc" });
    const roomyBase = ownerCallSms({ call: { fields: long, emergency: null }, wants: "Wants Tue 10am", link: "https://x.example/c/abc" });
    expect([roomyBase, roomyBase.replace("\nWants Tue 10am", "\nWants Tue 10am\nAlso asked about Mon 10am")]).toContain(roomy);
    expect(roomy.length).toBeLessThanOrEqual(budget);
    // A summary that fills the text: the line is dropped first, nothing else gets shorter for it.
    const layout = ownerCallSms({ call: { fields: { ...fields, summary: "Furnace is loud." }, emergency: null }, wants: "Wants Tue 10am", link: "https://x.example/c/abc" });
    const room = budget - (layout.length - "Furnace is loud.".length);
    const words = "bangs loudly every few minutes in the basement hallway near the stairs".split(" ");
    let tight = "Furnace";
    for (let index = 0; tight.length < room - 12; index += 1) tight += ` ${words[index % words.length]}`;
    const filled = { ...fields, summary: `${tight}.` };
    const full = ownerCallSms({ call: { fields: filled, emergency: null }, wants: "Wants Tue 10am", alsoAsked: "Also asked about Mon 10am", link: "https://x.example/c/abc" });
    expect(full).toContain(`${tight}.`);
    expect(full).not.toContain("Also asked about");
    expect(full).toBe(ownerCallSms({ call: { fields: filled, emergency: null }, wants: "Wants Tue 10am", link: "https://x.example/c/abc" }));
  });

  it("booked Friday, then Monday asked for after the call ended: Monday is saved as also asked about, no second text", async () => {
    const { offer, book, store, calendar } = await app();
    const friday = await offer("guard-booked-also", "2026-01-15T15:00:00Z", "2026-01-15T18:00:00Z");
    expect(await book("guard-booked-also", friday)).toMatchObject({ status: "confirmed" });
    const call = (await store.getCallByProviderId("guard-booked-also"))!;
    await store.saveCall({ ...call, endedAt: "2026-01-15T08:00:00.000Z" });
    const texts = (await store.listNotifications(call.id)).length;
    const again = await book("guard-booked-also", "2026-01-19T15:00:00.000Z");
    expect(String(again.message)).toMatch(/^Already booked for .+\. Do not book again\.$/);
    const after = (await store.getCallByProviderId("guard-booked-also"))!;
    expect(after.fields.alsoAskedFor).toEqual(["2026-01-19T15:00:00.000Z"]);
    expect(apiCall(after).fields.alsoAskedFor).toEqual(["2026-01-19T15:00:00.000Z"]);
    expect((await store.listNotifications(call.id)).length).toBe(texts);
    expect(calendar.events).toHaveLength(1);
    // The same time again is the booking itself, never "also asked about".
    await book("guard-booked-also", friday);
    expect((await store.getCallByProviderId("guard-booked-also"))!.fields.alsoAskedFor).toEqual(["2026-01-19T15:00:00.000Z"]);
  });

  it("a first time refused after the owner's text went out sends no second text; the call page shows it as the wanted time", async () => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig(), bookingMode: "direct", requireDiagnosticFeeAcceptance: false, ownerRealtimeSmsEnabled: true });
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example");
    const id = "after-text";
    await service.recordStarted({ eventId: `start:${id}`, tenantId: "demo", providerCallId: id, fromNumber: CALLER, startedAt: clock.now().toISOString() });
    const done = await service.finalize(summaryFor(id, null as unknown as string));
    const textsBefore = (await store.listNotifications(done.id)).filter((item) => item.channel === "sms");
    expect(textsBefore).toHaveLength(1);
    expect(textsBefore[0]!.body).not.toMatch(/Wants /);
    const late = await service.bookConfirmedSlot({
      tenantId: "demo", providerCallId: id, slotStart: "2026-01-16T16:00:00.000Z", callerName: "Sam Carter", callbackNumber: CALLER,
      address: "100 Main St, Springfield IL 62701", serviceCategory: "HVAC maintenance", problemDescription: "Furnace check",
      explicitConfirmation: true, diagnosticFeeAccepted: true,
    });
    expect(late).toEqual({ status: "pending", message: CALL_CLOSING_MESSAGE });
    expect((await store.listNotifications(done.id)).filter((item) => item.channel === "sms")).toHaveLength(1);
    const call = (await store.getCallByProviderId(id))!;
    expect(call.fields.requestedStart).toBe("2026-01-16T16:00:00.000Z");
    // The call page's "Asked for" row and the Today card's "Asked for" both read fields.requestedStart.
    expect(apiCall(call).fields.requestedStart).toBe("2026-01-16T16:00:00.000Z");
  });
});

describe("a corrected address after the goodbye", () => {
  const fields = (overrides: Partial<CollectedCallFields> = {}): CollectedCallFields => ({
    callerName: "Sam Carter", companyName: null, callbackNumber: CALLER, address: null, serviceCategory: "HVAC repair",
    serviceCategoryConfidence: 0.9, problemDescription: "Slow drip at the kitchen faucet", equipmentDetails: null, accessNotes: null, requestedStart: null,
    explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9, ...overrides,
  });

  it("goes in through save_intake, never a new booking, and the owner's text shows the corrected address", async () => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig(), ownerRealtimeSmsEnabled: true });
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example");
    const id = "late-correction";
    await service.recordStarted({ eventId: `start:${id}`, tenantId: "demo", providerCallId: id, fromNumber: CALLER, startedAt: clock.now().toISOString() });
    await service.saveIntake({ tenantId: "demo", providerCallId: id, fromNumber: CALLER, fields: { callerName: "Sam Carter", problemDescription: "Slow drip at the kitchen faucet", address: "318 Clark Street, Springfield IL" } });
    await store.saveCall({ ...(await store.getCallByProviderId(id))!, endedAt: clock.now().toISOString() });
    // After the goodbye: "Wait, it's 381 Clark Street, not 318."
    await service.saveIntake({ tenantId: "demo", providerCallId: id, fromNumber: CALLER, fields: { address: "381 Clark Street, Springfield IL" } });
    const late = await service.bookConfirmedSlot({
      tenantId: "demo", providerCallId: id, slotStart: "2026-01-15T16:00:00.000Z", callerName: "Sam Carter", callbackNumber: CALLER,
      address: "381 Clark Street, Springfield IL", serviceCategory: "HVAC repair", problemDescription: "Slow drip at the kitchen faucet",
      explicitConfirmation: true, diagnosticFeeAccepted: true,
    });
    expect(late).toEqual({ status: "pending", message: CALL_CLOSING_MESSAGE });
    const summary: CallSummaryInput = {
      webhookEventId: `end:${id}`, tenantId: "demo", providerCallId: id, fromNumber: CALLER, startedAt: clock.now().toISOString(), endedAt: clock.now().toISOString(),
      durationSeconds: 120, fields: fields(), transcript: "Caller: Synthetic.\nOtto: Thanks.", recordingUrl: null, consentState: "unknown",
    };
    const call = await service.finalize(summary);
    expect(call.fields.address).toBe("381 Clark Street, Springfield IL");
    expect(await store.getBookingForCall(call.id)).toBeNull();
    const text = (await store.listNotifications(call.id)).find((item) => item.channel === "sms")!.body;
    expect(text).toContain("381 Clark Street");
    expect(text).not.toContain("318 Clark Street");
    // The call's own record (dashboard and follow-up task) carries it too; there is no per-call owner email.
    expect((await store.getCallByProviderId(id))!.fields.address).toBe("381 Clark Street, Springfield IL");
  });
});
