import { useEffect, useState, type ReactNode } from "react"
import { Link } from "react-router-dom"
import { BellRing, CheckCircle2, Loader2, Settings } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { offerTexts, stillReaches, type AlertReach } from "@/lib/alert-reach"
import { useMode } from "@/lib/mode"
import { nativeAlertsState, nativePlatform, turnOffNativeAlerts, turnOnNativeAlerts } from "@/lib/native"
import { cn } from "@/lib/utils"

type State = "checking" | "off" | "ready" | "on" | "blocked"

/**
 * "Alerts on this phone" inside the Call Otto app: the phone's own notifications (APNs / FCM), one tap, no Home
 * Screen steps. Hidden until the server can send them (PUSH_ENABLED); texts and emails work without it.
 */
export function NativeAlertsCard({ className, reach }: { className?: string; compact?: boolean; reach?: AlertReach }) {
  const { dashboard, preview } = useMode()
  const platform = nativePlatform()
  const available = !preview && platform !== null && dashboard?.push?.native?.[platform] === true
  const [state, setState] = useState<State>("checking")
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(() => {
    if (!available) return
    let cancelled = false
    const check = () => void nativeAlertsState().then((next) => { if (!cancelled) setState(next) }).catch(() => { if (!cancelled) setState("off") })
    check()
    // Back from the phone's Settings: show what changed there.
    window.addEventListener("otto:refresh", check)
    return () => { cancelled = true; window.removeEventListener("otto:refresh", check) }
  }, [available])

  if (!available) return null
  const fallback = reach ?? { texts: Boolean(dashboard?.shop.alertsOn && dashboard.shop.textsLive), email: true, textsAvailable: dashboard?.shop.textsLive === true }
  const still = stillReaches(fallback)
  const textsLink: ReactNode = offerTexts(fallback) ? <> <Link to="/app/settings/alerts#texts" className="font-semibold underline underline-offset-4">Turn on texts</Link></> : null

  const turnOn = async () => {
    setBusy(true)
    setProblem(null)
    try {
      const result = await turnOnNativeAlerts()
      setState(result === "on" ? "on" : "blocked")
      if (result === "on") toast.success("Alerts are on for this phone.")
    } catch (error) {
      const words = error instanceof Error && error.message ? error.message : "Alerts didn’t turn on. Try again in a moment."
      setProblem(words)
      toast.error(words)
    } finally {
      setBusy(false)
    }
  }

  const turnOff = async () => {
    setBusy(true)
    setProblem(null)
    try {
      await turnOffNativeAlerts()
      setState("off")
      toast.success("Alerts are off for this phone.")
    } catch (error) {
      const words = error instanceof Error && error.message ? error.message : "Alerts didn’t turn off. Try again in a moment."
      setProblem(words)
      toast.error(words)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={cn("grid gap-3 rounded-xl border bg-card p-4", className)}>
      <div className="flex items-start gap-3">
        <BellRing className="mt-0.5 size-5 shrink-0 text-brand-ink" />
        <div className="grid gap-1">
          <strong className="text-[15px] font-semibold">Alerts on this phone</strong>
          <span className="text-[14px] text-muted-foreground">A notification the moment Otto takes a call. Texts and emails work without it.</span>
        </div>
      </div>
      {state === "checking" && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Checking this phone…</p>}
      {(state === "off" || state === "ready") && (
        <>
          {/* Walk 12-02: allowed in the phone's Settings already, the phone won't ask, so don't say it will. */}
          {state === "off" && <p className="text-[14px]">Your phone will ask. Tap <strong className="font-semibold">Allow</strong>.</p>}
          <Button type="button" size="tap" variant="outline" className="h-12 w-full bg-card text-base" disabled={busy} onClick={() => void turnOn()}>{busy ? <Loader2 className="animate-spin" /> : <BellRing />}Turn on alerts</Button>
        </>
      )}
      {state === "on" && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="flex items-center gap-2 text-[15px] font-semibold text-emerald-800"><CheckCircle2 className="size-5" />Alerts are on for this phone</p>
          <Button type="button" variant="link" className="h-11 px-0" disabled={busy} onClick={() => void turnOff()}>Turn off</Button>
        </div>
      )}
      {problem && state !== "blocked" && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2.5 text-[14px] text-amber-950">{problem}{still ? ` ${still}` : ""}{textsLink}</p>}
      {state === "blocked" && (
        <div className="grid gap-2 rounded-lg bg-amber-50 px-3 py-2.5 text-[14px] text-amber-950">
          <p>Notifications are off for Call Otto in your phone’s Settings.{still ? ` ${still}` : ""}{textsLink}</p>
          {/* iPhone opens Call Otto's own page in Settings; Android has no link for it, so the line says where. */}
          {platform === "ios"
            ? <Button type="button" size="tap" variant="outline" className="h-11 w-full bg-card" asChild><a href="app-settings:"><Settings />Open Settings</a></Button>
            : <p>Open Settings › Apps › Call Otto › Notifications.</p>}
        </div>
      )}
    </div>
  )
}
