import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link, Navigate, useNavigate, useSearchParams } from "react-router-dom"
import { ArrowLeft, ArrowRight, CalendarClock, Check, CheckCircle2, ChevronLeft, Clock3, Loader2, MessageSquareText, Phone, PhoneCall } from "lucide-react"
import { BrandMark } from "@/components/app/bits"
import { AppShell } from "@/components/app/shell"
import { CallAlertsCard } from "@/components/app/call-alerts"
import { ForwardingCard } from "@/components/app/forwarding-card"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { cents, PlanChoice, PriceSummary, shortDay } from "@/components/app/plan-picker"
import { api } from "@/lib/api"
import { formatPhone, LEAD_GUARANTEE, money } from "@/lib/format"
import { useMode } from "@/lib/mode"
import { LINE_ON_ITS_WAY, provenTestLine, setupFinished, setupProven } from "@/lib/line-status"
import { SETUP_STEPS } from "@/lib/dial-done"
import type { Activation, ApiDashboard, PlanId } from "@/lib/types"
import { cn, tapWidth } from "@/lib/utils"
import { endMoneyOpening, openMoneyPage, opensInSafari, useMoneyReturns, usesSheet, type SheetResult } from "@/lib/handoff"
import { CHECKOUT_NOTE, OPENS_BROWSER_NOTE, PAY_IN_BROWSER_LINE, payLabel } from "@/lib/sheet-return"
import { toast } from "sonner"

// Three steps (walk 11-30: "Three steps to go live"): Your shop (the signup form) · Your card · Forward and test.
// Dialing the code and the test call are one step on one screen, so the header never flips while the owner scrolls
// between them; it reads "Step 3 of 3 · Forward and test" until a test passes, then "All set" with a full bar.
// Hours start at Mon–Fri 9–5 and change in Settings.
type Step = "card" | "forward" | "done"
const STEP_COUNT = SETUP_STEPS.length
const STEPS: Array<{ id: Step; n: number; label: string }> = [
  { id: "card", n: 2, label: SETUP_STEPS[1] },
  { id: "forward", n: 3, label: SETUP_STEPS[2] },
  { id: "done", n: 3, label: "All set" },
]

function firstStep(d: ApiDashboard): Step {
  if (!d.paid) return "card"
  if (!d.line.confirmedAt && !d.onboarding.completed) return "forward"
  return "done"
}

/**
 * New owner setup, after the signup form: card → (line turns on by itself) → forward calls → hours → done.
 * Each step is one screen with one obvious button.
 */
export function StartPage() {
  const { dashboard, reload } = useMode()
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const [activation, setActivation] = useState<Activation | "running" | null>(null)
  const started = useRef(false)
  // Read once: the address bar drops ?checkout=...&session_id=... as soon as they are read (walk 11-30: they stayed
  // through the rest of setup, so a reload or a shared link replayed the card step).
  const [fromStripe] = useState(() => ({ sessionId: params.get("session_id"), cancelled: params.get("checkout") === "cancelled" }))
  const sessionId = fromStripe.sessionId
  useEffect(() => {
    if (!params.has("session_id") && !params.has("checkout")) return
    setParams((previous) => { const next = new URLSearchParams(previous); next.delete("session_id"); next.delete("checkout"); return next }, { replace: true })
  }, [params, setParams])

  // Back from Stripe (or reopening setup after paying): turn the line on, no button.
  const activate = async () => {
    setActivation("running")
    try {
      const result = await api<ApiDashboard & { activation: Activation }>("/api/app/onboarding/activate", { method: "POST", body: sessionId ? { sessionId } : {} })
      // Refresh first, so the screen never flashes the card step after a payment went through.
      await reload().catch(() => undefined)
      setActivation(result.activation)
    } catch (error) {
      await reload().catch(() => undefined)
      setActivation({ status: "failed", message: error instanceof Error ? error.message : "That didn’t work. Please try again." })
    }
  }
  useEffect(() => {
    if (!dashboard || started.current) return
    const needsLine = dashboard.viewer.status !== "active" || !dashboard.line.number
    if ((sessionId || dashboard.paid) && needsLine) {
      started.current = true
      void activate()
    }
    // Run once per visit, as soon as the dashboard is loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dashboard])
  // Each step opens at its heading, never at the old step's scroll position (under the sticky header).
  const stepParam = params.get("step")
  const inApp = Boolean(dashboard?.onboarding.completed) && stepParam === "forward"
  // The in-app version (below) is titled by the app shell.
  useEffect(() => { if (!inApp) document.title = "Set up · Call Otto" }, [inApp])
  // Before paint, and again once the shop has loaded (iPhone walk 12-03: the card step first showed at the last page's
  // scroll position, then jumped): every step is one page with one scroll that starts at its heading.
  const loaded = Boolean(dashboard)
  useLayoutEffect(() => { window.scrollTo(0, 0) }, [stepParam, loaded])
  useEffect(() => {
    if (!("scrollRestoration" in window.history)) return
    const before = window.history.scrollRestoration
    window.history.scrollRestoration = "manual"
    return () => { window.history.scrollRestoration = before }
  }, [])
  // Pin the step once paid, so a background refresh (e.g. forwarding just confirmed) never jumps the screen.
  useEffect(() => {
    if (!dashboard?.paid || params.get("step")) return
    setParams((previous) => { const next = new URLSearchParams(previous); next.set("step", firstStep(dashboard)); return next }, { replace: true })
  }, [dashboard, params, setParams])

  if (!dashboard) return null
  if (dashboard.viewer.role !== "owner") return <Navigate to="/app" replace />
  const requested = params.get("step") as Step | null
  const computed = firstStep(dashboard)
  // Never skip past paying; otherwise the owner can move freely between steps.
  const step: Step = !dashboard.paid ? "card" : requested && STEPS.some((item) => item.id === requested) ? requested : computed
  const confirming = Boolean(sessionId) && (activation === null || activation === "running")
  const go = (next: Step) => setParams({ step: next })
  const current = STEPS.find((item) => item.id === step)!
  // Changing how calls are answered after setup (from Settings, or a "finish forwarding" link): the same card inside
  // the normal app, never the signup steps and "You're set" again.
  if (dashboard.onboarding.completed && step === "forward") {
    // From Settings it's a change; from Calls or the status line it's finishing (or fixing) forwarding.
    const fromSettings = params.get("from") === "settings"
    const title = fromSettings ? "Change how calls are answered" : "Forward your calls"
    const back = fromSettings ? { to: "/app/settings/answering", label: "Settings" } : { to: "/app", label: "Calls" }
    // A computer has no top bar, so "‹ Settings" sits over the title there too, and the menu keeps How calls are
    // answered lit (walk 12: no way back and nothing lit on a computer). The phone's top bar has its own.
    return (
      <AppShell title={title} back={back} navPath={fromSettings ? "/app/settings/answering" : undefined} hideTitle>
        <div className="mb-5 grid justify-items-start gap-1 lg:mb-6">
          <Link to={back.to} className="-ml-2 hidden min-h-11 items-center rounded-lg pr-3 text-[17px] font-semibold text-brand-ink hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-ink lg:inline-flex">
            <ChevronLeft aria-hidden className="size-6" strokeWidth={2.25} />{back.label}
          </Link>
          <h1 className="text-[28px] leading-tight font-semibold tracking-tight text-balance">{title}</h1>
        </div>
        <div className="grid max-w-xl gap-4"><ForwardingCard dashboard={dashboard} inApp /></div>
      </AppShell>
    )
  }
  // A standard back arrow, top-left, on every step after paying: All set goes back to forwarding, and
  // forwarding (the card is already paid) goes back to Calls, where "Continue setup" brings the owner back.
  const back: Step | "calls" | null = step === "done" ? "forward" : step === "forward" ? "calls" : null
  // "All set" only once calls really reach Call Otto, or the line waits on approval with nothing left to do; never
  // after "Skip for now" (lib/line-status setupFinished).
  const done = step === "done" && setupFinished(dashboard.line)
  // Back on the forwarding step after a passed test for today's choice: the counter shows complete ("All set", full
  // bar), never "Step 3 of 3" with an empty last bar next to the card's "Forwarding works" (walk 11-30).
  const proven = step === "forward" && setupProven(dashboard.line)
  const complete = done || proven

  return (
    <div className="min-h-svh bg-brand-paper">
      <header className="pt-safe sticky top-0 z-20 border-b bg-brand-paper">
        <div className="mx-auto flex h-14 max-w-xl items-center justify-between gap-3 px-4">
          <span className="flex min-w-0 items-center gap-1.5">
            {back ? (
              <button type="button" aria-label={back === "calls" ? "Back to Calls" : "Back"} onClick={() => (back === "calls" ? navigate("/app") : go(back))} className="-ml-2 grid size-11 shrink-0 place-items-center rounded-full text-brand-ink hover:bg-brand-ink/5 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"><ArrowLeft className="size-6" /></button>
            ) : null}
            <span className="flex items-center gap-2.5"><BrandMark /><span className="text-lg font-semibold tracking-tight">Call <em className="font-serif italic">Otto</em></span></span>
          </span>
          <span className="truncate text-[13px] font-medium text-muted-foreground">{dashboard.shop.businessName}</span>
        </div>
        <div className="mx-auto grid max-w-xl gap-1.5 px-4 pb-3" aria-label={complete ? "Setup complete" : `Step ${current.n} of ${STEP_COUNT}: ${current.label}`}>
          <span className={cn("flex items-center gap-1.5 text-[13px] font-semibold", complete && "text-emerald-800")}>
            {complete ? <><span className="grid size-[18px] place-items-center rounded-full bg-emerald-600 text-white"><Check className="size-3" strokeWidth={3.5} /></span>All set</> : step === "done" ? `Step ${STEP_COUNT} of ${STEP_COUNT} · Forwarding not on yet` : `Step ${current.n} of ${STEP_COUNT} · ${current.label}`}
          </span>
          <ol className="grid grid-cols-3 gap-1.5" aria-hidden>
            {/* "Forwarding not on yet" never sits next to a full bar: the last step isn’t done. */}
            {Array.from({ length: STEP_COUNT }, (_, index) => index + 1).map((n) => <li key={n} className={cn("h-1.5 rounded-full", complete ? "bg-emerald-600" : n < current.n ? "bg-brand-ink" : n === current.n && step !== "done" ? "bg-brand-ink/45" : "bg-brand-ink/15")} />)}
          </ol>
        </div>
      </header>
      <main className="mx-auto grid max-w-xl content-start gap-5 px-4 pt-7 pb-16">
        {step === "card" && <CardStep dashboard={dashboard} confirming={confirming} cancelled={fromStripe.cancelled} note={activation && activation !== "running" && activation.status !== "live" ? activation.message : null} />}
        {step === "forward" && activation && <ActivationNote activation={activation} dashboard={dashboard} retry={() => void activate()} />}
        {step === "forward" && <ForwardStep dashboard={dashboard} next={() => go("done")} />}
        {step === "done" && <DoneStep dashboard={dashboard} activation={activation} toForward={() => go("forward")} />}
      </main>
    </div>
  )
}

function Heading({ title, children, oneLine = false }: { title: ReactNode; children?: ReactNode; oneLine?: boolean }) {
  return (
    <div className="grid gap-2">
      {/* oneLine: the title and subtitle shrink to fit a 390px phone instead of wrapping. */}
      <h1 className={cn("leading-tight font-semibold tracking-tight", oneLine ? "text-[min(30px,6vw)] whitespace-nowrap" : "text-[30px] text-balance")}>{title}</h1>
      {children && <p className={cn("text-muted-foreground", oneLine ? "text-[min(16px,3.45vw)] whitespace-nowrap" : "text-base")}>{children}</p>}
    </div>
  )
}

function CardStep({ dashboard, confirming, cancelled, note }: { dashboard: ApiDashboard; confirming: boolean; cancelled: boolean; note: string | null }) {
  const plans = dashboard.billing.plans
  // The plan picked at signup, or Solo: picking costs no extra tap.
  const [picked, setPicked] = useState<PlanId>(plans.some((plan) => plan.id === dashboard.billing.planId) ? dashboard.billing.planId : plans[0]?.id ?? "solo")
  // The add-on (Busy season boost): on only for a shop that already has it (not sold to new shops since 2026-12-02;
  // the server leaves it out of the plans otherwise). Solo without it is the default.
  const [unlimited, setUnlimited] = useState(dashboard.billing.unlimited)
  // How the app's checkout sheet ended without a paid return. "cancel" is Stripe's own back link: nothing was charged.
  // "closed" is the owner closing the sheet, which can happen a moment after paying (before Stripe sends them back), so
  // the note never says no charge was made: it says what to expect either way, and the shop is read again a few times
  // so a payment that did go through shows (this step goes away).
  const [closed, setClosed] = useState<"cancel" | "closed" | null>(null)
  const { reload } = useMode()
  const sheetClosed = async (how: "cancel" | "closed") => {
    await reload().catch(() => undefined)
    setClosed(how)
    if (how === "closed") for (const wait of [3_000, 8_000, 20_000]) window.setTimeout(() => void reload().catch(() => undefined), wait)
  }
  // Checkout in Safari (build 3): its return link continues setup; coming back by hand asks the server to confirm the
  // shop's own open checkout (POST activate with no session), so a paid one moves on without the link. Neither says
  // "No charge was made" unless Stripe's cancel return did.
  const [checking, setChecking] = useState(false)
  useMoneyReturns("checkout", {
    onReturn: (result) => continueAfter(result, (how) => void sheetClosed(how)),
    onResume: () => {
      setChecking(true)
      void api<ApiDashboard>("/api/app/onboarding/activate", { method: "POST", body: {} })
        .then((after) => { if (after.paid) endMoneyOpening() })
        .catch(() => undefined)
        .finally(() => { void reload().catch(() => undefined).finally(() => setChecking(false)) })
    },
  })
  // Walk 12-03: the note came in above where the owner was looking (the Pay button, low on the page). Bring it into view.
  const noChargeNote = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (closed) noChargeNote.current?.scrollIntoView({ block: "center", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })
  }, [closed])
  if (confirming) {
    return <Card><CardContent className="flex items-center gap-3 text-[15px] font-medium"><Loader2 className="size-5 animate-spin" />Confirming your card…</CardContent></Card>
  }
  const plan = plans.find((item) => item.id === picked) ?? null
  const withUnlimited = Boolean(unlimited && plan?.unlimited)
  // One quote for the summary and the button: the same numbers Stripe's page shows.
  const quote = plan ? (withUnlimited && plan.unlimited ? plan.unlimited.quote : plan.quote) : null
  // The same words as offerWords in src/domain/plans.ts: "half off" or "40% off", never a vague "off".
  const percent = quote?.strikeCents ? Math.round(100 - (quote.todayCents * 100) / quote.strikeCents) : 0
  const offer = percent > 0 ? (percent === 50 ? "First month half off" : `First month ${percent}% off`) : null
  return (
    <>
      <Heading title={<span className="marker">Add a card to turn on your line</span>}>Your Call Otto line turns on the moment you’re back here. No extra button.</Heading>
      {note && !cancelled && !closed && <p role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-950">{note}</p>}
      {checking && <p role="status" className="flex items-center gap-2.5 rounded-md border bg-card px-3 py-2.5 text-sm"><Loader2 className="size-4 animate-spin" />Checking for your payment…</p>}
      {(cancelled || closed) && <p ref={noChargeNote} role="status" className="rounded-md border border-sky-200 bg-sky-50 px-3 py-2.5 text-sm text-sky-950">{closed === "closed" ? "Checkout closed. If you finished paying, this page updates in a moment. If not, add a card whenever you’re ready." : "No charge was made. Add a card whenever you’re ready."}</p>}
      <Card className="relative overflow-hidden border-brand-ink/15">
        <span aria-hidden className="absolute inset-x-0 top-0 h-1.5 bg-brand-yellow" />
        <CardContent className="grid gap-4 pt-2">
          {/* Walk 12: the plan was picked on the shop screen; it shows here as one line with Change, not picked twice. */}
          {plans.length > 0 && <PlanChoice plans={plans} picked={picked} onPick={setPicked} unlimited={unlimited} onUnlimited={setUnlimited} />}
          <ul className="grid gap-1.5 text-[15px]">
            <li className="flex gap-2"><CheckCircle2 className="mt-0.5 size-4.5 shrink-0 text-emerald-700" />Keep your number</li>
            <li className="flex gap-2"><CheckCircle2 className="mt-0.5 size-4.5 shrink-0 text-emerald-700" />Cancel anytime in Settings</li>
          </ul>
          <p className="border-l-4 border-brand-yellow pl-3 text-[13px] text-brand-ink"><strong className="font-semibold">Lead guarantee.</strong> {LEAD_GUARANTEE}</p>
        </CardContent>
      </Card>
      {dashboard.checkoutConfigured && quote ? (
        <PriceSummary
          pinned={false}
          label={quote.todayCents === 0 ? "Today" : offer ? `Today · ${offer}` : "Today"}
          big={cents(quote.todayCents)}
          struck={quote.strikeCents ? cents(quote.strikeCents) : null}
          line={<>then {cents(quote.monthlyCents)} a month from {shortDay(quote.renewsAt, dashboard.shop.timezone)}</>}
        >
          <CheckoutButton csrf={dashboard.csrf} plan={plan?.id} unlimited={withUnlimited} onClosed={(how) => void sheetClosed(how)} className="h-14 w-full text-base md:w-auto md:min-w-52 lg:h-12">
            {payLabel(quote.todayCents > 0 ? cents(quote.todayCents) : null, opensInSafari())}
          </CheckoutButton>
        </PriceSummary>
      ) : dashboard.checkoutConfigured ? (
        <CheckoutButton csrf={dashboard.csrf} onClosed={(how) => void sheetClosed(how)} className={cn(tapWidth, "h-14 text-base lg:h-12")}>{payLabel(null, opensInSafari())}</CheckoutButton>
      ) : (
        <p className="text-sm text-muted-foreground">Checkout isn’t switched on yet. We’ll reach out to finish this with you.</p>
      )}
      {/* Never a dead end: fix step 1 (the shop name or the mobile, where alerts and the help call go) or leave. The
          app itself opens once the card is in (walk 11-30); Settings stays open before it (walk 12: no way back). */}
      <nav aria-label="Your shop" className="flex flex-wrap items-center gap-x-6 px-1">
        {/* Walk 12-02: from Calls' "Continue setup" there was no way back. A brand-new shop that hasn't paid has no
            Calls yet (the app keeps it on this step), so only a shop that can open Calls gets the link. */}
        {!dashboard.needsCard && <Link to="/app" className="inline-flex min-h-11 items-center text-[15px] font-semibold text-brand-ink underline underline-offset-4">Back to Calls</Link>}
        <Link to="/app/settings/business" className="inline-flex min-h-11 items-center text-[15px] font-semibold text-brand-ink underline underline-offset-4">Edit shop name</Link>
        <Link to="/app/settings/alerts" className="inline-flex min-h-11 items-center text-[15px] font-semibold text-brand-ink underline underline-offset-4">Edit mobile</Link>
        <a href="/logout" className="inline-flex min-h-11 items-center text-[15px] font-semibold text-brand-ink underline underline-offset-4">Sign out</a>
      </nav>
    </>
  )
}

/**
 * The card step's button. In a browser (and the Android app) it posts to Stripe Checkout as before. In the iPhone app
 * Checkout opens in Safari (lib/handoff.ts; build 2: its sheet): paid comes back here to turn the line on, Stripe's back
 * link stays on the card step with "No charge was made", closing build 2's sheet stays there with a note that doesn't
 * claim that, and anything with nothing to pay goes where it says.
 */
function CheckoutButton({ csrf, plan, unlimited, onClosed, className, children }: { csrf: string; plan?: PlanId; unlimited?: boolean; onClosed: (how: "cancel" | "closed") => void; className: string; children: ReactNode }) {
  const [busy, setBusy] = useState(false)
  if (!usesSheet()) {
    return (
      <form method="post" action="/app/billing/checkout" className="grid gap-2">
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="from" value="start" />
        {plan && <input type="hidden" name="plan" value={plan} />}
        {unlimited !== undefined && <input type="hidden" name="unlimited" value={unlimited ? "yes" : "no"} />}
        <Button size="tap" variant="brand" className={className}>{children}<ArrowRight /></Button>
        <p className="text-[13px] text-muted-foreground">{CHECKOUT_NOTE}</p>
      </form>
    )
  }
  const safari = opensInSafari()
  const pay = async () => {
    setBusy(true)
    try {
      const opened = await openMoneyPage("checkout", { ...(plan ? { plan } : {}), ...(unlimited !== undefined ? { unlimited } : {}) })
      // Safari: the return link (or coming back by hand) is handled by CardStep's useMoneyReturns.
      if (opened.via === "sheet") continueAfter(opened.result, onClosed)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Checkout couldn’t open. Please try again.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="grid gap-2">
      <Button size="tap" variant="brand" className={className} disabled={busy} onClick={() => void pay()}>
        {busy && <Loader2 className="animate-spin" />}{children}<ArrowRight />
      </Button>
      {/* Walk 12-03: it named Safari and opened Chrome (his default browser), with no word that paying
          happens outside the app. One plain line on what happens, then the small print. */}
      {safari && <p className="text-[15px] font-medium text-pretty text-brand-ink">{PAY_IN_BROWSER_LINE}</p>}
      <p className="text-[13px] text-muted-foreground">{safari ? `${OPENS_BROWSER_NOTE} ${CHECKOUT_NOTE}` : CHECKOUT_NOTE}</p>
    </div>
  )
}

/**
 * After checkout: paid comes back here to turn the line on (the same return as Stripe's own success page), nothing to
 * pay goes where it says, Stripe's back link says no charge was made, and anything else only that checkout closed.
 */
function continueAfter(result: SheetResult, onClosed: (how: "cancel" | "closed") => void): void {
  if (result.status === "success" && result.sessionId) {
    window.location.assign(`/app/start?checkout=success&session_id=${encodeURIComponent(result.sessionId)}`)
    return
  }
  if (result.status === "done") {
    window.location.assign(result.to ?? "/app/start")
    return
  }
  onClosed(result.status === "cancel" ? "cancel" : "closed")
}

function ActivationNote({ activation, dashboard, retry }: { activation: Activation | "running"; dashboard: ApiDashboard; retry: () => void }) {
  if (activation === "running") {
    return <p role="status" className="flex items-center gap-2.5 rounded-xl border bg-card px-4 py-3 text-[15px] font-medium"><Loader2 className="size-5 animate-spin" />Turning on your line…</p>
  }
  if (activation.status === "live" && dashboard.line.number) {
    return (
      <div role="status" className="flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-emerald-950">
        <PhoneCall className="mt-0.5 size-5 shrink-0" />
        <p className="grid text-[15px]"><strong className="text-base">Your line is on.</strong><span>{formatPhone(dashboard.line.number)} answers for {dashboard.shop.businessName}.</span></p>
      </div>
    )
  }
  if (activation.status === "waiting") {
    return (
      <div role="status" className="flex items-start gap-3 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sky-950">
        <Clock3 className="mt-0.5 size-5 shrink-0" />
        <p className="text-[15px]">{activation.message}</p>
      </div>
    )
  }
  if (activation.status === "live") return null
  return (
    <div role="alert" className="grid gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-amber-950">
      <p className="text-[15px]">{activation.message ?? "We couldn’t turn your line on just now."}</p>
      <Button size="tap" variant="outline" className={cn(tapWidth, "bg-card")} onClick={retry}>Try again</Button>
    </div>
  )
}

function ForwardStep({ dashboard, next }: { dashboard: ApiDashboard; next: () => void }) {
  // The test just passed for today's choice: straight to "You're set" (green check, full bar), no extra tap.
  const proven = setupProven(dashboard.line)
  const was = useRef(proven)
  useEffect(() => {
    if (proven && !was.current) next()
    was.current = proven
  }, [proven, next])
  return (
    <>
      <Heading oneLine title="Send your calls to Call Otto" />
      <ForwardingCard
        dashboard={dashboard}
        footer={({ confirmed }) => (confirmed || (!dashboard.line.number && dashboard.line.business.number) ? (
          <div className="grid gap-2 border-t pt-4">
            <Button size="tap" variant="brand" className="h-14 w-full text-base lg:h-12" onClick={next}>Finish setup<ArrowRight /></Button>
          </div>
        ) : null)}
      />
      {/* Skipping is allowed but costs something; say what, in one line. */}
      {!(dashboard.line.confirmedAt || (!dashboard.line.number && dashboard.line.business.number)) && (
        <p className="px-1 text-sm text-muted-foreground">
          <button type="button" className="inline-flex min-h-11 items-center font-semibold text-brand-ink underline underline-offset-4 focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-brand-ink focus-visible:outline-none" onClick={next}>Skip for now</button>
          <span> · Otto won’t get calls until this is on.</span>
        </p>
      )}
    </>
  )
}

function DoneStep({ dashboard, activation, toForward }: { dashboard: ApiDashboard; activation: Activation | "running" | null; toForward: () => void }) {
  const navigate = useNavigate()
  const { reload } = useMode()
  const [busy, setBusy] = useState(false)
  const finish = async () => {
    setBusy(true)
    await api("/api/app/onboarding/done", { method: "POST", body: {} }).catch(() => undefined)
    await reload().catch(() => undefined)
    navigate("/app")
  }
  const waiting = !dashboard.line.number
  // Skipped forwarding (or the last test failed): no missed call reaches Otto yet. Say so, never "You're set".
  const notForwarding = !setupFinished(dashboard.line)
  const proven = waiting ? null : provenTestLine(dashboard.line)
  const trialEnds = dashboard.billing.trialEndsAt
    ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: dashboard.shop.timezone }).format(new Date(dashboard.billing.trialEndsAt))
    : null
  const rows: Array<{ icon: typeof Phone; label: string; value: ReactNode }> = [
    { icon: Phone, label: "Your Call Otto line", value: waiting ? (activation !== "running" && activation?.status === "waiting" ? "On its way: carriers usually approve it in 1 to 3 business days" : "Turning on") : formatPhone(dashboard.line.number!) },
    { icon: MessageSquareText, label: "It answers", value: `“${dashboard.shop.greeting}”` },
    { icon: CalendarClock, label: "Jobs", value: <>{dashboard.shop.hours}. Callers pick a time; you confirm it. <Link className="py-3 font-semibold whitespace-nowrap text-brand-ink underline underline-offset-4" to="/app/settings/calendar">Change hours</Link></> },
    ...(trialEnds ? [{ icon: CheckCircle2, label: "Free trial", value: `Free until ${trialEnds}, then ${money(dashboard.shop.flatMonthlyPriceCents)}/month` }] : []),
    // Free creator access runs through its last day (it ends at the midnight after it).
    ...(dashboard.billing.creatorUntil ? [{ icon: CheckCircle2, label: "Free creator access", value: `Until ${new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: dashboard.shop.timezone }).format(new Date(Date.parse(dashboard.billing.creatorUntil) - 1))}. No card needed.` }] : []),
  ]
  return (
    <>
      {notForwarding ? (
        <div className="grid justify-items-start gap-4">
          <span className="grid size-14 place-items-center rounded-full bg-amber-500 text-white shadow-[0_0_0_6px_rgba(245,158,11,.15)]"><PhoneCall className="size-7" strokeWidth={2.5} /></span>
          <Heading title="One step left">{waiting ? `${LINE_ON_ITS_WAY} Calls reach it once forwarding is on, so finish that step.` : dashboard.line.confirmedAt ? "Your last test didn’t reach Otto. Test again to finish." : "Your line is on, but calls aren’t reaching it yet. Turn on forwarding and test it."}</Heading>
          <Button size="tap" variant="brand" className="h-14 w-full text-base lg:h-12" onClick={toForward}>Turn on forwarding<ArrowRight /></Button>
        </div>
      ) : (
        <div className="grid justify-items-start gap-4">
          <span className="grid size-14 place-items-center rounded-full bg-emerald-600 text-white shadow-[0_0_0_6px_rgba(5,150,105,.15)]"><Check className="size-8" strokeWidth={3} /></span>
          <Heading title={<span className="marker">You’re set!</span>}>{waiting ? "Your setup is saved. We’ll turn your line on as soon as it’s approved and let you know." : dashboard.line.business.everyCallOn ? "Otto answers every call now. New jobs show up in Calls." : dashboard.line.business.codeApplied ? "Otto answers the calls you miss now. New jobs show up in Calls." : "Calls now reach Otto. New jobs show up in Calls."}</Heading>
          {/* Setup moves here on its own after a passed test, so say what it proved (walk 11-30). Never without one. */}
          {proven && (
            <p role="status" className="flex w-full items-start gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-[15px] text-emerald-950">
              <PhoneCall aria-hidden className="mt-0.5 size-5 shrink-0" />
              <span><strong className="font-semibold">Test call worked.</strong> {proven}</span>
            </p>
          )}
        </div>
      )}
      <Card>
        <CardContent className="grid gap-0 divide-y">
          {rows.map((row) => (
            <div key={row.label} className="flex gap-3 py-3.5 first:pt-0 last:pb-0">
              <row.icon className="mt-0.5 size-5 shrink-0 text-brand-ink/70" />
              <div className="grid gap-0.5">
                <small className="text-[13px] font-medium text-muted-foreground">{row.label}</small>
                <span className="text-[15px] font-medium">{row.value}</span>
              </div>
            </div>
          ))}
        </CardContent>
      </Card>
      {/* The one main button comes first, above the fold; phone notifications are optional and sit under it, short
          (walk 11-30: a long Add to Home Screen block pushed "See my calls" off the screen).
          With forwarding off, "Turn on forwarding" above is the one main button; this one steps back. */}
      <Button size="tap" variant={notForwarding ? "outline" : "brand"} className={cn("h-14 w-full text-base lg:h-12", notForwarding && "border-2 border-brand-ink bg-card text-brand-ink")} disabled={busy} onClick={() => void finish()}>{busy ? <Loader2 className="animate-spin" /> : null}See my calls<ArrowRight /></Button>
      <CallAlertsCard compact />
      <p className="text-sm text-muted-foreground">Change your greeting, service area or hours anytime in <Link className="py-3 font-semibold underline underline-offset-4" to="/app/settings">Settings</Link>.</p>
    </>
  )
}
