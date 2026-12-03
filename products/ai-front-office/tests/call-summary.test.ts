import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { TELNYX_CHAT_COMPLETIONS_URL, telnyxCallSummarizer } from "../src/adapters/telnyx-call-summary.js";
import { ownerCallPushMessage } from "../src/application/owner-alerts.js";
import { CallService } from "../src/application/call-service.js";
import { CALL_SUMMARY_MAX, callSummaryFacts, callSummaryMessages, cleanCallSummary, hasSomethingToSummarize, type CallSummarizer, type CallSummaryFacts } from "../src/domain/call-summary.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { CallRecord, CollectedCallFields, EmergencyDecision } from "../src/domain/models.js";
import { ownerCallEmailContent } from "../src/domain/owner-email.js";
import { ownerCallNews, ownerCallSms, ownerCallUpdateSms, ownerTextParts, OWNER_SMS_STOP_LINE, withOwnerSmsCompliance } from "../src/domain/owner-sms.js";

/** Synthetic data only: 555 numbers, example.test addresses, made-up people. No request leaves the process. */
const fields: CollectedCallFields = {
  callerName: "Maria Gonzalez", companyName: null, callbackNumber: "+15555550142", address: "41 Palm Ave, Springfield, IL 62701",
  serviceCategory: "Plumbing", serviceCategoryConfidence: 0.9, problemDescription: "Yeah. Hey. I'm having some trouble. I I need my sink looked at", equipmentDetails: null,
  accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9,
};
const TRANSCRIPT = [
  "Otto: Thanks for calling Suncoast Plumbing, this is Otto. How can I help?",
  "Caller: Yeah. Hey. I'm having some trouble. I I need my kitchen sink looked at, it's backing up.",
  "Otto: Sorry to hear that. What's the address?",
  "Caller: 41 Palm Ave in Springfield. Could someone come tomorrow morning? Call me at 555 555 0142.",
].join("\n");
const LINK = "https://callotto.co/c/xK9pQ2mT1a";
const LONGEST_LINK = "https://callotto.co/admin/calls/0f8fad5b-d9cb-469f-a165-7a8b6c7d2e9f";
const gasLeak: EmergencyDecision = { emergency: true, severity: "life_safety", score: 1, evidence: ["possible gas leak"], immediateInstruction: null };
const segments = (text: string): number => text.length <= 160 ? 1 : Math.ceil(text.length / 153);

const facts: CallSummaryFacts = {
  shop: "Suncoast Plumbing", services: ["Plumbing repair", "Drains and sewer"], problem: fields.problemDescription, address: fields.address,
  area: "outside", wants: "Wants tomorrow 9am", emergency: null, askedForOwner: false, transcript: TRANSCRIPT,
};

describe("the summary prompt", () => {
  it("pins the rules: what they want, what the owner must know, short, plain, third person, no name or number, nothing invented", () => {
    const [system, user] = callSummaryMessages(facts);
    expect(system!.role).toBe("system");
    for (const rule of [
      "Suncoast Plumbing (Plumbing repair, Drains and sewer)",
      "Say what the caller wants.",
      "an emergency or a safety risk, an address outside the shop's area, a day or time they want, a question about price",
      `1 or 2 short sentences, ${CALL_SUMMARY_MAX} characters at most in all.`,
      "Plain everyday words, terse",
      "About the caller in the third person. Never write their name, any phone number, or the shop's name.",
      "No greeting, no filler, no \"the caller said\"",
      "Never use a dash between words.",
      "Only facts from this call. Never guess and never add anything.",
      "If the caller never said what they wanted, reply with only: NONE",
      "Kitchen sink is backing up. Wants someone tomorrow morning.",
    ]) expect(system!.content, rule).toContain(rule);
    expect(system!.content).not.toMatch(/[—–]/);
    expect(user!.role).toBe("user");
    for (const fact of [
      "Problem Otto saved: Yeah. Hey. I'm having some trouble.",
      "Address: 41 Palm Ave, Springfield, IL 62701",
      "Service area: the address is OUTSIDE the shop's area",
      "Time they want: Wants tomorrow 9am",
      "Emergency: no",
      "Asked for the owner: no",
      "Caller: Yeah. Hey.",
      "Otto: Sorry to hear that.",
    ]) expect(user!.content, fact).toContain(fact);
    // Phone numbers never reach the model.
    expect(user!.content).not.toContain("555 555 0142");
    expect(user!.content).toContain("Call me at (number)");
    const emergency = callSummaryMessages({ ...facts, area: null, emergency: { lifeSafety: true, what: "gas leak" }, askedForOwner: true })[1]!.content;
    expect(emergency).toContain("Emergency: yes, a safety risk (gas leak)");
    expect(emergency).toContain("Service area: not checked");
    expect(emergency).toContain("Asked for the owner: yes");
  });

  it("reads the facts from the call and the shop", () => {
    const config = { ...createDemoConfig("shop_test"), businessName: "Suncoast Plumbing", serviceAreaTerms: ["Springfield IL"] };
    const built = callSummaryFacts({ config, fields, transcript: TRANSCRIPT, emergency: { ...gasLeak, evidence: ["model judgment: smells gas"] }, wants: "Wants tomorrow 9am" });
    expect(built).toMatchObject({ shop: "Suncoast Plumbing", area: "inside", wants: "Wants tomorrow 9am", emergency: { lifeSafety: true, what: "smells gas" }, askedForOwner: false });
    expect(callSummaryFacts({ config: { ...config, serviceAreaTerms: ["Austin TX"] }, fields, transcript: null, emergency: null, wants: null }).area).toBe("outside");
    // A shop that doesn't check its area says nothing about it.
    expect(callSummaryFacts({ config: { ...config, callSteps: { checkServiceArea: false } }, fields, transcript: null, emergency: null, wants: null }).area).toBeNull();
    expect(hasSomethingToSummarize({ problem: "", transcript: "Otto: Hello?\nCaller: Hello?" })).toBe(false);
    expect(hasSomethingToSummarize({ problem: "", transcript: TRANSCRIPT })).toBe(true);
    expect(hasSomethingToSummarize({ problem: "AC out", transcript: null })).toBe(true);
  });

  it("keeps the model's answer short and plain: no label, quotes, dashes, \"the caller said\" or phone number", () => {
    expect(cleanCallSummary("Kitchen sink is backing up. Wants someone tomorrow morning.")).toBe("Kitchen sink is backing up. Wants someone tomorrow morning.");
    expect(cleanCallSummary("Summary: \"Kitchen sink is backing up — wants someone tomorrow.\"")).toBe("Kitchen sink is backing up, wants someone tomorrow.");
    expect(cleanCallSummary("The caller said that the kitchen sink is backing up.")).toBe("The kitchen sink is backing up.");
    expect(cleanCallSummary("Sink backing up. Wants a call back at 555-555-0142.")).toBe("Sink backing up. Wants a call back.");
    expect(cleanCallSummary("<think>sink</think>**Sink backing up.**")).toBe("Sink backing up.");
    for (const nothing of ["NONE", "none.", "", "  ", null, undefined, 42, "OK."]) expect(cleanCallSummary(nothing), String(nothing)).toBeNull();
    // At most 140 characters: whole sentences where they fit, else cut at a clause or a word, ending with a full stop
    // (Brock, Dec 2: no "...").
    const long = `Kitchen sink is backing up into the dishwasher and the garbage disposal hums. ${"Wants someone tomorrow morning before work, if anyone at all is free then. ".repeat(2)}`;
    expect(cleanCallSummary(long)).toBe("Kitchen sink is backing up into the dishwasher and the garbage disposal hums.");
    // No whole sentence and no clause that can stand alone: no summary (the text says the problem instead), never a
    // line cut mid-thought (Codex on #183).
    expect(cleanCallSummary("Water ".repeat(40))).toBeNull();
  });
});

describe("owner texts with the summary", () => {
  const summary = "Kitchen sink is backing up. Wants someone tomorrow morning.";
  const withSummary = { ...fields, summary };

  it("a blank line after the first line, then the summary in place of the caller's raw words, the place, the time and the link", () => {
    expect(ownerCallSms({ call: { fields: withSummary, emergency: null }, wants: "Wants tomorrow 9am", link: LINK })).toBe([
      "Otto: New call - Maria", "", summary, "41 Palm Ave, Springfield", "Wants tomorrow 9am", "", `Call back: ${LINK}`,
    ].join("\n"));
    expect(ownerCallSms({ call: { fields: { ...withSummary, summary: "Smells gas at home and wants help fast. Address is outside your area." }, emergency: gasLeak }, link: LINK })).toBe([
      "Otto: EMERGENCY - gas leak at Maria's", "", "Smells gas at home and wants help fast. Address is outside your area.", "41 Palm Ave, Springfield", "", `Call now: ${LINK}`,
    ].join("\n"));
    expect(ownerCallSms({ call: { fields: { ...withSummary, humanRequested: true }, emergency: null }, callerQuote: "Can I talk to the owner?", link: LINK }).split("\n").slice(0, 3))
      .toEqual(["Otto: URGENT - Maria wants you", "", summary]);
    expect(ownerCallSms({ call: { fields: withSummary, emergency: null }, booked: "Tue 10am", link: LINK }).split("\n").slice(0, 3)).toEqual(["Otto: Booked - Maria, Tue 10am", "", summary]);
    // A summary alone is enough to say what the call was: never "Missed call".
    expect(ownerCallSms({ call: { fields: { ...withSummary, problemDescription: "", address: null }, emergency: null }, link: LINK })).toBe(["Otto: New call - Maria", "", summary, "", `Call back: ${LINK}`].join("\n"));
    // The follow-up after an urgent alert leads with it too.
    const told = ownerCallSms({ call: { fields: { ...fields, humanRequested: true, problemDescription: "", address: null }, emergency: null }, callerQuote: "Can I talk to the owner?", link: LINK });
    const news = ownerCallNews({ call: { fields: { ...withSummary, humanRequested: true }, emergency: null }, told })!;
    expect(ownerCallUpdateSms({ call: { fields: withSummary }, news, toldKind: "owner", link: LINK }))
      .toBe(["Otto: Maria's call ended", "", summary, "41 Palm Ave, Springfield", "", `See the call: ${LINK}`].join("\n"));
  });

  it("a phone number or a long summary never breaks the text: no number, GSM-7, two segments with the STOP line", () => {
    const longest: CollectedCallFields = {
      ...fields, callerName: "Bartholomewalexanderson Smith", humanRequested: true,
      address: "12345 North Tamiami Trail Extension Unit 4B, North Port Charlotte Village, FL 34287",
      summary: "Water is pouring through the upstairs ceiling onto the electrical panel and the breaker keeps tripping. Wants someone tonight, call 555-555-0142.",
    };
    const lifeSafety: EmergencyDecision = { ...gasLeak, evidence: ["model judgment: water coming through the ceiling onto the electrical panel"] };
    const texts = [
      ownerCallSms({ call: { fields: { ...longest, humanRequested: false }, emergency: null }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      ownerCallSms({ call: { fields: longest, emergency: null }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      ownerCallSms({ call: { fields: longest, emergency: lifeSafety }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }),
      ownerCallSms({ call: { fields: { ...longest, humanRequested: false }, emergency: null }, booked: "Dec 14 10:30am", link: LONGEST_LINK }),
      ownerCallUpdateSms({ call: { fields: longest }, news: { problem: null, place: "12345 North Tamiami Trail Extension Unit 4B", when: "Booked Dec 14 10:30am" }, toldKind: "emergency", link: LONGEST_LINK }),
    ];
    for (const text of texts) {
      const first = withOwnerSmsCompliance(text, true);
      expect(first, text).toMatch(/^Otto: /);
      expect(first.endsWith(`\n${OWNER_SMS_STOP_LINE}`), text).toBe(true);
      expect(segments(first), text).toBeLessThanOrEqual(2);
      expect(first, text).toMatch(/^[A-Za-z0-9 !"#%&'()*+,\-./:;<=>?@$_\n]+$/);
      expect(text, text).not.toMatch(/555|\(number\)/);
      expect(text.split("\n")[1], text).toBe("");
    }
    // Cut to the room the text has: whole sentences first, never "...". A 23-letter first name is left out rather than
    // cut mid-word (Codex on #183), which leaves the room for the whole first sentence.
    expect(texts[0]!.split("\n")[0]).toBe("Otto: New call");
    expect(texts[0]!.split("\n")[2]).toBe("Water is pouring through the upstairs ceiling onto the electrical panel and the breaker keeps tripping.");
    // An emergency gives the problem the room first (Codex on #183, round 2): the whole summary, the hazard on top.
    expect(texts[2]!.split("\n")[0]).toBe("Otto: EMERGENCY - water leak");
    expect(texts[2]!.split("\n")[2]).toBe("Water is pouring through the upstairs ceiling onto the electrical panel and the breaker keeps tripping. Wants someone tonight, call.");
    for (const text of texts) expect(text).not.toMatch(/\.\.\.|\u2026/);
    // With room (a short name, place and link), all of it, the number taken out.
    expect(ownerCallSms({ call: { fields: { ...longest, callerName: "Maria", address: "41 Palm Ave, Springfield", humanRequested: false }, emergency: null }, link: LINK }).split("\n")[2])
      .toBe("Water is pouring through the upstairs ceiling onto the electrical panel and the breaker keeps tripping. Wants someone tonight, call.");
    expect(ownerCallSms({ call: { fields: { ...longest, summary: `${"A".repeat(60)} leak. ${"B".repeat(60)} drip. ${"C".repeat(60)} drain.`, humanRequested: false }, emergency: null }, wants: "Wants Dec 14 10:30am", link: LONGEST_LINK }).split("\n")[2])
      .toBe(`${"A".repeat(60)} leak.`);
  });

  it("the email leads with the summary and drops the saved problem it already says; the push reads the new layout and the old one", () => {
    const call: CallRecord["fields"] = withSummary;
    const sms = ownerCallSms({ call: { fields: call, emergency: null }, link: LINK });
    const content = ownerCallEmailContent({
      baseUrl: "https://callotto.co", shop: "Suncoast Plumbing", timeZone: "America/Chicago", smsBody: sms, update: false, link: LINK, when: null,
      settingsUrl: "https://callotto.co/app/settings",
      call: { fromNumber: "+15555550142", startedAt: "2026-11-30T20:09:00.000Z", fields: call, emergency: null, outcome: "pending_confirmation", durationSeconds: 95, transcript: TRANSCRIPT, qualityFlags: [] },
    });
    const html = content.html;
    expect(html.indexOf(summary)).toBeGreaterThan(-1);
    // The lead line sits above the details. The problem as Otto saved it is not a row: the summary says it (walk 12: an
    // emergency email said the problem three times).
    expect(html).not.toContain("Yeah. Hey.");
    expect(html).not.toContain(">Problem</td>");
    expect(html.indexOf(summary)).toBeLessThan(html.indexOf(">Address</td>"));
    expect(content.text.split("\n").slice(0, 4)).toEqual(["New call - Maria", "", summary, "41 Palm Ave, Springfield"]);
    expect(content.text).not.toContain("Problem:");
    // Without a summary the email reads as it did.
    const plain = ownerCallEmailContent({
      baseUrl: "https://callotto.co", shop: "Suncoast Plumbing", timeZone: "America/Chicago", smsBody: ownerCallSms({ call: { fields, emergency: null }, link: LINK }), update: false, link: LINK, when: null,
      settingsUrl: "https://callotto.co/app/settings",
      call: { fromNumber: "+15555550142", startedAt: "2026-11-30T20:09:00.000Z", fields, emergency: null, outcome: "pending_confirmation", durationSeconds: 95, transcript: TRANSCRIPT, qualityFlags: [] },
    });
    expect(plain.html).not.toContain(summary);
    // Without one, the saved problem is the email's Problem row.
    expect(plain.html).toMatch(/>Problem<\/td><td [^>]*>Yeah\. Hey\./);
    // The text's lead is now the whole problem (no "..." cut at 50), so the email says it once, in the lead.
    expect(plain.text).toContain(fields.problemDescription);
    expect(plain.text.split(fields.problemDescription)).toHaveLength(2);
    expect(ownerCallPushMessage(sms, "call-1", false)).toMatchObject({ title: "New call - Maria", body: `${summary} · 41 Palm Ave, Springfield` });
    // A text queued before the blank line existed still reads the same way.
    expect(ownerTextParts(`Otto: New call - Maria\nAC out\n41 Palm Ave, Springfield\n\nCall back: ${LINK}`)).toEqual({ headline: "New call - Maria", details: ["AC out", "41 Palm Ave, Springfield"], tail: [`Call back: ${LINK}`] });
    expect(ownerTextParts(`Otto: Missed call - no details left\n\nSee the call: ${LINK}`)).toEqual({ headline: "Missed call - no details left", details: [], tail: [`See the call: ${LINK}`] });
  });
});

/** A shop with texts on; the summarizer is the test's own. */
async function shop(summarizeCall: CallSummarizer | null, summaryTimeoutMs = 4_000) {
  const store = new InMemoryStore();
  const tenantId = `shop_${randomUUID().slice(0, 8)}`;
  const now = new Date("2026-01-15T14:00:00.000Z");
  await store.createOwnerWorkspace({
    account: { id: randomUUID(), tenantId, email: "owner@example.test", displayName: "Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() },
    config: { ...createDemoConfig(tenantId), businessName: "Suncoast Plumbing", timezone: "America/Chicago", ownerNotificationRefs: ["owner-primary"], ownerRealtimeSmsEnabled: true },
    ownerPhone: "+15555550100",
  });
  const service = new CallService(store, new InMemoryCalendar(), { now: () => now }, "https://front-office.example", { summarizeCall, summaryTimeoutMs });
  const finish = (providerCallId: string, extra: Partial<CollectedCallFields> = {}, transcript: string | null = TRANSCRIPT) => service.finalize({
    webhookEventId: `end:${providerCallId}`, tenantId, providerCallId, fromNumber: "+15555550142", startedAt: "2026-01-15T13:55:00.000Z", endedAt: now.toISOString(), durationSeconds: 95,
    fields: { ...fields, ...extra }, transcript, recordingUrl: null, consentState: "disclosed",
  });
  const texts = (callId: string) => [...store.notifications.values()].filter((item) => item.channel === "sms" && item.callId === callId).map((item) => item.body);
  return { store, tenantId, service, finish, texts };
}

describe("the end of a call writes the summary, or falls back to the saved problem", () => {
  it("keeps the summary on the call and leads the owner's text with it", async () => {
    const requests: Array<{ tenantId: string; system: string }> = [];
    const s = await shop(async ({ tenantId, messages }) => {
      requests.push({ tenantId, system: messages[0]!.content });
      return "Summary: Kitchen sink is backing up — wants someone tomorrow morning.";
    });
    const call = await s.finish("sum-1");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.tenantId).toBe(s.tenantId);
    expect(call.fields.summary).toBe("Kitchen sink is backing up, wants someone tomorrow morning.");
    expect((await s.store.getCall(call.id))!.fields.summary).toBe("Kitchen sink is backing up, wants someone tomorrow morning.");
    expect(s.texts(call.id)[0]).toMatch(/^Otto: New call - Maria\n\nKitchen sink is backing up, wants someone tomorrow morning\.\n41 Palm Ave, Springfield\n\nCall back: /);
  });

  it("a failure, a late answer or no answer: no summary, and the text reads exactly as it would without one", async () => {
    const baseline = await shop(null);
    const expected = baseline.texts((await baseline.finish("base-1")).id)[0]!.replace(/c\/[0-9A-Za-z]{10}$/, "");
    expect(expected).toMatch(/^Otto: New call - Maria\n\nYeah\. Hey\. I'm having some trouble\. I I need my sink looked at\n41 Palm Ave, Springfield\n\nCall back: /);
    const summarizers: Record<string, CallSummarizer> = {
      throws: async () => { throw new Error("HTTP 500"); },
      none: async () => null,
      nothingUsable: async () => "NONE",
      late: (request) => new Promise((resolve) => { const timer = setTimeout(() => resolve("Too late."), 5_000); request.signal.addEventListener("abort", () => clearTimeout(timer)); }),
      hangs: () => new Promise(() => undefined),
    };
    for (const [name, summarize] of Object.entries(summarizers)) {
      const s = await shop(summarize, 50);
      const started = Date.now();
      const call = await s.finish(`fail-${name}`);
      expect(Date.now() - started, name).toBeLessThan(2_000);
      expect(call.fields.summary, name).toBeUndefined();
      expect(s.texts(call.id)[0]!.replace(/c\/[0-9A-Za-z]{10}$/, ""), name).toBe(expected);
    }
  });

  it("skips spam only when the call is really dropped as spam (review: screening off, the call still alerts)", async () => {
    let asked = 0;
    const s = await shop(async () => { asked += 1; return "Wants to talk about a supplier quote."; });
    const spam = await s.finish("spam-1", {}, TRANSCRIPT);
    expect(spam.fields.summary).toBeDefined();
    expect(asked).toBe(1);
    const flagged = await s.service.finalize({
      webhookEventId: "end:spam-2", tenantId: s.tenantId, providerCallId: "spam-2", fromNumber: "+15555550142", startedAt: "2026-01-15T13:55:00.000Z", endedAt: "2026-01-15T14:00:00.000Z", durationSeconds: 95,
      fields, transcript: TRANSCRIPT, recordingUrl: null, consentState: "disclosed", isSpam: true,
    });
    expect(flagged.billingDisposition).toBe("spam_excluded");
    expect(asked).toBe(1);
    await s.store.saveConfig({ ...(await s.store.getConfig(s.tenantId)), callSteps: { screenSalesCalls: false } });
    const unscreened = await s.service.finalize({
      webhookEventId: "end:spam-3", tenantId: s.tenantId, providerCallId: "spam-3", fromNumber: "+15555550142", startedAt: "2026-01-15T13:55:00.000Z", endedAt: "2026-01-15T14:00:00.000Z", durationSeconds: 95,
      fields, transcript: TRANSCRIPT, recordingUrl: null, consentState: "disclosed", isSpam: true,
    });
    expect(unscreened.billingDisposition).toBe("billable");
    expect(asked).toBe(2);
    expect(unscreened.fields.summary).toBe("Wants to talk about a supplier quote.");
  });

  it("never asks about a call with nothing said, and keeps it a call that left no details", async () => {
    let asked = 0;
    const s = await shop(async () => { asked += 1; return "Called and said nothing."; });
    const call = await s.finish("empty-1", { callerName: null, problemDescription: "", address: null }, "Otto: Thanks for calling. How can I help?\nCaller: Hello?");
    expect(asked).toBe(0);
    expect(call.fields.summary).toBeUndefined();
    expect(s.texts(call.id)[0]).toMatch(/^Otto: Call ended - no details left\n\nSee the call: /);
  });

  it("through Telnyx: the request it sends, the model it picks, and the fallback when Telnyx fails", async () => {
    const sent: Array<{ url: string; init: RequestInit | undefined }> = [];
    const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const fakeFetch = (reply: (url: string) => Response) => (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), init });
      return reply(String(input));
    }) as typeof fetch;
    const messages = callSummaryMessages(facts);
    const signal = new AbortController().signal;
    const store = new InMemoryStore();
    await store.saveProviderRoute({ provider: "telnyx", externalId: "assistant-shop", tenantId: "shop_a", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    const completion = answer(200, { id: "x", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Sink backing up." }, finish_reason: "stop" }] });

    // CALL_SUMMARY_MODEL first.
    const fixed = telnyxCallSummarizer({ apiKey: "synthetic-key", store, models: ["synthetic/summary-model", "synthetic/backend-model"], fetcher: fakeFetch(() => completion.clone()), log: () => undefined });
    expect(await fixed({ tenantId: "shop_a", messages, signal })).toBe("Sink backing up.");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(TELNYX_CHAT_COMPLETIONS_URL);
    expect(sent[0]!.url).toBe("https://api.telnyx.com/v2/ai/openai/chat/completions");
    expect(sent[0]!.init?.method).toBe("POST");
    expect((sent[0]!.init?.headers as Record<string, string>).authorization).toBe("Bearer synthetic-key");
    const body = JSON.parse(String(sent[0]!.init?.body)) as Record<string, unknown>;
    expect(body).toEqual({ model: "synthetic/summary-model", messages, max_tokens: 800, temperature: 0.2 });

    // Then TELNYX_S2S_BACKEND_MODEL.
    sent.length = 0;
    await telnyxCallSummarizer({ apiKey: "k", store, models: [undefined, "synthetic/backend-model"], fetcher: fakeFetch(() => completion.clone()), log: () => undefined })({ tenantId: "shop_a", messages, signal });
    expect(JSON.parse(String(sent[0]!.init?.body)).model).toBe("synthetic/backend-model");

    // Then the shop assistant's own backend model (its delegation settings), read once and kept.
    sent.length = 0;
    const fromAssistant = telnyxCallSummarizer({ apiKey: "k", store, models: [undefined, ""], log: () => undefined, fetcher: fakeFetch((url) => url.includes("/assistants/")
      ? answer(200, { data: { model: "synthetic/speech-model", delegation_settings: { enabled: true, model: "synthetic/delegated-model" } } })
      : completion.clone()) });
    await fromAssistant({ tenantId: "shop_a", messages, signal });
    await fromAssistant({ tenantId: "shop_a", messages, signal });
    expect(sent.map((item) => item.url)).toEqual(["https://api.telnyx.com/v2/ai/assistants/assistant-shop", TELNYX_CHAT_COMPLETIONS_URL, TELNYX_CHAT_COMPLETIONS_URL]);
    expect(JSON.parse(String(sent[1]!.init?.body)).model).toBe("synthetic/delegated-model");

    // No model anywhere: no request, no summary.
    sent.length = 0;
    expect(await telnyxCallSummarizer({ apiKey: "k", store, models: [], log: () => undefined, fetcher: fakeFetch(() => completion.clone()) })({ tenantId: "shop_none", messages, signal })).toBeNull();
    expect(sent).toHaveLength(0);

    // Telnyx fails: the call ends with the saved problem in the text, as before.
    const failing = telnyxCallSummarizer({ apiKey: "k", store, models: ["synthetic/summary-model"], log: () => undefined, fetcher: fakeFetch(() => answer(503, { errors: [{ title: "unavailable" }] })) });
    await expect(failing({ tenantId: "shop_a", messages, signal })).rejects.toThrow(/HTTP 503/);
    const s = await shop(failing);
    const call = await s.finish("telnyx-down");
    expect(call.fields.summary).toBeUndefined();
    expect(s.texts(call.id)[0]).toMatch(/^Otto: New call - Maria\n\nYeah\. Hey\./);
    // Telnyx answers: the text leads with the summary.
    const working = await shop(telnyxCallSummarizer({ apiKey: "k", store, models: ["synthetic/summary-model"], log: () => undefined, fetcher: fakeFetch(() => completion.clone()) }));
    const summed = await working.finish("telnyx-up");
    expect(working.texts(summed.id)[0]).toMatch(/^Otto: New call - Maria\n\nSink backing up\.\n/);
  });
});
