import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { CallService } from "../src/application/call-service.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { cleanDraftField, draftProblems, ownerTextDraft, type OwnerTextDraftInput } from "../src/domain/owner-text-draft.js";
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

  it("cleans every field it uses: no phone numbers, prices or links from a name, problem, shop or street (review round 2)", () => {
    // What the review reproduced: numbers and "USD 500" in the problem, and a shop name skipping the price filter.
    const result = draft({
      shop: "Cool Co (941) 555-0100 $49 www.coolco.example",
      fields: { callerName: "Maria 941-555-0199", serviceCategory: null, problemDescription: "Call me at 941.555.0142, budget is USD 500", address: "41 Palm Ave call 941 555 0142, Sarasota" },
    })!;
    expect(result.body).toBe("Hi, this is Cool Co. Sorry we missed you. What can we help with?");
    for (const problem of ["Quote was 500 USD", "Wants it under 500 dollars", "Paid 300 bucks last time", "Price $ 1,200.50", "text 9415550142", "see https://x.example/a"]) {
      const body = draft({ fields: { serviceCategory: null, problemDescription: problem } })!.body;
      expect(body, problem).toBe("Hi Maria, this is Bright Coast Heating & Air. When's a good time to call you back?");
    }
    expect(draft({ fields: { requestedStart: "2026-12-04T14:00:00.000Z", address: "41 Palm Ave (941) 555-0142" }, task: { status: "open" } })!.body)
      .toBe("Hi Maria, this is Bright Coast Heating & Air. Confirming Fri 9am. Reply here if anything changes.");
    expect(cleanDraftField("Joe's HVAC — 941-555-0101")).toEqual({ text: "Joe's HVAC", dirty: true });
    expect(cleanDraftField("Bright Coast Heating & Air")).toEqual({ text: "Bright Coast Heating & Air", dirty: false });
  });

  it("catches currency touching the digits and numbers split by slashes (review round 3)", () => {
    for (const bad of ["Budget USD500", "Budget 500USD", "Budget usd 500", "Call 941/555/0142", "Call (941)555 0142", "Call 555/0142", "Call 941 / 555 / 0142"]) {
      expect(draftProblems(bad).length, bad).toBeGreaterThan(0);
      expect(cleanDraftField(bad), bad).toMatchObject({ dirty: true });
      expect(draft({ fields: { serviceCategory: null, problemDescription: bad } })!.body, bad).toBe("Hi Maria, this is Bright Coast Heating & Air. When's a good time to call you back?");
    }
    // Short numbers are not phones: a street number, a zip, a time.
    expect(draftProblems("Confirming Dec 12 2:30pm at 1200 Main St. Zip 34236.")).toEqual([]);
    expect(cleanDraftField("41 Palm Ave")).toEqual({ text: "41 Palm Ave", dirty: false });
  });

  it("reads every Unicode dash and space as ASCII, and knows cents (review round 4)", () => {
    const numbers = ["941\u2011555\u20110142", "941\u2010555\u20100142", "941\u2012555\u20130142", "941\uFF0D555\uFF0D0142", "941\u00A0555\u00A00142", "941\u202F555\u20090142", "\uFF19\uFF14\uFF11 555 0142"];
    for (const number of numbers) {
      expect(draftProblems(`Call ${number}`), number).toContain("phone number");
      expect(cleanDraftField(`Call ${number}`), number).toEqual({ text: "Call", dirty: true });
      expect(draft({ fields: { serviceCategory: null, problemDescription: `Call ${number}` } })!.body, number).toBe("Hi Maria, this is Bright Coast Heating & Air. When's a good time to call you back?");
    }
    for (const price of ["Costs 50 cents", "Costs 50\u00A2", "Costs 1 cent", "Fifty cents more"]) {
      expect(draftProblems(price), price).toContain("price");
      expect(cleanDraftField(price).dirty, price).toBe(true);
    }
    // Words that merely contain "cent" stay.
    expect(cleanDraftField("Accent wall vent, 20 percent off center")).toMatchObject({ dirty: false });
  });

  it("checks the whole text last, and nothing hostile ever gets through", () => {
    expect(draftProblems("Hi, call 941-555-0142 for $50 at coolco.com — thanks")).toEqual(["link", "phone number", "price", "dash"]);
    expect(draftProblems("Hi Maria, this is Bright Coast Heating & Air. Confirming Dec 12 2:30pm at 1200 Main St. Reply here if anything changes.")).toEqual([]);
    const hostile = ["+1 (941) 555-0142", "USD500", "500USD", "usd 75", "75usd", "$", "dollars", "bucks", "http://a.b", "www.x.y", "x.com", "\u2014", "\u2013", "9415550142", "555-0142",
      "941/555/0142", "941 / 555 / 0142", "(941)555 0142", "941.555.0142", "1-941-555-0142", "555/0142", "941\u2011555\u20110142", "941\u00A0555\u202F0142", "\uFF19\uFF14\uFF11\uFF15\uFF15\uFF15\uFF10\uFF11\uFF14\uFF12", "50 cents", "50\u00A2", "\u00A2", "Maria $5 \u2014 call 555 0142"];
    for (const a of hostile) for (const b of hostile) {
      const body = ownerTextDraft({ shop: `Shop ${a}`, timeZone: "America/New_York", now, phone: "+19415550142",
        call: { outcome: "handoff_queued", durationSeconds: 90, emergency: null, fields: fields({ callerName: `${b} Lee`, serviceCategory: a, problemDescription: `${b} leak`, address: `${a} Main St` }) } })!.body;
      expect(draftProblems(body), `${a} | ${b} -> ${body}`).toEqual([]);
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
      // The list has the same draft on every call, so its Text button never writes its own (review round 2).
      const dashboard = await (await fetch(`${base}/api/app/dashboard`, { headers: { cookie } })).json() as { calls: Array<{ id: string; textDraft: unknown }> };
      expect(dashboard.calls.find((item) => item.id === call.id)?.textDraft).toEqual(detail.textDraft);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("has one generator: the web app only turns the server's words into a link or the Messages sheet", () => {
    const web = (path: string) => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");
    expect(web("lib/sms-draft.ts")).not.toMatch(/export function smsDraft|Saw you called/);
    for (const page of ["components/app/call-parts.tsx", "pages/today.tsx"]) expect(web(page)).not.toMatch(/smsDraft|textHref/);
    expect(web("components/app/call-parts.tsx")).toContain("const reply = draft ?? call.textDraft ?? null");
  });
});
