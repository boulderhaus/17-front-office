import { useState } from "react"
import { Link } from "react-router-dom"
import { Loader2, PhoneOutgoing } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { api } from "@/lib/api"
import { useMode } from "@/lib/mode"
import type { ApiChaseEntry } from "@/lib/types"

/**
 * Chase on the call card: where Otto's call back to this caller is ("Otto will call them back", "Otto called them back
 * and talked with them"), with a link to that call once someone picked up. Laid out like the emergency follow-up.
 */
export function ChaseEntry({ chase }: { chase: ApiChaseEntry }) {
  const { base } = useMode()
  return (
    <section aria-label="Chase" className="grid gap-2 rounded-lg bg-secondary px-3 py-3 ring-1 ring-inset ring-border">
      <p className="flex items-center gap-2 text-[15px] font-semibold"><PhoneOutgoing className="size-4 shrink-0" aria-hidden="true" />Chase</p>
      <p className="text-[15px]">{chase.line}</p>
      {chase.chaseCallId && (
        <Link to={`${base}/calls/${encodeURIComponent(chase.chaseCallId)}`} className="inline-flex min-h-11 w-fit items-center text-sm font-semibold underline underline-offset-4">Open Otto’s call back</Link>
      )}
    </section>
  )
}

/** On Otto's call back itself: one line, and the way to the missed call it was for. */
export function ChaseOf({ callId }: { callId: string }) {
  const { base } = useMode()
  return (
    <section aria-label="Chase" className="flex flex-wrap items-center gap-x-2 rounded-lg bg-secondary px-3 py-2 text-[15px] ring-1 ring-inset ring-border">
      <PhoneOutgoing className="size-4 shrink-0" aria-hidden="true" />
      <span>Otto called this caller back.</span>
      <Link to={`${base}/calls/${encodeURIComponent(callId)}`} className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4">Open their first call</Link>
    </section>
  )
}

/** "Have Otto call them back": queues a Chase for this caller (in your hours, once). */
export function AskChaseButton({ callId, onDone }: { callId: string; onDone: (chase: ApiChaseEntry) => void }) {
  const { preview } = useMode()
  const [busy, setBusy] = useState(false)
  const press = async () => {
    if (preview) return void toast("In your account, this has Otto call them back.")
    setBusy(true)
    try {
      const result = await api<{ chase: ApiChaseEntry }>(`/api/app/calls/${encodeURIComponent(callId)}/chase`, { method: "POST", body: {} })
      onDone(result.chase)
      toast.success("Otto will call them back.")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "That didn’t go through. Try again.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <Button type="button" size="tap" variant="outline" className="w-full sm:w-60" disabled={busy} aria-busy={busy || undefined} onClick={() => void press()}>
      {busy ? <Loader2 className="motion-safe:animate-spin" /> : <PhoneOutgoing />}Have Otto call them back
    </Button>
  )
}
