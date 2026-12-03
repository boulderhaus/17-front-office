/**
 * Jobs as a board: four columns in the order a job moves (Needs reply, Waiting, Booked, Done), each card the
 * caller, the problem, when, and one next step. Pure (no imports), so the columns are tested without a browser.
 */

export type JobColumnId = "reply" | "waiting" | "booked" | "done"
export type JobTone = "danger" | "warn" | "good" | "neutral"

interface JobCall { id: string; startedAt: string; outcome: string; fields: { requestedStart: string | null } }
type RankCall = Parameters<typeof replyRank>[1]
interface JobTask { callId: string; priority: string; dueAt: string; completedAt: string | null; updatedAt: string; ownerOutcome?: string | null }

/** A closed job's word: what the owner said happened (walk 11-30), or Done. Same words as lib/outcome. */
const CLOSED_LABEL: Record<string, string> = { handled: "Handled", declined: "Not a fit", spam: "Spam" }

/**
 * `when` is shown on the card; `whenLabel` says what it is (to a screen reader when it isn't shown). Walk 13: "Visit"
 * on every card was too long, so a visit shows its time alone ("Sat 4 PM"); a closed call in Done says "Done Nov 26"
 * (`showLabel`) and carries its outcome badge, so the two never read alike. Waiting's `when` reads "Back at 10:19 PM".
 */
export interface JobCard<C> { call: C; label: string; tone: JobTone; when: string; whenLabel: string; showLabel?: boolean; action: "call" | null; sortAt: string }

/** Rows a phone column shows before "Show all", and cards a computer column shows (it scrolls on its own). */
export const PHONE_CAP = 5
export const BOARD_CAP = 25

/** How long ago, in the fewest words: Just now, 12m ago, 3h ago, 1d ago (elapsed time, so 25 hours is never "Yesterday" two days back). */
export function agoLabel(iso: string, nowMs: number): string {
  const minutes = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 60_000))
  if (minutes < 1) return "Just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

/**
 * Where an open call sits in Needs reply (walk 12-02: a gas smell sat under a no-heat call): emergencies first, then
 * urgent calls, then everything else. Calls, Jobs, the bell and All calls all put an emergency on top.
 */
export function replyRank(task: { priority: string }, call: { emergency?: { emergency?: boolean; severity?: string } | null } | undefined): number {
  if (call?.emergency?.severity === "life_safety") return 0
  if (task.priority === "high" || call?.emergency?.emergency) return 1
  return 2
}

/** lib/alerts hungUpEarly, repeated here so this file stays import-free: ended under 20 seconds, not urgent. */
function shortCall(call: { outcome: string } & { endedAt?: string | null; durationSeconds?: number | null; emergency?: { emergency?: boolean } | null }): boolean {
  if (call.endedAt == null || call.durationSeconds == null || call.durationSeconds >= 20) return false
  return !["booked", "ignored_spam", "in_progress"].includes(call.outcome) && !call.emergency?.emergency
}

/** The first `cap` cards, unless the owner asked for all; `hidden` is what "Show all" would add. */
export function cappedCards<T>(cards: T[], cap: number, all: boolean): { shown: T[]; hidden: number } {
  const shown = all ? cards : cards.slice(0, cap)
  return { shown, hidden: cards.length - shown.length }
}
export interface JobColumn<C> { id: JobColumnId; title: string; empty: string; cards: Array<JobCard<C>> }

/**
 * Every job lands in exactly one column. Needs reply: urgent first, then the newest call; Waiting: the soonest back;
 * Booked: the soonest visit. A call with a follow-up still open is in Needs reply or Waiting, even if
 * it was booked; a booked visit still ahead (however far) is in Booked; a visit that has passed, or a follow-up
 * the owner closed, is in Done, newest first.
 */
export function jobColumns<C extends JobCall, T extends JobTask>(input: {
  callsById: Map<string, C>; actionable: T[]; snoozed: T[]; handled: T[]; nowMs: number
  date: (iso: string) => string
  /** The day alone, for when a closed call was closed ("Nov 26", "Yesterday": lib/format shortDay). Left out: `date`. */
  day?: (iso: string) => string
  /** When a waiting call comes back, in words ("Back at 10:19 PM": lib/waiting backLabel). Left out: "Back " and the date. */
  back?: (iso: string) => string
}): Array<JobColumn<C>> {
  const cards = (tasks: T[], make: (task: T, call: C) => JobCard<C>) => tasks.flatMap((task) => {
    const call = input.callsById.get(task.callId)
    return call ? [make(task, call)] : []
  })
  const taskOf = new Map(input.actionable.map((task) => [task.callId, task]))
  const rankTask = (card: JobCard<C>) => taskOf.get(card.call.id) ?? { priority: "normal" }
  const reply = cards(input.actionable, (task, call) => {
    const rank = replyRank(task, call as RankCall)
    const urgent = rank <= 1
    const lifeSafety = rank === 0
    // Always how long the caller has waited (walk 11-26 sim): a due time beside "6h ago" read like a call time.
    return { call, label: lifeSafety ? "Emergency" : urgent ? "Urgent" : shortCall(call) ? "Hung up early" : call.outcome === "failed" ? "Call dropped" : call.fields.requestedStart ? "Confirm time" : "Call back", tone: urgent ? "danger" : call.fields.requestedStart ? "warn" : "neutral", whenLabel: "Called", when: agoLabel(call.startedAt, input.nowMs), action: "call", sortAt: call.startedAt } as JobCard<C>
  }).sort((left, right) => replyRank(rankTask(left), left.call as RankCall) - replyRank(rankTask(right), right.call as RankCall) || right.sortAt.localeCompare(left.sortAt))
  // Walk 12: a bare date on a Waiting card didn't say it comes back then.
  const waiting = cards(input.snoozed, (task, call) => ({ call, label: "Waiting", tone: "neutral", whenLabel: "Back", when: input.back ? input.back(task.dueAt) : `Back ${input.date(task.dueAt)}`, action: "call", sortAt: task.dueAt }))
    .sort((left, right) => left.sortAt.localeCompare(right.sortAt))
  const open = new Set([...reply, ...waiting].map((card) => card.call.id))
  const bookedCalls = [...input.callsById.values()].filter((call) => call.outcome === "booked" && !open.has(call.id))
  const ahead = (call: C) => Boolean(call.fields.requestedStart) && Date.parse(call.fields.requestedStart!) >= input.nowMs
  // Booked with no time yet (the owner marked it Booked and picked none): still Booked, after the dated visits.
  const booked = [
    ...bookedCalls.filter(ahead).map((call): JobCard<C> => ({ call, label: "Booked", tone: "good", whenLabel: "Visit", when: input.date(call.fields.requestedStart!), action: null, sortAt: call.fields.requestedStart! })),
    ...bookedCalls.filter((call) => !call.fields.requestedStart).map((call): JobCard<C> => ({ call, label: "Booked", tone: "good", whenLabel: "Visit", when: "Time not set", action: null, sortAt: `9999 ${call.startedAt}` })),
  ].sort((left, right) => left.sortAt.localeCompare(right.sortAt))
  const visited = bookedCalls.filter((call) => call.fields.requestedStart && !ahead(call))
    .map((call): JobCard<C> => ({ call, label: "Done", tone: "neutral", whenLabel: "Visit", when: input.date(call.fields.requestedStart ?? call.startedAt), action: null, sortAt: call.fields.requestedStart ?? call.startedAt }))
  const closed = cards(input.handled.filter((task) => !open.has(task.callId)), (task, call) => ({ call, label: CLOSED_LABEL[task.ownerOutcome ?? ""] ?? "Done", tone: "neutral", whenLabel: "Done", showLabel: true, when: (input.day ?? input.date)(task.completedAt ?? task.updatedAt), action: null, sortAt: task.completedAt ?? task.updatedAt }))
  const done = [...new Map([...visited, ...closed].map((card) => [card.call.id, card])).values()].sort((left, right) => right.sortAt.localeCompare(left.sortAt))
  return [
    { id: "reply", title: "Needs reply", empty: "Nobody needs a reply.", cards: reply },
    { id: "waiting", title: "Waiting", empty: "Calls you put off with Later wait here.", cards: waiting },
    { id: "booked", title: "Booked", empty: "Nothing booked yet.", cards: booked },
    { id: "done", title: "Done", empty: "Nothing done yet.", cards: done },
  ]
}

/** ?tab=: the column a phone shows. Old links (handled, complete, all) land on the nearest one. */
export function jobTab(value: string | null): JobColumnId {
  if (value === "handled" || value === "complete") return "done"
  return value === "waiting" || value === "booked" || value === "done" ? value : "reply"
}

/**
 * The same caller on the same job: the first name and the street match, or one call doesn't say (a hang-up with no
 * details). Walk 12: a spouse or a property manager calling from one number about another job is a job of its own.
 */
export function sameJob(left: CallerKey, right: CallerKey): boolean {
  return (!left.name || !right.name || left.name === right.name) && (!left.street || !right.street || left.street === right.street)
}

export interface CallerKey { name: string | null; street: string | null }

/** First name, and the house number and street name ("18 birch": Ln or Lane alike), lowercased, for sameJob. */
export function callerKey(fields: { callerName?: string | null; address?: string | null } | undefined): CallerKey {
  const plain = (value: string | null | undefined) => value?.trim().toLowerCase().replace(/[.,]/g, " ").replace(/\s+/g, " ").trim() || null
  return { name: plain(fields?.callerName)?.split(" ")[0] ?? null, street: plain(fields?.address?.split(",")[0])?.split(" ").slice(0, 2).join(" ") ?? null }
}

/**
 * One job per caller (walk 11-26): four calls from Dana are one job, not four cards. Her job is her most urgent call,
 * then her newest; `earlier` maps that call to her other open calls, which Done and Later close with it. Calls from
 * one number group only when they are the same job (sameJob: walk 12, an emergency, another name's AC tune-up and a
 * no-name call became one card, and Done closed all three). Calls with no number, and spam, stay one job each.
 * Keeps the order it was given.
 */
export function oneJobPerCaller<T extends { callId: string; priority: string }>(tasks: T[], callsById: ReadonlyMap<string, { phone: string | null; startedAt: string; outcome: string; fields?: { callerName?: string | null; address?: string | null } }>): { jobs: T[]; earlier: Map<string, string[]> } {
  const newer = (left: T, right: T) => (callsById.get(left.callId)?.startedAt ?? "") > (callsById.get(right.callId)?.startedAt ?? "")
  interface Group { phone: string; key: CallerKey; lead: T; members: string[] }
  const groups: Group[] = []
  const groupOf = new Map<string, Group>()
  for (const task of tasks) {
    const call = callsById.get(task.callId)
    if (!call?.phone || call.outcome === "ignored_spam") continue
    const key = callerKey(call.fields)
    const group = groups.find((one) => one.phone === call.phone && sameJob(one.key, key))
    if (!group) {
      const created: Group = { phone: call.phone, key, lead: task, members: [task.callId] }
      groups.push(created)
      groupOf.set(task.callId, created)
      continue
    }
    // The group takes the first name and street it learns, so a later call from someone else still stands apart.
    group.key = { name: group.key.name ?? key.name, street: group.key.street ?? key.street }
    group.members.push(task.callId)
    groupOf.set(task.callId, group)
    const current = group.lead
    if ((task.priority === "high" && current.priority !== "high") || (task.priority === current.priority && newer(task, current))) group.lead = task
  }
  const earlier = new Map<string, string[]>()
  for (const group of groups) {
    const others = group.members.filter((callId) => callId !== group.lead.callId)
    if (others.length) earlier.set(group.lead.callId, others)
  }
  return { jobs: tasks.filter((task) => { const group = groupOf.get(task.callId); return !group || group.lead === task }), earlier }
}
