import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildAlerts, hungUpEarly } from "../web/src/lib/alerts.js";
import { jobColumns, replyRank } from "../web/src/lib/jobs.js";
import type { ApiCall, ApiDashboard, ApiTask } from "../web/src/lib/types.js";

// derive.ts uses the web app's own import style, so it is loaded at run time (as tests/support/live-shop.ts does).
interface Derived { nowMs: number; actionable: ApiTask[]; snoozed: ApiTask[]; handled: ApiTask[]; callsById: Map<string, ApiCall> }
async function deriveLib() {
  const specifier: string = "../web/src/lib/derive.ts";
  return await import(specifier) as { derive: (data: ApiDashboard) => Derived; urgency: (task: ApiTask | undefined, call: ApiCall | undefined, nowMs?: number) => { label: string } };
}

const NOW = Date.parse("2026-12-02T22:40:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
type Severity = "life_safety" | "urgent";
const call = (id: string, minutesAgo: number, more: { severity?: Severity; duration?: number; outcome?: string; problem?: string } = {}): ApiCall => ({
  id, phone: `+1212555010${id.length}${id.charCodeAt(0) % 10}`, startedAt: ago(minutesAgo + 3), endedAt: ago(minutesAgo), durationSeconds: more.duration ?? 120,
  outcome: more.outcome ?? "handoff_queued",
  fields: { callerName: `Sample ${id}`, problemDescription: more.problem ?? `Problem ${id}`, address: `${id.length} ${id} St`, serviceCategory: "HVAC repair", equipmentDetails: null, accessNotes: null, requestedStart: null },
  emergency: more.severity ? { emergency: true, severity: more.severity, immediateInstruction: null } : null,
} as unknown as ApiCall);
const task = (callId: string, minutesAgo: number, priority: "high" | "normal" = "normal"): ApiTask => ({
  id: `t-${callId}`, callId, priority, status: "open", dueAt: ago(minutesAgo - 13), reason: "Call back", completedAt: null, updatedAt: ago(minutesAgo), ownerOutcome: null,
} as unknown as ApiTask);
const dashboard = (calls: ApiCall[], tasks: ApiTask[]) => ({ now: new Date(NOW).toISOString(), shop: { timezone: "America/New_York" }, calls, tasks, usage: { countedCalls: 0, includedCalls: 60, fairUseCalls: null, extraCalls: 0 } } as unknown as ApiDashboard);

describe("1. emergencies sit at the top of Needs reply (walk 12-02: a gas smell sat under a no-heat call)", () => {
  // The walk's data: the emergency is newer, so its call back is due later than the urgent one's.
  const calls = [call("gas", 4, { severity: "life_safety" }), call("heat", 18, { severity: "urgent" }), call("quote", 45)];
  const tasks = [task("heat", 18, "high"), task("quote", 45), task("gas", 4, "high")];

  it("ranks an emergency, then urgent, then the rest", () => {
    expect(replyRank({ priority: "high" }, { emergency: { emergency: true, severity: "life_safety" } })).toBe(0);
    expect(replyRank({ priority: "normal" }, { emergency: { emergency: true, severity: "life_safety" } })).toBe(0);
    expect(replyRank({ priority: "high" }, null as never)).toBe(1);
    expect(replyRank({ priority: "normal" }, { emergency: { emergency: true, severity: "urgent" } })).toBe(1);
    expect(replyRank({ priority: "normal" }, { emergency: null })).toBe(2);
  });

  it("orders Calls' Needs reply and the Jobs column the same way: emergency, urgent, then the others", async () => {
    const d = (await deriveLib()).derive(dashboard(calls, tasks));
    expect(d.actionable.map((one) => one.callId)).toEqual(["gas", "heat", "quote"]);
    const reply = jobColumns({ callsById: d.callsById, actionable: d.actionable, snoozed: [], handled: [], nowMs: NOW, date: (iso) => iso })[0]!;
    expect(reply.cards.map((card) => [card.call.id, card.label])).toEqual([["gas", "Emergency"], ["heat", "Urgent"], ["quote", "Call back"]]);
  });

  it("puts an older emergency above a newer urgent call too, and the bell lists the emergency first", async () => {
    const older = [call("gas", 40, { severity: "life_safety" }), call("heat", 5, { severity: "urgent" })];
    const open = [task("heat", 5, "high"), task("gas", 40, "high")];
    const d = (await deriveLib()).derive(dashboard(older, open));
    expect(d.actionable.map((one) => one.callId)).toEqual(["gas", "heat"]);
    expect(jobColumns({ callsById: d.callsById, actionable: d.actionable, snoozed: [], handled: [], nowMs: NOW, date: (iso) => iso })[0]!.cards.map((card) => card.call.id)).toEqual(["gas", "heat"]);
    expect(buildAlerts({ calls, tasks, nowMs: NOW })[0]!.title).toBe("Emergency: Sample gas");
  });
});

describe("2. a caller who hung up early reads \"Hung up early\" everywhere (walk 12-02: Answered, Took a message and Hung up early for one 9-second call)", () => {
  const short = call("hang", 30, { duration: 9, problem: "" });
  const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");

  it("is a call that ended under 20 seconds, never a booking, spam, a live call or an urgent one", () => {
    expect(hungUpEarly(short)).toBe(true);
    expect(hungUpEarly(call("long", 30, { duration: 20 }))).toBe(false);
    expect(hungUpEarly(call("spam", 30, { duration: 9, outcome: "ignored_spam" }))).toBe(false);
    expect(hungUpEarly(call("book", 30, { duration: 9, outcome: "booked" }))).toBe(false);
    expect(hungUpEarly(call("hot", 30, { duration: 9, severity: "urgent" }))).toBe(false);
    expect(hungUpEarly({ ...short, endedAt: null } as ApiCall)).toBe(false);
  });

  it("says Hung up early on the Calls badge (with or without a follow-up), in Jobs and in the bell", async () => {
    const { urgency } = await deriveLib();
    expect(urgency(undefined, short, NOW).label).toBe("Hung up early");
    expect(urgency(task("hang", 30), short, NOW).label).toBe("Hung up early");
    expect(urgency(task("ok", 30), call("ok", 30), NOW).label).toBe("Call back");
    expect(urgency(undefined, call("ok", 30), NOW).label).toBe("Answered");
    const reply = jobColumns({ callsById: new Map([["hang", short]]), actionable: [task("hang", 30)], snoozed: [], handled: [], nowMs: NOW, date: (iso) => iso })[0]!;
    expect(reply.cards[0]!.label).toBe("Hung up early");
    expect(buildAlerts({ calls: [short], tasks: [], nowMs: NOW })[0]).toMatchObject({ kind: "short", title: "Hung up early: Sample hang", detail: "Ended before Otto got the details" });
  });

  it("on the call page: Outcome Hung up early, no made-up job type, and the bell's line under the name", () => {
    const page = web("pages/call.tsx");
    expect(page).toContain('if (hungUp && status.outcome[0] === "Outcome") status.outcome = ["Outcome", HUNG_UP_EARLY]');
    expect(page).toContain('...(spam || hungUp ? [] : [["Job type"');
    expect(web("components/app/call-parts.tsx")).toContain("hungUpEarly(call) ? HUNG_UP_EARLY_LINE");
    expect(web("pages/today.tsx")).toContain('hungUpEarly(call) ? HUNG_UP_EARLY_LINE : "No summary"');
  });
});
