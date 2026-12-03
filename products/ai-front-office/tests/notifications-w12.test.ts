import { describe, expect, it } from "vitest";
import { formatBrandedEmailBody, parseEmailBody } from "../src/adapters/resend.js";
import { lineLiveNotifications, ownerCallEmailNotification, ownerCallPushMessage, PUSH_TITLE_MAX } from "../src/application/owner-alerts.js";
import { usageAlertText } from "../src/application/usage-alerts.js";
import { weeklyCounts } from "../src/application/owner-summary-service.js";
import { emailPreheader, PREHEADER_FILLER, renderEmailHtml } from "../src/domain/email-layout.js";
import type { CollectedCallFields } from "../src/domain/models.js";
import {
  billingPausedText, billingRestoredText, forwardingHelpEmail, graceReminderEmail, graceReminderText, readableCarrier, type ForwardingHelpInput,
} from "../src/domain/notices.js";
import { INVITE_PREHEADER, voicemailEmailContent, type EmailKind } from "../src/domain/owner-email.js";
import { lineLiveSms, OWNER_SMS_OPT_IN_CONFIRMATION, OWNER_SMS_STOP_LINE, ownerCallSms, withoutPhoneNumbers, withOwnerSmsCompliance } from "../src/domain/owner-sms.js";
import { inviteEmailSubject, inviteEmailText } from "../src/http/team-routes.js";

const BASE = "https://callotto.co";
const LINK = `${BASE}/c/xK9pQ2mT1a`;
const GSM7 = /^[A-Za-z0-9 !"#%&'()*+,\-./:;<=>?@$_\n]+$/;
const segments = (text: string): number => text.length <= 160 ? 1 : Math.ceil(text.length / 153);
const PHONE = /\+\d[\d\s().-]{7,}\d|\(?\b\d{3}\)?[\s.\-/,_]{0,5}\d{3}[\s.\-/,_]{0,5}\d{4}\b|\b\d{3}\s*[.-]\s*\d{4}\b|\d{7,}/;

/** The hidden preview line of an email: the text before the filler. */
function previewOf(html: string): string {
  const match = /<div style="display:none;[^"]*">(.*?)&#8199;/.exec(html);
  return match?.[1] ?? "";
}

/** Every email's preview: present, the line the reader needs, never the logo's alt text or the shop's name, and the filler iOS Mail keeps. */
function expectPreview(html: string, expected?: string): void {
  const preview = previewOf(html);
  expect(preview.trim().length, html.slice(0, 200)).toBeGreaterThan(15);
  expect(preview).not.toMatch(/^Call Otto\b/);
  if (expected) expect(preview).toBe(expected);
  // The preview line and its filler come before the logo, so nothing after it is pulled into the preview.
  expect(html.indexOf(PREHEADER_FILLER)).toBeGreaterThan(0);
  expect(html.indexOf(PREHEADER_FILLER)).toBeLessThan(html.indexOf("<img "));
  expect(PREHEADER_FILLER).toContain("&shy;");
}

/** Every text passes: "Otto:" first, GSM-7, two segments at most with the STOP line, no phone number. */
function expectSendable(text: string, name: string): void {
  const first = withOwnerSmsCompliance(text, true);
  expect(first, name).toMatch(GSM7);
  expect(first, name).toMatch(/^Otto: /);
  expect(first.endsWith(`\n${OWNER_SMS_STOP_LINE}`), name).toBe(true);
  expect(segments(first), name).toBeLessThanOrEqual(2);
  expect(text, name).not.toMatch(PHONE);
  expect(withoutPhoneNumbers(text, { keepLinks: [BASE] }), name).toBe(text);
}

const fields: CollectedCallFields = {
  callerName: "Maria Gonzalez", companyName: null, callbackNumber: "+15555550142", address: "41 Palm Ave, Sarasota, FL 34236",
  serviceCategory: "HVAC", serviceCategoryConfidence: 0.9, problemDescription: "No hot water since this morning", equipmentDetails: null,
  accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9,
};

const helpInput: ForwardingHelpInput = {
  baseUrl: BASE, shop: "Gulf Air & Heat", ownerName: "Dana Reyes", ownerEmail: "owner@example.test", mobile: "+15555550177",
  businessNumber: "+15555550100", ottoNumber: "+15555550123", carrier: { name: "AERIAL COMMUNICATIONS", lineType: "mobile", family: "gsm", chosen: false },
  device: "iphone", mode: "overflow", lastTest: { result: "voicemail", at: "2026-11-30T21:12:00.000Z" }, setupCall: "calling", timeZone: "America/New_York",
};

describe("every email has a preview line (preheader) that says the one thing the reader needs", () => {
  const kinds: Array<{ kind: EmailKind; subject: string; text: string; preview?: string }> = [
    { kind: "sign_in", subject: "Your Call Otto sign-in link", text: `Tap this link to sign in to Call Otto. It works once, for 15 minutes:\n\n${BASE}/login/link?token=abc\n\nIf you didn't ask for this, ignore this email.`, preview: "Tap Sign in. The link works once, for 15 minutes." },
    { kind: "password_reset", subject: "Reset your Call Otto password", text: `Use this link within 30 minutes to choose a new password:\n\n${BASE}/reset?token=abc`, preview: "Choose a new password. The link works for 30 minutes." },
    { kind: "confirm_email", subject: "Confirm your Call Otto email", text: `Tap this link within 30 minutes to confirm your email:\n\n${BASE}/app/confirm-email?token=abc`, preview: "Tap Confirm to finish. The link works for 30 minutes." },
    { kind: "team_invite", subject: inviteEmailSubject("Gulf Air", "Dana Reyes"), text: inviteEmailText("Gulf Air", "Dana Reyes", `${BASE}/join?shop=s&token=t`), preview: "See the shop&#39;s calls and jobs. The link works for 2 days." },
    { kind: "forwarding_code", subject: "Your Call Otto forwarding code", text: `Open this on the phone your customers call. It shows your code and how to dial it:\n\n${BASE}/h/abc\n\nThe link works for 24 hours.`, preview: "Open it on the phone your customers call. The link works for 24 hours." },
    { kind: "owner_notice", subject: "Your Otto line stops working in 7 days", text: graceReminderEmail({ daysLeft: 7, shop: "Gulf Air", family: "gsm", baseUrl: BASE }).text },
    { kind: "usage_alert", subject: "You've used 48 of your 60 calls this month", text: usageAlertText({ includedCalls: 60, overageCentsPerCall: 75, unlimitedCalls: false }, { billableCalls: 48 }, 75).emailText },
    { kind: "weekly_summary", subject: "Your week ahead: 2 calls to return", text: `Here's what Gulf Air has coming up in the next 7 days.\n\n2 calls to return\n0 visits booked\n\nSee your week: ${BASE}/app` },
  ];
  for (const item of kinds) {
    it(`${item.kind}`, () => {
      const html = parseEmailBody(formatBrandedEmailBody(item.kind, item.subject, item.text, { baseUrl: BASE, shop: "Gulf Air" })).html!;
      expectPreview(html, item.preview);
    });
  }

  it("the line-live, usage, Sunday and grace emails pass their own preview line", () => {
    const live = parseEmailBody(lineLiveNotifications({ tenantId: "t", businessName: "Gulf Air", inboundNumber: "+15555550123", baseUrl: BASE, email: "o@example.test", pushOn: false, smsRefs: [], now: "2026-11-30T12:00:00.000Z" }).find((item) => item.channel === "email")!.body);
    expectPreview(live.html!, "One step left: forward your calls to (555) 555-0123 so Otto can answer them.");
    const usage = usageAlertText({ includedCalls: 60, overageCentsPerCall: 75, unlimitedCalls: false }, { billableCalls: 45 }, 75, BASE);
    expectPreview(parseEmailBody(formatBrandedEmailBody("usage_alert", usage.subject, usage.emailText, { baseUrl: BASE, shop: "Gulf Air", preheader: usage.preheader })).html!, "Extra calls are $0.75 each. Change plans anytime.");
    const grace = graceReminderEmail({ daysLeft: 7, shop: "Gulf Air", family: null, baseUrl: BASE });
    expectPreview(parseEmailBody(formatBrandedEmailBody("owner_notice", grace.subject, grace.text, { baseUrl: BASE, shop: "Gulf Air", preheader: grace.preheader })).html!, "Update your card to keep it. Until then, callers get your voicemail.");
  });

  it("the call email, the voicemail email and the support email have one too", () => {
    const call = { fromNumber: "+15555550142", startedAt: "2026-11-30T19:09:00.000Z", fields, emergency: null, outcome: "pending_confirmation" as const, durationSeconds: 95, transcript: null, qualityFlags: [] };
    const callEmail = ownerCallEmailNotification({
      tenantId: "shop_1", callId: "call_1", email: "owner@example.test", smsBody: ownerCallSms({ call, link: LINK }), settingsUrl: `${BASE}/app/settings`, high: false, keyBase: "k", now: "2026-11-30T19:14:00.000Z",
      call, shop: "Gulf Air", timeZone: "America/New_York", baseUrl: BASE, link: LINK, update: false, when: null,
    });
    expectPreview(parseEmailBody(callEmail.body).html!);
    const voicemail = voicemailEmailContent({ baseUrl: BASE, shop: "Gulf Air", timeZone: "America/New_York", call: { fromNumber: "+15555550142", startedAt: "2026-11-30T19:09:00.000Z", fields }, transcript: "AC is out", transcribed: true, note: "", link: LINK });
    expectPreview(voicemail.html);
    expect(voicemail.subject).toBe("New voicemail from Maria Gonzalez");
    expectPreview(forwardingHelpEmail(helpInput).html);
  });

  it("is one line of at most 140 characters, cut at a word; an empty one falls back to the heading, never the logo", () => {
    expect(emailPreheader("  One\n  line  ")).toBe("One line");
    const long = emailPreheader("word ".repeat(60));
    expect(long.length).toBeLessThanOrEqual(140);
    expect(long.endsWith("word...")).toBe(true);
    const html = renderEmailHtml({ baseUrl: BASE, title: "T", preheader: "  ", heading: "Your line is ready", blocks: [], footer: { reason: "Because." } });
    expect(previewOf(html)).toBe("Your line is ready");
  });
});

describe("the team invite", () => {
  it("says who added them to which shop, previews what they get and how long the link lasts, and has one button", () => {
    const subject = inviteEmailSubject("Totos Tomatos", "Dana Reyes");
    expect(subject).toBe("Dana added you to Totos Tomatos on Call Otto");
    expect(inviteEmailSubject("Totos Tomatos", "Shop owner")).toBe("Join Totos Tomatos on Call Otto");
    const text = inviteEmailText("Totos Tomatos", "Dana Reyes", `${BASE}/join?shop=s&token=t`);
    expect(text.split("\n")[0]).toBe("Dana added you to Totos Tomatos on Call Otto, so you can see the shop's calls and jobs.");
    const html = parseEmailBody(formatBrandedEmailBody("team_invite", subject, text, { baseUrl: BASE, shop: "Totos Tomatos" })).html!;
    expect(INVITE_PREHEADER).toBe("See the shop's calls and jobs. The link works for 2 days.");
    expect(previewOf(html)).toBe("See the shop&#39;s calls and jobs. The link works for 2 days.");
    // One button, the same link pasted under it for a mail app that won't open it.
    expect(html.match(/>Join the shop<\/a>/g)).toHaveLength(1);
    expect(html).toContain("Join Totos Tomatos on Call Otto</h1>");
  });
});

describe("the support inbox's forwarding-help email", () => {
  it("leads with who needs what, a Call button, readable numbers and carrier, the last test, and one admin link", () => {
    const email = forwardingHelpEmail(helpInput);
    expect(email.subject).toBe("Help needed: Gulf Air & Heat can't forward calls");
    expect(email.preheader).toBe("Dana Reyes asked for help. Call (555) 555-0177. T-Mobile. Last test: Failed: our test call went to their voicemail.");
    expect(email.html).toMatch(/<a href="tel:\+15555550177"[^>]*>Call \(555\) 555-0177<\/a>/);
    expect(email.html).toContain('href="https://callotto.co/admin/owners"');
    expect(email.html).toContain("Needs help");
    expect(email.text.split("\n")[0]).toBe("Dana Reyes at Gulf Air & Heat asked for help setting up call forwarding. Otto's setup helper is calling them now.");
    for (const line of ["Call: (555) 555-0177", "Carrier: T-Mobile (mobile)", "Phone: iPhone", "Set up for: Missed calls only (their phone rings first)",
      "Last test: Failed: our test call went to their voicemail, Mon, Nov 30, 4:12 PM EST", "Business number: (555) 555-0100", "Forwards to: (555) 555-0123 (Otto line)", "Account: owner@example.test"]) {
      expect(email.text).toContain(line);
    }
    // Never a raw +1 number or a carrier's legal name where a person reads it.
    expect(email.text).not.toMatch(/\+1\d{10}/);
    expect(email.html.replace(/href="tel:\+\d+"/g, "")).not.toMatch(/\+1\d{10}/);
    expect(email.html).not.toContain("AERIAL");
    expect(email.html).not.toMatch(/\bgsm\b/i);
  });

  it("says plainly when there's no number to call and no test yet", () => {
    const email = forwardingHelpEmail({ ...helpInput, mobile: null, businessNumber: null, ottoNumber: null, carrier: null, lastTest: null, setupCall: "no_mobile", device: "other" });
    expect(email.preheader).toBe("Dana Reyes asked for help. No number on file. Last test: No test yet.");
    expect(email.html).not.toContain('href="tel:');
    expect(email.text).toContain("Otto couldn't call: no mobile number on file.");
    expect(email.text).toContain("Business number: Not entered yet");
    expect(email.text).toContain("Forwards to: Otto line not on yet");
    expect(email.text).toContain("Carrier: Not known");
  });
});

describe("carrier names people know", () => {
  it("maps legal and lookup names to the brand, else title case without the company suffix", () => {
    const cases: Array<[string | null, string | null]> = [
      ["AERIAL COMMUNICATIONS", "T-Mobile"], ["T-MOBILE USA, INC.", "T-Mobile"], ["OMNIPOINT COMMUNICATIONS", "T-Mobile"], ["SPRINT SPECTRUM L.P.", "T-Mobile"],
      ["CELLCO PARTNERSHIP DBA VERIZON WIRELESS", "Verizon"], ["Verizon Wireless", "Verizon"], ["NEW CINGULAR WIRELESS PCS, LLC", "AT&T"], ["AT&T Mobility", "AT&T"],
      ["METROPCS COMMUNICATIONS", "Metro by T-Mobile"], ["CRICKET WIRELESS", "Cricket"], ["COMCAST IP PHONE, LLC", "Xfinity Mobile"],
      ["BANDWIDTH.COM CLEC, LLC - FL", "Bandwidth.com Clec"], ["ONVOY, LLC", "Onvoy"], ["", null], [null, null],
    ];
    for (const [raw, readable] of cases) expect(readableCarrier(raw), String(raw)).toBe(readable);
  });
});

describe("owner texts that aren't about one call", () => {
  it("line live: what happened, then the one step left, straight to it", () => {
    const text = lineLiveSms("Totos tomatos 3", `${BASE}/app/start?step=forward`);
    expect(text).toBe("Otto: Your Otto line is ready\n\nTotos tomatos 3 is set up.\n\nFinish forwarding: https://callotto.co/app/start?step=forward");
    expectSendable(text, "lineLive");
    expect(segments(withOwnerSmsCompliance(text, true))).toBe(1);
    const sms = lineLiveNotifications({ tenantId: "t", businessName: "Gulf Air", inboundNumber: "+15555550123", baseUrl: BASE, email: null, pushOn: false, smsRefs: ["owner-primary"], now: "2026-11-30T12:00:00.000Z" })[0]!;
    expect(sms.body.endsWith(`${BASE}/app/start?step=forward`)).toBe(true);
    // The longest shop name still fits one segment with the STOP line.
    expect(segments(withOwnerSmsCompliance(lineLiveSms("Toto’s Tomatoes & Sons Plumbing, Heating and Air Conditioning", `${BASE}/app/start?step=forward`), true))).toBe(1);
  });

  it("billing paused, back on, and the last week: Otto first, the fix as a link to the plan, GSM-7, no number", () => {
    const grace = billingPausedText({ status: "past_due", graceDays: 30, family: "verizon", baseUrl: BASE });
    expect(grace).toBe([
      "Otto: Your payment didn't go through, so Otto is paused",
      "For 30 days callers get your voicemail and we text you each message. Then your Otto line stops working.",
      "",
      "Update your card: https://callotto.co/app/settings/plan",
      "Or dial *73 on your business phone to stop forwarding.",
    ].join("\n"));
    expect(billingPausedText({ status: "canceled", graceDays: null, family: null, baseUrl: BASE }).split("\n").slice(0, 2)).toEqual([
      "Otto: Your plan was cancelled, so Otto is paused", "Calls forwarded to your Otto line won't be answered.",
    ]);
    expect(billingRestoredText()).toBe("Otto: You're back on. Your payment went through and Otto is answering your calls again.");
    const reminder = graceReminderText({ daysLeft: 1, family: "gsm", baseUrl: BASE });
    expect(reminder.split("\n")[0]).toBe("Otto: Your Otto line stops working in 1 day");
    expect(reminder).toContain("Or dial ##002# on your business phone to stop forwarding.");
    const texts: Record<string, string> = {
      grace, reminder, restored: billingRestoredText(),
      paused: billingPausedText({ status: "unpaid", graceDays: null, family: null, baseUrl: BASE }),
      unknownStatus: billingPausedText({ status: "paused", graceDays: 30, family: null, baseUrl: BASE }),
      usage: usageAlertText({ includedCalls: 60, overageCentsPerCall: 75, unlimitedCalls: true }, { billableCalls: 180 }, 100, BASE).sms,
    };
    for (const [name, text] of Object.entries(texts)) expectSendable(text, name);
  });

  it("the usage alert says where the month stands and links to the plan", () => {
    const text = usageAlertText({ includedCalls: 60, overageCentsPerCall: 75, unlimitedCalls: false }, { billableCalls: 60 }, 100, BASE);
    expect(text.subject).toBe("You've used all 60 of your calls this month");
    expect(text.sms).toBe("Otto: You've used all 60 of your calls this month\nExtra calls are $0.75 each. Spam and calls under 15 seconds don't count.\n\nSee your plan: https://callotto.co/app/settings/plan");
    expect(text.preheader).toBe("Extra calls are $0.75 each. Change plans anytime.");
  });

  it("the Sunday email's subject and preview give the counts", () => {
    expect(weeklyCounts(3, 2)).toEqual({ short: "3 calls to return, 2 visits", sentence: "3 calls to return and 2 visits booked in the next 7 days." });
    expect(weeklyCounts(1, 0)).toEqual({ short: "1 call to return", sentence: "1 call to return and no visits booked in the next 7 days." });
    expect(weeklyCounts(0, 1)).toEqual({ short: "1 visit", sentence: "No calls to return and 1 visit booked in the next 7 days." });
    expect(weeklyCounts(0, 0).short).toBe("all caught up");
  });

  it("never changes the registered opt-in confirmation", () => {
    expect(OWNER_SMS_OPT_IN_CONFIRMATION).toBe("Call Otto by Dutchworks: You're subscribed to Call Otto account notifications. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel.");
    expect(OWNER_SMS_STOP_LINE).toBe("Reply STOP to opt out");
  });
});

describe("phone notifications (web push)", () => {
  it("line live: a short title, the one step as the body, and a tap opens the forwarding step", () => {
    const push = lineLiveNotifications({ tenantId: "t", businessName: "Gulf Air", inboundNumber: "+15555550123", baseUrl: BASE, email: null, pushOn: true, smsRefs: [], now: "2026-11-30T12:00:00.000Z" })[0]!;
    expect(JSON.parse(push.body)).toEqual({ title: "Your Otto line is ready", body: "Finish forwarding so calls reach Otto at (555) 555-0123.", url: "/app/start?step=forward", tag: "line-live", urgent: false });
  });

  it("a call: the text's first line as the title (40 characters at most), every detail line as the body, never the link", () => {
    const text = ownerCallSms({ call: { fields, emergency: null }, wants: "Wants someone today", link: LINK });
    const push = ownerCallPushMessage(text, "call_1", false);
    expect(push).toEqual({ title: "New call - Maria", body: "No hot water since this morning · 41 Palm Ave, Sarasota · Wants someone today", url: "/app/calls/call_1", tag: "call:call_1", urgent: false });
    // A text that sets its first line apart with a blank line reads the same.
    const spaced = text.replace("\n", "\n\n");
    expect(ownerCallPushMessage(spaced, "call_1", false)).toEqual(push);
    // An extra line (a summary) joins the body; the STOP line and the link never do.
    expect(ownerCallPushMessage(`${spaced.replace("\n\nCall back", "\nCaller is a repeat customer\n\nCall back")}\n${OWNER_SMS_STOP_LINE}`, "call_1", false).body).toBe("No hot water since this morning · 41 Palm Ave, Sarasota · Wants someone today · Caller is a repeat customer");
    const long = ownerCallPushMessage(`Otto: EMERGENCY - water through the ceiling onto the panel at Bartholomew's\nCall now: ${LINK}`, "call_2", true);
    expect(long.title.length).toBeLessThanOrEqual(PUSH_TITLE_MAX);
    expect(long.title).toBe("EMERGENCY - water through the ceiling...");
    expect(long.body).toBe("EMERGENCY - water through the ceiling onto the panel at Bartholomew's");
  });
});
