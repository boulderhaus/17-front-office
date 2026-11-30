import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { parseEmailBody } from "../src/adapters/resend.js";
import { TelnyxSmsAdapter } from "../src/adapters/telnyx.js";
import { claimDailyAllowance } from "../src/application/daily-allowance.js";
import { demoEnvironment } from "../src/config/environment.js";
import { isUnpaidSignup, maySendAsShop } from "../src/domain/billing.js";
import { createDemoConfig } from "../src/domain/config.js";
import { forwardingOffInstruction } from "../src/domain/forwarding.js";
import type { CallRecord, OutboxNotification, SubscriptionRecord } from "../src/domain/models.js";
import { callerFirstName, customerTextFailedSms, dailyRecapSms, lineLiveSms, OWNER_SMS_OPT_IN_CONFIRMATION, OWNER_SMS_STOP_LINE, ownerCallSms, voicemailSms, withoutPhoneNumbers } from "../src/domain/owner-sms.js";
import { taskChoice, withOwnerBookings } from "../src/domain/task-outcome.js";
import { createRequestHandler } from "../src/http/app.js";
import { emailSafeName, inviteEmailKey, inviteEmailSubject, inviteEmailText, TEAM_INVITES_PER_DAY } from "../src/http/team-routes.js";
import { sameDayInMonth } from "../web/src/lib/days-off.js";
import { startSignup } from "./signup-steps.js";

/**
 * Review of 670806279..494bf255f (11-30): each test here failed before its fix. Synthetic data only (555 numbers,
 * example.test); Stripe, Telnyx and email are stubs, so nothing leaves the process.
 */

/** Anything a person or a carrier filter would read as a phone number. */
const PHONE = /\+\d[\d\s().-]{7,}\d|\(?\b\d{3}\)?[\s.\-/,_‐-―]{0,5}\d{3}[\s.\-/,_‐-―]{0,5}\d{4}\b|\b\d{3}\s*[.\-‐-―]\s*\d{4}\b|\b\d{7,}\b|\b\d(?:\s\d){9,10}\b/;

describe("finding 2: no text we send carries a phone number", () => {
  it("removes a phone number in every shape a caller, a shop name or speech-to-text can give it", () => {
    const shapes = [
      "941-555-0123", "(941) 555-0123", "941 - 555 - 0123", "(941) 555 - 0123", "941/555/0123", "941,555,0123", "941_555_0123",
      "941  555  0123", "941 555 0123", "9 4 1 5 5 5 0 1 2 3", "941–555–0123", "941‑555‑0123", "941—555—0123", "941 555 0123",
      "941.555.0123", "9415550123", "19415550123", "1-941-555-0123", "1 (941) 555-0123", "+1 941 555 0123", "+19415550123", "(941)5550123",
      "941555-0123", "941 555 01 23", "+44 20 7946 0958", "555-0123", "555 - 0123", "555.0123", "555–0123", "555 0123", "5550123",
    ];
    for (const shape of shapes) {
      expect(withoutPhoneNumbers(`Call me at ${shape} after five`), shape).toBe("Call me at (number) after five");
      expect(withoutPhoneNumbers(shape), shape).toBe("(number)");
    }
    expect(withoutPhoneNumbers("Joe's AC 941-555-0123 or 941.555.0188")).toBe("Joe's AC (number) or (number)");
  });

  it("leaves street, suite and ZIP numbers, prices, times, dates and forwarding codes alone", () => {
    const kept = [
      "Suite 300 2100 Main St", "300 2100 Main St", "Apt 204 1500 N Tamiami Trail", "Unit 300 2100 34th Ave", "Apt 12, 2100 34th St, Sarasota, FL 34236",
      "PO Box 12000 34236", "1200 2100 34th St", "41 Palm Ave, Sarasota, FL 34236-1234", "Unit 4 2100 Main, 34236", "#210 4500 Bee Ridge Rd",
      "$149.00 by 11-30-2026 at 10:30", "2026-11-30 10:30", "7:05a - 3 calls to return", "Booked tomorrow 10:30a",
      "dial *73 on Verizon, ##002# on AT&T", "order 123456", OWNER_SMS_OPT_IN_CONFIRMATION, OWNER_SMS_STOP_LINE, forwardingOffInstruction(null), forwardingOffInstruction("verizon"), forwardingOffInstruction("gsm"),
    ];
    for (const text of kept) expect(withoutPhoneNumbers(text), text).toBe(text);
    // An address and a number in one line: only the number goes.
    expect(withoutPhoneNumbers("Suite 300 2100 Main St, gate code 4412, call 941 555 0123")).toBe("Suite 300 2100 Main St, gate code 4412, call (number)");
  });

  it("keeps our own links whole, and scrubs a number hidden in anyone else's", () => {
    const ours = "https://callotto.example/c/AAAA9415550123BBBB5550123";
    expect(withoutPhoneNumbers(`Call back: ${ours}`, { keepLinks: ["https://callotto.example/"] })).toBe(`Call back: ${ours}`);
    expect(withoutPhoneNumbers("See https://evil.example/9415550123", { keepLinks: ["https://callotto.example"] })).toBe("See https://evil.example/(number)");
    expect(withoutPhoneNumbers("See https://callotto.example.evil.example/9415550123", { keepLinks: ["https://callotto.example"] })).toBe("See https://callotto.example.evil.example/(number)");
  });

  it("a caller's name is never a phone number", () => {
    expect(callerFirstName("941 555 0123")).toBeNull();
    expect(callerFirstName("(941) 555-0123")).toBeNull();
    expect(callerFirstName("9415550123 Maria")).toBe("Maria");
    expect(callerFirstName("Maria 941-555-0123")).toBe("Maria");
    expect(callerFirstName("Maria Gonzalez")).toBe("Maria");
    const fields = { ...EMPTY, callerName: "941-555-0123", problemDescription: "AC out" };
    expect(ownerCallSms({ call: { fields, emergency: null }, link: LINK })).toBe(`Otto: New call\n- AC out\n\nCall back or read the transcript: ${LINK}`);
    expect(customerTextFailedSms({ fields }, LINK)).toBe(`Otto: A caller didn't get our text. Please call them back: ${LINK}`);
  });

  it("voicemail texts name the caller or say A caller, never their number, with plain quotes and the call-back link", () => {
    const heard = voicemailSms({ shop: "Suncoast Heating", callerName: null, transcript: "“AC is out”, call me at 941 555 0123…", transcribed: true, link: LINK });
    expect(heard).toBe(`Call Otto voicemail for Suncoast Heating: A caller said: "'AC is out', call me at (number)". Read it and call back: ${LINK}`);
    expect(voicemailSms({ shop: "Suncoast Heating", callerName: "Maria Gonzalez", transcript: "Please call me back.", transcribed: true, link: LINK }))
      .toBe(`Call Otto voicemail for Suncoast Heating: Maria said: "Please call me back". Read it and call back: ${LINK}`);
    expect(voicemailSms({ shop: "Suncoast Heating", callerName: null, transcript: null, transcribed: true, link: LINK }))
      .toBe(`Call Otto voicemail for Suncoast Heating: A caller left a message with no words we could make out. Call them back: ${LINK}`);
    const paused = voicemailSms({ shop: "Suncoast Heating 941-555-0199", callerName: "941 555 0123", transcript: null, transcribed: false, note: `Your Call Otto plan is paused; ${forwardingOffInstruction(null).toLowerCase()}`, link: LINK });
    expect(paused).toBe(`Call Otto voicemail for Suncoast Heating (number): A caller left a message we couldn't transcribe. Your Call Otto plan is paused; to stop forwarding, turn off call forwarding for your business number (dial *73 on verizon, ##002# on at&t or t-mobile, or use your phone company's website). Call them back: ${LINK}`);
    for (const text of [heard, paused]) { expect(text).not.toMatch(PHONE); expect(text).not.toMatch(/[‘’“”…]/); }
  });

  it("every text is scrubbed once more as it is sent, to owners and to callers, and our link survives", async () => {
    const texts: string[] = [];
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      texts.push((JSON.parse(String(init!.body)) as { text: string }).text);
      return new Response(JSON.stringify({ data: { id: `message-${texts.length}` } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const adapter = new TelnyxSmsAdapter({ apiKey: "synthetic-key", fromNumber: "+15555550199", founderFromNumber: "+15555550198", textingApproved: true, resolveDestination: async () => "+15555550100", keepLinks: ["https://callotto.example"], fetcher });
    const base: OutboxNotification = { id: "8a8a3d6a-fb2e-4c37-b5a3-95117a9f9026", tenantId: "demo", callId: null, channel: "sms", destinationRef: "owner-primary", body: "", priority: "normal", state: "pending", attempts: 1, nextAttemptAt: NOW, idempotencyKey: "k", providerReceipt: null, lastError: null, createdAt: NOW, sentAt: null };
    // An owner text someone wrote with a number in it (the old voicemail text), a text to a caller from a shop
    // whose name has its number in it, and the founder's note.
    await adapter.send({ ...base, body: `Call Otto voicemail for Suncoast: (941) 555-0123 said: “call 941.555.0188”. Read it: https://callotto.example/c/x9415550123y` });
    await adapter.send({ ...base, id: "8a8a3d6a-fb2e-4c37-b5a3-95117a9f9027", destinationRef: "tel:+15555550142", body: "Joe's AC 941-555-0123: Your service visit is confirmed for Tue, Dec 1, 10:00 AM EST. Reply STOP to opt out." });
    await adapter.send({ ...base, id: "8a8a3d6a-fb2e-4c37-b5a3-95117a9f9028", senderRef: "founder", body: "Hi, it's Sam from Call Otto. Call or text me at 941 555 0177. Reply STOP to opt out." });
    expect(texts).toEqual([
      "Call Otto voicemail for Suncoast: (number) said: “call (number)”. Read it: https://callotto.example/c/x9415550123y",
      "Joe's AC (number): Your service visit is confirmed for Tue, Dec 1, 10:00 AM EST. Reply STOP to opt out.",
      "Hi, it's Sam from Call Otto. Call or text me at (number). Reply STOP to opt out.",
    ]);
    // The registered opt-in confirmation goes out exactly as registered.
    await adapter.send({ ...base, id: "8a8a3d6a-fb2e-4c37-b5a3-95117a9f9029", body: OWNER_SMS_OPT_IN_CONFIRMATION });
    expect(texts[3]).toBe(OWNER_SMS_OPT_IN_CONFIRMATION);
  });

  it("inventory: every text template, filled with 555 data, has no phone number in it", () => {
    const fields = { ...EMPTY, callerName: "Maria Gonzalez", callbackNumber: "+19415550123", problemDescription: "AC not cooling, call 941-555-0123", address: "Suite 300 2100 Main St, Sarasota, FL 34236" };
    const call = { fields, emergency: null } satisfies Pick<CallRecord, "fields" | "emergency">;
    const off = forwardingOffInstruction(null);
    const lower = `${off.charAt(0).toLowerCase()}${off.slice(1)}`;
    const templates: Record<string, string> = {
      newCall: ownerCallSms({ call, wants: "Wants someone today", link: LINK }),
      newCallBooked: ownerCallSms({ call, booked: "tomorrow 10a", link: LINK }),
      urgentHandoff: ownerCallSms({ call, urgentReason: "caller asked for you", link: LINK, live: true }),
      lineLive: lineLiveSms("Suncoast Heating", "https://callotto.example/app"),
      recap: dailyRecapSms({ callsToReturn: 3, urgent: 1, visitsBooked: 2, link: "https://callotto.example/app", now: new Date("2026-12-01T14:05:00.000Z"), timeZone: "America/New_York" }),
      customerTextFailed: customerTextFailedSms(call, LINK),
      voicemail: voicemailSms({ shop: "Suncoast Heating", callerName: "Maria", transcript: "AC is out, call 941 555 0123", transcribed: true, note: `Your Call Otto plan is paused; ${lower}`, link: LINK }),
      voicemailNoWords: voicemailSms({ shop: "Suncoast Heating", callerName: null, transcript: null, transcribed: true, link: LINK }),
      voicemailFallback: voicemailSms({ shop: "Suncoast Heating", callerName: null, transcript: null, transcribed: false, link: LINK }),
      optIn: OWNER_SMS_OPT_IN_CONFIRMATION,
      // Written inline where they are queued (src/http/app.ts, src/application/grace-line.ts, call-service.ts).
      billingLapseGrace: `Call Otto is paused: your subscription is past due. For the next 30 days calls forwarded to your Call Otto line go to voicemail and we text you each message; after that the number stops working. Update billing in your dashboard, or ${lower}`,
      billingLapse: `Call Otto is paused: your subscription is past due. Calls forwarded to your Call Otto line will not be answered. Update billing in your dashboard, or ${lower}`,
      billingRestored: "Call Otto is back on: your payment went through and calls forwarded to your Call Otto line are being answered again.",
      graceReminder: `Otto: in 7 days your Call Otto number for Suncoast Heating stops working and forwarded calls will hit a dead line. Update billing in your dashboard to keep it, or ${lower}`,
      customerConfirmation: "Suncoast Heating: Your service visit is confirmed for Tue, Dec 1, 10:00 AM EST. Reply to this message or call the business if anything changes. Reply STOP to opt out.",
      customerDisconnected: "Suncoast Heating: We may have been disconnected. Your request was saved and the owner will follow up. Reply STOP to opt out.",
    };
    for (const [name, text] of Object.entries(templates)) {
      expect(text, name).not.toMatch(PHONE);
      // And the send-time scrub changes none of them.
      expect(withoutPhoneNumbers(text, { keepLinks: ["https://callotto.example"] }), name).toBe(text);
    }
    expect(templates.newCall).toBe(`Otto: New call: Maria\n- AC not cooling, call (number)\n- Suite 300 2100 Main St, Sarasota\n- Wants someone today\n\nCall back or read the transcript: ${LINK}`);
  });
});

describe("finding 3: only a brand-new signup that has not paid is sent to the card step", () => {
  const STATUSES: Array<SubscriptionRecord["status"] | null> = [null, "not_started", "incomplete", "trialing", "active", "past_due", "unpaid", "canceled", "comp"];

  it("the rule, for every account and subscription status", () => {
    const gated = (account: "pending_activation" | "active" | "suspended") => STATUSES.filter((status) => isUnpaidSignup(account, status));
    expect(gated("pending_activation")).toEqual([null, "not_started", "incomplete"]);
    expect(gated("active")).toEqual([]);
    expect(gated("suspended")).toEqual([]);
  });

  it("the server sends only that owner to /app/start; lapsed and hand-set-up shops reach the dashboard, and the API says the same", async () => {
    const app = await start(STRIPE_ENV, { web: true });
    const owner = await signUp(app);
    const get = (path: string) => fetch(`${app.baseUrl}${path}`, { redirect: "manual", headers: { cookie: owner.session } });
    const dashboard = async () => await (await get("/api/app/dashboard")).json() as { needsCard: boolean; paid: boolean; shop: { pausedForBilling: boolean } };
    const seen: Record<string, [number, boolean]> = {};
    for (const accountStatus of ["pending_activation", "active"] as const) {
      await app.store.updateOwnerAccountStatus(owner.account.id, accountStatus, NOW);
      for (const status of STATUSES) {
        if (status) await app.store.saveSubscription(subscription(owner.account.tenantId, status));
        else app.store.subscriptions.delete(owner.account.tenantId);
        seen[`${accountStatus}/${status ?? "none"}`] = [(await get("/app")).status, (await dashboard()).needsCard];
      }
    }
    const cardStep: [number, boolean] = [303, true];
    const dashboardOpen: [number, boolean] = [200, false];
    expect(seen).toEqual({
      "pending_activation/none": cardStep, "pending_activation/not_started": cardStep, "pending_activation/incomplete": cardStep,
      "pending_activation/trialing": dashboardOpen, "pending_activation/active": dashboardOpen, "pending_activation/comp": dashboardOpen,
      // Lapsed (the grace sweep puts a released shop back to pending_activation): the dashboard, never the new-signup card step.
      "pending_activation/past_due": dashboardOpen, "pending_activation/unpaid": dashboardOpen, "pending_activation/canceled": dashboardOpen,
      // A live shop: set up by hand with no subscription row, paying, or lapsed. All reach the dashboard.
      "active/none": dashboardOpen, "active/not_started": dashboardOpen, "active/incomplete": dashboardOpen, "active/trialing": dashboardOpen, "active/active": dashboardOpen,
      "active/past_due": dashboardOpen, "active/unpaid": dashboardOpen, "active/canceled": dashboardOpen, "active/comp": dashboardOpen,
    });
    // A lapsed shop's dashboard carries what the "Paused for billing" banner reads.
    await app.store.saveSubscription(subscription(owner.account.tenantId, "past_due"));
    await app.store.saveConfig({ ...(await app.store.getConfig(owner.account.tenantId)), paused: true, pausedForBilling: true });
    expect(await dashboard()).toMatchObject({ needsCard: false, paid: false, shop: { pausedForBilling: true } });
  });

  it("the app follows the server's needsCard, not 'not paid'", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(new URL("../web/src/App.tsx", import.meta.url), "utf8");
    expect(source).toContain("dashboard.data?.needsCard === true");
    expect(source).not.toContain("!dashboard.data!.paid");
  });
});

describe("finding 6: invitations, and everything else that emails, calls or spends, need a shop on a plan", () => {
  it("the rule: paid, trialing or complimentary, or a live shop with no subscription row", () => {
    const may = (account: "pending_activation" | "active", status: SubscriptionRecord["status"] | null) => maySendAsShop(account, status);
    expect([may("pending_activation", null), may("pending_activation", "not_started"), may("pending_activation", "incomplete"), may("active", "past_due"), may("active", "canceled"), may("active", "unpaid")]).toEqual([false, false, false, false, false, false]);
    expect([may("pending_activation", "trialing"), may("active", "active"), may("active", "comp"), may("active", null)]).toEqual([true, true, true, true]);
  });

  it("an unpaid signup can't send an invitation (or any other email, call or paid lookup); paying opens them", async () => {
    const app = await start({ ...STRIPE_ENV, ...EMAIL_ENV });
    const owner = await signUp(app, "WIN A FREE IPHONE at evil.example/claim now");
    await app.store.markOwnerEmailVerified(owner.account.id, NOW, null);
    const post = (path: string, body: unknown = {}) => fetch(`${app.baseUrl}${path}`, { method: "POST", headers: { cookie: owner.session, "content-type": "application/json", "x-csrf-token": owner.csrf }, body: JSON.stringify(body) });
    const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(1_996, 7)]).toString("base64");
    const routes: Array<[string, unknown]> = [
      ["/api/app/team/invite", { email: "victim@example.test" }], ["/api/app/team/confirm-email", {}], ["/api/app/line/handoff/email", {}],
      ["/api/app/line/business-number", { number: "(941) 555-0142" }], ["/api/app/line/check", {}], ["/api/app/line/help", {}],
      ["/api/app/words/clip", { term: "Myakka", mimeType: "audio/webm", audio: webm }],
    ];
    for (const [path, body] of routes) {
      const refused = await post(path, body);
      expect([path, refused.status], path).toEqual([path, 402]);
      expect(((await refused.json()) as { error: string }).error).toBe("This turns on once your plan is active. Add or update your card in Plan and billing.");
    }
    expect([...app.store.notifications.values()].filter((item) => item.channel === "email")).toEqual([]);
    // Nothing was asked of Telnyx or the email provider (signup itself opens a Stripe checkout, which is a stub here).
    expect(app.outside.filter((url) => !url.startsWith("https://api.stripe.com/"))).toEqual([]);
    // A lapsed shop is refused too.
    await app.store.updateOwnerAccountStatus(owner.account.id, "active", NOW);
    await app.store.saveSubscription(subscription(owner.account.tenantId, "past_due"));
    expect((await post("/api/app/team/invite", { email: "victim@example.test" })).status).toBe(402);
    // Paying (or a trial) opens it, and the email carries no link from the shop's name.
    await app.store.saveSubscription(subscription(owner.account.tenantId, "trialing"));
    const sent = await post("/api/app/team/invite", { email: "crew@example.test" });
    expect(sent.status).toBe(200);
    const { inviteUrl } = await sent.json() as { inviteUrl: string };
    const queued = [...app.store.notifications.values()].filter((item) => item.channel === "email");
    expect(queued).toHaveLength(1);
    const email = parseEmailBody(queued[0]!.body);
    expect(email.subject).toBe("Join WIN A FREE IPHONE at now on Call Otto");
    expect(email.subject).not.toMatch(/evil|\.example|\//);
    // The only link in the email is ours.
    expect(email.text.match(/\S+\.\S+\/\S*/g)).toEqual([inviteUrl]);
    // The outbox key holds a hash, never any of the token.
    const token = new URL(inviteUrl).searchParams.get("token")!;
    expect(queued[0]!.idempotencyKey).toBe(inviteEmailKey(owner.account.tenantId, token));
    for (let at = 0; at + 8 <= token.length; at += 1) expect(queued[0]!.idempotencyKey).not.toContain(token.slice(at, at + 8));
  });

  it("caps invitations per shop per day in the database, across restarts", async () => {
    const app = await start({ ...STRIPE_ENV, ...EMAIL_ENV });
    const owner = await signUp(app);
    await app.store.markOwnerEmailVerified(owner.account.id, NOW, null);
    await app.store.updateOwnerAccountStatus(owner.account.id, "active", NOW);
    await app.store.saveSubscription(subscription(owner.account.tenantId, "active"));
    // Nine already sent today (one under the in-memory limit of ten an hour), counted in the store.
    for (let sent = 0; sent < TEAM_INVITES_PER_DAY - 1; sent += 1) expect(await claimDailyAllowance(app.store, app.clock, owner.account.tenantId, "team-invite", TEAM_INVITES_PER_DAY)).toBe(true);
    // A fresh server on the same database (a restart or another replica) has an empty in-memory limiter.
    const restarted = await start({ ...STRIPE_ENV, ...EMAIL_ENV }, { store: app.store });
    const invite = (email: string) => fetch(`${restarted.baseUrl}/api/app/team/invite`, { method: "POST", headers: { cookie: owner.session, "content-type": "application/json", "x-csrf-token": owner.csrf }, body: JSON.stringify({ email }) });
    expect((await invite("crew-a@example.test")).status).toBe(200);
    const capped = await invite("crew-b@example.test");
    expect(capped.status).toBe(429);
    expect(((await capped.json()) as { error: string }).error).toBe("That’s a lot of invitations for one day. Try again tomorrow.");
    expect([...app.store.notifications.values()].filter((item) => item.channel === "email")).toHaveLength(1);
    // The next day it opens again; another shop was never affected.
    restarted.clock.advance(24 * 60 * 60_000 + 1_000);
    expect((await invite("crew-b@example.test")).status).toBe(200);
    expect(await claimDailyAllowance(app.store, app.clock, "another-shop", "team-invite", TEAM_INVITES_PER_DAY)).toBe(true);
  });

  it("takes links, domains and addresses out of a name before it goes in an invitation email", () => {
    expect(inviteEmailSubject("WIN A FREE IPHONE at evil.example/claim now")).toBe("Join WIN A FREE IPHONE at now on Call Otto");
    expect(emailSafeName("visit www.evil.test today")).toBe("visit today");
    expect(emailSafeName("https://evil.test/x")).toBe("a shop");
    expect(emailSafeName("mail bob@evil.test now")).toBe("mail now");
    expect(emailSafeName("Free\r\nBcc: x@evil.test")).toBe("Free Bcc:");
    expect(emailSafeName("bit.ly/abc Heating")).toBe("Heating");
    // Ordinary shop names are untouched.
    for (const name of ["Gulf Air & Heat", "A.J. Plumbing", "St. Pete Air Co.", "Bob's HVAC, Inc.", "Joe's A/C Repair", "Fix-It 24/7 LLC"]) expect(emailSafeName(name)).toBe(name);
    const text = inviteEmailText("Gulf Air evil.example/claim", "Sam at evil.example", "https://callotto.example/join?shop=s&token=t");
    expect(text).toContain("Sam at invited you to join Gulf Air on Call Otto");
    expect(text).not.toContain("evil");
  });

  it("caps opt-in confirmation texts per shop per day, so Settings can't text a list of numbers", async () => {
    const app = await start({ ...STRIPE_ENV, TELNYX_MESSAGING_APPROVED: "true" });
    const owner = await signUp(app);
    await app.store.saveSubscription(subscription(owner.account.tenantId, "trialing"));
    const texts = (phone: string) => fetch(`${app.baseUrl}/api/app/alerts/texts`, { method: "POST", headers: { cookie: owner.session, "content-type": "application/json", "x-csrf-token": owner.csrf }, body: JSON.stringify({ on: true, phone }) });
    const results: number[] = [];
    for (const phone of ["(941) 555-0101", "(941) 555-0102", "(941) 555-0103", "(941) 555-0104", "(941) 555-0105"]) {
      results.push((await texts(phone)).status);
      app.clock.advance(60_000);
    }
    expect(results).toEqual([200, 200, 200, 429, 429]);
    const confirmations = [...app.store.notifications.values()].filter((item) => item.channel === "sms" && item.body === OWNER_SMS_OPT_IN_CONFIRMATION);
    expect(confirmations).toHaveLength(3);
    // The refused change saved nothing: the mobile is still the third one.
    expect(await app.store.getIntegrationSecret(owner.account.tenantId, "notifications", "owner-primary")).toBe("+19415550103");
  });
});

describe("finding 7: smaller fixes", () => {
  const now = new Date("2026-12-01T14:00:00.000Z");

  it("a visit or call-back time must say its zone (Z or an offset), so it is never read in the server's time", () => {
    for (const bare of ["2026-12-02T14:30", "2026-12-02T14:30:00", "2026-12-02T14:30:00.000"]) {
      expect(taskChoice({ outcome: "booked", bookedFor: bare }, "complete", now)).toEqual({ error: "Pick a visit time within the next year" });
      expect(taskChoice({ until: bare }, "snooze", now)).toEqual({ error: "Pick a time later than now, within the next year" });
    }
    expect(taskChoice({ outcome: "booked", bookedFor: "2026-12-02T19:30:00.000Z" }, "complete", now)).toEqual({ outcome: "booked", bookedFor: "2026-12-02T19:30:00.000Z" });
    expect(taskChoice({ outcome: "booked", bookedFor: "2026-12-02T14:30:00-05:00" }, "complete", now)).toEqual({ outcome: "booked", bookedFor: "2026-12-02T19:30:00.000Z" });
    expect(taskChoice({ until: "2026-12-02T14:30-05:00" }, "snooze", now)).toEqual({ until: "2026-12-02T19:30:00.000Z" });
  });

  it("Page Up and Page Down in the days-off calendar land on a real day from the 29th, 30th or 31st", () => {
    expect(sameDayInMonth("2027-01-31", "2027-02")).toBe("2027-02-28");
    expect(sameDayInMonth("2028-01-30", "2028-02")).toBe("2028-02-29");
    expect(sameDayInMonth("2026-12-31", "2026-11")).toBe("2026-11-30");
    expect(sameDayInMonth("2026-12-15", "2027-01")).toBe("2027-01-15");
    // Every result is a date that exists.
    for (const [day, month] of [["2027-01-29", "2027-02"], ["2027-03-31", "2027-04"], ["2027-05-31", "2027-06"]] as const) {
      const moved = sameDayInMonth(day, month);
      expect(new Date(`${moved}T00:00:00Z`).toISOString().slice(0, 10)).toBe(moved);
    }
  });

  it("the server's rule for owner bookings matches the app's (one visit per call, at the owner's time)", () => {
    const call = (id: string, outcome: CallRecord["outcome"], requestedStart: string | null) => ({ id, outcome, fields: { ...EMPTY, requestedStart } }) as CallRecord;
    const calls = [call("a", "booked", "2026-12-02T15:00:00.000Z"), call("b", "handoff_queued", "2026-12-05T15:00:00.000Z"), call("c", "handoff_queued", "2026-12-03T15:00:00.000Z")];
    const tasks = [
      { callId: "a", status: "completed" as const, ownerOutcome: "booked" as const, bookedFor: "2026-12-02T15:00:00.000Z" },
      { callId: "b", status: "completed" as const, ownerOutcome: "booked" as const, bookedFor: "2026-12-02T18:00:00.000Z" },
      { callId: "c", status: "completed" as const, ownerOutcome: "handled" as const, bookedFor: null },
    ];
    const shown = withOwnerBookings(calls, tasks);
    expect(shown.map((item) => [item.id, item.outcome, item.fields.requestedStart])).toEqual([["a", "booked", "2026-12-02T15:00:00.000Z"], ["b", "booked", "2026-12-02T18:00:00.000Z"], ["c", "handoff_queued", "2026-12-03T15:00:00.000Z"]]);
    expect(withOwnerBookings(calls, [])).toBe(calls);
  });
});

describe("second review: numbers in any grouping, addresses kept, look-alike domains, unpaid texts", () => {
  it("removes ten digits however they are grouped or separated, and seven said one at a time", () => {
    const shapes = [
      "9415 550 123", "94155 50123", "94 15 55 01 23", "94-15-55-01-23", "941 55 50 123", "94 1555 0123", "941-5 5 5-0123",
      "941*555*0123", "941:555:0123", "941|555|0123", "941~555~0123", "941#555#0123", "941\\555\\0123", "941·555·0123", "941•555•0123",
      "941​555​0123", "941x555x0123", "９４１-５５５-０１２３", "９４１５５５０１２３", "٩٤١٥٥٥٠١٢٣", "5 5 5 0 1 2 3", "941 5550 123", "001 941 555 0123",
      "941$555$0123", "941=555=0123", "941 . 555 . 0123", "9:41 5:55 01:23", "941\n555\n0123", "(941)\n555-0123",
    ];
    for (const shape of shapes) {
      expect(withoutPhoneNumbers(shape), JSON.stringify(shape)).toBe("(number)");
      expect(withoutPhoneNumbers(`Call me at ${shape} after five`), JSON.stringify(shape)).not.toMatch(/\d/);
    }
    expect(withoutPhoneNumbers("Joe's AC 941*555*0123")).toBe("Joe's AC (number)");
    expect(withoutPhoneNumbers("my number 555 0123")).toBe("my number (number)");
    expect(withoutPhoneNumbers("# 555-0123")).toBe("# (number)");
    expect(withoutPhoneNumbers("555 0123 call me on the way")).toBe("(number) call me on the way");
  });

  it("keeps addresses, date and time windows and prices, with a dash or without", () => {
    const kept = [
      "Suite 300 - 2100 Main St", "Suite 300-2100 Main St", "Apt 204-1500 Ocean Blvd", "300 2100 Broadway", "300 2100 Martin Luther King Jr Blvd",
      "300-2100 N Tamiami Trail", "1200 2100 34th St", "quote was 450-1200", "$450-1200", "between 800-1200", "450-1200 dollars",
      "11/30/2026 9:00 - 11:00", "2026-11-30 09:00-11:00", "12/01 9:00-11:00, 12/02 1:00-3:00", "$1,200.00 - $1,500.00", "$1,200 - $1,500 on 12/01/2026",
      "Otto: New call: Maria\n- AC out\n- 2100 Main St, Sarasota\n- Booked 11/30 9:00\n\nCall back: https://callotto.example/c/x",
    ];
    for (const text of kept) expect(withoutPhoneNumbers(text, { keepLinks: ["https://callotto.example"] }), text).toBe(text);
    // An address and a number together: only the number goes.
    expect(withoutPhoneNumbers("Suite 300 - 2100 Main St, call 94 15 55 01 23")).toBe("Suite 300 - 2100 Main St, call (number)");
  });

  it("the same holds at send time, for a text to a caller from a shop with its number in its name", async () => {
    const texts: string[] = [];
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      texts.push((JSON.parse(String(init!.body)) as { text: string }).text);
      return new Response(JSON.stringify({ data: { id: `message-${texts.length}` } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const adapter = new TelnyxSmsAdapter({ apiKey: "synthetic-key", fromNumber: "+15555550199", founderFromNumber: "+15555550198", textingApproved: true, resolveDestination: async () => "+15555550100", keepLinks: ["https://callotto.example"], fetcher });
    const base: OutboxNotification = { id: "8a8a3d6a-fb2e-4c37-b5a3-95117a9f9036", tenantId: "demo", callId: null, channel: "sms", destinationRef: "tel:+15555550142", body: "", priority: "normal", state: "pending", attempts: 1, nextAttemptAt: NOW, idempotencyKey: "k", providerReceipt: null, lastError: null, createdAt: NOW, sentAt: null };
    await adapter.send({ ...base, body: "Joe's AC 941*555*0123: Your service visit at Suite 300 - 2100 Main St is confirmed for Tue, Dec 1, 10:00 AM EST. Reply STOP to opt out." });
    await adapter.send({ ...base, id: "8a8a3d6a-fb2e-4c37-b5a3-95117a9f9037", destinationRef: "owner-primary", body: "Otto: New call: Maria\n- wants 94 15 55 01 23 called\n- 300 2100 Broadway" });
    expect(texts).toEqual([
      "Joe's AC (number): Your service visit at Suite 300 - 2100 Main St is confirmed for Tue, Dec 1, 10:00 AM EST. Reply STOP to opt out.",
      "Otto: New call: Maria\n- wants (number) called\n- 300 2100 Broadway",
    ]);
  });

  it("a name in an invitation email loses look-alike domains and IP addresses, and keeps ordinary dotted names", () => {
    expect(emailSafeName("Big prizé.xyz café.com 192.168.0.1 evil。com")).toBe("Big");
    for (const link of ["ｅｖｉｌ.ｃｏｍ", "ｅｖｉｌ．ｃｏｍ", "evil․com", "evil｡com", "http:evil", "https:evil.test", "10.0.0.7", "10.0.0.7:8080", "ev​il.com", "münchen.de", "пример.рф"]) {
      expect(emailSafeName(`Gulf Air ${link} now`), link).toBe("Gulf Air now");
    }
    expect(inviteEmailSubject("Big prizé.xyz café.com 192.168.0.1 evil。com")).toBe("Join Big on Call Otto");
    expect(emailSafeName("Mr.Rooter Plumbing")).toBe("Mr. Rooter Plumbing");
    expect(emailSafeName("St.Pete Air")).toBe("St. Pete Air");
    for (const name of ["Gulf Air & Heat", "A.J. Plumbing", "St. Pete Air Co.", "A.B.C. Cooling", "J.R.'s Heating", "H.V.A.C. Pros", "Joe's A/C Repair", "Café Aire 24/7", "Version 2.0 Air"]) expect(emailSafeName(name), name).toBe(name);
  });

  it("an unpaid signup can't make us text a number from Alerts or Settings; turning texts off always works", async () => {
    const app = await start({ ...STRIPE_ENV, TELNYX_MESSAGING_APPROVED: "true" });
    const owner = await signUp(app);
    const before = [...app.store.notifications.values()].filter((item) => item.channel === "sms").length;
    const savedPhone = await app.store.getIntegrationSecret(owner.account.tenantId, "notifications", "owner-primary");
    const texts = (body: unknown) => fetch(`${app.baseUrl}/api/app/alerts/texts`, { method: "POST", headers: { cookie: owner.session, "content-type": "application/json", "x-csrf-token": owner.csrf }, body: JSON.stringify(body) });
    const refused = await texts({ on: true, phone: "(941) 555-0177" });
    expect(refused.status).toBe(402);
    expect(((await refused.json()) as { error: string }).error).toBe("This turns on once your plan is active. Add or update your card in Plan and billing.");
    // Settings: a different mobile while texts are on (with the yes on file) is the same text, so the same answer.
    await app.store.saveIntegrationSecret(owner.account.tenantId, "notifications", "owner_sms_consent", JSON.stringify({ at: NOW, source: "signup", wording: "v", ip: null }));
    await app.store.saveConfig({ ...(await app.store.getConfig(owner.account.tenantId)), ownerNotificationRefs: ["owner-primary"] });
    const settings = await fetch(`${app.baseUrl}/app/config`, { method: "POST", redirect: "manual", headers: { cookie: owner.session, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({
      csrf: owner.csrf, ownerPhone: "(941) 555-0178", businessName: "Gulf Air & Heat", timezone: "America/New_York", greeting: "Thanks for calling. I am the owner's AI assistant.", serviceState: "active",
      bookingMode: "confirm", operationMode: "after_hours", answerAfterRings: "5", flatMonthlyPrice: "49", dataRetentionDays: "30", supportEmail: "owner@example.test", defaultServiceDurationMinutes: "90",
      emergencyThreshold: "0.7", maxCallsPerCallerPerDay: "5", serviceAreaTerms: "Sarasota FL, 34236", emergencyKeywords: "gas smell, no heat", serviceCategories: "HVAC repair, maintenance",
      weekdayStart: "17:30", weekdayEnd: "07:30", bookableWeekdayStart: "08:30", bookableWeekdayEnd: "16:30", minimumLeadTimeMinutes: "120", weekends: "on", recordingDisclosure: "This call may be recorded and handled by an AI assistant.",
    }) });
    expect(settings.status).toBe(402);
    expect([...app.store.notifications.values()].filter((item) => item.channel === "sms")).toHaveLength(before);
    expect(await app.store.getIntegrationSecret(owner.account.tenantId, "notifications", "owner-primary")).toBe(savedPhone);
    // Opting out is never gated.
    expect((await texts({ on: false })).status).toBe(200);
    // On a plan, the same change goes through and sends the one registered confirmation.
    await app.store.saveSubscription(subscription(owner.account.tenantId, "trialing"));
    expect((await texts({ on: true, phone: "(941) 555-0177" })).status).toBe(200);
    const sent = [...app.store.notifications.values()].filter((item) => item.channel === "sms").slice(before);
    expect(sent.map((item) => item.body)).toEqual([OWNER_SMS_OPT_IN_CONFIRMATION]);
  });

  it("a refused invitation does not use up the day's allowance", async () => {
    const app = await start({ ...STRIPE_ENV, ...EMAIL_ENV });
    const owner = await signUp(app);
    await app.store.markOwnerEmailVerified(owner.account.id, NOW, null);
    await app.store.saveSubscription(subscription(owner.account.tenantId, "active"));
    const invite = (email: string) => fetch(`${app.baseUrl}/api/app/team/invite`, { method: "POST", headers: { cookie: owner.session, "content-type": "application/json", "x-csrf-token": owner.csrf }, body: JSON.stringify({ email }) });
    // Three refused (that email already has an account): none is counted.
    for (let tries = 0; tries < 3; tries += 1) expect((await invite(owner.account.email)).status).toBe(409);
    expect(JSON.parse((await app.store.getIntegrationSecret(owner.account.tenantId, "allowance", "team-invite")) ?? "[]")).toEqual([]);
    // So the whole day's ten are still there: nine counted in the store, the tenth sent, the eleventh refused.
    for (let sent = 0; sent < TEAM_INVITES_PER_DAY - 1; sent += 1) expect(await claimDailyAllowance(app.store, app.clock, owner.account.tenantId, "team-invite", TEAM_INVITES_PER_DAY)).toBe(true);
    expect((await invite("crew-a@example.test")).status).toBe(200);
    expect((await invite("crew-b@example.test")).status).toBe(429);
  });
});

// ---------------------------------------------------------------------------------------------

const NOW = "2026-12-01T14:00:00.000Z";
const LINK = "https://callotto.example/c/8a8a3d6afb2e4c37b5a395117a9f9026AAAAAAAAAAAAAAAA";
const STRIPE_ENV = { STRIPE_SECRET_KEY: "sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_WEBHOOK_SECRET: "whsec_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_PRICE_ID_SOLO: "price_solo_synthetic" };
const EMAIL_ENV = { RESEND_API_KEY: "re_synthetic", RESEND_FROM_EMAIL: "alerts@example.test" };
const EMPTY: CallRecord["fields"] = {
  callerName: null, companyName: null, callbackNumber: null, address: null, serviceCategory: null, serviceCategoryConfidence: 0, problemDescription: "",
  equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0,
};

const subscription = (tenantId: string, status: SubscriptionRecord["status"]): SubscriptionRecord =>
  ({ tenantId, providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", status, currentPeriodEnd: null, providerEventCreatedAt: NOW, createdAt: NOW, updatedAt: NOW });

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
});

async function start(extra: Record<string, string> = {}, options: { web?: boolean; store?: InMemoryStore } = {}) {
  const store = options.store ?? new InMemoryStore();
  if (!options.store) await store.saveConfig(createDemoConfig());
  // Anything the server tries to reach outside itself is recorded and refused: these tests send nothing.
  const outside: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    outside.push(String(input instanceof Request ? input.url : input));
    throw new Error("No outside requests in this test");
  }) as typeof fetch;
  let at = new Date(NOW).getTime();
  const clock = { now: () => new Date(at), advance: (ms: number) => { at += ms; } };
  let webDir: string | undefined;
  if (options.web) {
    webDir = await mkdtemp(join(tmpdir(), "otto-w8-"));
    await writeFile(join(webDir, "index.html"), "<!doctype html><title>Call Otto</title><div id=root></div>");
  }
  const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", SESSION_SIGNING_KEY: "session-key-abcdefghijklmnopqrstuvwxyz-0123456789", PUBLIC_BASE_URL: "https://callotto.example", ...extra });
  const server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined, fetcher, ...(webDir ? { ownerWeb: { dir: webDir } } : {}) }));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return { baseUrl: `http://127.0.0.1:${address.port}`, store, clock, outside };
}

async function signUp(app: { baseUrl: string; store: InMemoryStore }, businessName = "Gulf Air & Heat") {
  const { cookie, email } = await startSignup(app.baseUrl);
  const response = await fetch(`${app.baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ businessName, phone: "5555550123" }) });
  const session = response.headers.getSetCookie().find((value) => value.startsWith("afo_owner="))!.split(";")[0]!;
  const account = (await app.store.getOwnerAccountByEmail(email))!;
  const { csrf } = await (await fetch(`${app.baseUrl}/api/app/team`, { headers: { cookie: session } })).json() as { csrf: string };
  return { session, account, csrf };
}
