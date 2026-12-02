import { useState } from "react"
import { Check, Loader2, TriangleAlert } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { api } from "@/lib/api"
import { useMode } from "@/lib/mode"
import type { ApiCall, ApiDashboard, ApiEmergency } from "@/lib/types"
import { cn } from "@/lib/utils"
import { CallLink } from "./bits"

/** "2:14" in the shop's time zone. */
function clock(iso: string, tz: string): string {
  return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz }).format(new Date(iso)).replace(/\s?[AP]M$/, "")
}

/** The follow-up for one call, from the dashboard (or the call page's own copy). */
export function emergencyFor(dashboard: ApiDashboard | null, callId: string | undefined): ApiEmergency | null {
  if (!dashboard?.emergencies || !callId) return null
  return dashboard.emergencies.find((item) => item.callId === callId) ?? null
}

/**
 * "I've got it": tells Otto someone has this emergency, so the backup isn't called (or the flag clears). Only while
 * nobody has said so yet.
 */
export function GotItButton({ callId, className, onDone }: { callId: string; className?: string; onDone?: (emergency: ApiEmergency | null) => void }) {
  const { reload, preview } = useMode()
  const [busy, setBusy] = useState(false)
  const press = async () => {
    if (preview) return void toast("In your account, this tells Otto you’ve got it.")
    setBusy(true)
    try {
      const result = await api<{ emergency: ApiEmergency | null }>(`/api/app/calls/${encodeURIComponent(callId)}/got-it`, { method: "POST", body: {} })
      onDone?.(result.emergency)
      await reload().catch(() => undefined)
      toast.success("Got it. Otto won’t call your backup.")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "That didn’t go through. Try again.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <Button type="button" size="tap" className={cn("bg-red-700 text-white hover:bg-red-800", className)} disabled={busy} aria-busy={busy || undefined} onClick={() => void press()}>
      {busy ? <Loader2 className="motion-safe:animate-spin" /> : <Check />}I’ve got it
    </Button>
  )
}

/**
 * The call card's short timeline for an emergency with a backup: "2:14 Otto alerted you · 2:17 No answer, Otto
 * called Dana · 2:18 Dana's got it". While nobody has it, "I've got it" sits under it.
 */
export function EmergencyTimeline({ emergency, tz, onChange }: { emergency: ApiEmergency; tz: string; onChange?: (emergency: ApiEmergency | null) => void }) {
  const nobody = emergency.state === "nobody"
  return (
    <section aria-label="Who has this emergency" className={cn("grid gap-3 rounded-lg px-3 py-3 ring-1 ring-inset", emergency.open ? "bg-red-50 text-red-950 ring-red-200" : "bg-secondary ring-border")}>
      {nobody && <p className="flex items-center gap-2 text-[15px] font-semibold text-red-800"><TriangleAlert className="size-4 shrink-0" />Nobody picked this up</p>}
      <ol className="grid gap-1.5 text-[15px]">
        {emergency.timeline.filter((entry) => !(nobody && entry.text === "Nobody picked this up")).map((entry, index) => (
          <li key={`${entry.at}-${index}`} className="grid grid-cols-[3.25rem_minmax(0,1fr)] gap-2">
            <time dateTime={entry.at} className="tabular text-muted-foreground">{clock(entry.at, tz)}</time>
            <span>{entry.text}</span>
          </li>
        ))}
      </ol>
      {emergency.open && <GotItButton callId={emergency.callId} className="w-full sm:w-60" onDone={onChange} />}
    </section>
  )
}

/**
 * Top of Calls: every emergency nobody has said they've got yet. "Nobody picked this up" once Otto has tried
 * everyone; until then, it's waiting on the owner (or the backup). Never closes by itself.
 */
export function OpenEmergencies({ dashboard, calls }: { dashboard: ApiDashboard; calls: Map<string, ApiCall> }) {
  const open = (dashboard.emergencies ?? []).filter((item) => item.open)
  if (!open.length) return null
  return (
    <section aria-labelledby="open-emergencies" className="grid gap-2.5">
      <h2 id="open-emergencies" className="sr-only">Emergencies nobody has yet</h2>
      {open.map((item) => {
        const call = calls.get(item.callId)
        const who = call?.fields.callerName?.trim() || "A caller"
        return (
          <article key={item.callId} className="grid gap-3 rounded-xl bg-red-50 p-4 text-red-950 ring-1 ring-red-200 ring-inset sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
            <CallLink callId={item.callId} className="grid min-w-0 gap-0.5 rounded-md outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-800">
              <strong className="flex items-center gap-2 text-[15px] font-semibold text-red-800"><TriangleAlert className="size-4 shrink-0" />{item.state === "nobody" ? "Nobody picked this up" : item.state === "calling" ? `Otto is calling ${item.backupName}` : "Emergency waiting on you"}</strong>
              <span className="truncate text-[17px] font-semibold">{who}</span>
              {call?.fields.problemDescription && <span className="truncate text-[15px]">{call.fields.problemDescription}</span>}
            </CallLink>
            <GotItButton callId={item.callId} className="w-full sm:w-auto" />
          </article>
        )
      })}
    </section>
  )
}
