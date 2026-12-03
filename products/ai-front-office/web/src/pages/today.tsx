import { setupCardLine, setupCardSteps } from "@/lib/dial-done"
import { useState, type ReactNode } from "react"
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom"
import { ArrowRight, CalendarClock, Check, ChevronRight, Clock, Loader2, MapPin, MapPinOff, MessageSquare, Phone, PhoneForwarded, PhoneIncoming, RotateCcw } from "lucide-react"
import { toast } from "sonner"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { CallLink, Empty, ListBox, MoreLink, Muted, SectionTitle, ToneBadge, usePage } from "@/components/app/bits"
import { ActionBar, addressFact, CallBackNote, CallHeader, callLabel, ExtraAnswers, Facts, LaterMenu, phoneFact, SafetyNote, SpamNote, ConfirmNote, confirmingTime, StatusBar, textAction, Transcript, type Action } from "@/components/app/call-parts"
import { AlertsOffNotice, LineStatus } from "@/components/app/shell"
import { api } from "@/lib/api"
import { derive, forwardingOn, shortAddress, urgency } from "@/lib/derive"
import { allCallsRowSelected, attentionRowSelected, nextOpenCall, PANEL_EDGE, panelSearch, revealDelta, ROW_FOCUS, rowShowsDone, SELECTED_ROW, stillOpenCalls } from "@/lib/selection"
import { createTaskGate, groupedPost, QUIET_MS, runTaskAction, type TaskAction, type TaskDeps, type TaskMoves, type TaskOptions } from "@/lib/task-action"
import { askOutcome } from "@/components/app/outcome-dialog"
import { outcomeLabel } from "@/lib/outcome"
import { askedWhen, callerLabel, compactDate, dateKey, money, perCall, timeOnly } from "@/lib/format"
import { useMediaQuery, useMode } from "@/lib/mode"
import type { ApiCall, ApiDashboard, ApiTask } from "@/lib/types"
import { cn, tapWidth } from "@/lib/utils"
import { callOrigin, JUMP } from "@/lib/nav"
import { usageTile, COUNT_NOTE } from "@/lib/usage-tile"
import { backLabel, laterChoices, laterHint, laterThen, ownerGetsTexts, quietWords } from "@/lib/waiting"
import { useFreshDashboard } from "@/lib/fresh"
import { HUNG_UP_EARLY_LINE, hungUpEarly } from "@/lib/alerts"
import { EmergencyTimeline, emergencyFor, OpenEmergencies } from "@/components/app/emergency-followup"

// One gate for every Done, Later and Undo on the page: one save at a time, and a double-click never reaches the next caller.
const taskGate = createTaskGate()

// A caller's other open calls closed with their job, by the job's call: Undo reopens the same ones.
const closedWith = new Map<string, string[]>()

export function useTaskActions() {
  const { reload, dashboard } = useMode()
  const one = (callId: string, action: TaskAction, minutes?: number, options: TaskOptions = {}) => api(`/api/app/calls/${encodeURIComponent(callId)}/task`, { method: "POST", body: { action, ...(minutes ? { minutes } : {}), ...options } })
  const deps: TaskDeps = {
    // One job per caller: Done and Later on it close the caller's other open calls too, so none comes back.
    post: groupedPost(one, (callId) => (dashboard ? derive(dashboard).earlier.get(callId) ?? [] : []), closedWith),
    reload,
    toast: { success: (message, options) => void toast.success(message, options), message: (message) => void toast(message), error: (message) => void toast.error(message) },
    gate: taskGate,
  }
  return (callId: string, action: TaskAction, minutes?: number, moves: TaskMoves = {}, options: TaskOptions = {}): Promise<boolean> => runTaskAction(deps, callId, action, minutes, moves, options)
}

/**
 * Done asks what happened (walk 11-30): Booked, Call back later, Handled, Not a fit or Spam, then saves it like
 * Done always did (the panel moves on, Undo in the toast).
 */
export function useAskOutcome() {
  const { dashboard } = useMode()
  const act = useTaskActions()
  const later = useLater()
  return (callId: string, call: ApiCall | undefined, run: (action: TaskAction, minutes: number | undefined, options: TaskOptions) => Promise<boolean> = (action, minutes, options) => act(callId, action, minutes, {}, options), mode?: "pick-later") => askOutcome({
    name: call?.fields.callerName?.trim().split(/\s+/)[0] || null,
    tz: dashboard?.shop.timezone ?? "America/New_York",
    requestedStart: call?.fields.requestedStart ?? null,
    laterNote: later.then,
    // The same reminders as the Later menu (walk 12: the two Later paths behaved differently).
    laterPicks: later.choices(call),
    // A caller's other open calls close with this one (one job per caller): the question names them first.
    alsoCloses: dashboard ? alsoClosesWith(dashboard, callId) : [],
    ...(mode === "pick-later" ? { pickLater: true } : {}),
    run,
  })
}

/** The other open calls that Done or Later on this job changes too, by who called and what about. */
function alsoClosesWith(dashboard: ApiDashboard, callId: string): string[] {
  const d = derive(dashboard)
  return (d.earlier.get(callId) ?? []).map((id) => d.callsById.get(id)).filter((call): call is ApiCall => Boolean(call))
    .map((call) => [callerLabel(call), call.fields.problemDescription?.trim()].filter(Boolean).join(": "))
}

/**
 * Later's choices, each with the time it brings the call back, and one line on what happens then (walk 12: "you're
 * gonna remind me in an hour. How? Through text?"). "we text you" only when texts reach the owner. Never in the night:
 * the last choice is the shop's opening time. An emergency call gets only the quick reminders, never the morning.
 */
export function useLater() {
  const { dashboard } = useMode()
  const tz = dashboard?.shop.timezone ?? "America/New_York"
  const texts = dashboard ? ownerGetsTexts({ role: dashboard.viewer.role, alertsOn: dashboard.shop.alertsOn, textsLive: dashboard.shop.textsLive }) : false
  const choices = (call?: ApiCall | null) => laterChoices(Date.now(), tz, dashboard?.shop.opensAt, { emergency: Boolean(call?.emergency?.emergency) })
  return { choices, note: laterHint(texts), then: laterThen(texts) }
}

/** Later's menu for this call: each reminder, then "Pick a time…" (the Done question's day and time boxes). */
function laterMenu(later: ReturnType<typeof useLater>, call: ApiCall | null | undefined, snooze: (minutes: number | undefined, options: TaskOptions) => void, pick: () => void): NonNullable<Action["menu"]> {
  return [
    ...later.choices(call).map((choice) => ({ label: choice.label, detail: choice.at, onSelect: () => snooze(choice.minutes, choice.until ? { until: choice.until } : {}) })),
    { label: "Pick a time…", onSelect: pick },
  ]
}

/** Done / Later for an open follow-up, Reopen for a handled one: the same tiles everywhere a call is shown. */
export function useTaskTiles() {
  const { preview, dashboard, reload } = useMode()
  const act = useTaskActions()
  const ask = useAskOutcome()
  const later = useLater()
  // From the click until the list has reloaded, and a moment longer when the panel moved on to the next caller,
  // the status buttons are disabled: a second click never lands on the next caller's Done.
  const [pending, setPending] = useState(false)
  return (task: ApiTask | null | undefined, after?: () => Promise<void> | void, moves?: TaskMoves, call?: ApiCall): Action[] => {
    // A visit Otto booked itself has no follow-up of its own (walk 12: only "Delete this call record" was left). It
    // gets Change time and Reopen, the same as a job the owner marked Booked.
    const ottoBooked = call?.outcome === "booked" && (!task || (task.status === "completed" && task.completionSource === "verified_booking"))
    if (preview || (!ottoBooked && (!task || task.status === "cancelled"))) return []
    const callId = task?.callId ?? call!.id
    const run = async (action: TaskAction, minutes?: number, options: TaskOptions = {}): Promise<boolean> => {
      setPending(true)
      let moved = false
      let saved = false
      const tracked: TaskMoves | undefined = moves && { ...moves, leave: () => { moved = true; moves.leave?.() } }
      try {
        saved = await act(callId, action, minutes, tracked, options)
        if (saved) await after?.()
      } finally {
        if (moved) window.setTimeout(() => setPending(false), QUIET_MS)
        else setPending(false)
      }
      return saved
    }
    if (ottoBooked || task?.status === "completed") {
      const reopen: Action = { key: "reopen", label: "Reopen", icon: <RotateCcw />, group: "status", disabled: pending, busy: pending, onClick: () => void run("reopen") }
      // A job the owner marked Booked: the visit time can change without reopening it (the same Booked time picker).
      if (!ottoBooked && task?.ownerOutcome !== "booked") return [reopen]
      const changeTime = () => askOutcome({
        name: call?.fields.callerName?.trim().split(/\s+/)[0] || null,
        tz: dashboard?.shop.timezone ?? "America/New_York",
        requestedStart: task?.ownerOutcome === "booked" ? task.bookedFor ?? null : call?.fields.requestedStart ?? null,
        changeTime: true,
        // Otto books only once the visit is on the owner's Google Calendar: the app can't move it there.
        calendarNote: ottoBooked,
        run: async (_action, _minutes, options) => {
          setPending(true)
          try {
            await api(`/api/app/calls/${encodeURIComponent(callId)}/task`, { method: "POST", body: { action: "complete", ...options } })
            await reload()
            await after?.()
            toast.success(options.bookedFor ? "Time changed." : "Time cleared.")
            return true
          } catch (error) {
            toast.error(error instanceof Error ? error.message : "That didn’t save. Please try again.")
            return false
          } finally {
            setPending(false)
          }
        },
      })
      return [{ key: "change-time", label: "Change time", icon: <CalendarClock />, group: "status", disabled: pending, busy: pending, onClick: changeTime }, reopen]
    }
    return [
      { key: "done", label: "Done", icon: <Check />, group: "status", disabled: pending, busy: pending, onClick: () => ask(callId, call, run) },
      { key: "later", label: "Later", icon: <Clock />, group: "status", disabled: pending, busy: pending, menuNote: later.note, menu: laterMenu(later, call, (minutes, options) => void run("snooze", minutes, options), () => ask(callId, call, run, "pick-later")) },
    ]
  }
}

export function TodayPage() {
  const { dashboard, preview, base } = useMode()
  const [params] = useSearchParams()
  const location = useLocation()
  const wide = useMediaQuery("(min-width: 1024px)")
  useFreshDashboard()
  if (!dashboard) return null
  // Old links: /app?view=pipeline|calendar
  const legacy = params.get("view")
  if (legacy === "pipeline" || legacy === "calendar") return <Navigate to={`${base}/${legacy === "pipeline" ? "jobs" : "calendar"}${params.get("call") ? `?call=${params.get("call")}` : ""}`} replace />
  const d = derive(dashboard)
  const selectedId = params.get("call")
  const selected = selectedId ? d.callsById.get(selectedId) ?? null : null
  // The last waiting caller was just marked done or moved to later, and no other call is still open: the panel
  // says so instead of opening a finished call or a robocall (until someone new is waiting).
  const doneLast = (location.state as { caughtUp?: string } | null)?.caughtUp
  const caughtUp = Boolean(doneLast) && !selected && d.actionable.every((task) => task.callId === doneLast)
  // Wide screens: one call is always open on the right, and it is the only place its buttons live.
  const panelCall = caughtUp ? null : selected ?? d.callsById.get(d.actionable[0]?.callId ?? "") ?? dashboard.calls[0] ?? null
  // One lit row: the one that was clicked (from=all marks the "All calls" list).
  const from = params.get("from")
  // Rows with a list of their own above "All calls": Needs reply and Waiting.
  const listed = new Set([...d.actionable, ...d.snoozed].map((task) => task.callId))
  // Nothing needs a reply: "all caught up" only when nothing is waiting either (walk 12).
  const quiet = quietWords(d.snoozed.map((task) => task.dueAt), d.nowMs, d.tz)
  const owner = !preview && dashboard.viewer.role === "owner"
  // No calls yet: one column. A side panel saying "No calls yet" only repeated the page beside it.
  const panel = dashboard.calls.length > 0
  return (
    <div className={cn("grid grid-cols-1 gap-6", !panel && "max-w-[860px]", panel && "lg:grid-cols-[minmax(0,1fr)_400px] lg:items-start xl:grid-cols-[minmax(0,1fr)_440px]", selected && "max-lg:block")}>
      {/* On a phone, a selected call replaces the list (legacy ?call links). */}
      <div className={cn("grid min-w-0 gap-6", selected && "max-lg:hidden")}>
        {preview && (
          <Alert className="border-sky-200 bg-sky-50">
            <AlertTitle>Read-only demo</AlertTitle>
            <AlertDescription>Synthetic calls only. Real owners can call back, check off, and snooze.</AlertDescription>
          </Alert>
        )}
        {/* Emergencies nobody has said they've got: above everything, until someone does (backup for emergencies). */}
        <OpenEmergencies dashboard={dashboard} calls={d.callsById} />
        {owner && <GuaranteeCard dashboard={dashboard} />}
        {owner && <SetupCard dashboard={dashboard} />}
        {/* Callers first: the line's state is one row under them, never a screen of setup above them. */}
        <section aria-labelledby="attention" className="grid gap-2.5 scroll-mt-20" id="attention-list">
          <SectionTitle id="attention" title="Needs reply" count={d.actionable.length} urgent={d.urgentCount > 0} />
          {d.actionable.length ? (
            <ListBox className="@container">{d.actionable.map((task) => <TaskRow key={task.callId} task={task} call={d.callsById.get(task.callId)} due={d.due(task)} nowMs={d.nowMs} calls={1 + (d.earlier.get(task.callId)?.length ?? 0)} selected={attentionRowSelected({ wide, panelId: panelCall?.id, callId: task.callId, from })} open={wide && panelCall?.id === task.callId} wide={wide} />)}</ListBox>
          ) : (
            <Empty image={d.snoozed.length === 0} title={quiet.title} text={quiet.text} />
          )}
        </section>
        <WaitingList dashboard={dashboard} panelId={wide ? panelCall?.id ?? null : null} from={from} />
        {/* Forwarding not on (or a new code to dial): one titled row to its own screen. Otherwise the line's state
            on a phone (a computer has it in the side menu). Never both: they'd say the same thing. */}
        {owner && dashboard.onboarding.completed && dashboard.viewer.status === "active" && dashboard.line.number && (!forwardingOn(dashboard.line) || dashboard.line.business.update) ? (
          <div className="grid gap-2.5">
            <ForwardingRow dashboard={dashboard} />
            <div className="lg:hidden empty:hidden"><AlertsOffNotice /></div>
          </div>
        ) : (
          // A computer has these in the side menu: nothing here, not even an empty gap.
          <div className="grid gap-2.5 empty:hidden lg:hidden"><LineStatus /><AlertsOffNotice /></div>
        )}
        <Summary dashboard={dashboard} />
        <ComingUp dashboard={dashboard} />
        <AllCalls dashboard={dashboard} panelId={wide ? panelCall?.id ?? null : null} from={from} waiting={listed} />
        {owner && dashboard.onboarding.completed && <CalendarCard dashboard={dashboard} />}
      </div>
      {panel && <aside className={cn("lg:sticky lg:top-8", !selected && "max-lg:hidden")}>
        <CallPanel call={panelCall} task={panelCall ? d.taskFor(panelCall.id) : undefined} tz={d.tz} standalone={Boolean(selected)} linked caughtUp={caughtUp ? quiet : undefined}
          next={(doneId) => nextOpenCall(d.actionable.map((task) => task.callId), stillOpenCalls(dashboard.calls, (callId) => d.taskFor(callId)?.status), doneId)} />
      </aside>}
    </div>
  )
}

/** Three numbers, one row, no empty space reserved for a pill. Each one opens where it leads. */
function Summary({ dashboard }: { dashboard: ApiDashboard }) {
  const { base, preview, member } = useMode()
  const d = derive(dashboard)
  const usage = dashboard.usage
  const answered = usageTile(usage)
  const cell = "grid min-h-[84px] content-start gap-1 px-3.5 py-3 hover:bg-muted/60 md:px-5"
  const label = "text-[13px] font-medium text-muted-foreground md:text-sm"
  const number = "tabular text-[30px] leading-none font-semibold tracking-tight md:text-4xl"
  return (
    <div className="grid gap-2.5">
      <nav aria-label="Shop overview" className="grid grid-cols-3 divide-x overflow-hidden rounded-xl border bg-card">
        <a href="#attention-list" className={cell}>
          <span className={label}>Needs reply</span>
          <strong className={cn(number, d.urgentCount > 0 && "text-red-700")}>{d.actionable.length}</strong>
        </a>
        <Link to={`${base}/calendar`} className={cell}>
          <span className={label}>Booked</span>
          <strong className={number}>{d.booked.length}</strong>
        </Link>
        {/* Nowhere to go in the demo or for a teammate (Plan is the owner's): plain text, saying out of how many. */}
        {preview || member ? (
          <div className={cn(cell, "hover:bg-transparent")}>
            <span className={label}>{answered.label}</span>
            <strong className={number}>{answered.value}</strong>
            <span className="text-[13px] text-muted-foreground">{answered.note}</span>
          </div>
        ) : (
          <Link to={`${base}/settings/plan`} state={JUMP} className={cell}>
            <span className={label}>{answered.label}</span>
            <strong className={number}>{answered.value}</strong>
            <span className="text-[13px] text-muted-foreground">{answered.note}</span>
          </Link>
        )}
      </nav>
      {/* How the third tile counts, as small text under the row (the extra-calls banner says it when it shows). */}
      {!(usage.extraCalls > 0 && !member) && <p className="-mt-1 px-1 text-[12px] text-muted-foreground text-pretty">{COUNT_NOTE}</p>}
      {usage.extraCalls > 0 && !member && (
        <Link to={`${base}/settings/plan`} state={JUMP} className="flex min-h-12 items-center justify-between gap-3 rounded-xl bg-amber-50 px-3.5 py-2.5 text-[15px] text-amber-950 ring-1 ring-amber-200 ring-inset">
          <span className="grid gap-0.5"><span><strong className="font-semibold">{usage.extraCalls} extra calls</strong> at {perCall(usage.overageCentsPerCall)}: <span className="tabular">{money(usage.extraCents)}</span> so far</span><span className="text-[13px] text-amber-900">{COUNT_NOTE}</span></span>
          <span className="flex shrink-0 items-center font-semibold">See plans<ChevronRight className="size-4" /></span>
        </Link>
      )}
    </div>
  )
}

/** `keep`: the when (Call back now, Asked for...) never shrinks; the rest of the line gives way and ends in "…". */
function Meta({ icon, children, keep = false }: { icon: ReactNode; children: ReactNode; keep?: boolean }) {
  return <span className={cn("inline-flex min-w-0 items-center gap-1.5 [&_svg]:size-3.5 [&_svg]:shrink-0", keep && "shrink-0")}>{icon}<span className="truncate">{children}</span></span>
}

/**
 * A caller waiting on the owner. Phone: the row carries Call back / Done / Later (no detail pane there).
 * Wide screens: the row selects; every row but the open one carries one quiet Done. The open call's buttons live
 * once, in the pane on the right (`open`, whichever list it was opened from; `selected` is the lit row).
 */
function TaskRow({ task, call, due, nowMs, selected, open, wide, calls = 1 }: { task: ApiTask; call: ApiCall | undefined; due: string; nowMs: number; selected: boolean; open: boolean; wide: boolean; calls?: number }) {
  const { preview, dashboard } = useMode()
  const tz = dashboard?.shop.timezone ?? "America/New_York"
  const act = useTaskActions()
  const ask = useAskOutcome()
  const later = useLater()
  const [pending, setPending] = useState(false)
  const badge = urgency(task, call, nowMs)
  const address = shortAddress(call)
  const body = (
    <>
      <span className="flex items-start justify-between gap-3">
        <strong className="truncate text-[17px] font-semibold">{callerLabel(call)}</strong>
        <ToneBadge tone={badge.tone}>{badge.label}</ToneBadge>
      </span>
      {/* One line each, so every card in the list is the same compact height (walk 13: a long summary or an
          address wrapped to two lines and made one card taller than the rest). */}
      <span className="truncate text-[15px] text-foreground/90">{call?.fields.problemDescription || task.reason}</span>
      <span className="flex min-w-0 gap-x-4 overflow-hidden text-sm text-muted-foreground">
        {/* "Confirm time" says which time (walk 12: the card asked to confirm a time it never showed). Urgent always
            reads "Call back now", at least as strong as a routine call that's due. */}
        {badge.label === "Confirm time" && call?.fields.requestedStart
          ? <Meta icon={<CalendarClock />} keep><span className="font-medium text-foreground/90">Asked for {askedWhen(call.fields.requestedStart, nowMs, tz)}</span></Meta>
          : <Meta icon={<Clock />} keep><span className={cn(badge.tone === "danger" && "font-semibold text-red-700")}>{due === "Due now" || badge.tone === "danger" ? "Call back now" : due.startsWith("Due today ") ? `Call back today by ${due.slice("Due today ".length)}` : due.replace(/^Due/, "Call back by")}</span></Meta>}
        {call?.fields.alsoAskedFor?.[0] && <Meta icon={<CalendarClock />}>Also asked about {askedWhen(call.fields.alsoAskedFor[0], nowMs, tz)}</Meta>}
        {calls > 1 && <Meta icon={<PhoneIncoming />}>{calls} calls</Meta>}
        {/* Otto found the address outside the service area (walk 12: only the call page said so). */}
        {/* Walk 12-02: on a phone it shrank to "O…"; it keeps its width and the address gives way. */}
        {call?.outsideArea && <Meta icon={<MapPinOff />} keep><span className="font-semibold text-amber-800">Outside your area</span></Meta>}
        {address && <Meta icon={<MapPin />}>{address}</Meta>}
      </span>
    </>
  )
  if (wide) {
    // The link's ::after covers the row, so a click anywhere selects it; Done sits above that layer. Every row keeps
    // the Done column (an invisible stand-in on the open row), so all badges share one right edge and never move.
    // A narrow list (a 1024px screen, beside the open call) has no room for that column: Done goes under the row,
    // at the right, and the open row needs no stand-in.
    const doneClass = "relative z-10 inline-flex h-11 items-center gap-1.5 justify-self-end self-end rounded-lg border border-transparent px-2.5 text-sm font-semibold text-muted-foreground transition-colors group-hover:border-muted-foreground hover:bg-card hover:text-foreground focus-visible:border-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-ink disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4"
    const done = () => ask(task.callId, call, async (action, minutes, options) => {
      setPending(true)
      try { return await act(task.callId, action, minutes, {}, options) } finally { setPending(false) }
    })
    return (
      <div className={cn("group relative px-4 py-3.5 hover:bg-muted/50", preview ? "grid" : "grid grid-cols-1 gap-2 @sm:grid-cols-[minmax(0,1fr)_auto] @sm:gap-3", selected && SELECTED_ROW)}>
        <CallLink callId={task.callId} aria-current={selected} className="grid grid-cols-1 gap-1.5 outline-none after:absolute after:inset-0 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-brand-ink">{body}</CallLink>
        {rowShowsDone({ wide, open, preview }) ? (
          <button type="button" aria-label={`Mark ${call?.fields.callerName ?? "call"} handled`} disabled={pending} aria-busy={pending || undefined} onClick={done} className={doneClass}>
            <Check />Done
          </button>
        ) : !preview && <span aria-hidden className={cn(doneClass, "invisible @max-sm:hidden")}><Check />Done</span>}
      </div>
    )
  }
  // Text sits beside Call wherever the call page has it (walk 12-02: only "Confirm time" cards had it on a phone):
  // the server's draft for this call, so a time to confirm asks whether that time still works (walk 13). Same row,
  // so the card stays the same height; Call drops the name to make room. No draft (no number to text): no Text.
  const text = !preview && call?.textDraft && call.outcome !== "ignored_spam" ? textAction(call.textDraft) : null
  return (
    <article className="grid min-w-0 gap-3 px-4 py-4">
      <CallLink callId={task.callId} className="grid grid-cols-1 gap-1.5">{body}</CallLink>
      {/* Call, Done and Later side by side; on a small phone (320px) Call takes its own row so no label is cut.
          The demo has no Done or Later: Call and Details share the row. With Text: four equal buttons, two by two at 320px. */}
      <div className={cn("grid gap-2 [&>*]:px-2", preview ? "grid-cols-2 @[20rem]:grid-cols-[minmax(0,1.5fr)_minmax(0,2fr)]" : text ? "grid-cols-2 gap-1.5 @[21rem]:grid-cols-4" : "grid-cols-2 *:first:col-span-2 @[20rem]:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)] @[20rem]:*:first:col-span-1")}>
        {call?.phone && call.outcome !== "ignored_spam"
          ? preview
            // The demo's numbers are made up: never dial one.
            ? <Button size="tap" className="w-full" onClick={() => toast(`In your account, this calls ${call.fields.callerName?.split(" ")[0] ?? "the caller"} from your phone.`)}><Phone /><span className="truncate">{callLabel(call)}</span></Button>
            : <Button size="tap" className="w-full" asChild><a href={`tel:${call.phone}`} aria-label={text ? callLabel(call) : undefined}><Phone /><span className="truncate">{text ? "Call" : callLabel(call)}</span></a></Button>
          : <Button size="tap" className="w-full" asChild><CallLink callId={task.callId}>Open</CallLink></Button>}
        {text && ("href" in text
          ? <Button size="tap" variant="outline" className="w-full border-primary text-primary" asChild><a href={text.href} aria-label={`Text ${call?.fields.callerName?.trim().split(/\s+/)[0] ?? "the caller"}`}><MessageSquare /><span className="truncate">Text</span></a></Button>
          : <Button size="tap" variant="outline" className="w-full border-primary text-primary" type="button" onClick={text.onClick} aria-label={`Text ${call?.fields.callerName?.trim().split(/\s+/)[0] ?? "the caller"}`}><MessageSquare /><span className="truncate">Text</span></Button>)}
        {preview ? (
          <Button size="tap" variant="outline" className="w-full" asChild><CallLink callId={task.callId}>Details</CallLink></Button>
        ) : (
          <>
            <Button size="tap" variant="outline" className="w-full" aria-label={`Mark ${call?.fields.callerName ?? "call"} handled`} onClick={() => ask(task.callId, call)}><Check />Done</Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button size="tap" variant="outline" className="w-full"><Clock />Later</Button></DropdownMenuTrigger>
              <LaterMenu note={later.note} items={laterMenu(later, call, (minutes, options) => void act(task.callId, "snooze", minutes, {}, options), () => ask(task.callId, call, undefined, "pick-later"))} />
            </DropdownMenu>
          </>
        )}
      </div>
    </article>
  )
}

/**
 * Calls put off with Later, soonest back first, each saying when it comes back to Needs reply (walk 12: Calls said
 * "You're all caught up" while one sat in Waiting). Only when something is waiting.
 */
function WaitingList({ dashboard, panelId, from }: { dashboard: ApiDashboard; panelId: string | null; from: string | null }) {
  const d = derive(dashboard)
  const waiting = [...d.snoozed].sort((left, right) => left.dueAt.localeCompare(right.dueAt))
  if (!waiting.length) return null
  return (
    <section aria-labelledby="waiting" className="grid gap-2.5">
      <SectionTitle id="waiting" title="Waiting" count={waiting.length} />
      <ListBox>{waiting.map((task) => {
        const call = d.callsById.get(task.callId)
        const selected = panelId === task.callId && from !== "all"
        return (
          <CallLink key={task.callId} callId={task.callId} aria-current={selected} className={cn("flex min-h-16 items-center gap-3 px-4 py-3 hover:bg-muted/50", ROW_FOCUS, selected && SELECTED_ROW)}>
            <span className="grid min-w-0 flex-1 gap-0.5">
              <strong className="truncate text-base font-semibold">{callerLabel(call)}</strong>
              <span className="truncate text-[15px] text-muted-foreground">{call?.fields.problemDescription || task.reason}</span>
              <span className="tabular flex items-center gap-1.5 text-sm text-muted-foreground"><Clock className="size-3.5 shrink-0" />{backLabel(task.dueAt, d.nowMs, d.tz)}</span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground lg:hidden" />
          </CallLink>
        )
      })}</ListBox>
    </section>
  )
}

/** Coming up shows the first three visits. */
const COMING_UP_ROWS = 3

/** The next booked or requested visits, right under the callbacks: the calendar is one glance, not one scroll. */
function ComingUp({ dashboard }: { dashboard: ApiDashboard }) {
  const { base } = useMode()
  const d = derive(dashboard)
  return (
    <section className="grid gap-2.5">
      <SectionTitle title="Coming up" count={d.upcoming.length} action={<MoreLink to={`${base}/calendar`}>Calendar</MoreLink>} />
      {d.upcoming.length ? (
        <ListBox>
          {d.upcoming.slice(0, COMING_UP_ROWS).map((call) => <VisitRow key={call.id} call={call} tz={d.tz} nowMs={d.nowMs} done={d.taskFor(call.id)?.status === "completed" ? outcomeLabel(d.taskFor(call.id)?.ownerOutcome) : null} />)}
          {/* The count says every visit this week; the rows past the first three are one tap away (walk 12: 4 over 3 rows). */}
          {d.upcoming.length > COMING_UP_ROWS && (
            <Link to={`${base}/calendar`} className="flex min-h-12 items-center justify-between gap-3 px-4 py-2.5 text-[15px] font-semibold text-brand-ink hover:bg-muted/50">
              <span>{d.upcoming.length - COMING_UP_ROWS} more in Calendar</span><ChevronRight className="size-4 shrink-0" />
            </Link>
          )}
        </ListBox>
      ) : (
        <ListBox><Muted>Nothing booked or requested in the next 7 days.</Muted></ListBox>
      )}
    </section>
  )
}

export function DateTile({ value, tz, nowMs }: { value: string; tz: string; nowMs: number }) {
  const date = new Date(value)
  const today = dateKey(date, tz) === dateKey(new Date(nowMs), tz)
  return (
    <span className={cn("grid w-12 shrink-0 justify-items-center rounded-lg py-1.5 leading-none", today ? "bg-brand-yellow text-brand-ink" : "bg-secondary")}>
      <small className="text-[11px] font-semibold tracking-wide uppercase">{today ? "Today" : new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(date)}</small>
      <strong className="tabular mt-1 text-xl font-semibold">{new Intl.DateTimeFormat("en-US", { timeZone: tz, day: "numeric" }).format(date)}</strong>
    </span>
  )
}

/** done: what the owner marked it (Handled, Not a fit), so it no longer asks for a confirmation. Booked shows as booked. */
function VisitRow({ call, tz, nowMs, done }: { call: ApiCall; tz: string; nowMs: number; done: string | null }) {
  const booked = call.outcome === "booked"
  return (
    <CallLink callId={call.id} className="flex min-h-16 items-center gap-3 px-4 py-2.5 hover:bg-muted/50">
      <DateTile value={call.fields.requestedStart!} tz={tz} nowMs={nowMs} />
      <span className="grid min-w-0 flex-1">
        <strong className="tabular text-base font-semibold">{timeOnly(call.fields.requestedStart!, tz)}</strong>
        <span className="truncate text-[15px] text-muted-foreground">{callerLabel(call)}</span>
      </span>
      <ToneBadge tone={booked ? "good" : done ? "neutral" : "warn"}>{booked ? "Booked" : done ?? "Confirm time"}</ToneBadge>
    </CallLink>
  )
}

/** Every answered call, newest first, ten to a page. Replaces “Recent calls” and “Recent activity”. */
function AllCalls({ dashboard, panelId, from, waiting }: { dashboard: ApiDashboard; panelId: string | null; from: string | null; waiting: ReadonlySet<string> }) {
  const d = derive(dashboard)
  const { rows, pager } = usePage(dashboard.calls)
  return (
    <section className="grid gap-2.5">
      <SectionTitle title="All calls" />
      {dashboard.calls.length ? (
        <>
          <ListBox>{rows.map((call) => <CallRow key={call.id} call={call} task={d.taskFor(call.id)} tz={d.tz} nowMs={d.nowMs} list="all" selected={allCallsRowSelected({ panelId, callId: call.id, from, actionable: waiting })} />)}</ListBox>
          {pager}
        </>
      ) : <ListBox><Muted>No calls yet. Your first answered call shows up here.</Muted></ListBox>}
    </section>
  )
}

export function CallRow({ call, task, tz, nowMs, selected, list }: { call: ApiCall; task: ApiTask | undefined; tz: string; nowMs?: number; selected: boolean; list?: "all" }) {
  const badge = urgency(task, call, nowMs)
  const spam = call.outcome === "ignored_spam"
  return (
    <CallLink callId={call.id} list={list} aria-current={selected} className={cn("grid min-h-16 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-4 py-3 hover:bg-muted/50", ROW_FOCUS, selected && SELECTED_ROW)}>
      <strong className={cn("truncate text-base font-semibold", spam && "font-medium text-muted-foreground")}>{callerLabel(call)}</strong>
      <time className="tabular text-right text-sm text-muted-foreground">{compactDate(call.startedAt, tz)}</time>
      <span className="truncate text-[15px] text-muted-foreground">{call.fields.problemDescription || (spam ? "Robocall or sales pitch" : hungUpEarly(call) ? HUNG_UP_EARLY_LINE : "No summary")}</span>
      <span className="flex items-center justify-end gap-1.5">
        <ToneBadge tone={badge.tone} className="h-5.5 px-1.5 text-xs">{badge.label}</ToneBadge>
        <ChevronRight className="size-4 text-muted-foreground lg:hidden" />
      </span>
    </CallLink>
  )
}

/** Forwarding isn't on yet (or a changed choice needs its new code): one row that opens the forwarding screen. */
function ForwardingRow({ dashboard }: { dashboard: ApiDashboard }) {
  const update = forwardingOn(dashboard.line) && dashboard.line.business.update
  return (
    <Link to="/app/start?step=forward" className="flex min-h-14 items-center justify-between gap-3 rounded-xl bg-amber-50 px-4 py-3 text-amber-950 ring-1 ring-amber-200 ring-inset hover:bg-amber-100">
      <span className="flex min-w-0 items-center gap-2.5">
        <PhoneForwarded className="size-5 shrink-0" />
        <span className="grid min-w-0">
          <strong className="text-[15px] font-semibold">{update ? "Dial your new code" : "Forwarding isn’t on"}</strong>
          <span className="text-sm">{update ? "Until you do, calls still work the old way." : "Otto won’t get calls until it is."}</span>
        </span>
      </span>
      <span className="flex shrink-0 items-center text-[15px] font-semibold">{update ? "Show how" : "Finish"}<ChevronRight className="size-4" /></span>
    </Link>
  )
}

/** Until the new-owner flow is finished, Calls points back to the one next step. */
function SetupCard({ dashboard }: { dashboard: ApiDashboard }) {
  if (dashboard.onboarding.completed) return null
  // The same three steps as setup's counter (lib/dial-done SETUP_STEPS: Your shop, Your card, Forward and test). A test that ran means the code was dialed.
  const line = setupCardLine(setupCardSteps({ paid: dashboard.paid, confirmed: Boolean(dashboard.line.confirmedAt), checkStatus: dashboard.line.check.status, changing: Boolean(dashboard.line.business.update) }))
  return (
    <section className="grid gap-3 rounded-xl border-2 border-brand-ink bg-card p-4 md:flex md:items-center md:justify-between">
      <div className="grid gap-0.5">
        <h2 className="text-[17px] font-semibold"><span className="marker">Finish setup</span></h2>
        <p className="text-[15px] text-muted-foreground">{line.count && <span className="tabular">{line.count}</span>}{line.words}</p>
      </div>
      <Button size="tap" variant="brand" className={tapWidth} asChild><Link to="/app/start">Continue setup<ArrowRight /></Link></Button>
    </section>
  )
}

/** Optional, after setup: booked jobs on Google Calendar. Going live never needs it. */
function CalendarCard({ dashboard }: { dashboard: ApiDashboard }) {
  const { base, member } = useMode()
  if (member || !dashboard.googleAvailable || dashboard.googleConnected) return null
  return (
    <Link to={`${base}/settings/calendar`} state={JUMP} className="flex min-h-14 items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3 text-[15px] hover:bg-muted/50">
      <span><strong className="font-semibold">Put jobs on Google Calendar</strong><span className="block text-sm text-muted-foreground">Optional. Confirmed jobs land on your calendar.</span></span>
      <ChevronRight className="size-5 shrink-0 text-muted-foreground" />
    </Link>
  )
}

/**
 * The lead guarantee, only when the server has counted zero real leads in the first 30 days (days 30–37).
 * The tap is re-checked on the server, so this card is a shortcut, never the decision.
 */
function GuaranteeCard({ dashboard }: { dashboard: ApiDashboard }) {
  const { reload } = useMode()
  const [busy, setBusy] = useState(false)
  const g = dashboard.guarantee
  if (g.state === "refunded" && g.refund) {
    return (
      <p role="status" className="rounded-xl bg-emerald-50 px-4 py-3 text-[15px] text-emerald-950 ring-1 ring-emerald-200 ring-inset">
        <strong className="block">Your first month is refunded.</strong>{money(g.refund.amountCents)} goes back to your card in 5 to 10 business days.
      </p>
    )
  }
  if (g.state !== "eligible") return null
  const until = g.claimUntil ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: dashboard.shop.timezone }).format(new Date(g.claimUntil)) : null
  const refund = async () => {
    setBusy(true)
    try {
      await api("/api/app/billing/lead-refund", { method: "POST", body: {} })
      toast.success("Refund on its way.")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "That didn’t work. Reply to your receipt and we’ll refund you.")
    } finally {
      await reload().catch(() => undefined)
      setBusy(false)
    }
  }
  return (
    <section className="grid gap-3 rounded-xl border-2 border-brand-ink bg-card p-4">
      <div className="grid gap-1">
        <h2 className="text-[17px] font-semibold">Request refund</h2>
        <p className="text-[15px]">No real customer leads came in during your first 30 days. That’s on us: your first month is refundable{until ? ` until ${until}` : ""}.</p>
      </div>
      <Button size="tap" variant="brand" className={tapWidth} disabled={busy} onClick={() => void refund()}>{busy ? <Loader2 className="animate-spin" /> : null}Refund my first month</Button>
      <p className="text-sm text-muted-foreground">Your line keeps working. Cancel anytime in Settings, under Plan and billing.</p>
    </section>
  )
}

/** Bring the lit row into sight when the panel moved on to a caller whose row is off-screen (under the top bar counts). */
function revealLitRow() {
  const link = document.querySelector<HTMLElement>('[aria-current="true"]')
  if (!link) return
  const row = (link.closest(".group") ?? link).getBoundingClientRect()
  const top = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0
  const delta = revealDelta(row, { top: Math.max(0, top), bottom: window.innerHeight })
  if (delta) window.scrollBy({ top: delta, behavior: "smooth" })
}

/**
 * The open call: the one place on wide screens with its buttons. On a phone, legacy ?call= links show it alone.
 * With `next` (Calls), Done or Later on a wide screen moves the panel to the next caller; Undo brings it back.
 * `linked` (Calls only) ties the panel to the lit row: the matching ink left edge and the yellow header band.
 */
/** `caughtUp`: nobody left to reply to; what the panel says then (quietWords: "all caught up" only with nothing waiting). */
export function CallPanel({ call, task, tz, standalone, next, linked = false, caughtUp, hasCalls = false }: { call: ApiCall | null; task: ApiTask | undefined; tz: string; standalone: boolean; next?: (doneId: string) => string | null; linked?: boolean; caughtUp?: { title: string; text: string }; hasCalls?: boolean }) {
  const { base, dashboard } = useMode()
  const asksAddress = dashboard?.shop.asksAddress
  const tiles = useTaskTiles()
  const wide = useMediaQuery("(min-width: 1024px)")
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  // Only while the owner is still on this page: an Undo tapped after leaving never pulls them back.
  const openCall = (id: string | null, doneId?: string) => {
    if (window.location.pathname !== pathname) return
    navigate({ pathname, search: panelSearch(window.location.search, id) }, { replace: true, state: id ? null : { caughtUp: doneId } })
  }
  // After Done or Later, focus goes to the panel the next caller now fills, not their Done button.
  const focusPanel = () => requestAnimationFrame(() => {
    const panel = document.getElementById("detail")
    const active = document.activeElement
    if (panel && (!active || active === document.body || panel.contains(active))) panel.focus({ preventScroll: true })
  })
  if (!call) {
    if (caughtUp) {
      return (
        <Card>
          <CardContent className="grid gap-1.5">
            <h2 className="text-lg font-semibold">{caughtUp.title}</h2>
            <p className="text-[15px] text-muted-foreground">{caughtUp.text}</p>
          </CardContent>
        </Card>
      )
    }
    if (hasCalls) {
      return (
        <Card>
          <CardContent className="grid gap-1.5">
            <h2 className="text-lg font-semibold">Pick a job</h2>
            <p className="text-[15px] text-muted-foreground">Nothing in this list right now. Pick another tab to see its jobs.</p>
          </CardContent>
        </Card>
      )
    }
    return (
      <Card>
        <CardContent className="grid gap-1.5">
          <h2 className="text-lg font-semibold">No calls yet</h2>
          <p className="text-[15px] text-muted-foreground">When Call Otto answers, the caller, problem and next step show up here.</p>
        </CardContent>
      </Card>
    )
  }
  const badge = urgency(task, call, dashboard ? Date.parse(dashboard.now) : undefined)
  const spam = call.outcome === "ignored_spam"
  const emergency = emergencyFor(dashboard, call.id)
  const facts: Array<[string, string]> = [
    phoneFact(call),
    ...addressFact(call, asksAddress),
    ["Called", compactDate(call.startedAt, tz)],
    ...(call.fields.requestedStart ? [[call.outcome === "booked" ? "Booked for" : "Asked for", compactDate(call.fields.requestedStart, tz)] as [string, string]] : []),
    ...(call.fields.alsoAskedFor?.[0] ? [["Also asked about", compactDate(call.fields.alsoAskedFor[0], tz)] as [string, string]] : []),
    ...(call.fields.equipmentDetails ? [["Equipment", call.fields.equipmentDetails] as [string, string]] : []),
    ...(call.fields.accessNotes ? [["Access", call.fields.accessNotes] as [string, string]] : []),
    // What the owner said happened (walk 11-30).
    ...(task?.status === "completed" && task.completionSource !== "verified_booking" ? [["You marked", `${outcomeLabel(task.ownerOutcome)}, ${compactDate(task.completedAt ?? task.updatedAt, tz)}`] as [string, string]] : []),
  ]
  const callId = call.id
  const moves: TaskMoves | undefined = wide && next ? {
    leave: () => {
      const to = next(callId)
      openCall(to, callId)
      focusPanel()
    },
    back: () => openCall(callId),
    settle: () => requestAnimationFrame(() => requestAnimationFrame(revealLitRow)),
  } : undefined
  return (
    <section id="detail" aria-label="Open call" tabIndex={linked ? -1 : undefined} className={cn("grid gap-4 rounded-xl border bg-card p-4 lg:max-h-[calc(100dvh-4rem)] lg:overflow-y-auto lg:p-5", linked && cn(PANEL_EDGE, "outline-none"))}>
      {standalone && <Button variant="ghost" className="-ml-2 h-11 w-fit text-base lg:hidden" asChild><Link to={base}>← Calls</Link></Button>}
      {linked ? (
        // The same yellow as the lit row: the header band names the caller whose row is lit.
        <div className="-mx-4 -mt-4 rounded-tr-xl bg-accent px-4 pt-4 pb-3 lg:-mx-5 lg:-mt-5 lg:px-5 lg:pt-5">
          <CallHeader call={call} tone={badge.tone} label={badge.label} />
        </div>
      ) : <CallHeader call={call} tone={badge.tone} label={badge.label} />}
      <SafetyNote call={call} />
      {emergency && <EmergencyTimeline emergency={emergency} tz={tz} />}
      {spam && <SpamNote />}
      {!spam && confirmingTime(call, task) && <ConfirmNote call={call} when={compactDate(call.fields.requestedStart!, tz)} />}
      {/* Reach out, the call's details, then Done and Later: the same order as the call's own page (walk 12). */}
      <ActionBar call={call} reachNote={<CallBackNote call={call} />} confirming={confirmingTime(call, task)} />
      <Facts rows={facts} />
      <ExtraAnswers call={call} />
      {!spam && <StatusBar actions={tiles(task, undefined, moves, call)} />}
      <div className="grid gap-3">
        <h3 className="text-[17px] font-semibold">Call transcript</h3>
        <Transcript call={call} />
      </div>
      <Link className="inline-flex min-h-11 items-center gap-0.5 text-[15px] font-semibold text-brand-ink" to={`${base}/calls/${encodeURIComponent(call.id)}`} state={{ origin: callOrigin({ base, pathname, search }) }}>
        Open the full call<ChevronRight className="size-4" />
      </Link>
    </section>
  )
}
