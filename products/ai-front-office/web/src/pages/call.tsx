import { useEffect, useState } from "react"
import { Link, useLocation, useNavigate, useParams } from "react-router-dom"
import { Play } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { ActionBar, addressFact, CallBackNote, CallHeader, ExtraAnswers, Facts, phoneFact, SafetyNote, SpamNote, ConfirmNote, confirmingTime, StatusBar, Transcript } from "@/components/app/call-parts"
import { CallPathCard, useLiveCallPath } from "@/components/app/call-path"
import { EmergencyTimeline } from "@/components/app/emergency-followup"
import { AskChaseButton, ChaseEntry, ChaseOf } from "@/components/app/chase-entry"
import { useTaskTiles } from "./today"
import { outcomeLabel, withOwnerBookings, type OwnerOutcome } from "@/lib/outcome"
import { api, useApi } from "@/lib/api"
import { urgency } from "@/lib/derive"
import { HUNG_UP_EARLY, hungUpEarly } from "@/lib/alerts"
import { compactDate, nextStepAdds, notificationWords, statusFacts } from "@/lib/format"
import { useMode } from "@/lib/mode"
import { callBack } from "@/lib/nav"
import { recordingState } from "@/lib/recording"
import type { ApiCallDetail } from "@/lib/types"

/**
 * The call's recording. The player shows only for a recording that plays; none, or one the server can't fetch, says
 * "No recording for this call" in plain grey (walk 12: the player showed "Error"). A 1-byte request asks first.
 */
function Recording({ url }: { url: string | null }) {
  const [state, setState] = useState<"checking" | "ready" | "none">(url ? "checking" : "none")
  useEffect(() => {
    if (!url) return setState("none")
    setState("checking")
    const controller = new AbortController()
    fetch(url, { headers: { range: "bytes=0-0" }, credentials: "same-origin", cache: "no-store", signal: controller.signal })
      .then((response) => {
        void response.body?.cancel().catch(() => undefined)
        setState(recordingState(response.status))
      })
      // The check itself failed (offline, aborted): let the player try; its own error still lands on "none".
      .catch(() => { if (!controller.signal.aborted) setState("ready") })
    return () => controller.abort()
  }, [url])
  return (
    <section className="ph-no-capture grid gap-2">
      <h3 className="flex items-center gap-2 text-[15px] font-semibold">{state === "none" ? null : <Play className="size-4" aria-hidden="true" />}Recording</h3>
      {state === "none" ? <p className="text-[15px] text-muted-foreground">No recording for this call</p>
        : state === "checking" ? <Skeleton className="h-[54px] w-full rounded-full" />
        // preload=metadata fetches the recording header as the page opens, so Play starts at once.
        : <>
          <audio controls preload="metadata" src={url!} className="w-full" onError={() => setState("none")} />
          <p className="text-sm text-muted-foreground">Kept for 90 days.</p>
        </>}
    </section>
  )
}

function minutes(seconds: number | null): string {
  if (!seconds) return "Unknown"
  if (seconds < 60) return `${seconds} sec`
  return `${Math.round(seconds / 60)} min`
}

export function CallPage() {
  const { id = "" } = useParams()
  const { base, preview, dashboard, reload } = useMode()
  const navigate = useNavigate()
  const location = useLocation()
  const back = callBack({ key: location.key, state: location.state, base })
  const tiles = useTaskTiles()
  const detail = useApi<ApiCallDetail & { csrf?: string }>(`/api/${preview ? "demo" : "app"}/calls/${encodeURIComponent(id)}`)
  const [confirm, setConfirm] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const tz = dashboard?.shop.timezone ?? "America/New_York"
  const [pathStale, setPathStale] = useState(false)
  useLiveCallPath(
    id,
    !preview && detail.data?.path?.live === true,
    // The call rides along, so the header, safety note and facts tick with the path.
    (path, call) => {
      setPathStale(false)
      detail.setData((current) => (current ? { ...current, path, ...(call ? { call } : {}) } : current))
    },
    () => void detail.reload(),
    () => {
      setPathStale(true)
      detail.setData((current) => (current?.path ? { ...current, path: { ...current.path, live: false } } : current))
    },
  )
  // A failed refresh keeps what's on screen; only a page that never loaded shows the error.
  if (detail.error && !detail.data) return <Card><CardContent className="grid gap-3"><p>{detail.error}</p><Button variant="outline" asChild className="w-fit"><Link to={base}>Back to Calls</Link></Button></CardContent></Card>
  if (!detail.data) return <div className="mx-auto grid max-w-2xl gap-4"><Skeleton className="h-8 w-48" /><Skeleton className="h-5 w-full" /><Skeleton className="h-14 w-full" /><Skeleton className="h-48 w-full" /></div>
  const { task, booking } = detail.data
  // Marked Booked by the owner (walk 11-30): booked, at the time they picked.
  const call = withOwnerBookings([detail.data.call], task ? [task] : [])[0]!
  const spam = call.outcome === "ignored_spam"
  const badge = call.emergency?.severity === "life_safety" ? { tone: "danger" as const, label: "Emergency" }
    : call.emergency?.emergency ? { tone: "danger" as const, label: "Urgent" }
    : spam ? { tone: "neutral" as const, label: "Likely spam" }
    : urgency(task ?? undefined, call, dashboard ? Date.parse(dashboard.now) : undefined)
  // A job the owner marked Booked shows the time they set (Change time moves it), never an older booking's time.
  const ownerBooked = task?.status === "completed" && task.ownerOutcome === "booked"
  const when = ownerBooked ? call.fields.requestedStart : booking?.requestedStart ?? call.fields.requestedStart
  const bookedFor = ownerBooked ? true : booking?.requestedStart ? booking.status === "confirmed" : call.outcome === "booked"
  // One status on the page (walk 12): what the owner marked once they closed it, Waiting while it's put off, else
  // what Otto got. Never Otto's "Needs your OK" beside the owner's "Handled".
  const status = statusFacts({ call, task, nowMs: dashboard ? Date.parse(dashboard.now) : Date.now(), date: (iso) => compactDate(iso, tz), marked: (mark) => outcomeLabel(mark as OwnerOutcome | null | undefined) })
  // Walk 12-02: a caller who hung up early has no job type and no message, so the page doesn't make one up.
  const hungUp = hungUpEarly(call)
  // Not once the owner has put it off: "Waiting" is the page's status then, as on Calls and Jobs.
  if (hungUp && status.outcome[0] === "Outcome" && status.outcome[1] !== "Waiting") status.outcome = ["Outcome", HUNG_UP_EARLY]
  const facts: Array<[string, string]> = [
    phoneFact(call),
    ...addressFact(call, dashboard?.shop.asksAddress),
    ["Called", compactDate(call.startedAt, tz)],
    ["Length", minutes(call.durationSeconds)],
    ...(spam || hungUp ? [] : [["Job type", call.fields.serviceCategory ?? "Not sure"] as [string, string]]),
    status.outcome,
    ...(when ? [[bookedFor ? "Booked for" : "Asked for", compactDate(when, tz)] as [string, string]] : []),
    ...(call.fields.alsoAskedFor?.[0] ? [["Also asked about", compactDate(call.fields.alsoAskedFor[0], tz)] as [string, string]] : []),
    ...(call.fields.equipmentDetails ? [["Equipment", call.fields.equipmentDetails] as [string, string]] : []),
    ...(call.fields.accessNotes ? [["Access", call.fields.accessNotes] as [string, string]] : []),
    // What's left to do shows only while it is left: a booked or closed call never says "Call back" (walk 11-30).
    // And never the same words twice: "Next step" is dropped when it only repeats the Outcome row.
    ...(task && task.status !== "completed" && task.status !== "cancelled" && call.outcome !== "booked" && nextStepAdds(task.reason, status.outcome[1]) ? [["Next step", task.reason] as [string, string]] : []),
    ...(status.when ? [status.when] : []),
  ]
  const remove = async () => {
    setDeleting(true)
    try {
      await api(`/api/app/calls/${encodeURIComponent(call.id)}`, { method: "DELETE", body: { confirm: "delete" } })
      await reload()
      toast.success("Call record deleted.")
      navigate(base)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Delete failed. Please retry.")
      setDeleting(false)
    }
  }
  return (
    <div className="mx-auto grid max-w-2xl gap-5">
      {/* Back to the list that opened this call (one step back, so it keeps its place), else to Calls: never out of the app.
          Calls replaces the call in history, so Back from Calls doesn't return to it. */}
      <Button variant="ghost" className="-ml-2 h-11 w-fit text-base max-lg:hidden" onClick={() => (back.history ? navigate(-1) : navigate(back.to, { replace: true }))}>← {back.label}</Button>
      <CallHeader page call={call} tone={badge.tone} label={badge.label} />
      <SafetyNote call={call} />
      {detail.data.emergency && <EmergencyTimeline emergency={detail.data.emergency} tz={tz} onChange={(emergency) => detail.setData((current) => (current ? { ...current, emergency } : current))} />}
      {/* Chase: Otto's call back to this caller, or the missed call this call back was for. */}
      {detail.data.chase && <ChaseEntry chase={detail.data.chase} />}
      {detail.data.chaseOf && <ChaseOf callId={detail.data.chaseOf} />}
      {spam && <SpamNote />}
      {!spam && confirmingTime(call, task) && <ConfirmNote call={call} when={compactDate(call.fields.requestedStart!, tz)} />}
      {/* Reach out first (Call, Text, Map), then the call's details, then Done and Later: read it, then file it. The
          same order as the Calls pane. Otto's path, the recording and the transcript come after (walk 12: Done sat two
          screens down, under the transcript). */}
      <ActionBar call={call} reachNote={<CallBackNote call={call} />} confirming={confirmingTime(call, task)} draft={detail.data?.textDraft ?? null} />
      <Facts rows={facts} />
      <ExtraAnswers call={call} />
      {!spam && <StatusBar actions={tiles(task, () => detail.reload(), undefined, call)} className="rounded-xl border bg-card p-4" />}
      {detail.data.canAskChase && !detail.data.chase && <AskChaseButton callId={call.id} onDone={(chase) => detail.setData((current) => (current ? { ...current, chase, canAskChase: false } : current))} />}
      {detail.data.path && <CallPathCard path={detail.data.path} stale={pathStale} onRefresh={() => { setPathStale(false); void detail.reload() }} />}
      {call.outcome !== "in_progress" && <Recording url={detail.data.recordingUrl} />}
      <section className="grid gap-3 rounded-xl border bg-card p-4">
        <h3 className="text-[17px] font-semibold">Call transcript</h3>
        <Transcript call={call} />
      </section>
      {detail.data.alerts.length > 0 && (
        <section className="grid gap-2">
          <h3 className="text-[15px] font-semibold">Alerts we sent you</h3>
          <dl className="divide-y overflow-hidden rounded-xl border bg-card">
            {detail.data.alerts.map((alert, index) => (
              <div key={index} className="flex justify-between gap-3 px-4 py-3 text-[15px]"><dt>{alert.priority === "high" ? "Urgent text" : "Text"}</dt><dd className="text-muted-foreground">{notificationWords(alert.state)}</dd></div>
            ))}
          </dl>
        </section>
      )}
      {detail.data.canDelete && (
        <details className="group rounded-xl border bg-card px-4">
          <summary className="flex min-h-12 cursor-pointer items-center text-[15px] font-semibold text-red-700">Delete this call record</summary>
          <div className="grid gap-3 pb-4">
            <p className="text-sm text-muted-foreground">This permanently removes the call record, transcript, recording, callback, alerts, and any customer record whose latest call is this one. Appointments already on your calendar stay on your calendar.</p>
            <Label className="flex min-h-11 items-center gap-3 text-[15px] font-medium"><Checkbox checked={confirm} onCheckedChange={(value) => setConfirm(value === true)} className="size-5" />I understand this can’t be undone.</Label>
            <Button size="tap" variant="destructive" className="w-full bg-red-600 text-white hover:bg-red-700 md:w-auto" disabled={!confirm || deleting} onClick={() => void remove()}>{deleting ? "Deleting…" : "Delete permanently"}</Button>
          </div>
        </details>
      )}
    </div>
  )
}
