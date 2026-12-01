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

/**
 * "in 45 min" (under an hour away: walk 12, "Back tomorrow at 12:08 AM" read as a day away at 11:23 PM),
 * "at 10:19 PM" (today), "tomorrow at 9:00 AM", "Thu at 9:00 AM" (this week), "Dec 9 at 9:00 AM".
 */
export function backWhen(value: string, nowMs: number, tz: string): string {
  const minutes = Math.ceil((Date.parse(value) - nowMs) / 60_000)
  if (minutes > 0 && minutes < 60) return `in ${minutes} min`
  const days = daysAhead(value, nowMs, tz)
  const at = `at ${time(value, tz)}`
  if (days <= 0) return at
  if (days === 1) return `tomorrow ${at}`
  if (days < 7) return `${new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date(value))} ${at}`
  return `${new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" }).format(new Date(value))} ${at}`
}

/**
 * A Jobs card's shorter line (walk 13): "Back in 45 min", "Back at 10:19 PM" (today), "Back tomorrow 9 AM",
 * "Back Thu 9 AM", "Back Dec 9, 9 AM". `when` is lib/format shortWhen.
 */
export function shortBackLabel(value: string, nowMs: number, tz: string, when: (value: string) => string): string {
  const minutes = Math.ceil((Date.parse(value) - nowMs) / 60_000)
  if (minutes > 0 && minutes < 60) return `Back in ${minutes} min`
  if (daysAhead(value, nowMs, tz) <= 0) return `Back at ${time(value, tz).replace(":00 ", " ")}`
  const words = when(value)
  return `Back ${/^(Today|Tomorrow|Yesterday)\b/.test(words) ? words[0]!.toLowerCase() + words.slice(1) : words}`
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

/**
 * One of Later's choices: `minutes` (a quick pick the server knows: 60 or 240) or `until` (a time: the morning one).
 * `at` is the time it brings the call back ("10:33 PM", "Tue 8:00 AM"); `short` is the label in the Done question.
 */
export interface LaterChoice { label: string; short: string; at: string; minutes?: number; until?: string }

/** Quick reminders never land in the night (walk 12: at 11:24 PM, "in 4 hours" was 3:24 AM): 7 AM to 9 PM only. */
const DAY_FROM = 7 * 60
const DAY_TO = 21 * 60

/** Minutes past midnight in the shop's time zone. */
function clockMinutes(ms: number, tz: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(ms)).map((part) => [part.type, part.value]))
  return Number(parts.hour) * 60 + Number(parts.minute)
}

/** That day ("2026-12-01") at that time ("08:00") in the shop's time zone, as an instant. */
function zoned(day: string, clock: string, tz: string): number {
  const [y, m, d] = day.split("-").map(Number)
  const [h, min] = clock.split(":").map(Number)
  const guess = Date.UTC(y!, m! - 1, d!, h!, min!)
  const offset = (at: number) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(at)).map((part) => [part.type, part.value]))
    return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute)) - at
  }
  const first = guess - offset(guess)
  return guess - offset(first)
}

/**
 * Later's choices, each with the time it brings the call back: in 1 hour and in 4 hours while that is still daytime,
 * then the shop's opening time ("Remind me tomorrow", Tue 8:00 AM; "in the morning" before it opens), never the
 * same hour tomorrow night (walk 12). `opensAt`: the shop's weekday start, "08:00". An emergency (a gas smell, water
 * on the floor) gets only the quick reminders, at any hour, and never the next morning (walk 12: a gas smell offered
 * "Remind me in the morning").
 */
export function laterChoices(nowMs: number, tz: string, opensAt = "08:00", options: { emergency?: boolean } = {}): LaterChoice[] {
  const say = (ms: number) => daysAhead(new Date(ms).toISOString(), nowMs, tz) === 0 ? time(new Date(ms).toISOString(), tz) : `${new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date(ms))} ${time(new Date(ms).toISOString(), tz)}`
  const clock = /^\d{2}:\d{2}$/.test(opensAt) ? opensAt : "08:00"
  const today = zoned(dayKey(nowMs, tz), clock, tz)
  // Tomorrow's date: a day and a half after today's midnight is always tomorrow, even on a day the clocks change.
  const tomorrow = dayKey(zoned(dayKey(nowMs, tz), "00:00", tz) + 36 * 3_600_000, tz)
  // Before the shop opens (2 AM), the morning is today's; otherwise tomorrow's.
  const morning = today > nowMs + 5 * 60_000 ? today : zoned(tomorrow, clock, tz)
  const quick = ([[60, "Remind me in 1 hour", "In 1 hour"], [240, "Remind me in 4 hours", "In 4 hours"]] as const)
    .filter(([minutes]) => {
      const lands = nowMs + minutes * 60_000
      const at = clockMinutes(lands, tz)
      // Daytime today, and not within the hour of the opening-time choice (4 hours at 4:55 AM was 8:55 AM beside 9 AM).
      // An emergency can't wait for the morning: both, whatever the hour (each says the time it means).
      if (options.emergency) return true
      return daysAhead(new Date(lands).toISOString(), nowMs, tz) === 0 && at >= DAY_FROM && at <= DAY_TO && Math.abs(morning - lands) > 60 * 60_000
    })
    .map(([minutes, label, short]): LaterChoice => ({ minutes, label, short, at: say(nowMs + minutes * 60_000) }))
  if (options.emergency) return quick
  const sameDay = daysAhead(new Date(morning).toISOString(), nowMs, tz) === 0
  return [...quick, {
    until: new Date(morning).toISOString(),
    label: sameDay ? "Remind me in the morning" : "Remind me tomorrow",
    short: `${sameDay ? "This morning" : "Tomorrow"} ${time(new Date(morning).toISOString(), tz).replace(":00", "")}`,
    at: say(morning),
  }]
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
