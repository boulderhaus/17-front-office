import { useEffect, useState, type ReactNode } from "react"
import { Link } from "react-router-dom"
import { BellRing, CheckCircle2, Download, Loader2, Share } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { offerTexts, stillReaches, type AlertReach } from "@/lib/alert-reach"
import { api } from "@/lib/api"
import { useMode } from "@/lib/mode"
import { alertsProblem, installHelp, SlowCheck, withinTime } from "@/lib/install"
import { askWorker, currentWorker, pushCardState, rememberEndpoint, rememberedEndpoint } from "@/lib/push-worker"
import { cn, tapWidth } from "@/lib/utils"
import { isNativeApp } from "@/lib/native"
import { NativeAlertsCard } from "@/components/app/native-alerts"

/**
 * Android's Chrome offers its install sheet once (beforeinstallprompt). Caught as the app loads, before this card
 * is on screen, and kept for the "Add to Home Screen" button. iPhone never fires it: Apple allows no install button.
 */
interface InstallPrompt extends Event { prompt: () => Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> }
let deferredInstall: InstallPrompt | null = null
const installListeners = new Set<() => void>()
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault()
    deferredInstall = event as InstallPrompt
    installListeners.forEach((listener) => listener())
  })
  window.addEventListener("appinstalled", () => { deferredInstall = null; installListeners.forEach((listener) => listener()) })
}

type State = "checking" | "unsupported" | "iphone-install" | "blocked" | "off" | "on"

const SCOPE = "/app"

function touchMac(): boolean {
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1
}

function isIphone(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || touchMac()
}

function isInstalled(): boolean {
  return window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true
}

/** A computer or a phone, for the words on the card ("on this computer", "on this phone"). */
function deviceWord(): "computer" | "phone" {
  return /iPhone|iPad|iPod|Android|Mobi/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) ? "phone" : "computer"
}

function supported(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window
}

function localStore(): Storage | null {
  try { return window.localStorage } catch { return null }
}

function applicationServerKey(base64url: string): Uint8Array<ArrayBuffer> {
  const base64 = (base64url + "=".repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/")
  const raw = atob(base64)
  const bytes = new Uint8Array(new ArrayBuffer(raw.length))
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index)
  return bytes
}

/**
 * "Turn on call alerts on this phone": a web push the moment Call Otto takes a call, with a tap that opens it.
 * iPhone needs the app on the Home Screen first (Apple allows web notifications only from a Home Screen web app,
 * iOS 16.4 or newer); Android and computers are one tap. Only these notifications need it: texts and emails work
 * with nothing installed, and the card says so (walk 11-30: "Does the user actually need to add it?").
 */
/**
 * reach: what still gets to the owner without these alerts. Settings > Alerts knows exactly (its switches); elsewhere
 * (setup's last screen) it comes from the dashboard: texts when the owner opted in and texting is approved, and the
 * email for each call, which every new shop gets.
 */
export function CallAlertsCard(props: { className?: string; compact?: boolean; reach?: AlertReach }) {
  // Inside the Call Otto app: the phone's own notifications, no Home Screen steps (lib/native.ts).
  return isNativeApp() ? <NativeAlertsCard {...props} /> : <WebCallAlertsCard {...props} />
}

function WebCallAlertsCard({ className, compact = false, reach }: { className?: string; compact?: boolean; reach?: AlertReach }) {
  const { dashboard, preview } = useMode()
  const publicKey = dashboard?.push?.publicKey ?? null
  const [state, setState] = useState<State>("checking")
  const [busy, setBusy] = useState(false)
  // Why the last tap didn't work. It stays on the card until the next tap: a toast alone is gone in seconds, and an
  // owner on a Home Screen app that won't answer would be left with the same button and no reason (walk 11-30).
  const [problem, setProblem] = useState<string | null>(null)
  const [canPrompt, setCanPrompt] = useState(() => deferredInstall !== null)
  useEffect(() => {
    const update = () => setCanPrompt(deferredInstall !== null)
    installListeners.add(update)
    return () => { installListeners.delete(update) }
  }, [])

  useEffect(() => {
    if (!publicKey || preview) return
    let cancelled = false
    const check = async () => {
      if (!supported()) return setState(isIphone() && !isInstalled() ? "iphone-install" : "unsupported")
      const permission = Notification.permission
      // No permission yet means off: nothing to ask, so nothing can stall. The tap registers the worker itself.
      if (permission !== "granted") return setState(permission === "denied" ? "blocked" : "off")
      // The page never calls the push manager here (in WebKit that can freeze the page for good): the service
      // worker answers instead, and a worker that stays quiet only times out.
      const next = await pushCardState({
        permission,
        remembered: rememberedEndpoint(localStore()) !== null,
        ask: async () => askWorker(await currentWorker(await withinTime(navigator.serviceWorker.register("/app/sw.js", { scope: SCOPE }))), "state"),
      })
      if (!cancelled) setState(next)
    }
    // A phone that never answers (seen on an iPhone Home Screen app) shows the button, never a spinner forever:
    // the tap says plainly if it can't turn on.
    check().catch((error) => { if (!cancelled) setState(error instanceof SlowCheck ? "off" : "unsupported") })
    return () => { cancelled = true }
  }, [publicKey, preview])

  if (!publicKey || preview) return null
  const device = deviceWord()
  // Walk 12 (P1): "Texts and emails still work" only when they do.
  const fallback = reach ?? { texts: Boolean(dashboard?.shop.alertsOn && dashboard.shop.textsLive), email: true, textsAvailable: dashboard?.shop.textsLive === true }
  const still = stillReaches(fallback)
  const textsLink: ReactNode = offerTexts(fallback) ? <> <Link to="/app/settings/alerts#texts" className="font-semibold underline underline-offset-4">Turn on texts</Link></> : null

  const turnOn = async () => {
    setBusy(true)
    setProblem(null)
    try {
      const permission = await Notification.requestPermission()
      if (permission !== "granted") {
        setState(permission === "denied" ? "blocked" : "off")
        return
      }
      const registration = await withinTime(navigator.serviceWorker.getRegistration(SCOPE)) ?? await withinTime(navigator.serviceWorker.register("/app/sw.js", { scope: SCOPE }))
      // The worker is asked first, off the page. If the phone's push service doesn't answer it, stop here: the
      // same call on the page could freeze it.
      const known = await askWorker(await currentWorker(registration), "state")
      // subscribe is never cut short: one that finishes late would leave this phone subscribed with no alerts saved.
      const subscription = known.subscription?.endpoint
        ? known.subscription
        : (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: applicationServerKey(publicKey) })).toJSON()
      await api("/api/app/push/subscribe", { method: "POST", body: subscription })
      rememberEndpoint(localStore(), subscription.endpoint ?? null)
      setState("on")
      toast.success(`Alerts are on for this ${deviceWord()}.`)
    } catch (error) {
      const words = alertsProblem(error, "on")
      setProblem(words)
      toast.error(words)
    } finally {
      setBusy(false)
    }
  }

  // Android's Chrome: its own install sheet, one tap.
  const install = async () => {
    const prompt = deferredInstall
    if (!prompt) return
    deferredInstall = null
    setCanPrompt(false)
    await prompt.prompt().catch(() => undefined)
    const choice = await prompt.userChoice.catch(() => null)
    if (choice?.outcome === "accepted") toast.success("Call Otto is on your home screen.")
  }

  const turnOff = async () => {
    setBusy(true)
    setProblem(null)
    try {
      // Asked through the worker, like the check above. A worker that stays quiet still turns alerts off on our
      // side, by the address this phone saved when it turned them on.
      const registration = await withinTime(navigator.serviceWorker.getRegistration(SCOPE)).catch(() => undefined)
      const worker = registration ? await currentWorker(registration).catch(() => null) : null
      const known = worker ? await askWorker(worker, "state").catch(() => null) : null
      const endpoint = known?.subscription?.endpoint ?? rememberedEndpoint(localStore())
      // Nothing answered and nothing remembered: this phone may still be subscribed, so never say it's off.
      if (!known && !endpoint) throw new SlowCheck("quiet")
      if (endpoint) await api("/api/app/push/unsubscribe", { method: "POST", body: { endpoint } })
      if (worker && known?.subscription) await askWorker(worker, "unsubscribe").catch(() => undefined)
      rememberEndpoint(localStore(), null)
      setState("off")
      toast.success(`Alerts are off for this ${deviceWord()}.`)
    } catch (error) {
      const words = alertsProblem(error, "off")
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
          <strong className="text-[15px] font-semibold">Alerts on this {device}</strong>
          <span className="text-[14px] text-muted-foreground">{device === "phone" ? "Get a notification on this phone the moment Otto takes a call." : "Get a pop-up on this computer the moment Otto takes a call."} Texts and emails work without it.</span>
        </div>
      </div>
      {state === "checking" && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Checking this {device}…</p>}
      {state === "off" && (
        <>
          {/* The browser asks right after the tap; say so first, so its box isn't a surprise. */}
          <p className="text-[14px]">Your browser will ask. {device === "phone" ? "Tap" : "Click"} <strong className="font-semibold">Allow</strong>.</p>
          <Button type="button" size="tap" variant="outline" className="h-12 w-full bg-card text-base" disabled={busy} onClick={() => void turnOn()}>{busy ? <Loader2 className="animate-spin" /> : <BellRing />}Turn on alerts</Button>
        </>
      )}
      {state === "on" && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="flex items-center gap-2 text-[15px] font-semibold text-emerald-800"><CheckCircle2 className="size-5" />Alerts are on for this {device}</p>
          <Button type="button" variant="link" className="h-11 px-0" disabled={busy} onClick={() => void turnOff()}>Turn off</Button>
        </div>
      )}
      {problem && (state === "off" || state === "on") && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2.5 text-[14px] text-amber-950">{problem}{still ? ` ${still}` : ""}{textsLink}</p>}
      {state === "iphone-install" && <IphoneSteps compact={compact} />}
      {canPrompt && state !== "iphone-install" && (
        <Button type="button" size="tap" variant="outline" className={cn(tapWidth, "bg-card")} onClick={() => void install()}><Download />Add Call Otto to your home screen</Button>
      )}
      {state === "blocked" && <p className="rounded-lg bg-amber-50 px-3 py-2.5 text-[14px] text-amber-950">Alerts are blocked for Call Otto on this {device}. Allow notifications for it in your {device}’s settings, then come back here.{still ? ` ${still}` : ""}{textsLink}</p>}
      {state === "unsupported" && <p className="text-[14px] text-muted-foreground">This browser can’t show alerts.{still ? ` ${still}` : ""} On Android, use Chrome.{textsLink}</p>}
    </div>
  )
}

/**
 * iPhone: Apple allows no one-tap install, so it is two taps, in the words of the browser the owner is in
 * (Chrome has Add to Home Screen in its Share menu, top right; Safari in its Share menu, behind ··· or ≡ in the bottom
 * bar on newer iPhones, then under View More).
 */
function IphoneSteps({ compact = false }: { compact?: boolean }) {
  const help = installHelp({ userAgent: navigator.userAgent, touchMac: touchMac(), standalone: isInstalled(), canPrompt: false })
  const share = <Share className="inline size-4 align-[-2px]" aria-label="Share" />
  const steps = help === "iphone-other" ? (
    <p>Open this page in Safari or Chrome, then add it to your Home Screen from the Share menu.</p>
  ) : (
    <ol className="grid list-decimal gap-1.5 pl-5">
      {help === "iphone-chrome"
        ? <li>Tap Share {share} at the top right, next to the address.</li>
        : <li>Tap Share {share}. No Share button? Tap <strong className="font-semibold">···</strong> or <strong className="font-semibold">≡</strong> at the bottom first.</li>}
      <li>Tap <strong className="font-semibold">Add to Home Screen</strong> (under <strong className="font-semibold">View More</strong>), then <strong className="font-semibold">Add</strong>.</li>
      {/* The Home Screen app doesn't share Safari's sign-in: say so, so the sign-in screen isn't a surprise. */}
      <li>Open Call Otto from your Home Screen, sign in, and turn on alerts here.</li>
    </ol>
  )
  // Setup's last screen: one line and the steps behind a tap, so the block stays short under "See my calls".
  if (compact) {
    return (
      <details className="group rounded-lg bg-brand-paper px-3 text-[15px]">
        <summary className="flex min-h-11 cursor-pointer items-center font-semibold underline underline-offset-4">On iPhone, add Call Otto to your Home Screen first</summary>
        <div className="grid gap-2 pb-3">{steps}<span className="text-[13px] text-muted-foreground">Needs iOS 16.4 or newer.</span></div>
      </details>
    )
  }
  return (
    <div className="grid gap-2 rounded-lg bg-brand-paper px-3 py-3 text-[15px]">
      <strong className="font-semibold">For alerts on this phone, add Call Otto to your Home Screen</strong>
      <span className="text-[14px]">iPhones only show these alerts from a Home Screen app.</span>
      {steps}
      <span className="text-[13px] text-muted-foreground">Needs iOS 16.4 or newer.</span>
    </div>
  )
}
