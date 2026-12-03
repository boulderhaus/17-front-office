import { describe, expect, it } from "vitest";
import { buildAlerts } from "../web/src/lib/alerts.js";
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
