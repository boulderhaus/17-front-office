import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { EMAIL_PARTS_FILE, emailAlertWords, formatBrandedEmailBody, formatEmailBody, parseEmailBody, ResendEmailAdapter } from "../src/adapters/resend.js";
import { COMPANY } from "../src/admin/footer.js";
import { BLIND_CLOSURE_FLAG, CallService } from "../src/application/call-service.js";
import { lineLiveNotifications, ownerCallEmail, ownerCallEmailNotification } from "../src/application/owner-alerts.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { EMAIL_LOGO_PATH, safeHref } from "../src/domain/email-layout.js";
import type { CallRecord, CollectedCallFields, OutboxNotification } from "../src/domain/models.js";
import { brandedEmailHtml, callLength, MISSED_CALL_AI_NOTE, VOICEMAIL_TRANSCRIPT_NOTE, voicemailEmailContent, type EmailKind, type OwnerEmailCall } from "../src/domain/owner-email.js";
import { ownerCallSms, ownerCallUpdateSms } from "../src/domain/owner-sms.js";
import { createRequestHandler } from "../src/http/app.js";

const BASE = "https://callotto.co";
const LINK = `${BASE}/c/xK9pQ2mT1a`;
const SETTINGS = `${BASE}/app/settings`;
const fields: CollectedCallFields = {
  callerName: "Maria Gonzalez", companyName: null, callbackNumber: "+19415550142", address: "41 Palm Ave, Sarasota, FL 34236",
  serviceCategory: "HVAC", serviceCategoryConfidence: 0.9, problemDescription: "No hot water since this morning", equipmentDetails: null,
  accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9,
};
type EmailCall = OwnerEmailCall;
const call = (over: Partial<CollectedCallFields> = {}, extra: Partial<EmailCall> = {}): EmailCall => ({
  fromNumber: "+19415550142", startedAt: "2026-11-30T19:09:00.000Z", fields: { ...fields, ...over }, emergency: null, outcome: "pending_confirmation",
  durationSeconds: 95, transcript: null, qualityFlags: [], ...extra,
});

function callEmail(input: EmailCall, options: { sms?: string; update?: boolean; when?: string | null } = {}) {
  const sms = options.sms ?? ownerCallSms({ call: input, link: LINK });
  const notification = ownerCallEmailNotification({
    tenantId: "shop_1", callId: "call_1", email: "owner@example.test", smsBody: sms, settingsUrl: SETTINGS, high: false, keyBase: "k", now: "2026-11-30T19:14:00.000Z",
    call: input, shop: "Suncoast Heating", timeZone: "America/New_York", baseUrl: BASE, link: LINK, update: options.update ?? false, when: options.when ?? null,
  });
  return { notification, sms, ...parseEmailBody(notification.body) };
}

/** Every href in an email: ours (http/https), a tel: number, or the help address. Never javascript:, data: or anything else. */
function expectSafeLinks(html: string): void {
  const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]!);
  expect(hrefs.length).toBeGreaterThan(0);
  for (const href of hrefs) expect(href, href).toMatch(/^(https?:\/\/|tel:\+\d+$|mailto:hello@callotto\.co$)/);
}

/** What every branded email must never carry. */
function expectCleanHtml(html: string): void {
  expect(html).not.toMatch(/<script|<form|<svg|<iframe|<link |@import|fonts\.googleapis|javascript:/i);
  expect(html.match(/<img /g)).toHaveLength(1);
  expect(Buffer.byteLength(html)).toBeLessThan(40_000);
  // No postal address, no company phone, no personal names.
  for (const banned of [COMPANY.street, COMPANY.locality, COMPANY.phoneDisplay, COMPANY.phoneE164, "Brock"]) expect(html).not.toContain(banned);
  expect(html).not.toContain("—");
  expectSafeLinks(html);
}

describe("the new-call email", () => {
  it("shows who and what, every detail Otto took, when it came in, See the call and a Call back number", () => {
    const wants = "2026-12-01T15:00:00.000Z";
    const email = callEmail(call({ requestedStart: wants, accessNotes: "Side gate", equipmentDetails: "Rheem water heater", extraAnswers: [{ question: "Do you own or rent the home?", answer: "We own it" }] }), { when: wants });
    expect(email.subject).toBe("Otto: New call - Maria");
    const html = email.html!;
    expect(html).toContain(">New call from Maria Gonzalez</h1>");
    for (const fact of ["(941) 555-0142", "No hot water since this morning", "41 Palm Ave, Sarasota, FL 34236", "Side gate", "Rheem water heater", "Do you own or rent the home?", "We own it", "Tue, Dec 1, 10:00 AM", "Mon, Nov 30, 2:09 PM", "Suncoast Heating"]) {
      expect(html, fact).toContain(fact);
    }
    expect(html).toContain(`href="${LINK}"`);
    expect(html).toMatch(/<a href="https:\/\/callotto\.co\/c\/xK9pQ2mT1a"[^>]*>See the call<\/a>/);
    expect(html).toContain('href="tel:+19415550142"');
    expect(html).toContain("Call back: <a href=\"tel:+19415550142\"");
    expectCleanHtml(html);
    // The plain part: the owner text's lines first, exactly as before, then the same facts as plain lines.
    const lines = email.text.split("\n");
    expect(lines.slice(0, 7)).toEqual(["New call - Maria", "", "No hot water since this morning", "41 Palm Ave, Sarasota", "Do you own or rent the home? We own it", "", `Call back: ${LINK}`]);
    for (const line of ["Caller: Maria Gonzalez", "Callback number: (941) 555-0142", "Address: 41 Palm Ave, Sarasota, FL 34236", "Access notes: Side gate", "Wants: Tue, Dec 1, 10:00 AM", "Called: Mon, Nov 30, 2:09 PM",
      "Otto is an AI assistant. Check the details with your customer before you go out.", `Change your call alerts in Settings: ${SETTINGS}`, "Questions? Email hello@callotto.co", "Call Otto by Dutchworks LLC: https://callotto.co"]) {
      expect(lines, line).toContain(line);
    }
    expect(email.text).not.toContain("—");
  });

  it("escapes every value: a caller named <script> or Tom & Jerry, and a link in their words is never clickable", () => {
    const email = callEmail(call({ callerName: "<script>alert(1)</script> Tom & Jerry", problemDescription: "Leak <b>here</b> & \"there\" https://evil.example/x", address: "<img src=x onerror=alert(1)>", companyName: "A&B \"Pipes\"" }));
    const html = email.html!;
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>here</b>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; Tom &amp; Jerry");
    expect(html).toContain("Leak &lt;b&gt;here&lt;/b&gt; &amp; &quot;there&quot; https://evil.example/x");
    expect(html).toContain("A&amp;B &quot;Pipes&quot;");
    expect(html).not.toContain('href="https://evil.example');
    expectCleanHtml(html);
    const named = callEmail(call({ callerName: "Tom & Jerry" }));
    expect(named.html).toContain("New call from Tom &amp; Jerry");
  });

  it("a missed call says who called when, how long they stayed on and what they said, never a reason Otto doesn't know", () => {
    const quiet = { callerName: null, problemDescription: "", address: null, callbackNumber: null };
    // The caller said nothing Otto could use: their words, quoted, and how long they were on the line.
    const spoke = callEmail(call(quiet, { fromNumber: "+19415550188", durationSeconds: 42, transcript: "Otto: Thanks for calling Suncoast Heating. How can I help?\nCaller: Hi, um, is this <the> shop on Main?\nOtto: It is. What can I help with?" }));
    expect(spoke.subject).toBe("Otto: Call ended - no details left");
    const sentence = "Someone called Suncoast Heating at 2:09 PM on Mon, Nov 30. Otto didn&#39;t get a reason for the call.";
    expect(spoke.html).toContain(sentence);
    expect(spoke.html).not.toContain("hung up");
    // Otto answered the call: never "Missed call" (walk 12).
    expect(spoke.html).not.toContain("Missed call");
    expect(spoke.html).toContain(">(941) 555-0188 left no details</h1>");
    expect(spoke.html).toContain(">What they said</p>");
    expect(spoke.html).toContain("“Hi, um, is this &lt;the&gt; shop on Main?”");
    expect(spoke.html).toMatch(/>On the line<\/td><td [^>]*>42 seconds<\/td>/);
    expect(spoke.html).toContain("See the call</a>");
    expect(spoke.html).toContain('href="tel:+19415550188"');
    expect(spoke.html).toContain(">No details</span>");
    // No details to check, so the AI note points at the call instead.
    expect(spoke.html).toContain(MISSED_CALL_AI_NOTE);
    expect(spoke.html).not.toContain("Check the details with your customer");
    expect(spoke.text.split("\n").slice(0, 3)).toEqual(["Call ended - no details left", "", `See the call: ${LINK}`]);
    expect(spoke.text).toContain("Someone called Suncoast Heating at 2:09 PM on Mon, Nov 30. Otto didn't get a reason for the call.\nTheir number: (941) 555-0188\nWhat they said: “Hi, um, is this <the> shop on Main?”\nOn the line: 42 seconds");
    expect(spoke.text).toContain(MISSED_CALL_AI_NOTE);
    expectCleanHtml(spoke.html!);
    // Said nothing at all.
    const silent = callEmail(call(quiet, { fromNumber: "+19415550188", durationSeconds: 8, transcript: "Otto: Thanks for calling Suncoast Heating. How can I help?" }));
    expect(silent.html).toContain("Someone called Suncoast Heating at 2:09 PM on Mon, Nov 30. They didn&#39;t say anything.");
    expect(silent.html).not.toContain("What they said");
    // Closed blind by the recovery sweep: the call may have dropped, and we say only that.
    const blind = callEmail(call(quiet, { fromNumber: "+19415550188", durationSeconds: null, transcript: null, qualityFlags: [BLIND_CLOSURE_FLAG] }));
    expect(blind.html).toContain("Someone called Suncoast Heating at 2:09 PM on Mon, Nov 30. The call may have dropped before Otto got their details.");
    expect(blind.html).not.toContain("On the line");
    // A long ramble is clipped at a word.
    const long = callEmail(call(quiet, { transcript: `Caller: ${"my upstairs unit is making a strange noise and ".repeat(10)}` }));
    expect(long.html).toMatch(/“my upstairs unit[^”]{150,200}\.\.\.”/);
    // A name with no details, and no number at all: the heading names them once, with no Caller row under it.
    const named = callEmail(call({ ...quiet, callerName: "Maria Gonzalez" }, { fromNumber: "unknown", transcript: "Otto: Hi.\nCaller: It's Maria Gonzalez.\nOtto: Hi Maria, how can I help?" }));
    expect(named.subject).toBe("Otto: Call ended - Maria left no details");
    expect(named.html).toContain("Maria called Suncoast Heating at 2:09 PM on Mon, Nov 30. Otto didn&#39;t get a reason for the call.");
    expect(named.html).not.toContain("tel:");
    expect(named.html).toContain(">Maria Gonzalez left no details</h1>");
    expect(named.html).not.toContain(">Caller</td>");
  });

  it("an urgent call has an Urgent badge; an emergency, an Emergency badge, the safety step and Call now", () => {
    const urgent = callEmail(call({ problemDescription: "AC stopped cooling" }, { emergency: { emergency: true, severity: "urgent", score: 0.8, evidence: ["loss of cooling"], immediateInstruction: null } }));
    expect(urgent.subject).toBe("Otto: URGENT - no AC at Maria's");
    expect(urgent.html).toMatch(/<span [^>]*>Urgent<\/span>/);
    expect(urgent.html).toContain(">No AC at Maria&#39;s</h1>");
    expect(urgent.html).toContain("Call back: <a href=\"tel:+19415550142\"");
    const gas = callEmail(call({ problemDescription: "I smell gas in the kitchen" }, { emergency: { emergency: true, severity: "life_safety", score: 1, evidence: ["possible gas leak"], immediateInstruction: "Leave the building and call 911 from outside." } }));
    expect(gas.subject).toBe("Otto: EMERGENCY - gas leak at Maria's");
    expect(gas.html).toMatch(/<span [^>]*background:#b42318[^>]*>Emergency<\/span>/);
    // What Otto told the caller, said as that (never an order to the owner), in both parts.
    expect(gas.html).toContain("Otto told the caller: Leave the building and call 911 from outside.");
    expect(gas.html).not.toContain("Safety:");
    expect(gas.text).toContain("\n\nOtto told the caller: Leave the building and call 911 from outside.\n");
    expect(gas.html).toContain("Call now: <a href=\"tel:+19415550142\"");
    // The caller asked for the owner: their words, quoted.
    const asked = callEmail(call({ callerName: "Claire", problemDescription: "", address: null, humanRequested: true }), { sms: ownerCallSms({ call: call({ callerName: "Claire", problemDescription: "", address: null, humanRequested: true }), callerQuote: "May I please speak to the owner?", link: LINK }) });
    expect(asked.html).toContain(">Claire asked to talk to you</h1>");
    expect(asked.html).toContain("They said: “May I please speak to the owner?”");
    for (const email of [urgent, gas, asked]) expectCleanHtml(email.html!);
  });

  it("a booking reads Booked for; the follow-up after an urgent alert reads as an update", () => {
    const at = "2026-12-01T14:00:00.000Z";
    const booked = callEmail(call({ requestedStart: at }, { outcome: "booked" }), { sms: ownerCallSms({ call: call({ requestedStart: at }, { outcome: "booked" }), booked: "tomorrow 9am", link: LINK }), when: at });
    expect(booked.html).toContain(">Otto booked a visit with Maria</h1>");
    expect(booked.html).toContain(">Booked for</td>");
    expect(booked.html).toContain("Tue, Dec 1, 9:00 AM");
    const ended = call({ callerName: "Claire Dunn", problemDescription: "Wants a quote for a water heater", humanRequested: true });
    const update = callEmail(ended, { update: true, sms: ownerCallUpdateSms({ call: ended, news: { problem: "Wants a quote for a water heater", place: "41 Palm Ave, Sarasota", when: null }, toldKind: "owner", link: LINK }) });
    expect(update.subject).toBe("Otto: Claire's call ended - wants a quote for a water heater");
    expect(update.html).toContain(">Update</span>");
    expect(update.html).toContain(">Claire&#39;s call ended</h1>");
    expect(update.html).toContain("Wants a quote for a water heater.");
    for (const email of [booked, update]) expectCleanHtml(email.html!);
  });

  it("the footer says why, where to change it, the AI note, who sends it and the site's links, and the logo reads with images off", () => {
    const { html } = callEmail(call());
    expect(html).toContain("You&#39;re getting this because you own Suncoast Heating on Call Otto.");
    expect(html).toContain(`<a href="${SETTINGS}"`);
    expect(html).toContain("Change your call alerts in Settings</a>");
    expect(html).toContain("Otto is an AI assistant. Check the details with your customer before you go out.");
    expect(html).toContain("Call Otto by Dutchworks LLC");
    expect(html).toContain('href="mailto:hello@callotto.co"');
    expect(html).toContain('href="https://callotto.co/privacy"');
    expect(html).toContain('href="https://callotto.co/terms"');
    expect(html).toContain(`<img src="https://callotto.co${EMAIL_LOGO_PATH}" width="228" height="68" alt="Call Otto"`);
    // A hidden preview line, and a light-only page for clients that honour it.
    expect(html).toMatch(/<div style="display:none;[^"]*">No hot water since this morning/);
    expect(html).toContain('<meta name="color-scheme" content="light only">');
  });

  it("the end of the call compares the same words as before, so the texts it sends do not change", () => {
    const answers = [{ question: "Gate code", answer: "1234" }];
    const input = call({ extraAnswers: answers });
    const email = callEmail(input);
    const sms = ownerCallSms({ call: input, link: LINK });
    expect(email.alert).toBe(ownerCallEmail(sms, SETTINGS, answers));
    expect(emailAlertWords(email.notification.body)).toBe(ownerCallEmail(sms, SETTINGS, answers));
    // An email queued before HTML existed is compared as it was queued.
    const old = ownerCallEmail(sms, SETTINGS, answers);
    expect(emailAlertWords(old)).toBe(old);
  });

  it("the preview line says each thing once, as sentences: no repeated quote, no doubled dots", () => {
    const preview = (html: string) => /<div style="display:none;[^"]*">([^&<]*)/.exec(html)![1]!.trim();
    // Asked for the owner: the quote once, in the lead.
    const askedCall = call({ callerName: "Claire", problemDescription: "", address: null, humanRequested: true });
    const asked = callEmail(askedCall, { sms: ownerCallSms({ call: askedCall, callerQuote: "May I please speak to the owner about my bill?", link: LINK }) });
    expect(preview(asked.html!)).toBe("They said: “May I please speak to the owner about my bill?”");
    // An update: the lead's own stop, then the place.
    const ended = call({ callerName: "Claire Dunn", problemDescription: "Wants a quote for a new water heater", humanRequested: true });
    const update = callEmail(ended, { update: true, sms: ownerCallUpdateSms({ call: ended, news: { problem: "Wants a quote for a new water heater", place: "41 Palm Ave, Sarasota", when: null }, toldKind: "owner", link: LINK }) });
    expect(preview(update.html!)).toBe("Wants a quote for a new water heater. 41 Palm Ave, Sarasota.");
    // A longer problem now fits the text whole (no "..." since Dec 2); the preview gives it one stop.
    const long = callEmail(call({ problemDescription: "The AC unit in the upstairs bedroom started making a grinding noise last night", address: "12345 North Tamiami Trail, Sarasota, FL 34236" }));
    expect(preview(long.html!)).toBe("The AC unit in the upstairs bedroom started making a grinding noise last night. 12345 North Tamiami Trail, Sarasota.");
  });

  it("the heading names the caller once: their number when there's no name, no Caller row under a full name, no Problem row under an update that says it", () => {
    const nameless = callEmail(call({ callerName: null }));
    expect(nameless.subject).toBe("Otto: New call");
    expect(nameless.html).toContain(">New call from (941) 555-0142</h1>");
    expect(nameless.html).not.toContain(">Callback number</td>");
    expect(nameless.html).toContain("Call back: <a href=\"tel:+19415550142\"");
    const named = callEmail(call());
    expect(named.html).toContain(">New call from Maria Gonzalez</h1>");
    expect(named.html).not.toContain(">Caller</td>");
    // The plain part has no heading, so it keeps the full name.
    expect(named.text).toContain("Caller: Maria Gonzalez");
    // An urgent heading names only "Maria's": the full name still has its row.
    const urgent = callEmail(call({ problemDescription: "AC stopped cooling" }, { emergency: { emergency: true, severity: "urgent", score: 0.8, evidence: ["loss of cooling"], immediateInstruction: null } }));
    expect(urgent.html).toMatch(/>Caller<\/td><td [^>]*>Maria Gonzalez<\/td>/);
    // An update's lead says the problem: no Problem row repeating it.
    const ended = call({ callerName: "Claire Dunn", problemDescription: "Wants a quote for a water heater", humanRequested: true });
    const update = callEmail(ended, { update: true, sms: ownerCallUpdateSms({ call: ended, news: { problem: "Wants a quote for a water heater", place: "41 Palm Ave, Sarasota", when: null }, toldKind: "owner", link: LINK }) });
    expect(update.html).toContain(">Wants a quote for a water heater.</p>");
    expect(update.html).not.toContain(">Problem</td>");
  });

  it("the button is padded in Outlook too (mso-padding-alt on its cell)", () => {
    expect(callEmail(call()).html).toMatch(/<td align="center" bgcolor="#073f77" style="[^"]*mso-padding-alt:14px 26px[^"]*"><a href="https:\/\/callotto\.co\/c\/xK9pQ2mT1a" style="display:inline-block;padding:14px 26px/);
  });

  it("call length reads in plain words", () => {
    expect([callLength(null), callLength(0), callLength(1), callLength(42), callLength(60), callLength(95)]).toEqual([null, null, "1 second", "42 seconds", "1 min", "1 min 35 sec"]);
  });
});

describe("the voicemail email", () => {
  it("names the caller once, quotes the whole message, and says the words are transcribed", () => {
    const vm = voicemailEmailContent({
      baseUrl: BASE, shop: "Gulf Air & Heat", timeZone: "America/New_York", link: LINK, transcribed: true, note: "Plan paused: update billing, or dial *73 to stop forwarding",
      call: { fromNumber: "+19415550142", startedAt: "2026-11-30T19:09:00.000Z", fields: { ...fields, callerName: "Maria Gonzalez" } },
      transcript: "Hi it's Maria, the AC is out again, call me at 941 555 0142 <thanks>",
    });
    expect(vm.html).toContain(">New voicemail from Maria Gonzalez</h1>");
    expect(vm.html).not.toContain(">Caller</td>");
    expect(vm.html).toContain("Maria left a voicemail for Gulf Air &amp; Heat at 2:09 PM on Mon, Nov 30.");
    expect(vm.html).toContain("“Hi it&#39;s Maria, the AC is out again, call me at 941 555 0142 &lt;thanks&gt;”");
    expect(vm.html).toContain(VOICEMAIL_TRANSCRIPT_NOTE);
    expect(vm.html).toContain('Call back: <a href="tel:+19415550142"');
    expect(vm.text.split("\n").slice(0, 4)).toEqual(["Maria left a voicemail for Gulf Air & Heat at 2:09 PM on Mon, Nov 30.", "", "What they said: “Hi it's Maria, the AC is out again, call me at 941 555 0142 <thanks>”", "Their number: (941) 555-0142"]);
    expect(vm.text).toContain(`See the call: ${LINK}`);
    expect(vm.text).toContain("Call Otto by Dutchworks LLC: https://callotto.co");
    expectCleanHtml(vm.html);
  });
});

describe("every other owner and system email", () => {
  const cases: Array<{ kind: EmailKind; subject: string; text: string; shop?: string; button: string; href: string; reason: string }> = [
    { kind: "sign_in", subject: "Your Call Otto sign-in link", text: `Tap this link to sign in to Call Otto. It works once, for 15 minutes:\n\n${BASE}/login/link?token=abc\n\nIf you didn't ask for this, ignore this email.`, button: "Sign in", href: `${BASE}/login/link?token=abc`, reason: "someone asked to sign in to Call Otto with this email address" },
    { kind: "password_reset", subject: "Reset your Call Otto password", text: `Use this link within 30 minutes to choose a new password:\n\n${BASE}/reset?token=abc\n\nIf you didn't ask for this, ignore this email.`, button: "Choose a new password", href: `${BASE}/reset?token=abc`, reason: "reset the password" },
    { kind: "confirm_email", subject: "Confirm your Call Otto email", text: `Tap this link within 30 minutes to confirm your email:\n\n${BASE}/app/confirm-email?token=abc\n\nIf you didn't ask for this, ignore this email.`, button: "Confirm my email", href: `${BASE}/app/confirm-email?token=abc`, reason: "confirm this email address" },
    { kind: "team_invite", subject: "Dana added you to Gulf Air & Heat on Call Otto", shop: "Gulf Air & Heat", text: `Dana added you to Gulf Air & Heat on Call Otto, so you can see the shop's calls and jobs.\n\nJoin the shop: ${BASE}/join?shop=s&token=abc\n\nThe link works once, for 2 days. If you weren't expecting this, ignore this email.`, button: "Join the shop", href: `${BASE}/join?shop=s&amp;token=abc`, reason: "someone at Gulf Air &amp; Heat invited this email address" },
    { kind: "forwarding_code", subject: "Your Call Otto forwarding code", shop: "Gulf Air", text: `Open this on the phone your customers call. It shows your code and how to dial it:\n\n${BASE}/h/abc\n\nThe link works for 24 hours.`, button: "Open my forwarding code", href: `${BASE}/h/abc`, reason: "email the forwarding steps for Gulf Air" },
    { kind: "owner_notice", subject: "New voicemail for Gulf Air", shop: "Gulf Air", text: `Otto: New voicemail - Maria\n"AC is out"\n\nCall back: ${LINK}`, button: "Call back", href: LINK, reason: "you own Gulf Air on Call Otto" },
    { kind: "usage_alert", subject: "You've used 48 of your 60 calls this month", shop: "Gulf Air", text: `You've used 48 of your 60 calls this month. Extra calls are $0.75 each.\n\nSee your plan: ${SETTINGS}/plan`, button: "See your plan", href: `${SETTINGS}/plan`, reason: "you own Gulf Air on Call Otto" },
    { kind: "weekly_summary", subject: "Your week ahead: 1 call to return, 1 visit", shop: "Gulf Air", text: `Here's what Gulf Air has coming up in the next 7 days.\n\n1 call to return\n1 visit booked\n\nVisits\n- Tue, Dec 1, 9:00 AM, Maria: No heat\n\nSee your week: ${BASE}/app\n\nPrepared Nov 29, 2026.`, button: "See your week", href: `${BASE}/app`, reason: "you own Gulf Air on Call Otto" },
  ];
  for (const item of cases) {
    it(`${item.kind}: the same words, the first link as the button, and its own footer reason`, () => {
      const body = formatBrandedEmailBody(item.kind, item.subject, item.text, { baseUrl: BASE, shop: item.shop ?? null });
      const parsed = parseEmailBody(body);
      expect(parsed.subject).toBe(item.subject);
      expect(parsed.text).toBe(item.text);
      expect(parsed.attachments).toEqual([]);
      const html = parsed.html!;
      expect(html).toMatch(new RegExp(`<a href="${item.href.replace(/[.?*+()[\]\\/]/g, "\\$&")}"[^>]*>${item.button}</a>`));
      expect(html).toContain(item.reason.replace(/'/g, "&#39;"));
      expect(html).toContain("Call Otto by Dutchworks LLC");
      // A text written for a phone reads as a sentence in the email (the subject keeps its "Otto: ").
      expect(html.replace(/<title>.*<\/title>/, "")).not.toContain("Otto: ");
      expectCleanHtml(html);
    });
  }

  it("the line-live email has one action: Finish forwarding, straight to the forwarding step", () => {
    const email = lineLiveNotifications({ tenantId: "t", businessName: "Gulf Air", inboundNumber: "+19415550123", baseUrl: BASE, email: "owner@example.test", pushOn: false, smsRefs: [], now: "2026-11-30T12:00:00.000Z" })
      .find((item) => item.channel === "email")!;
    const parsed = parseEmailBody(email.body);
    expect(parsed.subject).toBe("Your Otto line for Gulf Air is ready");
    expect(parsed.text).toContain("Otto now answers calls to (941) 555-0123 for Gulf Air.");
    expect(parsed.html).toMatch(/<a href="https:\/\/callotto\.co\/app\/start\?step=forward"[^>]*>Finish forwarding<\/a>/);
    expect(parsed.html).toMatch(/<div style="display:none;[^"]*">One step left: forward your calls to \(941\) 555-0123 so Otto can answer them\./);
    expect(parsed.html!.match(/<a href="https:\/\/callotto\.co\/app/g)).toHaveLength(1);
    expectCleanHtml(parsed.html!);
  });

  it("only links to this site become clickable: a link in a shop's name or a caller's words stays text", () => {
    const html = brandedEmailHtml({ kind: "owner_notice", subject: "New voicemail", baseUrl: BASE, shop: "evil.example/win", text: `Otto: New voicemail - Maria\n"go to https://evil.example/pay now"\n\nCall back: https://evil.example/c/x\n\nSee the call: ${LINK}` });
    expect(html).not.toContain('href="https://evil.example');
    expect(html).toContain("Call back: https://evil.example/c/x");
    expect(html).toMatch(/<a href="https:\/\/callotto\.co\/c\/xK9pQ2mT1a"[^>]*>See the call<\/a>/);
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,hi")).toBeNull();
    expect(safeHref("tel:+19415550142")).toBe("tel:+19415550142");
  });
});

describe("sending: HTML beside the text, old bodies and Brock's own emails unchanged", () => {
  function resend() {
    const sent: Array<Record<string, unknown>> = [];
    const fetcher = (async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), { status: 200 });
    }) as typeof fetch;
    const adapter = new ResendEmailAdapter({ apiKey: "re_synthetic", from: "Call Otto <hello@callotto.example>", founder: { from: "Call Otto team <team@callotto.example>", replyTo: "help@callotto.example" }, fetcher });
    const notification = (body: string, senderRef?: "founder"): OutboxNotification => ({ id: randomUUID(), tenantId: "shop_1", callId: null, channel: "email", ...(senderRef ? { senderRef } : {}), destinationRef: "email:owner@example.test", body, priority: "high", state: "pending", attempts: 0, nextAttemptAt: "", idempotencyKey: randomUUID(), providerReceipt: null, lastError: null, createdAt: "", sentAt: null });
    return { sent, send: (body: string, senderRef?: "founder") => adapter.send(notification(body, senderRef)) };
  }

  it("a branded email posts html and text; the reserved part never goes out as an attachment", async () => {
    const r = resend();
    const { notification, html, text } = callEmail(call());
    await r.send(notification.body);
    expect(r.sent[0]).toEqual({ from: "Call Otto <hello@callotto.example>", to: ["owner@example.test"], subject: "Otto: New call - Maria", html, text });
    expect(r.sent[0]!.attachments).toBeUndefined();
  });

  it("an old-format body still sends, as plain text", async () => {
    const r = resend();
    await r.send("Subject: Otto: Missed call - no details left\n\nMissed call - no details left\n\nSee the call: https://callotto.co/c/EsEvshddD8\n\nChange your call alerts in Settings: https://callotto.co/app/settings");
    expect(r.sent[0]).toEqual({ from: "Call Otto <hello@callotto.example>", to: ["owner@example.test"], subject: "Otto: Missed call - no details left", text: "Missed call - no details left\n\nSee the call: https://callotto.co/c/EsEvshddD8\n\nChange your call alerts in Settings: https://callotto.co/app/settings" });
  });

  it("a server still on the old code reads a new body as its plain text plus an attachment it never sends", () => {
    // The parser as it was before HTML (a replica mid-deploy runs this).
    const oldParse = (value: string) => {
      const [first = "", ...rest] = value.split("\n");
      const attachments: Array<{ filename: string; content: string }> = [];
      while (rest.length > 0) {
        const file = /^Attachment: ([\w.-]{1,80}); ([A-Za-z0-9+/]+={0,2})$/.exec(rest[0]!);
        if (!file) break;
        attachments.push({ filename: file[1]!, content: file[2]! });
        rest.shift();
      }
      return { subject: first.slice(9).trim(), text: rest.join("\n").trimStart(), attachments };
    };
    const { notification, text, subject } = callEmail(call());
    const old = oldParse(notification.body);
    expect(old.subject).toBe(subject);
    expect(old.text).toBe(text);
    expect(old.attachments.map((file) => file.filename)).toEqual([EMAIL_PARTS_FILE]);
  });

  it("Brock's own emails stay plain text, attachments and all", async () => {
    const r = resend();
    const plain = formatEmailBody("You're set", "Hi, it's Brock.", [{ filename: "call-otto-setup.ics", content: "BEGIN:VCALENDAR" }]);
    expect(parseEmailBody(plain).html).toBeUndefined();
    await r.send(plain, "founder");
    expect(r.sent[0]!.html).toBeUndefined();
    expect((r.sent[0]!.attachments as Array<{ filename: string }>)[0]!.filename).toBe("call-otto-setup.ics");
    // Even a body that carries an HTML part never sends it from Brock.
    await r.send(formatBrandedEmailBody("sign_in", "Hi", `Tap:\n\n${BASE}/login/link?token=x`, { baseUrl: BASE }), "founder");
    expect(r.sent[1]!.html).toBeUndefined();
    expect(r.sent[1]!.text).toBe(`Tap:\n\n${BASE}/login/link?token=x`);
  });

  it("a real attachment can't take the reserved name, and a text that starts like an attachment line stays text", () => {
    const body = formatEmailBody("Hi", "Text", [{ filename: EMAIL_PARTS_FILE, content: "{}" }]);
    expect(parseEmailBody(body)).toEqual({ subject: "Hi", text: "Text", attachments: [] });
    const tricky = formatEmailBody("Hi", "Attachment: x.ics; QUJD\nmore", [], { html: "<p>hi</p>" });
    expect(parseEmailBody(tricky)).toMatchObject({ text: "Attachment: x.ics; QUJD\nmore", attachments: [], html: "<p>hi</p>" });
  });
});

describe("the call service queues the branded email from the call itself", () => {
  it("a finished call's email has the caller's number, the place in full and when it came in; its texts are unchanged", async () => {
    const store = new InMemoryStore();
    const tenantId = `shop_${randomUUID().slice(0, 8)}`;
    const now = new Date("2026-01-15T14:00:00.000Z");
    await store.createOwnerWorkspace({
      account: { id: randomUUID(), tenantId, email: "owner@example.test", displayName: "Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() },
      config: { ...createDemoConfig(tenantId), businessName: "Suncoast Heating", timezone: "America/New_York", ownerNotificationRefs: ["owner-primary"], ownerRealtimeSmsEnabled: true },
      ownerPhone: "+15555550100",
    });
    const service = new CallService(store, new InMemoryCalendar(), { now: () => now }, "https://front-office.example", { ownerEmailAvailable: true });
    const ended = await service.finalize({
      webhookEventId: "end:b1", tenantId, providerCallId: "b1", fromNumber: "+15555550142", startedAt: "2026-01-15T13:55:00.000Z", endedAt: now.toISOString(), durationSeconds: 95,
      fields: { ...fields, callbackNumber: "+15555550142" }, transcript: "Synthetic", recordingUrl: null, consentState: "disclosed",
    });
    const sent = await store.listNotifications(ended.id);
    const email = parseEmailBody(sent.find((item) => item.channel === "email")!.body);
    const text = sent.find((item) => item.channel === "sms")!.body;
    // The demo shop serves Springfield IL: the Sarasota address is outside its area, in the text and the email.
    expect(text).toMatch(/^Otto: New call - Maria\n\nNo hot water since this morning\n41 Palm Ave, Sarasota\nOutside your area\n\nCall back: https:\/\/front-office\.example\/c\/[0-9A-Za-z]{10}$/);
    expect(email.html).toMatch(/>Service area<\/td><td [^>]*>Outside your area<\/td>/);
    expect(text).not.toContain("555");
    const link = text.split("Call back: ")[1]!;
    expect(email.html).toContain(`href="${link}"`);
    expect(email.html).toContain('href="tel:+15555550142"');
    expect(email.html).toContain("41 Palm Ave, Sarasota, FL 34236");
    expect(email.html).toContain("Thu, Jan 15, 8:55 AM");
    expect(email.html).toContain("You&#39;re getting this because you own Suncoast Heating on Call Otto.");
    expect(email.html).toContain('src="https://front-office.example/assets/email-logo.png"');
    expect(email.alert).toBe(ownerCallEmail(text, "https://front-office.example/app/settings", []));
  });
});

describe("the email logo", () => {
  let server: Server | null = null;
  afterEach(async () => { await new Promise<void>((resolve) => server ? server.close(() => resolve()) : resolve()); server = null; });

  it("is a 456x136 PNG badge served with a year's cache", async () => {
    const file = readFileSync(`public${EMAIL_LOGO_PATH}`);
    expect(file.subarray(1, 4).toString("latin1")).toBe("PNG");
    // A rounded yellow badge with its own padding, transparent outside (colour type 6: RGBA), shown at 228x68.
    expect(file.readUInt32BE(16)).toBe(456);
    expect(file.readUInt32BE(20)).toBe(136);
    expect(file[25]).toBe(6);
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz" });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => new Date("2026-11-30T12:00:00Z") }, integrations: {}, logger: () => undefined }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    const response = await fetch(`http://127.0.0.1:${address.port}${EMAIL_LOGO_PATH}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(Buffer.from(await response.arrayBuffer()).equals(file)).toBe(true);
  });
});
