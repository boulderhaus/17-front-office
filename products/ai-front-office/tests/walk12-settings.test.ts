import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { OWNER_CALL_STOP_PROMPT } from "../src/adapters/telnyx-owner-call.js";
import { renderOwnerSignup } from "../src/admin/render.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { CallRecord } from "../src/domain/models.js";
import { OWNER_CALL_CONSENT_SETTINGS_DETAIL, OWNER_CALL_CONSENT_SIGNUP_LABEL, OWNER_CALL_CONSENT_SIGNUP_VERSION, OWNER_CALL_CONSENT_VERSION, OWNER_CALL_CONSENT_SETTINGS_VERSION } from "../src/domain/owner-call-consent.js";
import { SMS_CONSENT_VERSION } from "../src/admin/footer.js";
import { createRequestHandler } from "../src/http/app.js";
import { callsCsv, callsCsvFileName, callsCsvRange, callsCsvSince, callsInRange } from "../src/http/calls-csv.js";
import type { Clock } from "../src/ports.js";
import { ANYTIME_STEPS, callFlow, STEP_ROWS } from "../web/src/lib/call-steps.js";
import { joinPrice, offeringSample, priceTextFor, splitPrice } from "../web/src/lib/offerings.js";

const source = (file: string): string => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
const between = (text: string, from: string, to: string): string => text.slice(text.indexOf(from), text.indexOf(to, text.indexOf(from)));

describe("walk 12 A1: What Otto does on a call follows the call", () => {
  it("numbers the steps in call order and puts ending a sales call under the flow, any time", () => {
    const labels = callFlow(false).map((node) => (node.kind === "switch" ? node.row.label : node.label));
    expect(labels).not.toContain("End sales calls");
    // The problem and who is calling, then where, then the shop's questions, then times, prices and answers, then the wrap-up.
    expect(labels.indexOf("Name, number and problem")).toBeLessThan(labels.indexOf("Ask for the address"));
    expect(labels.indexOf("Check your service area")).toBeLessThan(labels.indexOf("Your questions"));
    expect(labels.indexOf("Your questions")).toBeLessThan(labels.indexOf("Offer appointment times"));
    expect(labels.indexOf("Offer appointment times")).toBeLessThan(labels.indexOf("Give your prices"));
    expect(labels.at(-1)).toBe("Wrap-up and your alert");
    // Same switches, same saved names: display only.
    expect(ANYTIME_STEPS).toEqual([STEP_ROWS.find((row) => row.field === "stepScreenSalesCalls")]);
    const card = between(source("pages/settings-sections.tsx"), "function CallStepsCard()", "function StepSwitch(");
    expect(card).toContain("Any time on the call");
    expect(card).toContain("ANYTIME_STEPS.map((row) => <StepSwitch key={row.field} row={row} last");
  });
});

describe("walk 12 A2: the emergency phone call sits with the emergency choices", () => {
  it("has its switch in How calls are answered, saved the same way, and only a pointer in Alerts", () => {
    const sections = source("pages/settings-sections.tsx");
    const emergencies = between(sections, "function EmergenciesSection()", "function RingFirstField(");
    expect(emergencies).toContain("{settings.urgentCalls?.available && <EmergencyCallSwitch />}");
    expect(emergencies).toContain('id="urgentCalls" label="Call me about emergencies"');
    expect(emergencies).toContain("toggleUrgentCalls(on)");
    expect(emergencies).toContain("{urgent.disclosure}");
    expect(emergencies).not.toContain("Turn on emergency calls in Alerts.");
    const alerts = between(sections, "export function AlertsSection()", "function HourOptions()");
    expect(alerts).not.toContain('id="urgentCalls"');
    expect(alerts).not.toContain("toggleUrgentCalls");
    expect(alerts).toContain('to="/app/settings/answering#emergency-calls"');
    expect(alerts).toContain("Change it in How calls are answered.");
    // The pointer lands on the switch.
    expect(sections).toContain('id="emergency-calls"');
    expect(between(sections, "export function AnsweringSection()", "<SettingsCard title=\"Answering\">")).toContain('id === "emergency-calls"');
  });
});

describe("walk 12 A3: Your offerings and prices", () => {
  it("names the page for offerings, explains it at the top, and reads offerings first, then answers", () => {
    expect(source("components/app/settings-pages.ts")).toContain('{ id: "answers", title: "Your offerings and prices", icon: MessageSquareQuote }');
    expect(source("pages/settings.tsx")).toContain("What you offer, the price Otto quotes for each, and any notes Otto adds, like “plus parts” or “first visit only”.");
    const page = between(source("pages/settings-sections.tsx"), "export function AnswersSection()", "function OffNote(");
    expect(page.indexOf('title="Offerings"')).toBeLessThan(page.indexOf('title="Answers to common questions"'));
    // Same saved fields as ever.
    expect(page).toContain('name="priceSnippets" columns={["Offering", "Price"]}');
    expect(page).toContain('name="approvedKnowledge"');
  });

  it("keeps notes in the saved words after the price, and reads them back as price and notes", () => {
    expect(joinPrice("$189", "main line extra")).toBe("$189. Main line extra.");
    expect(joinPrice("$189.", "")).toBe("$189");
    expect(joinPrice("$89.50 an hour", "First visit only.")).toBe("$89.50 an hour. First visit only.");
    expect(splitPrice("$189. Main line extra.")).toEqual({ price: "$189", notes: "Main line extra." });
    expect(splitPrice("$89, and it goes toward the repair.")).toEqual({ price: "$89", notes: "and it goes toward the repair." });
    // Money and ranges never split.
    expect(splitPrice("$1,200.50")).toEqual({ price: "$1,200.50", notes: "" });
    expect(splitPrice("$150 - $200")).toEqual({ price: "$150 - $200", notes: "" });
    // Opening a saved row and saving it unchanged never rewords what Otto says.
    expect(priceTextFor("$89, and it goes toward the repair.", "$89", "and it goes toward the repair.")).toBe("$89, and it goes toward the repair.");
    expect(priceTextFor("$89, and it goes toward the repair.", "$99", "and it goes toward the repair.")).toBe("$99. And it goes toward the repair.");
    expect(priceTextFor(null, "$129", "per system")).toBe("$129. Per system.");
  });

  it("shows the example as a sample to fill in and change, never as a saved price", () => {
    expect(offeringSample([])).toMatchObject({ name: "Drain cleaning", price: "$189", notes: "Main line extra" });
    expect(offeringSample(["hvac"]).name).toBe("AC tune-up");
    const pairs = between(source("pages/settings-sections.tsx"), "function SavedPairs(", "function CallerExample(");
    expect(pairs).toContain(">Sample</span>");
    expect(pairs).toContain("Fill in an example");
    expect(pairs).toContain("This is a sample. Change it to yours, then tap Save.");
    // Saving the sample untouched is refused.
    expect(pairs).toContain("if (sample) { setError(\"That’s the sample. Change it to yours first.\"); return }");
    expect(pairs).not.toContain("Start from this example");
  });
});

describe("walk 12 A4: days off are one tap, one day", () => {
  it("has no run mode: a tap turns that one day off or back on", () => {
    const card = between(source("pages/settings-sections.tsx"), "function DaysOffCard", "/* ---------------------------------------------------------------- Plan and billing */");
    expect(card).not.toContain("Several days in a row");
    expect(card).not.toContain("runMode");
    expect(card).not.toContain("anchor");
    expect(card).toContain("apply(toggleDays(picked, [day], today))");
  });
});

describe("walk 12 A5: a waiting invite uses the full width", () => {
  it("puts the email left, when it expires right, and Resend and Cancel as full-size buttons on their own row", () => {
    const row = between(source("pages/team.tsx"), "<li key={invite.email}", "</li>");
    expect(row).toContain("Expires {new Intl.DateTimeFormat");
    expect(row).toContain('<span className="grid grid-cols-2 gap-2 sm:flex">');
    expect(row.match(/size="tap" className="w-full/g)).toHaveLength(2);
    expect(row).not.toContain("-ml-3");
  });
});

describe("walk 12 A6: the export is a calls spreadsheet for a range", () => {
  const zone = "America/New_York";
  const call = (id: string, startedAt: string, extra: Partial<CallRecord> = {}): CallRecord => ({
    id, tenantId: "demo", providerCallId: `v3:${id}`, fromNumber: "+15555550142", fromNumberVerified: true, startedAt, endedAt: startedAt, durationSeconds: 95,
    fields: { callerName: "Pat Example", companyName: null, callbackNumber: "+15555550142", address: "1 Example St", serviceCategory: null, serviceCategoryConfidence: 0, problemDescription: "Leak", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 1 },
    emergency: null, outcome: "handoff_queued", transcript: null, recordingUrl: null, consentState: "disclosed", billingDisposition: "billable", qualityFlags: [], createdAt: startedAt, updatedAt: startedAt, ...extra,
  });

  it("counts the range in the shop's own days", () => {
    // 01:30 UTC on Dec 1 is still Nov 30 in New York.
    const now = new Date("2026-12-01T01:30:00.000Z");
    expect(callsCsvSince("today", now, zone)?.toISOString()).toBe("2026-11-30T05:00:00.000Z");
    expect(callsCsvSince("7d", now, zone)?.toISOString()).toBe("2026-11-24T05:00:00.000Z");
    // Across a month and the clock change (Nov 1): midnight EDT is 04:00 UTC.
    expect(callsCsvSince("30d", now, zone)?.toISOString()).toBe("2026-11-01T04:00:00.000Z");
    expect(callsCsvSince("all", now, zone)).toBeNull();
    const calls = [call("a", "2026-11-30T23:00:00.000Z"), call("b", "2026-11-30T04:59:00.000Z"), call("c", "2026-10-15T12:00:00.000Z")];
    expect(callsInRange(calls, "today", now, zone).map((item) => item.id)).toEqual(["a"]);
    expect(callsInRange(calls, "7d", now, zone).map((item) => item.id)).toEqual(["a", "b"]);
    expect(callsInRange(calls, "all", now, zone)).toHaveLength(3);
    expect(callsCsvRange(null)).toBe("all");
    expect(callsCsvRange("30d")).toBe("30d");
    expect(callsCsvRange("everything")).toBeNull();
    expect(callsCsvFileName(now, "7d", zone)).toBe("call-otto-calls-last-7-days-2026-11-30.csv");
    expect(callsCsvFileName(now, "all", zone)).toBe("call-otto-calls-2026-11-30.csv");
  });

  it("has the booked time and the call's length, in the shop's time zone", () => {
    const booked = call("d", "2026-11-30T15:00:00.000Z", { outcome: "booked", durationSeconds: 125, fields: { ...call("x", "2026-11-30T15:00:00.000Z").fields, requestedStart: "2026-12-02T14:00:00.000Z" } });
    const lines = callsCsv([booked], zone, new Date("2026-11-30T16:00:00.000Z")).replace(/^﻿/, "").trimEnd().split("\r\n");
    expect(lines[0]).toBe('"Date","Caller name","Callback number","Address","Problem","Outcome","Booked time","Duration"');
    expect(lines[1]).toBe('"11/30/2026, 10:00 AM","Pat Example","(555) 555-0142","1 Example St","Leak","Booked","12/02/2026, 9:00 AM","2 min 5 sec"');
  });

  describe("the route", () => {
    let server: Server | undefined;
    afterEach(async () => { await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())); server = undefined; });

    it("filters by the range picked, marks the owner's own bookings, and refuses a range it doesn't know", async () => {
      const store = new InMemoryStore();
      await store.saveConfig(createDemoConfig());
      const clock: Clock = { now: () => new Date("2026-11-30T17:00:00.000Z") };
      const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "http://127.0.0.1:8787" });
      server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined }));
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const base = `http://127.0.0.1:${address.port}`;
      const signup = await fetch(`${base}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Sample Plumbing", email: "owner@walk12.example", password: "long-password-for-tests", phone: "5555550177" }) });
      const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
      const tenantId = (await store.getOwnerAccountByEmail("owner@walk12.example"))!.tenantId;
      await store.saveConfig({ ...await store.getConfig(tenantId), timezone: zone });
      const recent = { ...call("11111111-1111-4111-8111-111111111111", "2026-11-29T15:00:00.000Z"), tenantId };
      await store.saveCall(recent);
      await store.saveCall({ ...call("22222222-2222-4222-8222-222222222222", "2026-10-01T15:00:00.000Z"), tenantId, providerCallId: "v3:old" });
      // The owner closed the recent call as Booked, at a time they picked.
      await store.saveCallbackTask({ id: "33333333-3333-4333-8333-333333333333", tenantId, callId: recent.id, ownerRef: "owner", reason: "callback", priority: "normal", status: "completed", dueAt: recent.startedAt, completedAt: recent.startedAt, completionSource: "owner", ownerOutcome: "booked", bookedFor: "2026-12-03T15:00:00.000Z", createdAt: recent.startedAt, updatedAt: recent.startedAt } as never);
      const get = (range: string | null) => fetch(`${base}/api/app/shops/${tenantId}/calls.csv${range === null ? "" : `?range=${range}`}`, { headers: { cookie } });
      const rows = async (range: string | null) => (await (await get(range)).text()).replace(/^﻿/, "").trimEnd().split("\r\n");
      const week = await get("7d");
      expect(week.status).toBe(200);
      expect(week.headers.get("content-disposition")).toBe('attachment; filename="call-otto-calls-last-7-days-2026-11-30.csv"');
      const weekRows = (await week.text()).replace(/^﻿/, "").trimEnd().split("\r\n");
      expect(weekRows).toHaveLength(2);
      expect(weekRows[1]).toContain('"Booked","12/03/2026, 10:00 AM","1 min 35 sec"');
      expect(await rows("today")).toHaveLength(1);
      expect(await rows("all")).toHaveLength(3);
      // The link the app always had: every call.
      expect(await rows(null)).toHaveLength(3);
      expect((await get("forever")).status).toBe(400);
      // Only calls: no settings in the export.
      expect((await rows("all")).join("\n")).not.toContain("greeting");
    });
  });

  it("offers Today, 7 and 30 days and All time before the download, and no settings file", () => {
    const data = between(source("pages/settings-sections.tsx"), "export function DataSection()", "<SettingsCard title=\"Sign out\">");
    expect(data).toContain("<CallsDownload shopId={settings.shopId} />");
    expect(data).not.toContain("/app/account/export");
    expect(data).not.toContain("Everything in one file");
    const picker = between(source("pages/settings-sections.tsx"), "const CSV_RANGES", "/** Back from a refused delete");
    expect(picker).toContain('[["today", "Today"], ["7d", "Last 7 days"], ["30d", "Last 30 days"], ["all", "All time"]]');
    expect(picker).toContain("calls.csv?range=${range}");
  });
});

describe("walk 12 A7: sign-up's emergency-call line is short", () => {
  const OLD = "Call Otto may call my mobile with an automated voice message when a caller has an emergency. Optional; press 9 to stop.";

  it("keeps who calls, that it's automated, when, and that it's optional, a good deal shorter", () => {
    expect(OWNER_CALL_CONSENT_SIGNUP_LABEL).toBe("Call Otto may call my mobile with an automated alert when a caller has an emergency. Optional.");
    expect(OWNER_CALL_CONSENT_SIGNUP_LABEL.length).toBeLessThan(OLD.length * 0.8);
    expect(OWNER_CALL_CONSENT_SIGNUP_LABEL).not.toContain("press 9");
    // A grant records the new wording's version; the Settings consent and the SMS consent keep theirs.
    expect(OWNER_CALL_CONSENT_SIGNUP_VERSION).toBe("owner-urgent-calls-signup-2026-11-30");
    expect(OWNER_CALL_CONSENT_VERSION).toBe("owner-urgent-calls-2026-11-23b");
    expect(OWNER_CALL_CONSENT_SETTINGS_VERSION).toBe("owner-urgent-calls-settings-2026-12-01");
    expect(SMS_CONSENT_VERSION).toBe("2026-11-23.2");
    // How to stop is still said on the call itself; the Settings switch turns it off.
    expect(OWNER_CALL_STOP_PROMPT).toBe("To stop these calls, press 9.");
    expect(OWNER_CALL_CONSENT_SETTINGS_DETAIL).toBe("Otto calls your mobile with a short automated alert when a caller has an emergency.");
  });

  it("leaves the text opt-in byte for byte as reviewed, right before the shorter line", () => {
    const page = renderOwnerSignup("", {}, { verified: { email: "owner@synthetic.example", provider: "password" } });
    const sms = '<div class="optin"><label class="check"><input name="ownerSmsConsent" type="checkbox" value="yes" ><span>Send me Call Otto account notifications by text (new calls, appointments)—optional</span></label><small>By checking this, you agree to receive SMS account notifications from Call Otto by Dutchworks LLC. Msg frequency varies. Msg &amp; data rates may apply. Reply STOP to opt out, HELP for help. We won’t share mobile info with third parties for marketing. Not required to sign up. <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></small></div>';
    expect(page).toContain(`${sms}<div class="optin"><label class="check"><input name="ownerCallConsent" type="checkbox" value="yes" ><span>${OWNER_CALL_CONSENT_SIGNUP_LABEL}</span></label></div>`);
  });
});
