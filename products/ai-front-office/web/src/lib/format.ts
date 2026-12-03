export function compactDate(value: string, tz: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value))
}

/** A visit time as said in a text: "Tue, Dec 1 at 2:00 PM". */
export function visitWords(value: string, tz: string): string {
  const at = new Date(value)
  const day = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric" }).format(at)
  return `${day} at ${timeOnly(value, tz)}`
}

export function timeOnly(value: string, tz: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(new Date(value))
}

export function dateKey(value: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(value)
}

export function dayLabel(value: string, tz: string, nowMs: number): string {
  const key = dateKey(new Date(value), tz)
  if (key === dateKey(new Date(nowMs), tz)) return "Today"
  if (key === dateKey(new Date(nowMs + 86_400_000), tz)) return "Tomorrow"
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric" }).format(new Date(value))
}

export function formatPhone(phone: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone)
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : phone
}

/**
 * Who called: the name they gave, else the number they called from. "Unknown caller" only when there is no
 * number either (blocked or withheld).
 */
export function callerLabel(call: { phone: string | null; fields: { callerName: string | null } } | undefined): string {
  return call?.fields.callerName?.trim() || (call?.phone ? formatPhone(call.phone) : "Unknown caller")
}

/**
 * What Otto got on the call, never a to-do (walk 12: "Handled" on the badge beside "Outcome: Needs your OK").
 * "Needs your OK" only while a time the caller asked for waits on the owner (`asked`); any other call Otto passed on
 * is "Took a message". Mirrors src/http/calls-csv.ts.
 */
export function outcomeWords(outcome: string, asked = false): string {
  if (outcome === "pending_confirmation") return asked ? "Needs your OK" : "Took a message"
  return ({ in_progress: "On the call", booked: "Booked", handoff_queued: "Took a message", ignored_spam: "Likely spam", failed: "Call dropped" } as Record<string, string>)[outcome] ?? "Took a message"
}

interface StatusTask { status: string; ownerOutcome?: string | null; completionSource?: string | null; completedAt: string | null; updatedAt: string; dueAt: string }

/**
 * The call page's status rows (walk 12): one status, the same as the badge. A call the owner closed says what they
 * marked ("You marked: Handled, Nov 30, 11:26 PM") in place of Otto's result; one put off with Later says "Waiting"
 * and when it comes back; an open one says what Otto got and when to call back by. `marked`: the owner's word for a
 * closed call (lib/outcome outcomeLabel).
 */
export function statusFacts(input: {
  call: { outcome: string; fields: { requestedStart: string | null } }
  task: StatusTask | null | undefined
  nowMs: number
  date: (iso: string) => string
  marked: (ownerOutcome: string | null | undefined) => string
}): { outcome: [string, string]; when: [string, string] | null } {
  const { call, task, nowMs, date } = input
  // Closed by the owner: their mark is the outcome. A booking Otto verified closed it, not the owner: Otto's result.
  if (task?.status === "completed" && task.completionSource !== "verified_booking") {
    return { outcome: ["You marked", `${input.marked(task.ownerOutcome)}, ${date(task.completedAt ?? task.updatedAt)}`], when: null }
  }
  if (task?.status === "snoozed" && Date.parse(task.dueAt) > nowMs) return { outcome: ["Outcome", "Waiting"], when: ["Comes back", date(task.dueAt)] }
  const open = task?.status === "open" || task?.status === "snoozed"
  return {
    outcome: ["Outcome", outcomeWords(call.outcome, open && Boolean(call.fields.requestedStart))],
    when: open && task ? ["Call back by", date(task.dueAt)] : null,
  }
}

/**
 * The time a caller asked for, short enough for a card's meta line: "today at 2:00 PM", "tomorrow at 10:00 AM",
 * "Thu at 9:00 AM" (this week), "Dec 9 at 9:00 AM".
 */
export function askedWhen(value: string, nowMs: number, tz: string): string {
  const day = (ms: number) => Date.parse(`${dateKey(new Date(ms), tz)}T00:00:00Z`)
  const days = Math.round((day(Date.parse(value)) - day(nowMs)) / 86_400_000)
  const at = `at ${timeOnly(value, tz)}`
  if (days === 0) return `today ${at}`
  if (days === 1) return `tomorrow ${at}`
  if (days > 1 && days < 7) return `${new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date(value))} ${at}`
  return `${new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" }).format(new Date(value))} ${at}`
}

/** "Next step" earns its row only when it says more than the Outcome row above it (walk 11-30: "Call back" twice). */
export function nextStepAdds(reason: string | null | undefined, outcome: string): boolean {
  const plain = (words: string) => words.trim().toLowerCase().replace(/[.!]+$/, "")
  return Boolean(reason && plain(reason)) && plain(reason!) !== plain(outcome)
}

export function notificationWords(state: string): string {
  return ({ pending: "Queued", sending: "Sending", sent: "Sent", delivered: "Delivered", delivery_failed: "Not delivered", delivery_unconfirmed: "Sent, not confirmed", retry: "Retrying", dead: "Failed" } as Record<string, string>)[state] ?? state
}

/**
 * Directions to the caller. In the Call Otto app the phone's own maps app opens: Apple Maps on iPhone, the default
 * maps app on Android (geo:). In a browser, Google Maps. platform: lib/native.ts nativePlatform().
 */
export function mapsUrl(address: string, platform: "ios" | "android" | null = null): string {
  if (platform === "ios") return `https://maps.apple.com/?q=${encodeURIComponent(address)}`
  if (platform === "android") return `geo:0,0?q=${encodeURIComponent(address)}`
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`
}

/** "$49.99", or "$49" for whole dollars. */
export function money(cents: number): string {
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`
}

/** "75¢" under a dollar: how the per-call price reads. */
export function perCall(cents: number): string {
  return cents < 100 ? `${cents}¢` : money(cents)
}

/** The lead guarantee, word for word (mirrors LEAD_GUARANTEE on the server). */
export const LEAD_GUARANTEE = "If Call Otto doesn’t send you at least one real customer lead in your first 30 days, reply to your receipt (or tap Request refund) and we’ll refund your first month."

/** Shown right next to every add-on switch, word for word (src/domain/plans.ts FAIR_USE_LINE). */
export const FAIR_USE_LINE = "No extra-call charges up to 3× your plan’s calls."

/**
 * The add-on's name, word for word (src/domain/plans.ts ADDON_NAME). It triples the plan's calls with a cap, so it is
 * never called "Unlimited" (walk 13: FTC v. AT&T Mobility, capped "unlimited" data).
 */
export const ADDON_NAME = "Busy season boost"
/** Its one line, under the name (src/domain/plans.ts ADDON_LINE). */
export const ADDON_LINE = "3× your monthly calls"

/** Whole calendar days from today to that day in the shop's time zone (negative: in the past). */
function daysFrom(value: string, nowMs: number, tz: string): number {
  const day = (ms: number) => Date.parse(`${dateKey(new Date(ms), tz)}T00:00:00Z`)
  return Math.round((day(Date.parse(value)) - day(nowMs)) / 86_400_000)
}

/** "4 PM", "1:30 PM": the minutes only when there are some. */
export function shortTime(value: string, tz: string): string {
  return timeOnly(value, tz).replace(":00 ", " ")
}

/**
 * A job card's time, short (walk 13: "Visit Dec 1, 4:00 PM" on every card was too long): "Today 4 PM",
 * "Tomorrow 11 AM", "Yesterday 9 AM", "Sat 1:30 PM" within six days either way, else "Nov 30, 4 PM".
 */
export function shortWhen(value: string, nowMs: number, tz: string): string {
  const day = shortDay(value, nowMs, tz)
  return `${day}${day.includes(" ") ? "," : ""} ${shortTime(value, tz)}`
}

/** The day alone: "Today", "Yesterday", "Tomorrow", "Sat" within six days either way, else "Nov 30". */
export function shortDay(value: string, nowMs: number, tz: string): string {
  const days = daysFrom(value, nowMs, tz)
  if (days === 0) return "Today"
  if (days === 1) return "Tomorrow"
  if (days === -1) return "Yesterday"
  if (Math.abs(days) < 7) return new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date(value))
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" }).format(new Date(value))
}

/** What a paid add-on (call recordings, Chase) says to a shop on free creator access (server: domain/billing.ts). */
export const CREATOR_ADDON_NOTE = "Not included with creator access."
