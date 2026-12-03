import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { CALL_CLOSING_MESSAGE, CallService } from "../src/application/call-service.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { AvailabilitySlot, CallSummaryInput, CollectedCallFields } from "../src/domain/models.js";
import { createRequestHandler } from "../src/http/app.js";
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

describe("book_slot guard: never once the call is closing", () => {
  it("lean voice: after save_intake (its goodbye) book_slot books nothing and says the call is closing", async () => {
    const { offer, book, intake, bookingsFor, calendar } = await app({ lean: true });
    const slot = await offer("guard-closing", "2026-01-15T15:00:00Z", "2026-01-15T18:00:00Z");
    await intake("guard-closing", "100 Main St, Springfield IL 62701");
    expect(await book("guard-closing", slot)).toMatchObject({ status: "pending", message: CALL_CLOSING_MESSAGE });
    expect(await bookingsFor("guard-closing")).toHaveLength(0);
    expect(calendar.events).toHaveLength(0);
  });

  it("other voices save during the call: a save_intake there does not close it", async () => {
    const { offer, book, intake } = await app();
    const slot = await offer("guard-standard", "2026-01-15T15:00:00Z", "2026-01-15T18:00:00Z");
    await intake("guard-standard", "100 Main St, Springfield IL 62701");
    expect(await book("guard-standard", slot)).toMatchObject({ status: "confirmed" });
  });

  it("any voice: once the call has ended, book_slot books nothing", async () => {
    const { offer, book, store, bookingsFor } = await app();
    const slot = await offer("guard-ended", "2026-01-15T15:00:00Z", "2026-01-15T18:00:00Z");
    const call = (await store.getCallByProviderId("guard-ended"))!;
    await store.saveCall({ ...call, endedAt: "2026-01-15T08:00:00.000Z" });
    expect(await book("guard-ended", slot)).toMatchObject({ status: "pending", message: CALL_CLOSING_MESSAGE });
    expect(await bookingsFor("guard-ended")).toHaveLength(0);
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
    await service.markClosing("demo", id);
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
