import { describe, expect, it } from "vitest";
import { OUTCOME_CHOICES, outcomeLabel, shopBoxes, shopInstant, withOwnerBookings } from "../web/src/lib/outcome.js";
import { jobColumns } from "../web/src/lib/jobs.js";
import { closeToast, groupedPost, runTaskAction, createTaskGate, type TaskDeps } from "../web/src/lib/task-action.js";

const NOW = Date.parse("2026-11-30T15:00:00.000Z");
const at = (minutesFromNow: number) => new Date(NOW + minutesFromNow * 60_000).toISOString();
const call = (id: string, requestedStart: string | null = null, outcome = "handoff_queued") => ({ id, startedAt: at(-60), outcome, fields: { requestedStart } });

describe("what Done meant (walk 11-30: \"when I clicked done I didn't get an option to tell the system what done meant\")", () => {
  it("offers Booked, Call back later, Handled, Not a fit and Spam, each with a plain line", () => {
    expect(OUTCOME_CHOICES.map((choice) => choice.label)).toEqual(["Booked", "Call back later", "Handled, no visit", "Not a fit", "Spam"]);
    for (const choice of OUTCOME_CHOICES) expect(choice.line).not.toMatch(/—/);
    expect([outcomeLabel("declined"), outcomeLabel("spam"), outcomeLabel("handled"), outcomeLabel(null), outcomeLabel(undefined)]).toEqual(["Not a fit", "Spam", "Handled", "Done", "Done"]);
    // Walk 12-03: each says where the call went, as Later's "Moved to Waiting." does (lib/jobs: the Jobs columns).
    const now = Date.parse("2026-12-03T15:00:00.000Z");
    expect([closeToast("handled"), closeToast("spam"), closeToast("declined"), closeToast(undefined)]).toEqual(["Marked handled. Moved to Done in Jobs.", "Marked spam. Moved to Done in Jobs.", "Marked not a fit. Moved to Done in Jobs.", "Marked done. Moved to Done in Jobs."]);
    expect(closeToast("booked", "2026-12-04T15:00:00.000Z", now)).toBe("Marked booked. Moved to Booked in Jobs.");
    expect(closeToast("booked", undefined, now)).toBe("Marked booked. Moved to Booked in Jobs.");
    // A visit already past is under Done.
    expect(closeToast("booked", "2026-12-02T15:00:00.000Z", now)).toBe("Marked booked. Moved to Done in Jobs.");
  });

  it("shows a call the owner marked Booked as booked everywhere, at the time they picked (none picked: no time)", () => {
    const calls = [call("picked", at(60)), call("asked", at(120)), call("none"), call("other", at(30))];
    const tasks = [
      { callId: "picked", status: "completed", ownerOutcome: "booked" as const, bookedFor: at(24 * 60) },
      { callId: "asked", status: "completed", ownerOutcome: "booked" as const, bookedFor: null },
      { callId: "none", status: "completed", ownerOutcome: "booked" as const, bookedFor: null },
      { callId: "other", status: "completed", ownerOutcome: "declined" as const, bookedFor: null },
    ];
    const shown = withOwnerBookings(calls, tasks);
    expect(shown.map((one) => [one.id, one.outcome, one.fields.requestedStart])).toEqual([
      ["picked", "booked", at(24 * 60)], ["asked", "booked", null], ["none", "booked", null], ["other", "handoff_queued", at(30)],
    ]);
    // Untouched calls are the same objects; nothing marked booked: the same list.
    expect(shown[3]).toBe(calls[3]);
    expect(withOwnerBookings(calls, [])).toBe(calls);
    // Reopened (Undo): back to what Otto saw.
    expect(withOwnerBookings(calls, [{ ...tasks[0]!, status: "open" }])[0]).toBe(calls[0]);
  });

  it("puts the jobs where the owner said: Booked (with or without a time), Done with what happened", () => {
    const shown = withOwnerBookings([call("b1"), call("b2"), call("d1"), call("s1"), call("p1")], [
      { callId: "b1", status: "completed", ownerOutcome: "booked", bookedFor: at(24 * 60) },
      { callId: "b2", status: "completed", ownerOutcome: "booked", bookedFor: null },
    ]);
    const handled = [
      { callId: "d1", priority: "normal", dueAt: at(0), completedAt: at(-5), updatedAt: at(-5), ownerOutcome: "declined" },
      { callId: "s1", priority: "normal", dueAt: at(0), completedAt: at(-4), updatedAt: at(-4), ownerOutcome: "spam" },
      { callId: "p1", priority: "normal", dueAt: at(0), completedAt: at(-3), updatedAt: at(-3), ownerOutcome: null },
    ];
    const columns = jobColumns({ callsById: new Map(shown.map((one) => [one.id, one])), actionable: [], snoozed: [], handled, nowMs: NOW, date: () => "Dec 1" });
    expect(columns[2]!.cards.map((card) => [card.call.id, card.label, card.when])).toEqual([["b1", "Booked", "Dec 1"], ["b2", "Booked", "Time not set"]]);
    expect(columns[3]!.cards.map((card) => [card.call.id, card.label])).toEqual([["p1", "Done"], ["s1", "Spam"], ["d1", "Not a fit"]]);
  });

  it("reads the Booked day and time in the shop's time zone, across a clock change", () => {
    expect(shopInstant("2026-12-02", "14:30", "America/New_York")).toBe("2026-12-02T19:30:00.000Z");
    expect(shopInstant("2026-07-02", "14:30", "America/New_York")).toBe("2026-07-02T18:30:00.000Z");
    // Never a time the owner didn't pick: no time, or one the spring clock change skips.
    expect(shopInstant("2026-12-02", "", "America/Los_Angeles")).toBeNull();
    expect(shopInstant("2027-03-14", "02:30", "America/New_York")).toBeNull();
    expect(shopInstant("2027-03-14", "03:30", "America/New_York")).toBe("2027-03-14T07:30:00.000Z");
    expect(shopInstant("2026-11-01", "01:30", "America/New_York")).not.toBeNull();
    expect(shopInstant("2026-02-30", "10:00", "America/New_York")).toBeNull();
    expect(shopInstant("", "10:00", "America/New_York")).toBeNull();
    expect(shopBoxes("2026-12-02T19:30:00.000Z", "America/New_York")).toEqual({ date: "2026-12-02", time: "14:30" });
  });

  it("sends the outcome with the save, closes the caller's earlier calls with it, and never books one visit twice", async () => {
    const sent: Array<[string, string, unknown]> = [];
    const one = async (callId: string, action: string, _minutes?: number, options?: unknown) => { sent.push([callId, action, options]); };
    const post = groupedPost(one, (callId) => (callId === "d1" ? ["d2"] : []), new Map());
    await post("d1", "complete", undefined, { outcome: "booked", bookedFor: at(60) });
    expect(sent).toEqual([["d2", "complete", {}], ["d1", "complete", { outcome: "booked", bookedFor: at(60) }]]);
    sent.length = 0;
    await post("d1", "complete", undefined, { outcome: "spam" });
    expect(sent).toEqual([["d2", "complete", { outcome: "spam" }], ["d1", "complete", { outcome: "spam" }]]);
    // The toast says what was saved, with Undo.
    const toasts: string[] = [];
    const deps: TaskDeps = { post: async () => undefined, reload: async () => undefined, gate: createTaskGate(() => 0, 0), toast: { success: (message) => toasts.push(message), message: (message) => toasts.push(message), error: (message) => toasts.push(message) } };
    expect(await runTaskAction(deps, "d1", "complete", undefined, {}, { outcome: "declined" })).toBe(true);
    expect(await runTaskAction(deps, "d1", "snooze", undefined, {}, { until: at(120) })).toBe(true);
    expect(toasts).toEqual(["Marked not a fit. Moved to Done in Jobs.", "Moved to Waiting."]);
  });
});
