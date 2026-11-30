import { createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { CallService } from "../src/application/call-service.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import { callbackLinkMatches, callbackLinkToken, callerFirstName, customerTextFailedSms, dailyRecapSms, gsm7, lineLiveSms, ownerCallLink, ownerCallSms, readCallbackLinkToken, shortWhen, streetAndCity, urgentReason, withoutPhoneNumbers } from "../src/domain/owner-sms.js";
import type { CollectedCallFields, EmergencyDecision } from "../src/domain/models.js";

const fields: CollectedCallFields = {
  callerName: "María Gonzalez", companyName: null, callbackNumber: "+19295550123", address: "41 Palm Ave, Sarasota, FL 34236",
  serviceCategory: "HVAC repair", serviceCategoryConfidence: 0.9, problemDescription: "AC not cooling", equipmentDetails: null,
  accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9,
};
const GSM7_ONE_SEGMENT = /^[A-Za-z0-9 !"#%&'()*+,\-./:;<=>?@$_\n]+$/;
const LINK = "https://callotto.co/c/D4-tW9nLRp-hZXCGdyiVDgAbCdEfGhIjKlMnOpQrStUvsabc";
/** SMS segments for a GSM-7 text (none of our characters are 2-byte escapes): 160 fits one, then 153 per part. */
const segments = (text: string): number => text.length <= 160 ? 1 : Math.ceil(text.length / 153);
/** Anything a carrier could read as a phone number: the texting campaign is registered with none in owner texts. */
const PHONE_LIKE = /\(\d{3}\)|\d{3}[\s.-]\d{4}|\+\d{7,}|\d{7,}/;
const call = { fields, emergency: null };

describe("owner new-call text", () => {
  it("names the caller, lists the details, then one link to call back or read the transcript, with no phone number", () => {
    const body = ownerCallSms({ call, wants: "Wants someone today", link: LINK });
    expect(body).toBe([
      "Otto: New call: Maria",
      "- AC not cooling",
      "- 41 Palm Ave, Sarasota",
      "- Wants someone today",
      "",
      `Call back or read the transcript: ${LINK}`,
    ].join("\n"));
    expect(body).not.toMatch(PHONE_LIKE);
    expect(body).toMatch(GSM7_ONE_SEGMENT);
    expect(segments(`${body}\nReply STOP to opt out`)).toBeLessThanOrEqual(2);
  });

  it("says just New call when there is no name, never Unknown caller and never the number", () => {
    const body = ownerCallSms({ call: { ...call, fields: { ...fields, callerName: null, address: null } }, wants: "Wants someone today", link: LINK });
    expect(body).toBe(["Otto: New call", "- AC not cooling", "- Wants someone today", "", `Call back or read the transcript: ${LINK}`].join("\n"));
    expect(body).not.toContain("Unknown caller");
    expect(body).not.toMatch(PHONE_LIKE);
    expect(segments(body)).toBe(1);
  });

  it("reads the same with caller ID blocked: nothing hints at a number", () => {
    const body = ownerCallSms({ call: { fields: { ...fields, callerName: null, callbackNumber: null }, emergency: null }, link: LINK });
    expect(body).toBe(["Otto: New call", "- AC not cooling", "- 41 Palm Ave, Sarasota", "", `Call back or read the transcript: ${LINK}`].join("\n"));
    expect(body).not.toMatch(/caller ID|number/i);
  });

  it("drops a phone number the caller said from the problem and address", () => {
    const said = { ...fields, problemDescription: "Leak, call me at 929-555-0123", address: "Apt 2, call (929) 555-0188 at gate, Sarasota" };
    const body = ownerCallSms({ call: { fields: said, emergency: null }, link: LINK });
    expect(body).not.toMatch(PHONE_LIKE);
    expect(body).toContain("- Leak, call me at (number)");
    expect(withoutPhoneNumbers("+442071838750 or 1-929-555-0123 or 555 0142 or 5550123 or 9295550123, unit 12345, 41 Palm Ave")).toBe("(number) or (number) or (number) or (number) or (number), unit 12345, 41 Palm Ave");
  });

  it("says when the AI booked a time", () => {
    const body = ownerCallSms({ call: { ...call, fields: { ...fields, callerName: "Bob Smith" } }, booked: "tomorrow 10a", link: LINK });
    expect(body).toBe([
      "Otto: New call: Bob",
      "- AC not cooling",
      "- 41 Palm Ave, Sarasota",
      "- Booked tomorrow 10a",
      "",
      `Call back or read the transcript: ${LINK}`,
    ].join("\n"));
  });

  it("starts urgent calls with URGENT and the reason; a handoff during the call says Call back now", () => {
    const emergency: EmergencyDecision = { emergency: true, severity: "urgent", score: 0.9, evidence: ["gas smell"], immediateInstruction: null };
    const summary = ownerCallSms({ call: { fields, emergency }, urgentReason: urgentReason({ fields, emergency }, false), wants: "Wants someone today", link: LINK });
    expect(summary).toBe(["Otto: URGENT: gas smell", "New call: Maria", "- AC not cooling", "- 41 Palm Ave, Sarasota", "- Wants someone today", "", `Call back or read the transcript: ${LINK}`].join("\n"));
    const handoff = ownerCallSms({ call: { fields, emergency: null }, urgentReason: urgentReason({ fields, emergency: null }, true), link: LINK, live: true });
    expect(handoff).toBe(["Otto: URGENT: caller asked for you", "New call: Maria", "- AC not cooling", "- 41 Palm Ave, Sarasota", "", `Call back now: ${LINK}`].join("\n"));
    for (const body of [summary, handoff]) expect(segments(`${body}\nReply STOP to opt out`)).toBeLessThanOrEqual(2);
    expect(urgentReason({ fields, emergency: { ...emergency, severity: "life_safety", evidence: ["carbon monoxide"] } }, false)).toBe("safety risk, carbon monoxide");
    expect(urgentReason({ fields, emergency: null }, false)).toBeNull();
  });

  it("stays GSM-7 and within two segments even with every line at its longest", () => {
    const long = { ...fields, callerName: "Bartholomew-Alexander Smith", problemDescription: "Upstairs unit blowing warm air since Tuesday, thermostat says “cool” — maybe refrigerant", address: "12345 North Tamiami Trail Extension Unit 4B, North Port Charlotte, FL 34287" };
    const emergency: EmergencyDecision = { emergency: true, severity: "life_safety", score: 1, evidence: ["smell of gas in the kitchen near the water heater"], immediateInstruction: null };
    const body = ownerCallSms({ call: { fields: long, emergency }, urgentReason: urgentReason({ fields: long, emergency }, true), wants: "Wants Dec 14 10:30a", link: LINK });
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
  it("line live: the Otto line is live, customers keep calling the shop's number, and a link to forwarding; no number", () => {
    const link = "https://callotto.co/app";
    const body = lineLiveSms("Suncoast Heating", link);
    expect(body).toBe(`Otto: Your Otto line for Suncoast Heating is live. Customers keep calling your number. Forward missed calls to it: ${link}`);
    expect(body).not.toMatch(PHONE_LIKE);
    expect(segments(`${body}\nReply STOP to opt out`)).toBe(1);
    // A long or fancy shop name stays GSM-7 and clipped, and a number in it is dropped.
    const fancy = lineLiveSms("Toto’s Tomatoes & Sons Plumbing, Heating and Air Conditioning", link);
    expect(fancy).toMatch(GSM7_ONE_SEGMENT);
    expect(segments(`${fancy}\nReply STOP to opt out`)).toBeLessThanOrEqual(2);
    expect(lineLiveSms("Call 941-555-0100 Plumbing", link)).not.toMatch(PHONE_LIKE);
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

  it("failed customer text: tells the owner to call back, linking the call-back page, with no number", () => {
    expect(customerTextFailedSms(call, LINK)).toBe(`Otto: Maria didn't get our text. Please call them back: ${LINK}`);
    expect(customerTextFailedSms({ fields: { ...fields, callerName: null } }, LINK)).toBe(`Otto: A caller didn't get our text. Please call them back: ${LINK}`);
    expect(customerTextFailedSms(call, null)).toBe("Otto: Maria didn't get our text. Please call them back from the Call Otto app.");
    const at = new Date("2026-11-30T12:00:00Z");
    const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    expect(ownerCallLink({ publicBaseUrl: "https://callotto.co/", ownerPortal: "/app", tenantId: "t", callId: id, now: at, key: "k".repeat(40) })).toMatch(/^https:\/\/callotto\.co\/c\/[A-Za-z0-9_-]{44}[0-9a-z]+$/);
    expect(ownerCallLink({ publicBaseUrl: "https://callotto.co", ownerPortal: "/admin", tenantId: "t", callId: id, now: at, key: "k".repeat(40) })).toBe(`https://callotto.co/admin/calls/${id}`);
    expect(ownerCallLink({ publicBaseUrl: "https://callotto.co", ownerPortal: "/app", tenantId: "t", callId: id, now: at, key: null })).toBe(`https://callotto.co/app/calls/${id}`);
  });
});

describe("owner new-call text, end to end", () => {
  const key = "callback-link-key-abcdefghijklmnopqrstuvwxyz";
  const now = new Date("2026-01-15T08:00:00.000Z");
  let server: Server | null = null;
  afterEach(async () => { if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); server = null; });

  it("texts the owner no phone number, and links a signed page with a big Call button and the transcript button", async () => {
    const store = new InMemoryStore();
    const tenantId = "shop_sms";
    await store.createOwnerWorkspace({
      account: { id: randomUUID(), tenantId, email: "owner@example.test", displayName: "Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() },
      config: { ...createDemoConfig(tenantId), businessName: "Suncoast Heating", timezone: "America/New_York", ownerNotificationRefs: ["owner-primary"], ownerRealtimeSmsEnabled: true },
      ownerPhone: "+15555550100",
    });
    const clock = { now: () => now };
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example", { callbackLinkKey: key });
    const call = await service.finalize({
      webhookEventId: "end:sms-1", tenantId, providerCallId: "sms-1", fromNumber: "+19295550123", startedAt: "2026-01-15T07:50:00.000Z", endedAt: now.toISOString(), durationSeconds: 95,
      fields: { ...fields, requestedStart: "2026-01-15T17:00:00.000Z" }, transcript: "Synthetic", recordingUrl: null, consentState: "disclosed",
    });
    const sms = [...store.notifications.values()].find((item) => item.channel === "sms" && item.callId === call.id)!;
    const lines = sms.body.split("\n");
    expect(lines.slice(0, 5)).toEqual(["Otto: New call: Maria", "- AC not cooling", "- 41 Palm Ave, Sarasota", "- Wants someone today", ""]);
    expect(lines[5]).toMatch(/^Call back or read the transcript: https:\/\/front-office\.example\/c\/[A-Za-z0-9_-]{44}[0-9a-z]{1,8}$/);
    const token = lines[5]!.slice(lines[5]!.lastIndexOf("/") + 1);
    expect(token).toHaveLength(48);
    expect(sms.body).not.toMatch(PHONE_LIKE);
    expect(sms.body).toMatch(GSM7_ONE_SEGMENT);
    expect(segments(`${sms.body}\nReply STOP to opt out`)).toBeLessThanOrEqual(2);

    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", SESSION_SIGNING_KEY: key });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    const origin = `http://127.0.0.1:${address.port}`;
    const page = await fetch(`${origin}/c/${token}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toContain("no-store");
    const html = await page.text();
    expect(html).toContain('href="tel:+19295550123"');
    expect(html).toContain("Call (929) 555-0123");
    expect(html).toContain("Call back María Gonzalez");
    expect(html).toContain(`href="/app/calls/${call.id}">See the full transcript in Call Otto</a>`);
    // Tampered, or the same call claimed by another shop: not found.
    expect((await fetch(`${origin}/c/${token.replace(/^./, (c) => (c === "A" ? "B" : "A"))}`)).status).toBe(404);
    expect((await fetch(`${origin}/c/${callbackLinkToken({ tenantId: "shop_other", callId: call.id, now, key })}`)).status).toBe(404);
    // A link from a text sent before this change (id.seconds.signature) still opens.
    const expires = Math.floor(now.getTime() / 1_000 + 7 * 86_400).toString(36);
    const id = Buffer.from(call.id.replace(/-/g, ""), "hex").toString("base64url");
    const oldSignature = createHmac("sha256", key).update(`callback-link:${tenantId}:${call.id}:${expires}`).digest().subarray(0, 16).toString("base64url");
    expect((await fetch(`${origin}/c/${id}.${expires}.${oldSignature}`)).status).toBe(200);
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
    const service = new CallService(store, new InMemoryCalendar(), { now: () => now }, "https://front-office.example", { callbackLinkKey: "synthetic-callback-link-key-abcdefghijklmnop", ownerEmailAvailable: options.ownerEmailAvailable });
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
    expect(emails[0]!.body).toContain("Call back or read the transcript: https://front-office.example/c/");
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
    expect(token).toHaveLength(48);
    const parsed = readCallbackLinkToken(token, now)!;
    expect(parsed.callId).toBe(callId);
    expect(callbackLinkMatches(parsed, tenantId, "k".repeat(40))).toBe(true);
    expect(callbackLinkMatches(parsed, "shop_b", "k".repeat(40))).toBe(false);
    expect(callbackLinkMatches(parsed, tenantId, "x".repeat(40))).toBe(false);
    const tampered = `${token.slice(0, 30)}${token[30] === "A" ? "B" : "A"}${token.slice(31)}`;
    expect(callbackLinkMatches(readCallbackLinkToken(tampered, now)!, tenantId, "k".repeat(40))).toBe(false);
  });

  it("expires after 7 days", () => {
    const token = callbackLinkToken({ tenantId, callId, now, key: "k".repeat(40) });
    expect(readCallbackLinkToken(token, new Date(now.getTime() + 6.9 * 86_400_000))).not.toBeNull();
    expect(readCallbackLinkToken(token, new Date(now.getTime() + 7.1 * 86_400_000))).toBeNull();
    expect(readCallbackLinkToken("not-a-token", now)).toBeNull();
  });

  it("rejects a pushed-out expiry, and an older seconds-based token rewritten as hours", () => {
    const key = "k".repeat(40);
    const token = callbackLinkToken({ tenantId, callId, now, key });
    const later = `${token.slice(0, 44)}${(parseInt(token.slice(44), 36) + 1000).toString(36)}`;
    const parsedLater = readCallbackLinkToken(later, now)!;
    expect(parsedLater).not.toBeNull();
    expect(callbackLinkMatches(parsedLater, tenantId, key)).toBe(false);
    // An older token signs its expiry in seconds; the same signature must not pass as an expiry in hours.
    const seconds = Math.floor(now.getTime() / 1_000 + 7 * 86_400).toString(36);
    const id = token.slice(0, 22);
    const oldSignature = createHmac("sha256", key).update(`callback-link:${tenantId}:${callId}:${seconds}`).digest().subarray(0, 16).toString("base64url");
    expect(callbackLinkMatches(readCallbackLinkToken(`${id}.${seconds}.${oldSignature}`, now)!, tenantId, key)).toBe(true);
    const replayed = readCallbackLinkToken(`${id}${oldSignature}${seconds}`, now);
    expect(replayed === null || !callbackLinkMatches(replayed, tenantId, key)).toBe(true);
  });
});
