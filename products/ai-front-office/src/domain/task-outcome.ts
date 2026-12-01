import { OWNER_OUTCOMES, type CallbackTask, type CallRecord, type OwnerOutcome } from "./models.js";

/**
 * Calls "Done" (walk 11-30): the owner says what happened instead of a bare Done. Booked (with the visit time when
 * they picked one), handled with no job, not a fit, or spam close the follow-up; Call back later puts it off until
 * a quick pick or a time they chose.
 */
export interface TaskChoice {
  outcome?: Exclude<OwnerOutcome, "callback_later">;
  bookedFor?: string;
  until?: string;
}

/** The latest a booked visit or a "call back later" may be set: a year out (a typo'd year is refused). */
const MAX_AHEAD_MS = 366 * 86_400_000;
/** "Call back later" at a chosen time: at least five minutes from now. */
const MIN_LATER_MS = 5 * 60_000;
/** A booked visit may be a little in the past (booked a job for this morning, marked it after). */
const BOOKED_PAST_MS = 30 * 86_400_000;

/**
 * An instant with its zone written out: "2026-12-02T19:30:00.000Z" or "...T14:30:00-05:00". A time with no Z or
 * offset is refused: the server would read it in its own time zone, not the shop's, and book the wrong hour.
 */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function instant(value: unknown): Date | null {
  if (typeof value !== "string" || value.length > 40 || !INSTANT.test(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Checks the optional outcome fields of a task action; the error is one plain line. */
export function taskChoice(body: { outcome?: unknown; bookedFor?: unknown; until?: unknown }, action: "complete" | "reopen" | "snooze", now: Date): TaskChoice | { error: string } {
  const choice: TaskChoice = {};
  if (action === "complete") {
    if (body.outcome !== undefined && body.outcome !== null) {
      const outcome = OWNER_OUTCOMES.find((item) => item === body.outcome && item !== "callback_later") as TaskChoice["outcome"] | undefined;
      if (!outcome) return { error: "Choose Booked, Handled, Not a fit or Spam" };
      choice.outcome = outcome;
    }
    if (body.bookedFor !== undefined && body.bookedFor !== null && body.bookedFor !== "") {
      if (choice.outcome !== "booked") return { error: "Only a booked job has a visit time" };
      const at = instant(body.bookedFor);
      if (!at || at.getTime() < now.getTime() - BOOKED_PAST_MS || at.getTime() > now.getTime() + MAX_AHEAD_MS) return { error: "Pick a visit time within the next year" };
      choice.bookedFor = at.toISOString();
    }
  } else if (action === "snooze" && body.until !== undefined && body.until !== null && body.until !== "") {
    const at = instant(body.until);
    if (!at || at.getTime() < now.getTime() + MIN_LATER_MS || at.getTime() > now.getTime() + MAX_AHEAD_MS) return { error: "Pick a time later than now, within the next year" };
    choice.until = at.toISOString();
  }
  return choice;
}

/**
 * The calls as the owner app shows them (the same rule as web/src/lib/outcome.ts withOwnerBookings): a call the
 * owner closed as Booked counts as booked, at the time they picked. Booked with no time has none. One entry per
 * call, so a call Otto booked that the owner also marked Booked is still one visit.
 */
export function withOwnerBookings(calls: CallRecord[], tasks: Array<Pick<CallbackTask, "callId" | "status" | "ownerOutcome" | "bookedFor">>): CallRecord[] {
  const closed = new Map(tasks.filter((task) => task.status === "completed" && task.ownerOutcome && task.ownerOutcome !== "callback_later").map((task) => [task.callId, task]));
  if (!closed.size) return calls;
  return calls.map((call) => {
    const task = closed.get(call.id);
    if (!task) return call;
    if (task.ownerOutcome === "booked") return { ...call, outcome: "booked", fields: { ...call.fields, requestedStart: task.bookedFor ?? null } };
    // A visit Otto booked that the owner reopened and closed as Handled, Not a fit or Spam (a customer who called to
    // cancel) is no longer booked (walk 12).
    return call.outcome === "booked" ? { ...call, outcome: "pending_confirmation", fields: { ...call.fields, requestedStart: null } } : call;
  });
}
