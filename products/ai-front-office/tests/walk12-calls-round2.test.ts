import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { demoEnvironment } from "../src/config/environment.js";
import { buildCallPath } from "../src/domain/call-path.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { CallbackTask, CallRecord, ToolEvent } from "../src/domain/models.js";
import { withOwnerBookings as serverOwnerBookings } from "../src/domain/task-outcome.js";
import { callsCsv } from "../src/http/calls-csv.js";
import { createRequestHandler } from "../src/http/app.js";
import { apiCall } from "../src/http/owner-api-model.js";
import { buildAlerts } from "../web/src/lib/alerts.js";
import { askedWhen, outcomeWords, statusFacts } from "../web/src/lib/format.js";
import { oneJobPerCaller } from "../web/src/lib/jobs.js";
import { outcomeLabel, withOwnerBookings } from "../web/src/lib/outcome.js";
import { backLabel, laterChoices } from "../web/src/lib/waiting.js";
import type { Clock } from "../src/ports.js";

/** Walk 12 round 2, lane x2: the Calls list, the call page, Jobs, the bell and the spreadsheet. Made-up callers only. */
const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");
const plain = (text: string) => text.replace(/[  ]/g, " ");
const TZ = "America/New_York";
// Monday Nov 30, 9:33 PM in New York.
const NIGHT = Date.parse("2026-12-01T02:33:00.000Z");
const date = (iso: string) => plain(new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso)));

function record(id: string, overrides: Partial<CallRecord> = {}, fields: Partial<CallRecord["fields"]> = {}): CallRecord {
  return {
    id, tenantId: "t1", providerCallId: `v3:${id}`, fromNumber: "+15555550142", fromNumberVerified: false,
    startedAt: "2026-11-30T20:00:00.000Z", endedAt: "2026-11-30T20:02:00.000Z", durationSeconds: 120,
    fields: {
      callerName: "Pat Sample", companyName: null, callbackNumber: "+15555550142", address: "12 Test St, Springfield IL 62701",
      serviceCategory: "HVAC repair", serviceCategoryConfidence: 0.9, problemDescription: "AC not cooling", equipmentDetails: null,
      accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9,
      ...fields,
    },
    emergency: null, outcome: "pending_confirmation", transcript: "Otto: Hi\nCaller: AC not cooling", recordingUrl: null, consentState: "disclosed",
    billingDisposition: "billable", qualityFlags: [], createdAt: "2026-11-30T20:00:00.000Z", updatedAt: "2026-11-30T20:02:00.000Z",
    ...overrides,
  };
}

function task(callId: string, overrides: Partial<CallbackTask> = {}): CallbackTask {
  return {
    id: `task-${callId}`, tenantId: "t1", callId, ownerRef: "owner-primary", reason: "Call back about the job", priority: "normal", status: "open",
    dueAt: "2026-11-30T20:30:00.000Z", completedAt: null, completionSource: null, ownerOutcome: null, bookedFor: null,
    createdAt: "2026-11-30T20:02:00.000Z", updatedAt: "2026-11-30T20:02:00.000Z", ...overrides,
  };
}

describe("D1, P6: one status on the call page and in the spreadsheet", () => {
  const facts = (call: Pick<CallRecord, "outcome"> & { fields: { requestedStart: string | null } }, one: CallbackTask | null) =>
    statusFacts({ call, task: one, nowMs: NIGHT, date, marked: (mark) => outcomeLabel(mark as never) });

  it("shows what the owner marked in place of Otto's result once they close it", () => {
    const handled = facts({ outcome: "pending_confirmation", fields: { requestedStart: null } }, task("a", { status: "completed", ownerOutcome: "handled", completionSource: "owner", completedAt: "2026-12-01T04:26:00.000Z" }));
    expect(handled).toEqual({ outcome: ["You marked", "Handled, Nov 30, 11:26 PM"], when: null });
    expect(facts({ outcome: "pending_confirmation", fields: { requestedStart: null } }, task("a", { status: "completed", ownerOutcome: "declined", completionSource: "owner", completedAt: "2026-12-01T04:26:00.000Z" })).outcome[1]).toBe("Not a fit, Nov 30, 11:26 PM");
    // A booking Otto verified closed it, not the owner: no "You marked".
    expect(facts({ outcome: "booked", fields: { requestedStart: null } }, task("a", { status: "completed", completionSource: "verified_booking" }))).toEqual({ outcome: ["Outcome", "Booked"], when: null });
  });

  it("says Waiting while a call is put off, and Needs your OK only for a time waiting on the owner", () => {
    expect(facts({ outcome: "pending_confirmation", fields: { requestedStart: null } }, task("a", { status: "snoozed", dueAt: "2026-12-01T13:00:00.000Z" })))
      .toEqual({ outcome: ["Outcome", "Waiting"], when: ["Comes back", "Dec 1, 8:00 AM"] });
    expect(facts({ outcome: "pending_confirmation", fields: { requestedStart: null } }, task("a")).outcome).toEqual(["Outcome", "Took a message"]);
    expect(facts({ outcome: "pending_confirmation", fields: { requestedStart: "2026-12-01T15:00:00.000Z" } }, task("a")).outcome).toEqual(["Outcome", "Needs your OK"]);
    expect(facts({ outcome: "handoff_queued", fields: { requestedStart: null } }, task("a")).when).toEqual(["Call back by", "Nov 30, 3:30 PM"]);
    expect([outcomeWords("handoff_queued"), outcomeWords("failed"), outcomeWords("booked"), outcomeWords("pending_confirmation", true)]).toEqual(["Took a message", "Call dropped", "Booked", "Needs your OK"]);
    const page = web("pages/call.tsx");
    expect(page).toContain("status.outcome,");
    expect(page).not.toContain('["Outcome", outcomeWords(call.outcome)]');
  });

  it("writes the same status in the spreadsheet's Outcome column", () => {
    const calls = [
      record("h"), record("w", { startedAt: "2026-11-30T19:00:00.000Z" }), record("n", { startedAt: "2026-11-30T18:00:00.000Z" }),
      record("o", { startedAt: "2026-11-30T17:00:00.000Z" }, { requestedStart: "2026-12-01T15:00:00.000Z" }), record("m", { startedAt: "2026-11-30T16:00:00.000Z" }),
    ];
    const tasks = [
      task("h", { status: "completed", ownerOutcome: "handled", completionSource: "owner" }),
      task("w", { status: "snoozed", dueAt: "2026-12-01T13:00:00.000Z", ownerOutcome: "callback_later" }),
      task("n", { status: "completed", ownerOutcome: "declined", completionSource: "owner" }),
      task("o"), task("m"),
    ];
    const rows = callsCsv(calls, TZ, new Date(NIGHT), tasks).trimEnd().split("\r\n").slice(1);
    expect(rows.map((row) => /"(Handled|Waiting|Not a fit|Needs your OK|Took a message)"/.exec(row)?.[1])).toEqual(["Handled", "Waiting", "Not a fit", "Needs your OK", "Took a message"]);
    expect(rows.join("\n")).not.toContain("Call back");
  });
});

describe("D2, P4: an address outside the service area shows on the Calls card and the Jobs board", () => {
  const config = createDemoConfig("t1");
  it("is outside only when Otto flagged it and the shop's area still leaves it out", () => {
    const far = record("far", { qualityFlags: ["outside_service_area"] }, { address: "900 Ocean Blvd, Far Town FL 33901" });
    expect(apiCall(far, config).outsideArea).toBe(true);
    // No area set (the flag also covers that): never "outside your area".
    expect(apiCall(far, { ...config, serviceAreaTerms: [] }).outsideArea).toBe(false);
    // The area grew to cover it since.
    expect(apiCall(far, { ...config, serviceAreaTerms: [...config.serviceAreaTerms, "Far Town"] }).outsideArea).toBe(false);
    expect(apiCall(record("near"), config).outsideArea).toBe(false);
  });
  it("says so on the card, the board and the call page", () => {
    expect(web("pages/today.tsx")).toContain('{call?.outsideArea && <Meta icon={<MapPinOff />} keep><span className="font-semibold text-amber-800">Outside your area</span></Meta>}');
    expect(web("pages/jobs.tsx")).toContain("if (!card.call.outsideArea || card.action !== \"call\") return null");
    expect(web("components/app/call-parts.tsx")).toContain("call.outsideArea ? `${address} (outside your area)` : address");
  });
});

describe("D3, P3: what Otto told the caller in an emergency reads as that", () => {
  it("prefixes it like the email", () => {
    const parts = web("components/app/call-parts.tsx");
    expect(parts).toContain("<span>Otto told the caller: <strong className=\"font-semibold\">{call.emergency.immediateInstruction}</strong></span>");
    expect(readFileSync(new URL("../src/domain/owner-email.ts", import.meta.url), "utf8")).toContain("`Otto told the caller: ${instruction}`");
  });
});

describe("D4, P10: Done and Later sit right after the call's details, on the page and in the pane", () => {
  it("orders the Calls pane like the call page", () => {
    const today = web("pages/today.tsx");
    const pane = today.slice(today.indexOf("export function CallPanel"));
    const order = ["<ActionBar call={call} reachNote", "<Facts rows={facts} />", "<StatusBar actions={tiles(task, undefined, moves, call)} />", "Call transcript"].map((marker) => pane.indexOf(marker));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("D5: a visit Otto booked can change time or reopen", () => {
  let server: Server;
  let baseUrl: string;
  let store: InMemoryStore;
  const clock: Clock = { now: () => new Date("2026-11-30T21:00:00.000Z") };
  const CALL = "33333333-3333-4333-8333-333333333333";

  beforeEach(async () => {
    store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const webDir = await mkdtemp(join(tmpdir(), "afo-web-"));
    await mkdir(join(webDir, "assets"));
    await writeFile(join(webDir, "index.html"), '<!doctype html><div id="root"></div>');
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "http://127.0.0.1:8787", TELNYX_API_KEY: "synthetic" });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: { Demo: true }, logger: () => undefined, ownerWeb: { dir: webDir }, fetcher: (input, init) => globalThis.fetch(input, init) }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });
  afterEach(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  async function owner(email: string) {
    const response = await fetch(`${baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phone: "5555550123", businessName: "Sample Air", email, password: "long-password-for-tests", consent: "yes" }) });
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    const tenantId = (await store.getOwnerAccountByEmail(email))!.tenantId;
    const { csrf } = await (await fetch(`${baseUrl}/api/app/dashboard`, { headers: { cookie } })).json() as { csrf: string };
    const post = (body: unknown) => fetch(`${baseUrl}/api/app/calls/${CALL}/task`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body) });
    return { tenantId, post };
  }

  it("changes the time of a visit Otto booked, with no follow-up of its own", async () => {
    const me = await owner("a@sample.example");
    await store.saveCall(record(CALL, { tenantId: me.tenantId, outcome: "booked" }, { requestedStart: "2026-12-03T14:00:00.000Z" }));
    const moved = await me.post({ action: "complete", outcome: "booked", bookedFor: "2026-12-04T15:00:00.000Z" });
    expect(moved.status).toBe(200);
    const saved = (await store.getCallbackTaskForCall(CALL))!;
    expect(saved).toMatchObject({ status: "completed", completionSource: "verified_booking", ownerOutcome: "booked", bookedFor: "2026-12-04T15:00:00.000Z" });
    // Every screen shows the new time.
    expect(serverOwnerBookings([record(CALL, { outcome: "booked" }, { requestedStart: "2026-12-03T14:00:00.000Z" })], [saved])[0]!.fields.requestedStart).toBe("2026-12-04T15:00:00.000Z");
    // And again: a second change moves it again.
    expect((await me.post({ action: "complete", outcome: "booked", bookedFor: "2026-12-05T15:00:00.000Z" })).status).toBe(200);
    expect((await store.getCallbackTaskForCall(CALL))!.bookedFor).toBe("2026-12-05T15:00:00.000Z");
  });

  it("reopens a visit Otto booked into Needs reply; anything else, or another shop, is not found", async () => {
    const me = await owner("a@sample.example");
    const other = await owner("b@sample.example");
    await store.saveCall(record(CALL, { tenantId: me.tenantId, outcome: "booked" }, { requestedStart: "2026-12-03T14:00:00.000Z" }));
    expect((await other.post({ action: "reopen" })).status).toBe(404);
    expect((await me.post({ action: "snooze", minutes: 60 })).status).toBe(404);
    expect((await me.post({ action: "complete", outcome: "handled" })).status).toBe(404);
    expect(await store.getCallbackTaskForCall(CALL)).toBeNull();
    expect((await me.post({ action: "reopen" })).status).toBe(200);
    expect(await store.getCallbackTaskForCall(CALL)).toMatchObject({ status: "open", reason: "Call back about their visit", dueAt: "2026-11-30T21:00:00.000Z" });
  });

  it("changes the time of a visit whose follow-up Otto's booking closed", async () => {
    const me = await owner("a@sample.example");
    await store.saveCall(record(CALL, { tenantId: me.tenantId, outcome: "booked" }, { requestedStart: "2026-12-03T14:00:00.000Z" }));
    await store.saveCallbackTask(task(CALL, { tenantId: me.tenantId, status: "completed", completionSource: "verified_booking", completedAt: "2026-11-30T20:02:00.000Z" }));
    expect((await me.post({ action: "complete", outcome: "booked", bookedFor: "2026-12-04T15:00:00.000Z" })).status).toBe(200);
    expect(await store.getCallbackTaskForCall(CALL)).toMatchObject({ ownerOutcome: "booked", bookedFor: "2026-12-04T15:00:00.000Z" });
  });

  it("a reopened visit the owner closes as not booked comes off the calendar, the same rule on both sides", () => {
    const booked = [{ id: "v", startedAt: "2026-11-30T20:00:00.000Z", outcome: "booked", fields: { requestedStart: "2026-12-03T14:00:00.000Z" } }];
    for (const mark of ["handled", "declined", "spam"] as const) {
      expect(withOwnerBookings(booked, [{ callId: "v", status: "completed", ownerOutcome: mark }])[0]).toMatchObject({ outcome: "pending_confirmation", fields: { requestedStart: null } });
      expect(serverOwnerBookings([record("v", { outcome: "booked" })], [{ callId: "v", status: "completed", ownerOutcome: mark, bookedFor: null }])[0]!.outcome).toBe("pending_confirmation");
    }
    // Put off, or reopened: still booked.
    expect(withOwnerBookings(booked, [{ callId: "v", status: "snoozed", ownerOutcome: "callback_later" }])[0]!.outcome).toBe("booked");
    expect(withOwnerBookings(booked, [{ callId: "v", status: "open", ownerOutcome: null }])[0]!.outcome).toBe("booked");
  });

  it("offers Change time and Reopen on the call page and the pane, and says to move it on Google Calendar too", () => {
    const today = web("pages/today.tsx");
    expect(today).toContain('const ottoBooked = call?.outcome === "booked" && (!task || (task.status === "completed" && task.completionSource === "verified_booking"))');
    expect(web("components/app/outcome-dialog.tsx")).toContain("Otto put it on your Google Calendar, so move it there too.");
  });
});

describe("P5: a Confirm time card shows the time", () => {
  it("says the asked-for time in the fewest words", () => {
    expect(plain(askedWhen("2026-12-01T15:00:00.000Z", NIGHT, TZ))).toBe("tomorrow at 10:00 AM");
    expect(plain(askedWhen("2026-12-01T03:30:00.000Z", NIGHT, TZ))).toBe("today at 10:30 PM");
    expect(plain(askedWhen("2026-12-03T15:00:00.000Z", NIGHT, TZ))).toBe("Thu at 10:00 AM");
    expect(plain(askedWhen("2026-12-10T15:00:00.000Z", NIGHT, TZ))).toBe("Dec 10 at 10:00 AM");
    expect(web("pages/today.tsx")).toContain("Asked for {askedWhen(call.fields.requestedStart, nowMs, tz)}");
  });
});

describe("P7, D17: Later never lands in the night and can pick a time", () => {
  const at = (iso: string) => laterChoices(Date.parse(iso), TZ).map((choice) => [choice.label, choice.minutes ?? null, plain(choice.at)]);
  it("offers 1 and 4 hours by day, then the shop's opening time", () => {
    // 3 PM
    expect(at("2026-11-30T20:00:00.000Z")).toEqual([["Remind me in 1 hour", 60, "4:00 PM"], ["Remind me in 4 hours", 240, "7:00 PM"], ["Remind me tomorrow", null, "Tue 8:00 AM"]]);
    // 6 PM: 4 hours would be 10 PM.
    expect(at("2026-11-30T23:00:00.000Z")).toEqual([["Remind me in 1 hour", 60, "7:00 PM"], ["Remind me tomorrow", null, "Tue 8:00 AM"]]);
    // 11:24 PM (the walk): no midnight or 3 AM choice.
    expect(at("2026-12-01T04:24:00.000Z")).toEqual([["Remind me tomorrow", null, "Tue 8:00 AM"]]);
    // 2 AM: the morning is today's.
    expect(at("2026-12-01T07:00:00.000Z")).toEqual([["Remind me in the morning", null, "8:00 AM"]]);
    // 4:10 AM: 4 hours (8:10 AM) is the opening time all but; only the opening time is offered.
    expect(at("2026-12-01T09:10:00.000Z")).toEqual([["Remind me in the morning", null, "8:00 AM"]]);
    // The shop's own opening time.
    expect(laterChoices(Date.parse("2026-11-30T20:00:00.000Z"), TZ, "07:30").at(-1)).toMatchObject({ until: "2026-12-01T12:30:00.000Z", short: "Tomorrow 7:30 AM" });
  });
  it("says a reminder under an hour away in minutes", () => {
    expect(plain(backLabel("2026-12-01T05:08:00.000Z", Date.parse("2026-12-01T04:23:00.000Z"), TZ))).toBe("Back in 45 min");
  });
  it("adds Pick a time to the Later menu, with the Done question's day and time boxes", () => {
    expect(web("pages/today.tsx")).toContain('{ label: "Pick a time…", onSelect: pick }');
    const dialog = web("components/app/outcome-dialog.tsx");
    expect(dialog).toContain("if (request.pickLater) {");
    expect(dialog).toContain("{(request.laterPicks ?? LATER).map((pick) => (");
  });
});

describe("P8: calls from one number collapse only when they are the same job", () => {
  const calls = new Map([
    ["gas", { phone: "+15555550201", startedAt: "2026-11-30T20:00:00.000Z", outcome: "handoff_queued", fields: { callerName: "Harold Benson", address: "18 Birch Ln, Springfield" } }],
    ["ac", { phone: "+15555550201", startedAt: "2026-11-30T19:00:00.000Z", outcome: "pending_confirmation", fields: { callerName: "Wendy Cole", address: "900 Ocean Blvd, Far Town" } }],
    ["hangup", { phone: "+15555550201", startedAt: "2026-11-30T18:00:00.000Z", outcome: "pending_confirmation", fields: { callerName: null, address: null } }],
    ["again", { phone: "+15555550201", startedAt: "2026-11-30T17:00:00.000Z", outcome: "pending_confirmation", fields: { callerName: "Harold", address: "18 Birch Lane, Springfield" } }],
    ["rental", { phone: "+15555550201", startedAt: "2026-11-30T16:00:00.000Z", outcome: "pending_confirmation", fields: { callerName: "Harold Benson", address: "4 Elm Ct, Springfield" } }],
  ]);
  it("keeps another name or another street its own job, and folds in a call that doesn't say", () => {
    const tasks = [{ callId: "gas", priority: "high" }, { callId: "ac", priority: "normal" }, { callId: "hangup", priority: "normal" }, { callId: "again", priority: "normal" }, { callId: "rental", priority: "normal" }];
    const { jobs, earlier } = oneJobPerCaller(tasks, calls);
    expect(jobs.map((one) => one.callId)).toEqual(["gas", "ac", "rental"]);
    // "Harold" at "18 Birch Lane" is Harold Benson at "18 Birch Ln".
    expect([...earlier]).toEqual([["gas", ["hangup", "again"]]]);
  });
  it("names the other calls that close with it in the Done question", () => {
    expect(web("pages/today.tsx")).toContain("alsoCloses: dashboard ? alsoClosesWith(dashboard, callId) : []");
    expect(web("components/app/outcome-dialog.tsx")).toContain("other calls`} from the same number:");
  });
});

describe("D13, P9, D12, P18, P21, D24: the bell, Coming up and the plain words", () => {
  it("says Call back in the bell, one per job", () => {
    const call = (id: string, name: string) => ({ id, startedAt: "2026-11-30T20:00:00.000Z", endedAt: "2026-11-30T20:02:00.000Z", durationSeconds: 120, outcome: "pending_confirmation", phone: "+15555550201", fields: { callerName: name, problemDescription: "AC", requestedStart: null }, emergency: null });
    const items = buildAlerts({ calls: [call("a", "Grace Kim"), call("b", "Wendy Cole")], tasks: [{ callId: "a", status: "open", priority: "normal", dueAt: "2026-11-30T20:30:00.000Z" }, { callId: "b", status: "open", priority: "normal", dueAt: "2026-11-30T20:30:00.000Z" }], nowMs: NIGHT });
    expect(items.map((item) => item.title).sort()).toEqual(["Call back Grace Kim", "Call back Wendy Cole"]);
    expect(web("lib/alerts.ts")).not.toContain("is waiting`");
  });
  it("adds the visits past the first three to Coming up", () => {
    expect(web("pages/today.tsx")).toContain("{d.upcoming.length - COMING_UP_ROWS} more in Calendar");
  });
  it("labels a no-name call's button Call, and a missing address Not given", () => {
    const parts = web("components/app/call-parts.tsx");
    expect(parts).toContain('return first && first.length <= 10 ? `Call ${first}` : "Call"');
    expect(parts).toContain('[["Address", "Not given"]]');
    expect(parts).not.toContain('address || "Not confirmed"');
  });
});

describe("P22: Otto's path doesn't score a call it handled right", () => {
  const events = (id: string): ToolEvent[] => [
    { id: `${id}-1`, tenantId: "t1", callId: id, tool: "call.start", startedAt: "2026-11-30T20:00:00.000Z", completedAt: "2026-11-30T20:00:00.000Z", latencyMs: 1, result: "success", metadata: {}, redactedError: null },
    { id: `${id}-2`, tenantId: "t1", callId: id, tool: "call.intake", startedAt: "2026-11-30T20:00:20.000Z", completedAt: "2026-11-30T20:00:20.000Z", latencyMs: 1, result: "success", metadata: { problem: true }, redactedError: null },
  ];
  it("says why times were skipped on an emergency, and no text sent instead of summary is here", () => {
    const gas = record("gas", { outcome: "handoff_queued", emergency: { emergency: true, severity: "life_safety", score: 1, evidence: ["gas"], immediateInstruction: "Leave the house." } }, { problemDescription: "Smells gas in the kitchen" });
    const path = buildCallPath({ call: gas, events: events("gas"), booking: null, notifications: [], now: new Date("2026-11-30T21:00:00.000Z") })!;
    expect(path.steps.find((step) => step.key === "times")).toMatchObject({ state: "skipped", note: "Skipped for the emergency" });
    expect(path.steps.find((step) => step.key === "wrap_up")!.note).toBe("Call them back, no text sent");
    const message = record("msg", {}, { problemDescription: "Leaky faucet" });
    expect(buildCallPath({ call: message, events: events("msg"), booking: null, notifications: [], now: new Date("2026-11-30T21:00:00.000Z") })!.steps.find((step) => step.key === "wrap_up")!.note).toBe("Call them back, no text sent");
    const card = web("components/app/call-path.tsx");
    expect(card).toContain('`Live · ${path.done} of ${path.steps.length}` : "Ended"');
    expect(card).toContain('if (step.state === "skipped") return');
  });
});
