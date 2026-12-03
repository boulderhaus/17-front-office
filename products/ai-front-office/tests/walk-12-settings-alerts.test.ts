import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { MAX_DAYS_OFF } from "../src/domain/days-off.js";
import type { CallRecord, OutboxNotification } from "../src/domain/models.js";
import { createRequestHandler } from "../src/http/app.js";
import { apiSettings, mergedSettingsForm, sentAlerts, settingsUpdate } from "../src/http/owner-api-model.js";
import { buildAlerts } from "../web/src/lib/alerts.js";
import { afterSave, applyDraft, draftOf, rebase, sameValue, settingsChanges } from "../web/src/lib/settings-draft.js";

const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");
const NOW = new Date("2026-11-30T15:00:00.000Z");

describe("walk 12, W1: a Settings save never puts back an old way of answering calls", () => {
  let server: Server;
  let baseUrl: string;
  let store: InMemoryStore;

  beforeEach(async () => {
    store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "http://127.0.0.1:8787", TELNYX_API_KEY: "synthetic" });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => NOW }, integrations: { Demo: true }, logger: () => undefined, fetcher: (input, init) => globalThis.fetch(input, init) }));
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });
  afterEach(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  async function owner() {
    const email = `owner-${randomUUID().slice(0, 8)}@synthetic.example`;
    const response = await fetch(`${baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phone: "5555550123", businessName: "Synthetic Air", email, password: "long-password-for-tests", consent: "yes" }) });
    expect(response.status).toBe(303);
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    const tenantId = (await store.getOwnerAccountByEmail(email))!.tenantId;
    const read = async () => await (await fetch(`${baseUrl}/api/app/settings`, { headers: { cookie } })).json() as { csrf: string; version: string; values: Record<string, string | boolean> };
    const first = await read();
    const put = (body: unknown) => fetch(`${baseUrl}/api/app/settings`, { method: "PUT", headers: { cookie, "content-type": "application/json", "x-csrf-token": first.csrf }, body: JSON.stringify(body) });
    return { cookie, tenantId, read, put };
  }

  it("load settings on ring first, change it elsewhere, save Days off from the old page: the mode stays", async () => {
    const shop = await owner();
    await store.saveConfig({ ...await store.getConfig(shop.tenantId), operationMode: "overflow", answerAfterRings: 3 });
    // The Settings page loads: "Ring my phone first", 3 rings.
    const stale = await shop.read();
    expect(stale.values.operationMode).toBe("overflow");
    // Elsewhere (the forwarding card, another tab), the shop moves to every call, 4 rings.
    await store.saveConfig({ ...await store.getConfig(shop.tenantId), operationMode: "always", answerAfterRings: 4 });
    // The old page saves Days off the way the app does now: only what changed.
    const partial = await shop.put({ daysOff: "2026-12-24", changedFrom: { daysOff: "" }, version: stale.version });
    expect(partial.status).toBe(200);
    let config = await store.getConfig(shop.tenantId);
    expect(config.operationMode).toBe("always");
    expect(config.answerAfterRings).toBe(4);
    expect(config.daysOff).toEqual([{ start: "2026-12-24", end: "2026-12-24" }]);
    // And the way an app tab from before this fix does: every field, the old mode and ring time included.
    const whole = await shop.put({ ...stale.values, daysOff: "2026-12-24\n2026-12-31" });
    expect(whole.status).toBe(200);
    config = await store.getConfig(shop.tenantId);
    expect(config.operationMode).toBe("always");
    expect(config.answerAfterRings).toBe(4);
    expect(config.daysOff).toHaveLength(2);
    // A change the owner made on this page says what it changed, and it is saved.
    const chosen = await shop.put({ operationMode: "overflow", answerAfterRings: "5", changedFrom: { operationMode: "always", answerAfterRings: "4" } });
    expect(chosen.status).toBe(200);
    config = await store.getConfig(shop.tenantId);
    expect(config.operationMode).toBe("overflow");
    expect(config.answerAfterRings).toBe(5);
  });

  it("a field the save leaves out keeps its saved value, and every save gives a new version", async () => {
    const shop = await owner();
    const before = await shop.read();
    const saved = await shop.put({ greeting: "Thanks for calling Synthetic Air. How can I help?", changedFrom: { greeting: before.values.greeting } });
    expect(saved.status).toBe(200);
    const after = await saved.json() as { version: string; values: Record<string, string | boolean> };
    expect(after.values.greeting).toBe("Thanks for calling Synthetic Air. How can I help?");
    for (const key of Object.keys(before.values)) if (key !== "greeting") expect(after.values[key], key).toEqual(before.values[key]);
    expect(after.version).not.toBe(before.version);
    // Saved anywhere else (the forwarding card writes the same config): the version moves again.
    await store.saveConfig({ ...await store.getConfig(shop.tenantId), operationMode: "overflow" });
    expect((await shop.read()).version).not.toBe(after.version);
    // Reading never changes it.
    const quiet = (await shop.read()).version;
    expect((await shop.read()).version).toBe(quiet);
    // Bad input is still refused.
    expect((await shop.put({ weekdayStart: "25:99" })).status).toBe(400);
    expect((await shop.put({ greeting: "x", changedFrom: ["greeting"] })).status).toBe(400);
  });

  it("merges a partial save on top of what is saved now", () => {
    const saved = apiSettings({ ...createDemoConfig(), operationMode: "overflow", answerAfterRings: 3 }, NOW);
    const form = mergedSettingsForm(saved, settingsUpdate({ ...saved, operationMode: "always", answerAfterRings: "6", businessName: "Renamed" }));
    expect(form.get("operationMode")).toBe("overflow");
    expect(form.get("answerAfterRings")).toBe("3");
    expect(form.get("businessName")).toBe("Renamed");
    const named = mergedSettingsForm(saved, settingsUpdate({ operationMode: "always", changedFrom: { operationMode: "overflow" } }));
    expect(named.get("operationMode")).toBe("always");
    expect(named.get("greeting")).toBe(saved.greeting);
    expect(() => settingsUpdate({ stepAskAddress: "on" })).toThrow();
  });

  it("the page sends only what changed, and a draft from before a save elsewhere never comes back", () => {
    const saved = { operationMode: "overflow", daysOff: "", greeting: "Hi" };
    expect(settingsChanges(saved, saved)).toBeNull();
    expect(settingsChanges({ ...saved, daysOff: "2026-12-24" }, saved)).toEqual({ fields: { daysOff: "2026-12-24" }, changedFrom: { daysOff: "" } });
    // A draft taken while the page showed "every call" (changed from ring first)...
    const draft = draftOf({ ...saved, operationMode: "always" }, saved, "r5")!;
    // ...comes back after a reload only while nothing was saved since.
    expect(applyDraft(saved, draft, "r5").operationMode).toBe("always");
    // The forwarding card saved since (even back to the same value): the draft is gone, the server's choice shows.
    expect(applyDraft(saved, draft, "r7")).toEqual(saved);
    // A draft from before drafts carried a version is never trusted.
    expect(applyDraft(saved, { changes: draft.changes, from: draft.from }, "r5")).toEqual(saved);
    const area = web("pages/settings.tsx");
    expect(area).toContain("body: { ...changes.fields, changedFrom: changes.changedFrom, version: settings.data!.version }");
    expect(area).not.toContain('method: "PUT", body: values');
    expect(area).not.toContain("{ ...base, [name]: value }");
  });
});

describe("walk 12, W2 and W4: newer saved values never throw away an unsaved edit, or paint over it", () => {
  it("a plan change (or the page coming back into view) keeps the unsaved day off", () => {
    const before = { daysOff: "2026-11-30..2026-12-05\n2026-12-08..2026-12-17\n2026-12-23..2026-12-24", greeting: "Hi", operationMode: "overflow" };
    const editing = { ...before, daysOff: `${before.daysOff}\n2026-12-30..2026-12-31` };
    // The plan change reloads settings: the same saved values, a new copy.
    expect(rebase(editing, before, { ...before })).toEqual(editing);
    // Another phone changed the greeting meanwhile: that shows, and the day off stays.
    expect(rebase(editing, before, { ...before, greeting: "Hello" })).toEqual({ ...editing, greeting: "Hello" });
    // The mode changed on the forwarding card: the server's mode wins over the page's old copy.
    expect(rebase({ ...editing, operationMode: "always" }, before, { ...before, operationMode: "always" }).operationMode).toBe("always");
    expect(rebase(before, before, { ...before, operationMode: "always" }).operationMode).toBe("always");
  });

  it("after a save, what it sent shows as the server wrote it, and edits made meanwhile stay", () => {
    const before = { daysOff: "", greeting: "Hi", serviceAreaTerms: "Springfield IL" };
    const sent = { serviceAreaTerms: "Springfield IL,62701" };
    const meanwhile = { ...before, ...sent, greeting: "Hello" };
    expect(afterSave(meanwhile, before, sent, { ...before, serviceAreaTerms: "Springfield IL, 62701" })).toEqual({ daysOff: "", greeting: "Hello", serviceAreaTerms: "Springfield IL, 62701" });
  });

  it("the settings area rebases every newer copy, refreshes when it comes back into view, and shows nothing until loaded", () => {
    const area = web("pages/settings.tsx");
    expect(area).toContain("sent ? afterSave(current, before, sent, fresh) : rebase(current, before, fresh)");
    expect(area).toContain('document.addEventListener("visibilitychange", refresh)');
    // A read already on its way when a save starts is dropped, never painted over the save.
    expect(area).toContain("if (ticket !== refreshes.current) return");
    expect(area.match(/refreshes\.current\+\+/g)).toHaveLength(2);
    expect(area).toContain("!context ? <div className=\"grid gap-3\">");
    // The Plan page's reload goes through the same path: it never sets the form straight from the server.
    expect(area).not.toContain("setValues(next.values)");
    expect(area).not.toContain("setValues(first ?");
  });
});

describe("walk 12, W3: the Save bar shows only for a real change, and never over the field being typed in", () => {
  it("the same words in another order is no change", () => {
    expect(sameValue("serviceCategories", "Plumbing repair, Drain cleaning", "Drain cleaning, Plumbing repair")).toBe(true);
    expect(sameValue("emergencyKeywords", "burst pipe, flooding", "flooding, burst pipe,")).toBe(true);
    expect(sameValue("serviceCategories", "Plumbing repair", "Plumbing repair, Septic")).toBe(false);
    // Lines the owner orders (prices, questions) do change with their order.
    expect(sameValue("priceSnippets", "A: 1\nB: 2", "B: 2\nA: 1")).toBe(false);
    expect(draftOf({ serviceCategories: "B, A" }, { serviceCategories: "A, B" })).toBeNull();
  });

  it("the phone's bar steps aside while the keyboard is up", () => {
    const area = web("pages/settings.tsx");
    expect(area).toContain("dirty: Object.keys(values).some((key) => !sameValue(key, values[key], saved[key]))");
    expect(area).toContain("{dirty && !keyboardUp && (");
    expect(area).toContain('window.matchMedia?.("(pointer: coarse)")');
  });
});

describe("walk 12, W4: many single days off save and reload intact", () => {
  let server: Server;
  let baseUrl: string;
  let store: InMemoryStore;
  beforeEach(async () => {
    store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "http://127.0.0.1:8787", TELNYX_API_KEY: "synthetic" });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => NOW }, integrations: { Demo: true }, logger: () => undefined, fetcher: (input, init) => globalThis.fetch(input, init) }));
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });
  afterEach(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  it("the list after save equals the list before, for four ranges and for sixty separate days", async () => {
    const response = await fetch(`${baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phone: "5555550123", businessName: "Synthetic Air", email: "days12@synthetic.example", password: "long-password-for-tests", consent: "yes" }) });
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    const first = await (await fetch(`${baseUrl}/api/app/settings`, { headers: { cookie } })).json() as { csrf: string; values: Record<string, string> };
    const put = (daysOff: string, from: string) => fetch(`${baseUrl}/api/app/settings`, { method: "PUT", headers: { cookie, "content-type": "application/json", "x-csrf-token": first.csrf }, body: JSON.stringify({ daysOff, changedFrom: { daysOff: from } }) });
    const four = "2026-11-30..2026-12-05\n2026-12-08..2026-12-17\n2026-12-23..2026-12-24\n2026-12-30..2026-12-31";
    const saved = await put(four, "");
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { values: Record<string, string> }).values.daysOff).toBe(four);
    const day = (index: number) => new Date(Date.UTC(2026, 11, 1 + index * 2)).toISOString().slice(0, 10);
    const sixty = Array.from({ length: 60 }, (_, index) => day(index)).join("\n");
    expect((await put(sixty, four)).status).toBe(200);
    const reread = await (await fetch(`${baseUrl}/api/app/settings`, { headers: { cookie } })).json() as { values: Record<string, string> };
    expect(reread.values.daysOff).toBe(sixty);
    expect(MAX_DAYS_OFF).toBeGreaterThanOrEqual(100);
  });
});

describe("walk 12, W5: the bell lists the alerts we sent, from the call page's own record", () => {
  const call = (id: string, over: Partial<CallRecord> = {}): CallRecord => ({
    id, tenantId: "t1", providerCallId: `p-${id}`, fromNumber: "+15555550142", fromNumberVerified: false,
    startedAt: "2026-11-30T14:00:00.000Z", endedAt: "2026-11-30T14:02:00.000Z", durationSeconds: 120,
    fields: { callerName: "Jordan Sample", companyName: null, callbackNumber: null, address: null, serviceCategory: null, serviceCategoryConfidence: 0, problemDescription: "Leaky faucet", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9 },
    emergency: null, outcome: "pending_confirmation", transcript: "", recordingUrl: null, consentState: "disclosed", billingDisposition: "billable", qualityFlags: [], createdAt: "2026-11-30T14:00:00.000Z", updatedAt: "2026-11-30T14:02:00.000Z",
    ...over,
  } as CallRecord);
  const note = (callId: string, key: string, over: Partial<OutboxNotification> = {}): OutboxNotification => ({
    id: randomUUID(), tenantId: "t1", callId, channel: "sms", destinationRef: "owner-primary", body: "Otto: New call - Jordan", priority: "normal", state: "delivered",
    attempts: 1, nextAttemptAt: "2026-11-30T14:02:05.000Z", idempotencyKey: key, providerReceipt: null, lastError: null, createdAt: "2026-11-30T14:02:05.000Z", sentAt: "2026-11-30T14:02:06.000Z", ...over,
  });

  it("one row per call and kind, newest first; texts to callers and never-sent copies are not alerts", () => {
    const calls = [call("a"), call("b", { emergency: { score: 0.9, evidence: ["water"], severity: "urgent", emergency: true, immediateInstruction: null } as never }), call("c"), call("d")];
    const alerts = sentAlerts(calls, [
      note("a", "call-summary:a:sms:owner-primary"), note("a", "call-summary:a:push", { channel: "push" }), note("a", "call-summary:a:email", { channel: "email" }),
      note("a", "customer-confirmation:a", { destinationRef: "+15555550142" }),
      note("b", "human-handoff:b:urgent:sms:owner-primary", { priority: "high", sentAt: "2026-11-30T14:01:00.000Z" }), note("b", "call-summary:b:sms:owner-primary", { sentAt: "2026-11-30T14:03:00.000Z" }),
      note("c", "snooze-reminder:task-c:2026-11-30T14:30:00.000Z:sms:owner-primary", { sentAt: "2026-11-30T14:30:00.000Z" }),
      note("d", "call-summary:d:sms:owner-primary", { state: "held" }),
      note("x", "call-summary:x:sms:owner-primary"),
    ]);
    expect(alerts.map((alert) => [alert.callId, alert.kind, alert.at])).toEqual([
      ["c", "reminder", "2026-11-30T14:30:00.000Z"],
      ["b", "urgent", "2026-11-30T14:03:00.000Z"],
      ["a", "call", "2026-11-30T14:02:06.000Z"],
    ]);
    expect(alerts[2]!.call).toEqual({ phone: "+15555550142", outcome: "pending_confirmation", fields: { callerName: "Jordan Sample", problemDescription: "Leaky faucet" } });
  });

  it("a call the dashboard has no row for gets one from the alert we sent; one it has keeps its row", () => {
    const base = { calls: [], tasks: [], nowMs: Date.parse("2026-11-30T15:00:00.000Z") };
    const sent = [
      { callId: "a", kind: "call" as const, at: "2026-11-30T14:02:06.000Z", call: { phone: "+15555550142", outcome: "pending_confirmation", fields: { callerName: "Jordan Sample", problemDescription: "Leaky faucet" } } },
      { callId: "c", kind: "reminder" as const, at: "2026-11-30T14:30:00.000Z", call: { phone: null, outcome: "pending_confirmation", fields: { callerName: null, problemDescription: "" } } },
    ];
    expect(buildAlerts({ ...base, sent }).map((alert) => [alert.kind, alert.title, alert.detail])).toEqual([
      ["reminder", "Reminder: call Unknown caller back", "You said you’d call back"],
      ["call", "New call: Jordan Sample", "Leaky faucet"],
    ]);
    // Without anything sent and nothing open, the bell is still empty.
    expect(buildAlerts(base)).toEqual([]);
    // A call already listed (someone waiting) keeps its own row, with the newer alert time.
    const waiting = buildAlerts({
      calls: [{ id: "a", startedAt: "2026-11-30T14:00:00.000Z", endedAt: "2026-11-30T14:02:00.000Z", durationSeconds: 120, outcome: "pending_confirmation", phone: "+15555550142", fields: { callerName: "Jordan Sample", problemDescription: "Leaky faucet", requestedStart: null }, emergency: null }],
      tasks: [{ callId: "a", status: "open", priority: "normal", dueAt: "2026-11-30T14:15:00.000Z", updatedAt: "2026-11-30T14:02:00.000Z" }],
      nowMs: base.nowMs, sent,
    });
    expect(waiting.filter((alert) => alert.callId === "a")).toEqual([{ kind: "callback", callId: "a", at: "2026-11-30T14:02:06.000Z", title: "Call back Jordan Sample", detail: "Leaky faucet" }]);
    // An urgent alert sent about a call already handled is history: it never hides that caller's newer open call back.
    const handled = { id: "old", startedAt: "2026-11-30T10:00:00.000Z", endedAt: "2026-11-30T10:02:00.000Z", durationSeconds: 120, outcome: "pending_confirmation", phone: "+15555550123", fields: { callerName: "Casey Sample", problemDescription: "", requestedStart: null }, emergency: null };
    const fresh = { ...handled, id: "new", startedAt: "2026-11-30T12:00:00.000Z", endedAt: "2026-11-30T12:02:00.000Z" };
    const both = buildAlerts({
      calls: [fresh, handled],
      tasks: [{ callId: "old", status: "completed", priority: "high", dueAt: handled.endedAt }, { callId: "new", status: "open", priority: "normal", dueAt: fresh.endedAt }],
      nowMs: Date.parse("2026-11-30T13:00:00.000Z"),
      sent: [{ callId: "old", kind: "urgent", at: handled.endedAt, call: handled }],
    });
    expect(both.map((alert) => [alert.callId, alert.kind, alert.detail])).toEqual([["new", "callback", "Wants a call back"], ["old", "urgent", "Urgent call"]]);
    const bell = web("components/app/alerts-bell.tsx");
    expect(bell).toContain('api<{ alerts: SentAlert[] }>("/api/app/alerts")');
  });

  it("GET /api/app/alerts answers from the outbox the call page reads", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "http://127.0.0.1:8787", TELNYX_API_KEY: "synthetic" });
    const server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => NOW }, integrations: { Demo: true }, logger: () => undefined, fetcher: (input, init) => globalThis.fetch(input, init) }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    try {
      const response = await fetch(`${baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phone: "5555550123", businessName: "Synthetic Air", email: "bell@synthetic.example", password: "long-password-for-tests", consent: "yes" }) });
      const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
      const tenantId = (await store.getOwnerAccountByEmail("bell@synthetic.example"))!.tenantId;
      const id = randomUUID();
      await store.saveCall(call(id, { tenantId }));
      await store.enqueueNotification(note(id, `call-summary:${id}:sms:owner-primary`, { tenantId }));
      const detail = await (await fetch(`${baseUrl}/api/app/calls/${id}`, { headers: { cookie } })).json() as { alerts: unknown[] };
      expect(detail.alerts).toEqual([{ priority: "normal", state: "delivered" }]);
      const bell = await (await fetch(`${baseUrl}/api/app/alerts`, { headers: { cookie } })).json() as { alerts: Array<{ callId: string; kind: string }> };
      expect(bell.alerts.map((alert) => [alert.callId, alert.kind])).toEqual([[id, "call"]]);
      expect((await fetch(`${baseUrl}/api/app/alerts`)).status).toBe(401);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("walk 12, W6 to W8", () => {
  it("W6: a bill opens Stripe's invoice page in a new tab; a bare PDF downloads in this tab", () => {
    const bills = web("pages/settings-sections.tsx");
    // A new tab, except in the iPhone app's billing sheet (one window: the bill opens in it and Back returns, walk 12-03).
    expect(bills).toContain('<a href={bill.viewUrl} {...(inSheet ? {} : { target: "_blank" })} rel="noopener noreferrer"');
    expect(bills).toContain("<a href={bill.pdfUrl} aria-label=");
    expect(bills).not.toContain('<a href={bill.pdfUrl} target="_blank"');
    expect(bills).not.toContain("window.open(");
  });

  it("W7: DESIGN.md allows the one iPhone line before the ring-first test, and says why", () => {
    const design = readFileSync(new URL("../docs/DESIGN.md", import.meta.url), "utf8");
    expect(design).toContain("before the ring-first test on an iPhone, one line names the two settings (Live Voicemail off, Screen Unknown Callers: Never)");
    expect(design).toContain("Live Voicemail answers a missed call on the phone itself, so the carrier never forwards it");
  });

  it("W8: Calls says setup has three steps", () => {
    const today = web("pages/today.tsx");
    expect(today).not.toContain("four steps");
    expect(today).toContain("The same three steps as setup's counter");
  });
});
