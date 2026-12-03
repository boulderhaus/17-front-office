/**
 * The bell's list: what happened on calls that the owner would want to know, newest first. Built from the
 * dashboard the app already loads (calls and their follow-ups), plus the alerts we sent the owner (texts, pushes,
 * emails, urgent calls: the same record the call page lists under "Alerts we sent you"), so a call we told the owner
 * about is never missing from the bell (walk 12: "No alerts yet" while the call page showed a delivered text).
 * Self-contained types (no imports), so the rules are tested without a browser.
 */

export type AlertKind = "urgent" | "callback" | "booked" | "short" | "call" | "reminder"

/** One alert we sent about a call (GET /api/app/alerts), with enough of the call to name it. */
export interface SentAlert {
  callId: string
  kind: "call" | "urgent" | "reminder"
  at: string
  call: { phone?: string | null; outcome: string; fields: { callerName: string | null; problemDescription: string } }
}

export interface AlertItem { kind: AlertKind; callId: string; at: string; title: string; detail: string }

interface AlertCall {
  id: string
  startedAt: string
  endedAt: string | null
  durationSeconds: number | null
  outcome: string
  phone?: string | null
  fields: { callerName: string | null; problemDescription: string; requestedStart: string | null; address?: string | null }
  emergency: { emergency: boolean } | null
}
interface AlertTask { callId: string; status: string; priority: string; dueAt: string; updatedAt?: string }

/** A call that ended before Otto got the details: under 20 seconds. Spam never counts. */
const SHORT_SECONDS = 20

const later = (...values: Array<string | null | undefined>) => values.filter((value): value is string => Boolean(value)).sort().reverse()[0]!

/** The words for a call that ended before Otto got the details, on the badge, the call page and the bell. */
export const HUNG_UP_EARLY = "Hung up early"
export const HUNG_UP_EARLY_LINE = "Ended before Otto got the details"

/**
 * A caller who hung up early (walk 12-02: the list said "Answered", the page "Took a message" and the bell "Hung up
 * early" for the same 9-second call): ended under 20 seconds with nothing useful captured (no name, no problem, no
 * address), and not booked, spam, still on the line or urgent. A short call that did get a name, a problem or an
 * address keeps its normal label and job type. One rule for the Calls list, the call page, Jobs and the bell.
 */
export function hungUpEarly(call: { endedAt?: string | null; durationSeconds?: number | null; outcome: string; emergency?: { emergency?: boolean } | null; fields?: { callerName?: string | null; problemDescription?: string | null; address?: string | null } } | undefined): boolean {
  if (!call || call.endedAt == null || call.durationSeconds == null || call.durationSeconds >= SHORT_SECONDS) return false
  if (call.outcome === "booked" || call.outcome === "ignored_spam" || call.outcome === "in_progress") return false
  if (call.emergency?.emergency) return false
  const said = (value: string | null | undefined) => Boolean(value?.trim())
  return !said(call.fields?.callerName) && !said(call.fields?.problemDescription) && !said(call.fields?.address)
}

/**
 * at: when the alert appeared (the call ended, the call back came due, the follow-up changed), not when the call
 * started, so something that turned urgent after the bell was opened still gets the dot and sorts as new.
 * The list stops at `limit`, but an open urgent call or call back is never pushed off by newer bookings.
 */
export function buildAlerts<C extends AlertCall>(input: { calls: C[]; tasks: AlertTask[]; nowMs: number; who?: (call: C) => string; sent?: SentAlert[]; whoSent?: (call: SentAlert["call"]) => string }, limit = 20): AlertItem[] {
  const tasks = new Map(input.tasks.map((task) => [task.callId, task]))
  const items: AlertItem[] = []
  for (const call of input.calls) {
    if (call.outcome === "ignored_spam" || call.outcome === "in_progress") continue
    const who = input.who?.(call) ?? (call.fields.callerName?.trim() || "Unknown caller")
    const problem = call.fields.problemDescription?.trim()
    const task = tasks.get(call.id)
    const dueNow = task?.status === "snoozed" && Date.parse(task.dueAt) <= input.nowMs
    const open = task && (task.status === "open" || dueNow)
    const ended = call.endedAt ?? call.startedAt
    const taskAt = task ? later(ended, task.updatedAt, dueNow ? task.dueAt : null) : ended
    const short = hungUpEarly(call)
    if (call.outcome === "booked") {
      items.push({ kind: "booked", callId: call.id, at: ended, title: `New booking: ${who}`, detail: problem || "Booked on the call" })
    } else if (open && (task.priority === "high" || call.emergency?.emergency)) {
      items.push({ kind: "urgent", callId: call.id, at: taskAt, title: `${(call.emergency as { severity?: string } | null | undefined)?.severity === "life_safety" ? "Emergency" : "Urgent"}: ${who}`, detail: problem || "Call back now" })
    } else if (short) {
      items.push({ kind: "short", callId: call.id, at: ended, title: `${HUNG_UP_EARLY}: ${who}`, detail: HUNG_UP_EARLY_LINE })
    } else if (call.outcome === "failed") {
      items.push({ kind: "short", callId: call.id, at: ended, title: `Call dropped: ${who}`, detail: problem || "The call cut off" })
    } else if (open) {
      // "Call back Grace Kim" (walk 12): "is waiting" read as the Waiting list, which holds calls put off with Later.
      items.push({ kind: "callback", callId: call.id, at: taskAt, title: `Call back ${who}`, detail: problem || "Wants a call back" })
    }
  }
  // Alerts we sent: a call already in the list keeps its row (with the alert's time, when newer); any other call we
  // told the owner about gets one row of its own.
  const listed = new Map(items.map((item) => [item.callId, item]))
  // Rows that only say what we sent: history, never open work, so they never stand in for a caller's open call back.
  const history = new Set<AlertItem>()
  const spam = new Set(input.calls.filter((call) => call.outcome === "ignored_spam").map((call) => call.id))
  for (const alert of [...(input.sent ?? [])].sort((left, right) => right.at.localeCompare(left.at))) {
    if (spam.has(alert.callId) || alert.call.outcome === "ignored_spam") continue
    const known = listed.get(alert.callId)
    if (known) { if (alert.at > known.at) known.at = alert.at; continue }
    const who = input.whoSent?.(alert.call) ?? (alert.call.fields.callerName?.trim() || "Unknown caller")
    const problem = alert.call.fields.problemDescription?.trim()
    const item: AlertItem = alert.kind === "urgent" ? { kind: "urgent", callId: alert.callId, at: alert.at, title: `Urgent: ${who}`, detail: problem || "Urgent call" }
      : alert.kind === "reminder" ? { kind: "reminder", callId: alert.callId, at: alert.at, title: `Reminder: call ${who} back`, detail: problem || "You said you’d call back" }
        : alert.call.outcome === "booked" ? { kind: "booked", callId: alert.callId, at: alert.at, title: `New booking: ${who}`, detail: problem || "Booked on the call" }
          : { kind: "call", callId: alert.callId, at: alert.at, title: `New call: ${who}`, detail: problem || "See the call" }
    items.push(item)
    listed.set(alert.callId, item)
    history.add(item)
  }
  const newest = (list: AlertItem[]) => list.sort((left, right) => right.at.localeCompare(left.at))
  // One open alert per caller and job (walk 11-26): the urgent one if any, else the newest. Others stay on their calls.
  // Another name or street from the same number is its own job (walk 12; the same rule as lib/jobs oneJobPerCaller).
  const callOf = new Map(input.calls.map((call) => [call.id, call]))
  const seen: Array<{ phone: string; name: string | null; street: string | null }> = []
  const open = (item: AlertItem) => (item.kind === "urgent" || item.kind === "callback") && !history.has(item)
  const plain = (value: string | null | undefined) => value?.trim().toLowerCase().replace(/[.,]/g, " ").replace(/\s+/g, " ").trim() || null
  const waiting = items.filter(open)
    .sort((left, right) => Number(right.kind === "urgent") - Number(left.kind === "urgent") || right.at.localeCompare(left.at))
    .filter((item) => {
      const call = callOf.get(item.callId)
      if (!call?.phone) return true
      const name = plain(call.fields.callerName)?.split(" ")[0] ?? null
      const street = plain(call.fields.address?.split(",")[0])?.split(" ").slice(0, 2).join(" ") ?? null
      const same = seen.find((one) => one.phone === call.phone && (!name || !one.name || one.name === name) && (!street || !one.street || one.street === street))
      if (same) {
        same.name ??= name
        same.street ??= street
        return false
      }
      seen.push({ phone: call.phone, name, street })
      return true
    })
  const rest = newest(items.filter((item) => !open(item))).slice(0, Math.max(0, limit - waiting.length))
  return newest([...waiting, ...rest])
}

/** New since the bell was last opened: the dot on the bell. */
export function unseenAlerts(items: AlertItem[], seenAt: string | null): number {
  return items.filter((item) => !seenAt || item.at > seenAt).length
}
