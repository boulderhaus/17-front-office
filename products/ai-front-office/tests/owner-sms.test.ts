import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { CallService } from "../src/application/call-service.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import { callbackLinkMatches, callbackLinkToken, callerFirstName, callerPhoneForText, customerTextFailedSms, dailyRecapSms, gsm7, lineLiveSms, ownerCallSms, readCallbackLinkToken, readShortCallLinkToken, shortCallLinkToken, shortWhen, streetAndCity, urgentReason } from "../src/domain/owner-sms.js";
import type { CollectedCallFields, EmergencyDecision } from "../src/domain/models.js";

const fields: CollectedCallFields = {
  callerName: "María Gonzalez", companyName: null, callbackNumber: "+19295550123", address: "41 Palm Ave, Sarasota, FL 34236",
  serviceCategory: "HVAC repair", serviceCategoryConfidence: 0.9, problemDescription: "AC not cooling", equipmentDetails: null,
  accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9,
};
const GSM7_ONE_SEGMENT = /^[A-Za-z0-9 !"#%&'()*+,\-./:;<=>?@$_\n]+$/;
const LINK = "https://callotto.co/a/D4-tW9nLRp-hZXCGdyiVDg";
/** SMS segments for a GSM-7 text (none of our characters are 2-byte escapes): 160 fits one, then 153 per part. */
const segments = (text: string): number => text.length <= 160 ? 1 : Math.ceil(text.length / 153);
const typical = { fields, emergency: null, fromNumber: "+19295550123" };

describe("owner new-call text", () => {
  it("names the caller, lists the details, then the number to call back and the transcript link", () => {
    const body = ownerCallSms({ call: typical, wants: "Wants someone today", link: LINK });
    expect(body).toBe([
      "Otto: New call: Maria",
      "- AC not cooling",
      "- 41 Palm Ave, Sarasota",
      "- Wants someone today",
      "",
      "Call back: (929) 555-0123",
      `Transcript: ${LINK}`,
    ].join("\n"));
    expect(body).toMatch(GSM7_ONE_SEGMENT);
    expect(segments(`${body}\nReply STOP to opt out`)).toBeLessThanOrEqual(2);
  });

  it("shows the number in place of a missing name, without repeating it", () => {
    const body = ownerCallSms({ call: { ...typical, fields: { ...fields, callerName: null, address: null } }, wants: "Wants someone today", link: LINK });
    expect(body).toBe([
      "Otto: New call: (929) 555-0123",
      "- AC not cooling",
      "- Wants someone today",
      "",
      `Transcript: ${LINK}`,
    ].join("\n"));
    expect(body).not.toContain("Unknown caller");
    expect(segments(body)).toBe(1);
  });

  it("says No caller ID when the caller ID was blocked and no callback number was given, never a made-up number", () => {
    const blocked = { fields: { ...fields, callbackNumber: null }, emergency: null, fromNumber: "anonymous" };
    expect(ownerCallSms({ call: blocked, link: LINK })).toBe([
      "Otto: New call: Maria", "- AC not cooling", "- 41 Palm Ave, Sarasota", "", "No caller ID", `Transcript: ${LINK}`,
    ].join("\n"));
    const nameless = ownerCallSms({ call: { ...blocked, fields: { ...blocked.fields, callerName: null } }, link: LINK });
    expect(nameless).toBe(["Otto: New call: No caller ID", "- AC not cooling", "- 41 Palm Ave, Sarasota", "", `Transcript: ${LINK}`].join("\n"));
    expect(nameless).not.toMatch(/\(\d{3}\)|\+1/);
    // Caller ID withheld but the caller gave a number: that number, the one they confirmed.
    expect(ownerCallSms({ call: { ...blocked, fields: { ...fields, callbackNumber: "+19295550188" } }, link: LINK })).toContain("Call back: (929) 555-0188");
    // The callback number they gave wins over the number that called.
    expect(callerPhoneForText({ fields: { ...fields, callbackNumber: "+19295550188" }, fromNumber: "+19295550123" })).toBe("(929) 555-0188");
    expect(callerPhoneForText({ fields: { ...fields, callbackNumber: null }, fromNumber: "+19295550123" })).toBe("(929) 555-0123");
    expect(callerPhoneForText({ fields: { ...fields, callbackNumber: null }, fromNumber: "+442071838750" })).toBe("+442071838750");
    expect(callerPhoneForText({ fields: { ...fields, callbackNumber: null }, fromNumber: "unknown" })).toBeNull();
    expect(callerPhoneForText({ fields: { ...fields, callbackNumber: "call after 5" }, fromNumber: "restricted" })).toBeNull();
  });

  it("says when the AI booked a time and labels the number Caller", () => {
    const body = ownerCallSms({ call: { ...typical, fields: { ...fields, callerName: "Bob Smith" } }, booked: "tomorrow 10a", link: LINK });
    expect(body).toBe([
      "Otto: New call: Bob",
      "- AC not cooling",
      "- 41 Palm Ave, Sarasota",
      "- Booked tomorrow 10a",
      "",
      "Caller: (929) 555-0123",
      `Transcript: ${LINK}`,
    ].join("\n"));
  });

  it("starts urgent calls with URGENT and the reason; a handoff during the call links Details", () => {
    const emergency: EmergencyDecision = { emergency: true, severity: "urgent", score: 0.9, evidence: ["gas smell"], immediateInstruction: null };
    const body = ownerCallSms({ call: { ...typical, emergency }, urgentReason: urgentReason({ fields, emergency }, false), wants: "Wants someone today", link: LINK, live: true });
    expect(body).toBe(["Otto: URGENT: gas smell", "New call: Maria", "- AC not cooling", "- 41 Palm Ave, Sarasota", "- Wants someone today", "", "Call back: (929) 555-0123", `Details: ${LINK}`].join("\n"));
    expect(segments(`${body}\nReply STOP to opt out`)).toBeLessThanOrEqual(2);
    expect(urgentReason({ fields, emergency: { ...emergency, severity: "life_safety", evidence: ["carbon monoxide"] } }, false)).toBe("safety risk, carbon monoxide");
    expect(urgentReason({ fields, emergency: null }, true)).toBe("caller asked for you");
    expect(urgentReason({ fields, emergency: null }, false)).toBeNull();
  });

  it("stays GSM-7 and within two segments even with every line at its longest", () => {
    const long = { ...fields, callerName: "Bartholomew-Alexander Smith", problemDescription: "Upstairs unit blowing warm air since Tuesday, thermostat says “cool” — maybe refrigerant", address: "12345 North Tamiami Trail Extension Unit 4B, North Port Charlotte, FL 34287" };
    const emergency: EmergencyDecision = { emergency: true, severity: "life_safety", score: 1, evidence: ["smell of gas in the kitchen near the water heater"], immediateInstruction: null };
    const body = ownerCallSms({ call: { fields: long, emergency, fromNumber: "+19295550123" }, urgentReason: urgentReason({ fields: long, emergency }, true), wants: "Wants Dec 14 10:30a", link: LINK });
    const lines = body.split("\n");
    expect(lines[2]!.length).toBeLessThanOrEqual(42);
    expect(lines[2]).toMatch(/^- .*\.\.\.$/);
    expect(body).toMatch(GSM7_ONE_SEGMENT);
    expect(segments(`${body}\nReply STOP to opt out`)).toBeLessThanOrEqual(2);
    expect(gsm7("75¢ “quote” – Ñandú")).toBe('75 "quote" - Nandu');
    expect(callerFirstName(null)).toBeNull();
    expect(callerFirstName("  josé  maría lópez ")).toBe("jose");
    expect(streetAndCity("")).toBeNull();
  });

  it("writes times short, in the shop's timezone", () => {
    const now = new Date("2026-11-23T15:00:00Z"); // Monday 10 AM in New York
    const tz = "America/New_York";
    expect(shortWhen("2026-11-23T20:00:00Z", now, tz)).toBe("today 3p");
    expect(shortWhen("2026-11-24T15:00:00Z", now, tz)).toBe("tomorrow 10a");
    expect(shortWhen("2026-11-24T15:30:00Z", now, tz)).toBe("tomorrow 10:30a");
    expect(shortWhen("2026-11-25T19:00:00Z", now, tz)).toBe("Wed 2p");
    expect(shortWhen("2026-12-04T17:00:00Z", now, tz)).toBe("Dec 4 12p");
    // Late evening UTC is still "today" in Los Angeles.
    expect(shortWhen("2026-11-24T04:00:00Z", new Date("2026-11-23T20:00:00Z"), "America/Los_Angeles")).toBe("today 8p");
  });
});

describe("other owner texts", () => {
  it("line live: says which number is Otto's and that customers keep calling the owner's own number", () => {
    const body = lineLiveSms("Suncoast Heating", "(941) 555-0100");
    expect(body).toBe("Otto: Your Otto line for Suncoast Heating is live: (941) 555-0100. Customers keep calling your own number. Forward missed calls to it.");
    expect(segments(`${body}\nReply STOP to opt out`)).toBe(1);
    // A long or fancy shop name stays GSM-7 and clipped.
    const fancy = lineLiveSms("Toto’s Tomatoes & Sons Plumbing, Heating and Air Conditioning", "(941) 555-0100");
    expect(fancy).toMatch(GSM7_ONE_SEGMENT);
    expect(segments(`${fancy}\nReply STOP to opt out`)).toBeLessThanOrEqual(2);
  });

  it("morning recap: says it is the recap, when it was counted, and counts in everyday words", () => {
    const tz = "America/New_York";
    const at = new Date("2026-11-30T12:05:00Z"); // 7:05 AM in New York
    const body = dailyRecapSms({ callsToReturn: 3, urgent: 1, visitsBooked: 2, link: "https://callotto.co/app", now: at, timeZone: tz });
    expect(body).toBe([
      "Otto: Morning recap, as of 7:05a",
      "- 3 calls to return (1 urgent)",
      "- 2 visits booked in the next 24 hours",
      "See them: https://callotto.co/app",
    ].join("\n"));
    expect(segments(`${body}\nReply STOP to opt out`)).toBe(1);
    expect(dailyRecapSms({ callsToReturn: 0, urgent: 0, visitsBooked: 0, link: "https://callotto.co/app", now: at, timeZone: tz })).toBe([
      "Otto: Morning recap, as of 7:05a", "- No calls to return", "- No visits booked in the next 24 hours", "See them: https://callotto.co/app",
    ].join("\n"));
    expect(dailyRecapSms({ callsToReturn: 1, urgent: 0, visitsBooked: 1, link: "https://callotto.co/app", now: new Date("2026-11-30T19:00:00Z"), timeZone: tz })).toBe([
      "Otto: Daily recap, as of 2p", "- 1 call to return", "- 1 visit booked in the next 24 hours", "See them: https://callotto.co/app",
    ].join("\n"));
  });

  it("failed customer text: tells the owner to call, with the caller's number when Otto has one", () => {
    expect(customerTextFailedSms({ ...typical, fields: { ...fields, callbackNumber: null } })).toBe("Otto: Maria didn't get our text. Please call them: (929) 555-0123");
    expect(customerTextFailedSms({ fields: { ...fields, callerName: null, callbackNumber: null }, fromNumber: "+19295550123" })).toBe("Otto: (929) 555-0123 didn't get our text. Please call them.");
    expect(customerTextFailedSms({ fields: { ...fields, callerName: null, callbackNumber: null }, fromNumber: "anonymous" })).toBe("Otto: A caller didn't get our text, and there's no number on the call. Check it in the app.");
  });
});

describe("owner new-call text, end to end", () => {
  const key = "callback-link-key-abcdefghijklmnopqrstuvwxyz";
  const now = new Date("2026-01-15T08:00:00.000Z");
  let server: Server | null = null;
  afterEach(async () => { if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); server = null; });

  it("texts the owner the caller's number and a link to the call in the app; old signed /c/ links still open", async () => {
    const store = new InMemoryStore();
    const tenantId = "shop_sms";
    await store.createOwnerWorkspace({
      account: { id: randomUUID(), tenantId, email: "owner@example.test", displayName: "Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() },
      config: { ...createDemoConfig(tenantId), businessName: "Suncoast Heating", timezone: "America/New_York", ownerNotificationRefs: ["owner-primary"], ownerRealtimeSmsEnabled: true },
      ownerPhone: "+15555550100",
    });
    const clock = { now: () => now };
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example");
    const call = await service.finalize({
      webhookEventId: "end:sms-1", tenantId, providerCallId: "sms-1", fromNumber: "+19295550123", startedAt: "2026-01-15T07:50:00.000Z", endedAt: now.toISOString(), durationSeconds: 95,
      fields: { ...fields, callbackNumber: null, requestedStart: "2026-01-15T17:00:00.000Z" }, transcript: "Synthetic", recordingUrl: null, consentState: "disclosed",
    });
    const sms = [...store.notifications.values()].find((item) => item.channel === "sms" && item.callId === call.id)!;
    expect(sms.body).toBe([
      "Otto: New call: Maria", "- AC not cooling", "- 41 Palm Ave, Sarasota", "- Wants someone today", "",
      "Call back: (929) 555-0123", `Transcript: https://front-office.example/a/${shortCallLinkToken(call.id)}`,
    ].join("\n"));
    expect(sms.body).toMatch(GSM7_ONE_SEGMENT);
    expect(segments(`${sms.body}\nReply STOP to opt out`)).toBeLessThanOrEqual(2);

    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", SESSION_SIGNING_KEY: key });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    // The short link opens the call in the app; signed out, the app signs in first and comes back to this call.
    const short = await fetch(`http://127.0.0.1:${address.port}/a/${shortCallLinkToken(call.id)}`, { redirect: "manual" });
    expect(short.status).toBe(303);
    expect(short.headers.get("location")).toBe(`/app/calls/${call.id}`);
    const app = await fetch(`http://127.0.0.1:${address.port}/app/calls/${call.id}`, { redirect: "manual" });
    expect(app.status).toBe(303);
    expect(app.headers.get("location")).toBe(`/login?next=${encodeURIComponent(`/app/calls/${call.id}`)}`);
    expect((await fetch(`http://127.0.0.1:${address.port}/a/not-a-call-link-token!!`, { redirect: "manual" })).status).toBe(404);
    expect(readShortCallLinkToken(shortCallLinkToken(call.id)!)).toBe(call.id);
    expect(shortCallLinkToken("not-a-uuid")).toBeNull();
    // A text sent before this change carried a signed /c/ link: it still opens the call-back page.
    const path = `/c/${callbackLinkToken({ tenantId, callId: call.id, now, key })}`;
    const page = await fetch(`http://127.0.0.1:${address.port}${path}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toContain("no-store");
    const html = await page.text();
    expect(html).toContain('href="tel:+19295550123"');
    expect(html).toContain("Call (929) 555-0123");
    expect(html).toContain("Call back María Gonzalez");
    // Tampered, or the same call claimed by another shop: not found.
    expect((await fetch(`http://127.0.0.1:${address.port}${path.replace(/.$/, (c) => (c === "A" ? "B" : "A"))}`)).status).toBe(404);
    const otherShop = callbackLinkToken({ tenantId: "shop_other", callId: call.id, now, key });
    expect((await fetch(`http://127.0.0.1:${address.port}/c/${otherShop}`)).status).toBe(404);
  });
});

describe("owner lead email", () => {
  const now = new Date("2026-01-15T08:00:00.000Z");
  async function shop(options: { ownerEmailAvailable: boolean; realtime?: boolean; smsOptIn?: boolean }) {
    const store = new InMemoryStore();
    const tenantId = `shop_email_${randomUUID().slice(0, 8)}`;
    await store.createOwnerWorkspace({
      account: { id: randomUUID(), tenantId, email: "owner@example.test", displayName: "Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() },
      config: { ...createDemoConfig(tenantId), businessName: "Suncoast Heating", timezone: "America/New_York", ownerNotificationRefs: options.smsOptIn === false ? [] : ["owner-primary"], ownerRealtimeSmsEnabled: options.realtime ?? true },
      ownerPhone: "+15555550100",
    });
    const service = new CallService(store, new InMemoryCalendar(), { now: () => now }, "https://front-office.example", { ownerEmailAvailable: options.ownerEmailAvailable });
    return { store, tenantId, service };
  }
  const finish = (service: CallService, tenantId: string, id: string, extra: Partial<typeof fields> = {}) => service.finalize({
    webhookEventId: `end:${id}`, tenantId, providerCallId: id, fromNumber: "+15555550142", startedAt: "2026-01-15T07:50:00.000Z", endedAt: now.toISOString(), durationSeconds: 95,
    fields: { ...fields, ...extra }, transcript: "Synthetic", recordingUrl: null, consentState: "disclosed",
  });

  it("emails the owner's sign-in address the same words as the owner text, even without a text opt-in", async () => {
    const { store, tenantId, service } = await shop({ ownerEmailAvailable: true, smsOptIn: false });
    const call = await finish(service, tenantId, "email-1");
    const emails = [...store.notifications.values()].filter((item) => item.channel === "email" && item.callId === call.id);
    expect(emails).toHaveLength(1);
    expect(emails[0]!.destinationRef).toBe("email:owner@example.test");
    const [subject, , ...rest] = emails[0]!.body.split("\n");
    expect(subject).toBe("Subject: Otto: New call: Maria");
    expect(rest.slice(0, 3)).toEqual(["New call: Maria", "- AC not cooling", "- 41 Palm Ave, Sarasota"]);
    expect(emails[0]!.body).toContain("Call back: (929) 555-0123");
    expect(emails[0]!.body).toContain(`Transcript: https://front-office.example/a/${shortCallLinkToken(call.id)}`);
    expect(emails[0]!.body).toContain("https://front-office.example/app/settings");
    // A replayed end-of-call webhook never sends a second email.
    await finish(service, tenantId, "email-1");
    expect([...store.notifications.values()].filter((item) => item.channel === "email")).toHaveLength(1);
  });

  it("sends nothing by email when email isn't configured, and follows the instant-alerts switch for routine leads", async () => {
    const off = await shop({ ownerEmailAvailable: false });
    await finish(off.service, off.tenantId, "email-2");
    expect([...off.store.notifications.values()].some((item) => item.channel === "email")).toBe(false);
    const quiet = await shop({ ownerEmailAvailable: true, realtime: false });
    await finish(quiet.service, quiet.tenantId, "email-3");
    expect([...quiet.store.notifications.values()].some((item) => item.channel === "email")).toBe(false);
  });
});

describe("call-back link", () => {
  const tenantId = "shop_a";
  const callId = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const now = new Date("2026-11-23T12:00:00Z");

  it("is short, names the call, and only verifies for that shop with this key", () => {
    const token = callbackLinkToken({ tenantId, callId, now, key: "k".repeat(40) });
    expect(token.length).toBeLessThan(60);
    const parsed = readCallbackLinkToken(token, now)!;
    expect(parsed.callId).toBe(callId);
    expect(callbackLinkMatches(parsed, tenantId, "k".repeat(40))).toBe(true);
    expect(callbackLinkMatches(parsed, "shop_b", "k".repeat(40))).toBe(false);
    expect(callbackLinkMatches(parsed, tenantId, "x".repeat(40))).toBe(false);
    expect(readCallbackLinkToken(token.replace(/.$/, (c) => c === "A" ? "B" : "A"), now) && callbackLinkMatches(readCallbackLinkToken(token.replace(/.$/, (c) => c === "A" ? "B" : "A"), now)!, tenantId, "k".repeat(40))).toBe(false);
  });

  it("expires after 7 days", () => {
    const token = callbackLinkToken({ tenantId, callId, now, key: "k".repeat(40) });
    expect(readCallbackLinkToken(token, new Date(now.getTime() + 6.9 * 86_400_000))).not.toBeNull();
    expect(readCallbackLinkToken(token, new Date(now.getTime() + 7.1 * 86_400_000))).toBeNull();
    expect(readCallbackLinkToken("not-a-token", now)).toBeNull();
  });
});
