/**
 * Calls put off with Later (walk 12): where they wait, when each comes back to Needs reply, and what the page says
 * while nothing needs a reply but something is waiting. Pure (no React), so the words are tested without a browser.
 */

const time = (value: string, tz: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(new Date(value))
const dayKey = (ms: number, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms))
/** Whole calendar days from today to that day, in the shop's time zone. */
function daysAhead(value: string, nowMs: number, tz: string): number {
  const utc = (key: string) => { const [y, m, d] = key.split("-").map(Number); return Date.UTC(y!, m! - 1, d!) }
  return Math.round((utc(dayKey(Date.parse(value), tz)) - utc(dayKey(nowMs, tz))) / 86_400_000)
}

/** "at 10:19 PM" (today), "tomorrow at 9:00 AM", "Thu at 9:00 AM" (this week), "Dec 9 at 9:00 AM". */
export function backWhen(value: string, nowMs: number, tz: string): string {
  const days = daysAhead(value, nowMs, tz)
  const at = `at ${time(value, tz)}`
  if (days <= 0) return at
  if (days === 1) return `tomorrow ${at}`
  if (days < 7) return `${new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date(value))} ${at}`
  return `${new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" }).format(new Date(value))} ${at}`
}

/** A waiting call's line: "Back at 10:19 PM", "Back tomorrow at 9:00 AM". */
export function backLabel(value: string, nowMs: number, tz: string): string {
  return `Back ${backWhen(value, nowMs, tz)}`
}

/**
 * Needs reply is empty. "You’re all caught up." only when nothing is waiting either (walk 12: it said so with a call
 * in Waiting). `waiting`: when each waiting call comes back.
 */
export function quietWords(waiting: readonly string[], nowMs: number, tz: string): { title: string; text: string } {
  if (waiting.length === 0) return { title: "You’re all caught up.", text: "Emergencies, callbacks and times to confirm show up here the moment a call ends." }
  const next = [...waiting].sort()[0]!
  const when = backWhen(next, nowMs, tz)
  return {
    title: "Nothing needs a reply right now.",
    text: waiting.length === 1 ? `1 call is waiting. It comes back here ${when}.` : `${waiting.length} calls are waiting. The next comes back here ${when}.`,
  }
}

export interface LaterChoice { minutes: number; label: string; at: string }

/** Later's choices, each with the time it brings the call back ("10:33 PM", "Tue 9:33 PM"). */
export function laterChoices(nowMs: number, tz: string): LaterChoice[] {
  return ([[60, "Remind me in 1 hour"], [240, "Remind me in 4 hours"], [1440, "Remind me tomorrow"]] as const).map(([minutes, label]) => {
    const at = new Date(nowMs + minutes * 60_000).toISOString()
    const short = daysAhead(at, nowMs, tz) === 0 ? time(at, tz) : `${new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date(at))} ${time(at, tz)}`
    return { minutes, label, at: short }
  })
}

/** What Later does, said once above its choices (walk 12: "remind me in an hour. How? Through text?"). */
export function laterHint(texts: boolean): string {
  return `Moves to Waiting. It comes back to Needs reply at the time you pick${texts ? ", and we text you" : ""}.`
}

/** Done > Call back later, under its own "It moves to Waiting until the time you pick": what happens then. */
export function laterThen(texts: boolean): string {
  return `Then it comes back to Needs reply${texts ? ", and we text you" : ""}.`
}

/** Texts reach the owner: consent on file and texting approved. A teammate isn't the one texted. */
export function ownerGetsTexts(input: { role: string; alertsOn: boolean; textsLive?: boolean }): boolean {
  return input.role === "owner" && input.alertsOn && input.textsLive !== false
}

/**
 * When to load the dashboard again so a waiting call moves back to Needs reply on time: a second after the soonest
 * one the loaded data still has waiting is due. Null when nothing waits.
 */
export function nextRefreshAt(tasks: ReadonlyArray<{ status: string; dueAt: string }>, dataNowMs: number): number | null {
  const due = tasks.filter((task) => task.status === "snoozed").map((task) => Date.parse(task.dueAt)).filter((at) => at > dataNowMs)
  return due.length ? Math.min(...due) + 1000 : null
}

/**
 * The timer for it, by this device's clock (the data may have been loaded long before this page opened), never
 * sooner than 5 seconds. Null past what a browser timer can hold.
 */
export function refreshDelay(at: number, nowMs: number): number | null {
  const delay = Math.max(5000, at - nowMs)
  return delay <= 2_147_483_647 ? delay : null
}
