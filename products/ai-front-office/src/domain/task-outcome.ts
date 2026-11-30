import { OWNER_OUTCOMES, type OwnerOutcome } from "./models.js";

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

function instant(value: unknown): Date | null {
  if (typeof value !== "string" || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return null;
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
