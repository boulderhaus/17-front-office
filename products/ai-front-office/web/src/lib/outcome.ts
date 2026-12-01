/**
 * Calls "Done" (walk 11-30): instead of a bare Done, the owner says what happened. Pure (no React), so the labels
 * and the way an owner's booking shows across Calls, Jobs and Calendar are tested without a browser.
 */

export type OwnerOutcome = "booked" | "callback_later" | "handled" | "declined" | "spam"
/** What closes the follow-up (Call back later puts it off instead). */
export type CloseOutcome = Exclude<OwnerOutcome, "callback_later">

export interface OutcomeChoice { id: OwnerOutcome; label: string; line: string }

/** In the order a busy owner most often picks them. */
export const OUTCOME_CHOICES: OutcomeChoice[] = [
  { id: "booked", label: "Booked", line: "You set a time to do the job." },
  { id: "callback_later", label: "Call back later", line: "It moves to Waiting until the time you pick." },
  { id: "handled", label: "Handled, no visit", line: "You sorted it out on the phone." },
  { id: "declined", label: "Not a fit", line: "You turned the job down or can’t do it." },
  { id: "spam", label: "Spam", line: "A sales call, robocall or wrong number." },
]

/**
 * The word on a closed call's badge, card and detail page. A plain Done (older app) stays "Done". A call put off is
 * "Waiting", the Jobs board's name for it, everywhere (walk 11-30: "Later" on Calls, "Waiting" on Jobs).
 */
export const OUTCOME_LABEL: Record<OwnerOutcome, string> = { booked: "Booked", callback_later: "Waiting", handled: "Handled", declined: "Not a fit", spam: "Spam" }

export function outcomeLabel(outcome: OwnerOutcome | null | undefined): string {
  return outcome ? OUTCOME_LABEL[outcome] : "Done"
}

interface OutcomeCall { id: string; outcome: string; fields: { requestedStart: string | null } }
interface OutcomeTask { callId: string; status: string; ownerOutcome?: OwnerOutcome | null; bookedFor?: string | null }

/**
 * The calls as the app shows them: a call the owner marked Booked counts as booked everywhere (Coming up, the
 * Booked column, the calendar), at the time they picked. Booked with no time has none (the Booked column says
 * "Time not set"), even when the caller had asked for one: the Booked question starts on that time, so a cleared
 * box means the owner set none.
 * Everything else is unchanged (the same objects).
 */
export function withOwnerBookings<C extends OutcomeCall>(calls: C[], tasks: OutcomeTask[]): C[] {
  const closed = new Map(tasks.filter((task) => task.status === "completed" && task.ownerOutcome && task.ownerOutcome !== "callback_later").map((task) => [task.callId, task]))
  if (!closed.size) return calls
  return calls.map((call) => {
    const task = closed.get(call.id)
    if (!task) return call
    // No time picked: no time shown (the caller's ask was never confirmed), so it reads "Time not set".
    if (task.ownerOutcome === "booked") return { ...call, outcome: "booked", fields: { ...call.fields, requestedStart: task.bookedFor ?? null } }
    // A visit Otto booked that the owner reopened and closed as Handled, Not a fit or Spam (walk 12: a customer who
    // called to cancel) is off the calendar: no longer booked. Mirrors src/domain/task-outcome.ts.
    return call.outcome === "booked" ? { ...call, outcome: "pending_confirmation", fields: { ...call.fields, requestedStart: null } } : call
  })
}

/**
 * A date box and a time box ("2026-12-02", "14:30") in the shop's time zone, as one instant. Null when either is
 * missing, the day isn't real, or the clock skips that time (the spring change): never a time the owner didn't pick.
 */
export function shopInstant(date: string, time: string, timeZone: string): string | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!day) return null
  const clock = /^(\d{2}):(\d{2})$/.exec(time)
  if (!clock) return null
  const [y, m, d, h, min] = [Number(day[1]), Number(day[2]), Number(day[3]), Number(clock[1]), Number(clock[2])]
  const guess = Date.UTC(y, m - 1, d, h, min)
  if (new Date(guess).getUTCDate() !== d || h > 23 || min > 59) return null
  // The zone's offset at that moment, found by formatting the guess there (twice, for a day that changes clocks).
  const offset = (at: number) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(at)).map((part) => [part.type, part.value]))
    return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute)) - at
  }
  let at = guess - offset(guess)
  at = guess - offset(at)
  const iso = new Date(at).toISOString()
  const back = shopBoxes(iso, timeZone)
  return back.date === date && back.time === time ? iso : null
}

/** The same instant back as the two boxes, in the shop's time zone (to fill Booked with the time the caller asked for). */
export function shopBoxes(iso: string, timeZone: string): { date: string; time: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(iso)).map((part) => [part.type, part.value]))
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` }
}
