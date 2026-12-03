import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { CallService } from "../src/application/call-service.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { ownerTextDraft, type OwnerTextDraftInput } from "../src/domain/owner-text-draft.js";
import { createRequestHandler } from "../src/http/app.js";

const now = new Date("2026-12-02T15:00:00.000Z");
const fields = (overrides: Partial<OwnerTextDraftInput["call"]["fields"]> = {}): OwnerTextDraftInput["call"]["fields"] => ({
  callerName: "Maria Gonzalez", companyName: null, callbackNumber: "+19415550142", address: "41 Palm Ave, Sarasota, FL 34236", serviceCategory: "HVAC repair",
  serviceCategoryConfidence: 0.9, problemDescription: "AC not cooling, house is 85 degrees", equipmentDetails: null, accessNotes: null, requestedStart: null,
  explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9, ...overrides,
});
const draft = (input: Partial<OwnerTextDraftInput> & { fields?: Partial<OwnerTextDraftInput["call"]["fields"]> } = {}) => ownerTextDraft({
  shop: "Bright Coast Heating & Air", timeZone: "America/New_York", now, phone: "+19415550142",
  ...input,
  call: { outcome: "handoff_queued", durationSeconds: 95, emergency: null, ...input.call, fields: fields(input.fields) },
});

describe("Text them: the owner's own reply, drafted on the server", () => {
  it("asks when to call back, about the job, with the shop's name first", () => {
    expect(draft()).toEqual({ to: "+19415550142", kind: "callback", body: "Hi Maria, this is Bright Coast Heating & Air about your HVAC repair. When's a good time to call you back?" });
    expect(draft({ fields: { serviceCategory: null, problemDescription: "Water heater leaking in the garage. Since this morning" } })!.body)
      .toBe("Hi Maria, this is Bright Coast Heating & Air about your water heater leaking in the garage. When's a good time to call you back?");
    expect(draft({ fields: { callerName: null } })!.body).toBe("Hi, this is Bright Coast Heating & Air about your HVAC repair. When's a good time to call you back?");
  });

  it("says sorry we missed you when the caller hung up early or left nothing", () => {
    const missed = "Hi, this is Bright Coast Heating & Air. Sorry we missed you. What can we help with?";
    expect(draft({ call: { outcome: "failed", durationSeconds: 6, emergency: null, fields: fields() }, fields: { callerName: null, serviceCategory: null, problemDescription: "" } })).toMatchObject({ kind: "missed", body: missed });
    expect(draft({ fields: { callerName: "unknown caller", serviceCategory: null, problemDescription: "" } })!.body).toBe(missed);
  });

  it("confirms a booked or pending visit with the day, time and street", () => {
    const at = "2026-12-04T14:00:00.000Z"; // Fri 9am in Sarasota
    expect(draft({ call: { outcome: "booked", durationSeconds: 120, emergency: null, fields: fields() }, fields: { requestedStart: at } }))
      .toMatchObject({ kind: "confirm", body: "Hi Maria, this is Bright Coast Heating & Air. Confirming Fri 9am at 41 Palm Ave. Reply here if anything changes." });
    expect(draft({ booking: { status: "pending", requestedStart: at } })!.body).toContain("Confirming Fri 9am at 41 Palm Ave.");
    expect(draft({ task: { status: "open", bookedFor: "2026-12-12T19:30:00.000Z" } })!.body).toContain("Confirming Dec 12 2:30pm at 41 Palm Ave.");
    // An asked-for time only while the follow-up is still open; no street, no " at ".
    expect(draft({ fields: { requestedStart: at, address: null }, task: { status: "open" } })!.body).toBe("Hi Maria, this is Bright Coast Heating & Air. Confirming Fri 9am. Reply here if anything changes.");
    expect(draft({ fields: { requestedStart: at }, task: { status: "completed" } })!.kind).toBe("callback");
  });

  it("never asks 'when's a good time' on an emergency", () => {
    const result = draft({ call: { outcome: "handoff_queued", durationSeconds: 80, emergency: { emergency: true, severity: "life_safety", category: "gas", confidence: 0.9, evidence: ["gas smell"], immediateInstruction: "Leave now" } as never, fields: fields() } });
    expect(result).toMatchObject({ kind: "emergency", body: "Hi Maria, this is Bright Coast Heating & Air. Got your urgent call. Are you safe? I'm calling you now." });
  });

  it("has no button when there's nothing to text, and stays plain: no links, prices or em dashes", () => {
    expect(draft({ phone: null })).toBeNull();
    expect(draft({ phone: "anonymous" })).toBeNull();
    expect(draft({ call: { outcome: "ignored_spam", durationSeconds: 30, emergency: null, fields: fields() } })).toBeNull();
    const odd = draft({ shop: "Coast Air — since 1990 https://coast.example", fields: { serviceCategory: null, problemDescription: "Wants a quote under $500 for a new unit" } })!;
    expect(odd.body).toBe("Hi Maria, this is Coast Air - since 1990. When's a good time to call you back?");
    for (const body of [draft()!.body, odd.body]) {
      expect(body).not.toMatch(/[–—]|https?:|\$/);
      expect(body).not.toMatch(/\bSTOP\b|\bHELP\b/);
    }
  });

  it("comes with the call's detail in the owner app", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const clock = { now: () => now };
    const server = createServer(createRequestHandler({ env: demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz" }), store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const email = "owner@textdraft.example";
      const signup = await fetch(`${base}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Bright Coast Heating & Air", email, password: "synthetic-password-42", consent: "yes", phone: "9415550199" }) });
      const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
      const account = (await store.getOwnerAccountByEmail(email))!;
      const call = await new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example").finalize({
        webhookEventId: "end:text-1", tenantId: account.tenantId, providerCallId: "text-1", fromNumber: "+19415550142", startedAt: "2026-12-02T14:50:00.000Z", endedAt: now.toISOString(), durationSeconds: 95,
        fields: fields(), transcript: "Synthetic", recordingUrl: null, consentState: "disclosed",
      });
      const detail = await (await fetch(`${base}/api/app/calls/${call.id}`, { headers: { cookie } })).json() as { textDraft: { to: string; body: string; kind: string } | null };
      expect(detail.textDraft).toEqual({ to: "+19415550142", kind: "callback", body: expect.stringMatching(/^Hi Maria, this is Bright Coast Heating & Air about your HVAC repair\. /) });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
