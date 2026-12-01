import { useEffect, useState, useSyncExternalStore } from "react"
import { useLocation } from "react-router-dom"
import { Ban, CalendarCheck, Check, Clock, Loader2, ShieldX } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { DateInput, PICKER_BOX } from "@/components/app/date-input"
import { OUTCOME_CHOICES, shopBoxes, shopInstant, type CloseOutcome, type OwnerOutcome } from "@/lib/outcome"
import type { TaskOptions } from "@/lib/task-action"
import { cn } from "@/lib/utils"

/**
 * Calls "Done" (walk 11-30): "what does done mean?" Every Done in the app opens this one question: Booked (with the
 * visit time, if there is one), Call back later (a quick pick or a time), Handled with no visit, Not a fit, or Spam.
 * One host, rendered once (App), so a row's Done and the open call's Done ask the same way.
 */
export interface OutcomeRequest {
  /** "Linda", or null for "this caller". */
  name: string | null
  tz: string
  /** The time the caller asked for: Booked starts on it. */
  requestedStart: string | null
  /** "Change time" on a job already marked Booked: only the Booked time picker, starting on the saved time. */
  changeTime?: boolean
  /** Otto wrote this visit to Google Calendar (Change time on a visit Otto booked): say to move it there too. */
  calendarNote?: boolean
  /** What happens after Call back later (lib/waiting laterThen): it comes back to Needs reply, and whether we text. */
  laterNote?: string
  /** Call back later's quick picks: the Later menu's own (lib/waiting laterChoices), so both say the same times. */
  laterPicks?: Array<{ short: string; minutes?: number; until?: string }>
  /** Later > "Pick a time…": only the day and time boxes for the reminder. */
  pickLater?: boolean
  /** The caller's other open calls that close with this one ("Wendy Cole: AC not cooling"): named before they do. */
  alsoCloses?: string[]
  /** Saves the choice; resolves true once saved (the dialog then closes). */
  run: (action: "complete" | "snooze", minutes: number | undefined, options: TaskOptions) => Promise<boolean>
}

let current: (OutcomeRequest & { id: number }) | null = null
let asked = 0
const listeners = new Set<() => void>()
const emit = () => { for (const listener of listeners) listener() }

/** Ask what happened, then save it with `run`. */
export function askOutcome(request: OutcomeRequest): void {
  asked += 1
  current = { ...request, id: asked }
  emit()
}

const close = () => { current = null; emit() }

/** Older callers that pass no picks: the server's own quick picks. */
const LATER: Array<{ short: string; minutes?: number; until?: string }> = [{ short: "In 1 hour", minutes: 60 }, { short: "In 4 hours", minutes: 240 }, { short: "Tomorrow", minutes: 1440 }]
const ICONS: Record<OwnerOutcome, typeof Check> = { booked: CalendarCheck, callback_later: Clock, handled: Check, declined: Ban, spam: ShieldX }

export function OutcomeDialogHost() {
  const request = useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener) }, () => current, () => null)
  // Back or Forward (an iPhone swipe) leaves the call: the question goes with it, never left over the next page.
  const { key } = useLocation()
  useEffect(() => { if (current) close() }, [key])
  return (
    <Dialog open={Boolean(request)} onOpenChange={(open) => { if (!open) close() }}>
      {/* Keyed per request: a new call starts with nothing picked. */}
      {request && <OutcomeForm key={request.id} request={request} />}
    </Dialog>
  )
}

function OutcomeForm({ request }: { request: OutcomeRequest }) {
  const [open, setOpen] = useState<"booked" | "callback_later" | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const askedFor = request.requestedStart ? shopBoxes(request.requestedStart, request.tz) : null
  const [date, setDate] = useState(askedFor?.date ?? "")
  const [time, setTime] = useState(askedFor?.time ?? "")
  const [laterDate, setLaterDate] = useState("")
  const [laterTime, setLaterTime] = useState("")
  const [problem, setProblem] = useState<string | null>(null)
  const who = request.name ?? "this caller"

  const save = async (key: string, action: "complete" | "snooze", minutes: number | undefined, options: TaskOptions) => {
    if (busy) return
    setBusy(key)
    try {
      if (await request.run(action, minutes, options)) close()
    } finally {
      setBusy(null)
    }
  }
  const close1 = (outcome: CloseOutcome) => void save(outcome, "complete", undefined, { outcome })
  const saveBooked = () => {
    if (!date) return void save("booked", "complete", undefined, { outcome: "booked" })
    if (!time) return setProblem("Pick a time too, or clear the day.")
    const at = shopInstant(date, time, request.tz)
    if (!at) return setProblem("That time doesn’t exist on that day. Pick another.")
    void save("booked", "complete", undefined, { outcome: "booked", bookedFor: at })
  }
  const saveLater = () => {
    // No time picked: 9 AM that day, which the button says.
    const at = laterDate ? shopInstant(laterDate, laterTime || "09:00", request.tz) : null
    if (!at) return setProblem(laterDate ? "That time doesn’t exist on that day. Pick another." : "Pick a day to call back.")
    if (Date.parse(at) < Date.now() + 5 * 60_000) return setProblem("Pick a time later than now.")
    void save("later-time", "snooze", undefined, { until: at })
  }
  const spinner = (key: string) => (busy === key ? <Loader2 className="size-4 animate-spin" /> : null)
  // The Booked time picker, the same boxes for Done > Booked and for Change time.
  const picker = (
    <>
      <div className="grid grid-cols-2 gap-2">
        <label className="grid min-w-0 gap-1"><span className="text-sm font-medium">Day</span><DateInput className="h-12 bg-card" value={date} onChange={(event) => { setDate(event.target.value); setProblem(null) }} /></label>
        <label className="grid min-w-0 gap-1"><span className="text-sm font-medium">Time</span><Input type="time" className={cn("h-12 bg-card", PICKER_BOX)} value={time} onChange={(event) => { setTime(event.target.value); setProblem(null) }} /></label>
      </div>
      {problem && <p role="alert" className="text-sm font-medium text-red-700">{problem}</p>}
    </>
  )
  // The other calls from this number that close with this one (one job per caller), so none closes unseen (walk 12).
  const others = request.alsoCloses ?? []
  const alsoCloses = others.length > 0 && (
    <div className="ph-no-capture grid gap-1 rounded-lg bg-secondary px-3 py-2.5 text-sm">
      <p className="font-semibold">Also {others.length === 1 ? "this other call" : `these ${others.length} other calls`} from the same number:</p>
      <ul className="grid gap-0.5 text-muted-foreground">{others.map((line, index) => <li key={index} className="truncate">{line}</li>)}</ul>
    </div>
  )
  // Day and time boxes for a reminder: Done > Call back later > "Or pick a time", and Later > "Pick a time…".
  const laterBoxes = (
    <>
      <div className="grid grid-cols-2 gap-2">
        <label className="grid min-w-0 gap-1"><span className={cn(request.pickLater ? "text-sm font-medium" : "sr-only")}>{request.pickLater ? "Day" : "Day to call back"}</span><DateInput className="h-12 bg-card" value={laterDate} onChange={(event) => { setLaterDate(event.target.value); setProblem(null) }} /></label>
        <label className="grid min-w-0 gap-1"><span className={cn(request.pickLater ? "text-sm font-medium" : "sr-only")}>{request.pickLater ? "Time" : "Time to call back"}</span><Input type="time" className={cn("h-12 bg-card", PICKER_BOX)} value={laterTime} onChange={(event) => { setLaterTime(event.target.value); setProblem(null) }} /></label>
      </div>
      {problem && <p role="alert" className="text-sm font-medium text-red-700">{problem}</p>}
      <Button size="tap" variant={request.pickLater ? "default" : "outline"} className={cn(!request.pickLater && "bg-card")} disabled={Boolean(busy) || !laterDate} onClick={saveLater}>{spinner("later-time") ?? <Clock />}{laterDate && !laterTime ? "Remind me at 9 AM" : "Remind me then"}</Button>
    </>
  )
  if (request.pickLater) {
    return (
      <DialogContent aria-describedby="outcome-line">
        <DialogHeader>
          <DialogTitle>Remind me about {who}</DialogTitle>
          <DialogDescription id="outcome-line">It moves to Waiting until the time you pick.{request.laterNote ? ` ${request.laterNote}` : ""}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          {alsoCloses}
          {laterBoxes}
        </div>
      </DialogContent>
    )
  }
  if (request.changeTime) {
    return (
      <DialogContent aria-describedby="outcome-line">
        <DialogHeader>
          <DialogTitle>Change the time for {who}</DialogTitle>
          <DialogDescription id="outcome-line">When is the visit now? It moves on Coming up, Jobs and your calendar here.{request.calendarNote ? " Otto put it on your Google Calendar, so move it there too." : ""}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          {picker}
          <Button size="tap" disabled={Boolean(busy)} onClick={saveBooked}>{spinner("booked") ?? <CalendarCheck />}{date ? "Save new time" : "Save with no time"}</Button>
        </div>
      </DialogContent>
    )
  }

  return (
    <DialogContent aria-describedby="outcome-line">
      <DialogHeader>
        <DialogTitle>What happened with {who}?</DialogTitle>
        <DialogDescription id="outcome-line">Pick one. It shows on the call and in Jobs.</DialogDescription>
      </DialogHeader>
      {alsoCloses}
      <ul className="grid gap-2">
        {OUTCOME_CHOICES.map((choice) => {
          const Icon = ICONS[choice.id]
          const expands = choice.id === "booked" || choice.id === "callback_later"
          const expanded = open === choice.id
          return (
            <li key={choice.id} className={cn("grid rounded-xl border bg-card", expanded && "border-brand-ink ring-1 ring-brand-ink")}>
              <button type="button" disabled={Boolean(busy)} aria-expanded={expands ? expanded : undefined}
                className="flex min-h-14 items-center gap-3 rounded-xl px-3.5 py-2.5 text-left hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-ink disabled:opacity-60"
                onClick={() => { setProblem(null); if (expands) setOpen(expanded ? null : choice.id as "booked" | "callback_later"); else close1(choice.id as CloseOutcome) }}>
                <span className={cn("grid size-9 shrink-0 place-items-center rounded-lg", choice.id === "booked" ? "bg-emerald-100 text-emerald-800" : choice.id === "spam" || choice.id === "declined" ? "bg-stone-100 text-stone-700" : "bg-secondary text-brand-ink")}><Icon className="size-5" /></span>
                <span className="grid min-w-0 flex-1">
                  <span className="text-base font-semibold">{choice.label}</span>
                  <span className="text-sm text-muted-foreground text-pretty">{choice.line}</span>
                </span>
                {spinner(choice.id)}
              </button>
              {expanded && choice.id === "booked" && (
                <div className="grid gap-3 border-t px-3.5 pt-3 pb-3.5">
                  <p className="text-sm text-muted-foreground">{askedFor ? `${who === "this caller" ? "They" : who} asked for this time. Change it if you set another.` : "When is the visit? Leave it blank if you don’t have a time yet."}</p>
                  {picker}
                  <Button size="tap" disabled={Boolean(busy)} onClick={saveBooked}>{spinner("booked") ?? <CalendarCheck />}{date ? "Save as booked" : "Booked, no time yet"}</Button>
                  <p className="text-sm text-muted-foreground">It goes on Coming up, Jobs and your calendar here.</p>
                </div>
              )}
              {expanded && choice.id === "callback_later" && (
                <div className="grid gap-3 border-t px-3.5 pt-3 pb-3.5">
                  {request.laterNote && <p className="text-sm text-muted-foreground text-pretty">{request.laterNote}</p>}
                  <div className="grid grid-cols-[repeat(auto-fit,minmax(6.5rem,1fr))] gap-2">
                    {(request.laterPicks ?? LATER).map((pick) => (
                      <Button key={pick.short} type="button" size="tap" variant="outline" className="bg-card px-2" disabled={Boolean(busy)} onClick={() => void save(`later-${pick.short}`, "snooze", pick.minutes, pick.until ? { until: pick.until } : {})}>{spinner(`later-${pick.short}`)}{pick.short}</Button>
                    ))}
                  </div>
                  <p className="text-sm font-medium">Or pick a time</p>
                  {laterBoxes}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </DialogContent>
  )
}
