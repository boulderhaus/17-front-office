import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type Ref } from "react"
import { CalendarClock, Check, CheckCircle2, Copy, Hash, LifeBuoy, Loader2, Mail, Phone, PhoneCall, PhoneForwarded, PhoneIncoming, Settings, Smartphone, type LucideIcon } from "lucide-react"
import { QrCode } from "@/components/app/qr-code"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { api } from "@/lib/api"
import { afterDialLine, BACK_TO_CODE_LINK, BACK_TO_TYPING_LINK, CODE_FAILED_LINK, CODE_FAILED_LINK_DESKTOP, codeChunks, codeParts, copyText, dialHref, dialPlatform, elapsedLabel, everyCallNotOnLines, forwardingClear, forwardingSteps, IPHONE_BLOCKED_LINE, IPHONE_PASTE_LINE, IPHONE_PHONE_SETTINGS, IPHONE_PASTE_LINK, IPHONE_RING_FIRST_LINE, IPHONE_RING_FIRST_STEP, IPHONE_SETTINGS_LINK, IPHONE_SETTINGS_TITLE, IPHONE_TYPE_NOTE, IPHONE_TYPE_TITLE, SETTINGS_ARROW_LINE, VERIZON_APP_LINE, phoneAnsweredLines, ringFirstNext, forwardToDigits, OLDER_IPHONE_LINE, pasteLine, RETRY_CODE_LINE, RING_FIRST_CODE_LABELS, ringFirstLine, sameLineLine, SETTINGS_OFF_LINE, SETTINGS_ON_STEPS, spokenCode, SWITCH_INSTEAD_LINE, testCallingLine } from "@/lib/dial"
import { formatPhone } from "@/lib/format"
import { checkStatus, doneLine, untestedChoice, untestedLine } from "@/lib/line-status"
import { dialKey, dialStepDone, readDialedMark, testProven, writeDialedMark, type DialedMark } from "@/lib/dial-done"
import { useMode } from "@/lib/mode"
import { finishReminder, markTyped, parseRingSeq, resetRing, RING_SEQ_STORAGE_KEY, ringProgress, showCode, testHeld, type RingSeq } from "@/lib/ring-codes"
import type { ApiDashboard, CarrierFamily, ForwardingPlan } from "@/lib/types"
import { cn } from "@/lib/utils"

const ua = typeof navigator === "undefined" ? "" : navigator.userAgent
const platform = dialPlatform(ua)
const isAndroid = /Android/i.test(ua)
const isIphone = platform === "iphone"
/** A computer is clicked, a phone is tapped. */
const tapWord = platform === "desktop" ? "Click" : "Tap"
/** A text link that is a real button: 44px tall, underlined, with a solid focus ring (the default ring is faint). */
const linkButton = "h-auto min-h-11 w-fit justify-start px-0 text-left text-sm font-semibold whitespace-normal text-brand-ink underline focus-visible:ring-2 focus-visible:ring-brand-ink focus-visible:ring-offset-2"
/** Every button in the card's column: the card's full width, one height. */
const fullButton = "h-14 w-full text-base lg:h-12"
const outlineButton = "border-2 border-brand-ink bg-card text-brand-ink"

type Status = ApiDashboard["line"]["check"]["status"]
/** "Otto answers every call" (forward-all) or "Ring my phone first" (any other mode: missed calls or after hours). */
type Choice = "always" | "ring"

/**
 * The one screen a non-technical owner needs, read top to bottom as setup's one "Forward and test" step: confirm the
 * number customers call, pick how calls work, turn forwarding on, test it. A finished part folds to one line with a
 * green check and Change (iPhone walk 12-03: "the whole setup is a little bit mumble jumble"). On an iPhone the code
 * is typed on the Phone keypad, never copied (iOS 27 blocks a pasted forwarding code); every call on a carrier with
 * the iPhone's own Call Forwarding switch offers that switch as the other way. The parts carry an icon and a check, never their own numbers: setup's
 * header is the only counter (walk 11-30: "Step 3 of 4" above a card numbered 1/2/3). Carrier, code and proof are our
 * job. One code on screen at a time: the clear-it code shows only when our test found every call still forwarded (or
 * a test proved the every call they're leaving), then the shop's code again. The iPhone's Call Forwarding switch
 * sits behind "Code didn't work?". Before a ring-first test on an iPhone, one line about Live Voicemail (walk 11-30:
 * it answered our test, so the carrier never saw a missed call).
 * `footer` lets the setup flow add its own row under the card; `inApp` is the Settings version (no setup wording).
 */
export function ForwardingCard({ dashboard, footer }: { dashboard: ApiDashboard; footer?: (state: { confirmed: boolean }) => ReactNode; inApp?: boolean }) {
  const { reload } = useMode()
  const line = dashboard.line
  const business = line.business
  const [editing, setEditing] = useState(!business.number && !business.suggested)
  const [busy, setBusy] = useState<"save" | "check" | "help" | "mode" | null>(null)
  const [picking, setPicking] = useState<Choice | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Codes copied (or dialed) on this visit: that step shows done. A clear code dialed moves on to the shop's code.
  const [copied, setCopied] = useState<string | null>(null)
  const [cleared, setCleared] = useState<string | null>(null)
  // A choice picked on this visit: step 1 shows done (so does a code copied or a test run).
  const [picked, setPicked] = useState(false)
  // The owner tapped "Code didn't work?" under this step's code: the iPhone's own switch instead, until they go back.
  const [switchWay, setSwitchWay] = useState(false)
  // The same link where no switch exists (Verizon, ring first): the fixes that need no phone settings.
  const [codeHelp, setCodeHelp] = useState(false)
  // "How should calls work?" folds to one line once picked; Change opens the two choices again.
  const [modeOpen, setModeOpen] = useState(false)
  const codeRef = useRef<HTMLDivElement>(null)
  const testRef = useRef<HTMLButtonElement>(null)
  const checking = line.check.status === "calling"
  const callerId = line.check.callerId ? formatPhone(line.check.callerId) : null

  // While a check call or Otto's support call is out, refresh until it lands, ends or times out.
  const supportLive = ["calling", "on_call"].includes(supportCallState(line.helpCall, dashboard.now) ?? "")
  useEffect(() => {
    if (!supportLive) return
    const id = window.setInterval(() => void reload().catch(() => undefined), 3000)
    return () => window.clearInterval(id)
  }, [supportLive, reload])
  useEffect(() => {
    if (!checking) return
    const id = window.setInterval(() => void reload().catch(() => undefined), 3000)
    return () => window.clearInterval(id)
  }, [checking, reload])

  const post = async (kind: "save" | "check" | "help" | "mode", path: string, body: unknown = {}) => {
    setBusy(kind)
    setError(null)
    try {
      await api(path, { method: "POST", body })
      await reload().catch(() => undefined)
      return true
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "That didn’t work. Please try again.")
      return false
    } finally {
      setBusy(null)
    }
  }

  const saveNumber = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const number = new FormData(event.currentTarget).get("number")
    if (await post("save", "/api/app/line/business-number", { number })) setEditing(false)
  }

  const saved: Choice = line.mode === "always" ? "always" : "ring"
  const choice: Choice = picking ?? saved

  const plan = business.plan
  // A finished test for another choice or code is not shown (and isn't a failure).
  const status = checkStatus(line) as Status
  const forwardsAll = status === "forwards_all"
  const confirmed = Boolean(line.confirmedAt) && (status === "idle" || status === "passed")
  // Proven for today's choice: nothing left to dial or test. A pass a later test disproved never counts (walk 11-30:
  // a green "Forwarding works" for every call after ring-first tests rang the phone): the same rule as the menu.
  const current = confirmed && !business.update && !business.superseded
  // Today's choice has no test of its own yet: "Not tested yet for Ring my phone first", never the old green.
  const untested = !current && untestedChoice(line)
  const family = business.carrier?.family ?? null
  // The code by default; where the iPhone's switch can do the step too (one tested decision: forwardingSteps).
  const steps = plan ? forwardingSteps({ device: platform, family: plan.family, everyCall: plan.forwardsAll, leavingProvenEveryCall: Boolean(business.update?.leavingEveryCall) && business.everyCallProven === true }) : null
  const ottoDigits = line.number ? forwardToDigits(line.number) : null
  // Ring first, and the latest test never rang: the next step of ringFirstTry (clear, clear again, another code
  // instead, or help). "instead" and "help" clear nothing.
  const next = ringFirstNext({ retry: plan?.retry, neverRang: forwardsAll, everyCall: Boolean(plan?.forwardsAll), wentToVoicemail: status === "voicemail" })
  const retry = next.retry
  const noCodes = next.noCodes
  // What clears it (one tested decision: forwardingClear): leaving every call, the code that turns every call off,
  // before any ring-first test once a test proved it on and after a test found every call still forwarded. Otherwise
  // ring first's own clear code for this try.
  const clear = forwardingClear({ neverRang: forwardsAll, leavingEveryCall: Boolean(business.update?.leavingEveryCall), plan })
  const clearCode = clear?.code ?? null
  // One "I dialed it" per clear step: clearing again still shows when it's the same code as the first clear.
  const clearStep = clearCode ? `${next.clearByCode ? "again" : "first"}:${clearCode}` : null
  // The clear code until it's done, then the shop's own code again. Never both on one screen.
  // A test that went to voicemail clears and retries like one that never rang (the code never took).
  const voicemailClear = status === "voicemail" && retry === "clear"
  const clearing = (forwardsAll || voicemailClear || Boolean(steps?.clearFirst)) && Boolean(clearCode) && cleared !== clearStep && next.mayClear
  // Ring first on a cell carrier is three typed codes, one at a time (no answer, unreachable, busy): which one is
  // on screen, kept on this device so a trip to the Phone app, or an app relaunch, never starts over.
  const ringCodes = useMemo(() => (plan?.on && !plan.forwardsAll && plan.extras?.length ? [plan.on, ...plan.extras] : null), [plan?.on, plan?.forwardsAll, plan?.extras])
  // Which code is on screen and which codes are marked typed are kept apart (lib/ring-codes.ts): showing code 3 is
  // not having typed it.
  const [seq, setSeq] = useState<RingSeq | null>(() => readSeq())
  const progress = ringProgress(ringCodes, seq)
  const seqIndex = progress.index
  const saveSeq = (next: RingSeq) => { setSeq(next); writeSeq(next) }
  // The test waits for all three marks; never at a clear step or the help stage, where the codes are hidden.
  const holdTest = testHeld({ codes: ringCodes, allTyped: progress.allTyped, clearing, noCodes })
  // After a pass: the first of codes 2 and 3 still to type.
  const remind = ringCodes && plan && !plan.forwardsAll ? finishReminder(ringCodes, progress.typed) : null
  const shopCode = ringCodes ? ringCodes[seqIndex]! : plan?.on ?? null
  const dialCode = clearing ? clearCode : shopCode
  const dialLink = clearing ? clear?.dialLink ?? null : ringCodes && seqIndex > 0 ? extraDialLink(shopCode!) : plan?.dialLink ?? null
  // The iPhone's Call Forwarding switch can do this step too. Never the default: it shows only once the owner taps
  // the quiet link under the code. Clearing again is the all-forwarding code alone.
  // (Not after a voicemail miss: the switch only turns off every-call forwarding, and that isn't what failed.)
  const hasSwitch = Boolean(ottoDigits) && !(clearing && (next.clearByCode || voicemailClear)) && Boolean(clearing ? steps?.iphoneSwitch.clear : steps?.iphoneSwitch.on)
  // iPhone, every call, a carrier with the switch (AT&T and T-Mobile families): Settings comes first, since there is
  // no code for iOS to block, and the typed code is the fallback when the Call Forwarding row is missing. Everywhere
  // else the code comes first and the switch is the other way.
  const settingsFirst = isIphone && Boolean(steps?.iphoneSwitch.on) && !clearing
  const useSwitch = settingsFirst ? !switchWay : switchWay
  const viaSettings = hasSwitch && useSwitch
  const onViaSettings = Boolean(ottoDigits) && Boolean(steps?.iphoneSwitch.on) && useSwitch
  const offViaSettings = Boolean(steps?.iphoneSwitch.off) && switchWay
  const codeFailedLink = platform === "desktop" ? CODE_FAILED_LINK_DESKTOP : CODE_FAILED_LINK
  // Every new code starts on the code: the switch is a choice made for one step, never carried to the next.
  useEffect(() => { setSwitchWay(false); setCodeHelp(false) }, [dialCode])
  // A new choice starts its clear step over: "I turned it off" for one switch-away doesn't count for the next.
  const planForwardsAll = plan?.forwardsAll
  useEffect(() => { setCleared(null) }, [planForwardsAll])
  // A copy on a computer isn't a dial (the code still has to go into the phone), so it never checks off step 2.
  const dialed = viaSettings
    ? !clearing && copied === ottoDigits && platform !== "desktop"
    : Boolean(dialCode) && copied === dialCode && platform !== "desktop"
  // Back on this page after dialing in the Phone app (the iPhone's gray box dismissed): the dial step shows done,
  // grayed, with "Dial it again", and the next step is the test, so bring it into view. Kept for this session.
  // Never for a clear code: that step has its own "I dialed it" button, one code at a time.
  const markKey = clearing || (ringCodes && !progress.allTyped) ? null : dialKey({ number: business.number, code: viaSettings ? ottoDigits : dialCode, viaSwitch: viaSettings })
  const checkAt = line.check.startedAt
  const [mark, setMark] = useState<DialedMark | null>(() => readDialedMark(typeof sessionStorage === "undefined" ? null : sessionStorage))
  const dialDone = dialStepDone({ mark, key: markKey, checkAt, checking })
  const saveMark = (next: DialedMark | null) => {
    setMark(next)
    writeDialedMark(typeof sessionStorage === "undefined" ? null : sessionStorage, next)
  }
  useEffect(() => {
    if (!dialed || !markKey) return
    const back = (event: Event) => {
      if (document.visibilityState !== "visible" || (event.type === "pageshow" && !(event as PageTransitionEvent).persisted)) return
      saveMark({ key: markKey, checkAt })
      testRef.current?.scrollIntoView({ block: "center" })
      testRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener("visibilitychange", back)
    window.addEventListener("pageshow", back)
    return () => {
      document.removeEventListener("visibilitychange", back)
      window.removeEventListener("pageshow", back)
    }
  }, [dialed, markKey, checkAt])
  // Picking a choice saves the tenant's mode; the server brings back "ring first" as it was (after hours stays).
  // Leaving every call after its code was dialed on this visit (copied, then back from the Phone app) says so: the
  // phone may forward every call, so Otto keeps off the number until a ring-first test passes. A tap on the choice
  // alone never counts as dialed (walk 12: it made Call me now refuse with "still sends every call to Otto").
  const setMode = async (next: Choice) => {
    setPicked(true)
    setModeOpen(false)
    if (next === saved) return true
    setPicking(next)
    const dialedEveryCall = saved === "always" && dialDone
    const ok = await post("mode", "/api/app/line/mode", { mode: next === "always" ? "always" : "overflow", ...(dialedEveryCall ? { dialed: "every-call" } : {}) })
    setPicking(null)
    return ok
  }
  // A clear wipes every rule on the line, so the three ring-first codes start again at code 1 (never resume at
  // code 3 with no-answer and unreachable left off).
  const clearDone = () => { setCleared(clearStep); if (ringCodes) saveSeq(resetRing(ringCodes)) }
  // "I typed it" on the code on screen: marked, then the next unmarked code, or (all three marked) on to the test.
  const typedIt = () => {
    if (!ringCodes) return
    const after = markTyped(ringCodes, seq, seqIndex)
    setCopied(null)
    saveSeq(after)
    if (ringProgress(ringCodes, after).allTyped) {
      const key = dialKey({ number: business.number, code: ringCodes[after.index]!, viaSwitch: false })
      if (key) saveMark({ key, checkAt })
      window.setTimeout(() => { testRef.current?.scrollIntoView({ block: "center" }); testRef.current?.focus({ preventScroll: true }) }, 50)
    } else {
      window.setTimeout(() => codeRef.current?.scrollIntoView({ block: "center" }), 50)
    }
  }
  const afterTyped = ringCodes ? markTyped(ringCodes, seq, seqIndex) : null
  const typedLabel = !ringCodes || !afterTyped ? "" : ringProgress(ringCodes, afterTyped).allTyped ? "I typed it. Next: test" : `I typed it. Next: code ${afterTyped.index + 1} of ${ringCodes.length}`
  // "Dial it again": the code (and its Copy button) shows again; coming back after it marks the step done again.
  const dialAgain = () => {
    if (ringCodes) saveSeq(showCode(ringCodes, seq, 0))
    saveMark(null)
    setCopied(null)
    window.setTimeout(() => codeRef.current?.scrollIntoView({ block: "center" }), 50)
  }
  // A pass counts only for today's choice: after a change (a new code to dial), the old pass proves nothing.
  const passed = testProven({ status, changing: Boolean(business.update) })

  // "Call me now" was tapped in the last day (older requests are done with).
  const helpAsked = Boolean(line.helpRequestedAt) && Date.parse(dashboard.now) - Date.parse(line.helpRequestedAt!) < 24 * 60 * 60_000
  const helpCallState = supportCallState(line.helpCall, dashboard.now)
  const helpCalling = helpCallState === "calling"
  const helpLive = helpCalling || helpCallState === "on_call"
  // Only what really went out: our team's email to the owner, or the request in our team's inbox. Never a check
  // mark for something that wasn't sent.
  const helpLine = !helpAsked || helpLive || helpCallState === "ended" ? null
    : line.founderEmail ? teamEmailLine(line.founderEmail)
      : line.helpCall ? null
        : line.helpTeam ? "Our team has your request. We’ll get back to you within one business day."
          : null
  const helpFailed = helpAsked && !helpLive && !line.helpCall && !line.founderEmail && !line.helpTeam
  // Our call would only have reached Otto (every call is on, going by the latest test): say so, with the two ways
  // out, Ring my phone first (while every call is picked) and a time with our team. Never "Call me now" again until
  // the owner changes something.
  const looped = helpCallState === "ended" && line.helpCall?.outcome === "looped"
  // One tap is enough: once it reached someone, the button goes (after a support call, "Call me again" stays).
  const helpDone = (Boolean(helpLine) && !line.helpCall) || looped
  // Walk 13: a call was really placed (a "looped" record that starts and ends at once was never dialed: the server
  // knew it would only reach Otto). Only then does the button say "Call me again".
  const helpPlaced = Boolean(line.helpCall) && !(line.helpCall!.outcome === "looped" && line.helpCall!.endedAt === line.helpCall!.startedAt)
  const callMeLabel = helpPlaced ? "Call me again" : "Call me now"
  // Our call rang out and the phone sent it on to Otto before the owner picked up: said in plain words under the button.
  const missedBack = helpCallState === "ended" && helpPlaced && line.helpCall?.outcome === "missed"
  const helpEnded = helpCallState === "ended" && !looped && !missedBack ? endedLine(line.helpCall!) : null
  const bookLink = line.helpBookUrl ?? null
  const asking = !editing && !business.number && Boolean(business.suggested)
  // What the owner dialed on this visit since the last test, sent with "Call me now": the server can't see the phone,
  // and a clear or ring-first code dialed since outweighs an older every-call result (walk 11-30).
  const dialedHint = cleared ? "away" : dialDone || dialed ? (plan?.forwardsAll || viaSettings ? "every-call" : "away") : null
  const callMe = () => void post("help", "/api/app/line/help", { device: isIphone ? "iphone" : isAndroid ? "android" : "other", dialed: dialedHint })
  const startTest = () => void post("check", "/api/app/line/check")
  const cancelTest = () => void post("check", "/api/app/line/check/cancel")
  // After a change the old pass was for another choice: this is the first test of the new one.
  const testLabel = status === "idle" || (status === "passed" && Boolean(business.update)) ? "Test it" : "Test again"
  // Ring first by code, on an iPhone (or a computer, whose owner may carry one): the Live Voicemail step first.
  // Walk 13: its own step before the code (the line used to sit only right before the test).
  const ringFirstIphone = Boolean(plan?.on) && !plan?.forwardsAll && (isIphone || platform === "desktop")
  const changeButton = (label: string, inline = false) => <button type="button" aria-label="Change your business number" className={cn(inline && "-my-2.5 align-middle", "inline-flex min-h-11 min-w-11 items-center font-semibold whitespace-nowrap text-brand-ink underline underline-offset-4 focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-brand-ink focus-visible:outline-none")} onClick={() => setEditing(true)}>{label}</button>
  // In a title line: still a 44px target, without making the line taller.
  const change = changeButton("Change", true)
  // Office line leaving every call (or still forwarding every call): "forward all calls" goes off in the same website.
  // A line with no ring first at all (Google Fi): its plain refusal stays whatever was picked before or a test found.
  const noRingFirst = Boolean(plan?.ringFirstUnsupported)
  // Google Fi, whichever choice is picked: the ring-first choice itself says it isn't offered there.
  const fiLine = Boolean(plan?.googleFi)
  const officeLeaving = Boolean((business.update?.leavingEveryCall || forwardsAll) && plan && !plan.on && plan.family === "office" && !noRingFirst)
  const what = plan && officeLeaving && line.number
    ? `In your phone company’s website or app, turn off forward all calls. Then forward calls you don’t answer to ${formatPhone(line.number)}.`
    : plan?.what ?? ""
  const showSteps = Boolean(plan && plan.family !== "unknown" && !current)
  // The number step reads done once a number is saved and its phone company is known.
  // The last test finished without a pass: the ladder of things to try shows under the result.
  const failedTest = !["idle", "passed", "calling"].includes(status) && !passed
  const numberDone = !asking && !editing && Boolean(business.number) && (!line.number || Boolean(plan && plan.family !== "unknown"))
  const modeDone = picked || Boolean(copied) || status !== "idle" || Boolean(line.confirmedAt) || dialDone
  const modeFolded = modeDone && !modeOpen && busy !== "mode"

  return (
    <Card className="relative gap-0 overflow-hidden border-brand-ink/15 py-0">
      <span aria-hidden className="absolute inset-y-0 left-0 w-1.5 bg-brand-yellow" />
      <div className="grid gap-4 px-5 py-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="grid gap-0.5">
            <small className="text-[13px] font-medium text-muted-foreground">Your Call Otto line</small>
            {line.number ? (
              <strong className="tabular text-xl font-semibold tracking-tight whitespace-nowrap"><Phone className="mr-1.5 inline size-4 align-[-2px]" />{formatPhone(line.number)}</strong>
            ) : (
              <strong className="text-lg font-semibold tracking-tight text-muted-foreground">On its way</strong>
            )}
            {/* Walk 13: one short line (the page was too long). */}
            {line.number && <p className="text-sm text-muted-foreground">Customers keep calling your number, not this one.</p>}
          </div>
          {current && <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold whitespace-nowrap text-emerald-800"><Check className="size-3.5" />Forwarding works</span>}
          {untested && <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-1 text-xs font-semibold text-foreground" role="status">{untestedLine(line)}</span>}
        </header>

        <ol className="grid gap-0">
          {/* 1. The number customers call. Done: one line with Change. */}
          <Step icon={Phone} done={numberDone} last={!showSteps || !plan || asking || editing} title={
            asking ? "Is this the number customers call?"
              : editing ? <label htmlFor="business-number">The number customers call</label>
                : <>Customers call <span className="whitespace-nowrap"><span className="tabular">{formatPhone(business.number!)}</span> · {change}</span></>
          }>
            {asking ? (
              <>
                <strong className="tabular text-[28px] leading-tight font-semibold tracking-tight">{formatPhone(business.suggested!)}</strong>
                <div className="grid gap-2.5">
                  <Button size="tap" variant="brand" className={fullButton} disabled={busy === "save"} onClick={() => void post("save", "/api/app/line/business-number", { number: business.suggested })}>
                    {busy === "save" ? <><Loader2 className="motion-safe:animate-spin" />Looking up your phone company…</> : "Yes"}
                  </Button>
                  <Button size="tap" variant="outline" className={cn(fullButton, outlineButton)} disabled={busy === "save"} onClick={() => setEditing(true)}>No, it’s another number</Button>
                </div>
              </>
            ) : editing ? (
              <form onSubmit={(event) => void saveNumber(event)} className="grid gap-2.5">
                <Input id="business-number" name="number" type="tel" inputMode="tel" autoComplete="tel" placeholder="e.g. (941) 555-0123" aria-describedby="business-number-hint" defaultValue={business.number ? formatPhone(business.number) : ""} className="h-12 text-lg" required autoFocus={Boolean(business.suggested)} />
                <p id="business-number-hint" className="-mt-1 text-sm text-muted-foreground">You keep it.</p>
                <Button size="tap" variant="brand" className={fullButton} disabled={busy === "save"}>{busy === "save" ? <><Loader2 className="motion-safe:animate-spin" />Looking up your phone company…</> : "Next"}</Button>
                {/* Change tapped by mistake: back to the saved number and its code (walk 12: Next was the only way on). */}
                {(business.number || business.suggested) && (
                  <Button type="button" variant="link" className={linkButton} disabled={busy === "save"} onClick={() => { setError(null); setEditing(false) }}>{business.number ? `Keep ${formatPhone(business.number)}` : "Back"}</Button>
                )}
              </form>
            ) : !line.number ? (
              <p className="rounded-md border border-sky-200 bg-sky-50 px-3 py-2.5 text-sm text-sky-950" role="status">Saved. Your code shows up here when your line is on.</p>
            ) : (!plan || plan.family === "unknown") ? (
              <div className="grid gap-2">
                <p className="text-[15px] font-semibold">Who’s the phone company for this number?</p>
                {business.choices.map((item) => (
                  <Button key={`${item.family}:${item.network ?? ""}`} type="button" size="tap" variant="outline" className="h-auto min-h-12 w-full justify-start py-3 text-left whitespace-normal" disabled={busy === "save"}
                    onClick={() => void post("save", "/api/app/line/business-number", { number: business.number, family: item.family satisfies CarrierFamily, ...(item.network ? { network: item.network } : {}) })}>
                    {item.label}
                  </Button>
                ))}
              </div>
            ) : null}
          </Step>

          {!asking && !editing && showSteps && plan && (
            <>
                {/* 2. How calls work. Picked: one line with Change (the two choices open again). */}
                <Step icon={PhoneIncoming} done={modeDone} title={modeFolded
                  ? <>{choice === "always" ? "Otto answers every call" : "Ring my phone first"} <span className="whitespace-nowrap">· <button type="button" aria-label="Change how calls work" disabled={checking} className="-my-2.5 inline-flex min-h-11 min-w-11 items-center align-middle font-semibold whitespace-nowrap text-brand-ink underline underline-offset-4 focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-brand-ink focus-visible:outline-none disabled:opacity-60" onClick={() => setModeOpen(true)}>Change</button></span></>
                  : "How should calls work?"}>
                  {modeFolded ? null : <ModeChoice choice={choice} busy={busy === "mode"} locked={checking} family={family} network={plan.network ?? null} noRingFirst={fiLine} ringFirstSeconds={business.ringFirstSeconds ?? null} onPick={(next) => { if (busy !== "mode") void setMode(next) }} />}
                </Step>

                {/* Walk 13: Ring my phone first on an iPhone (or a computer, whose owner may carry one) starts with the one
                    iPhone switch, as its own step before the code: never only after a failed test. */}
                {ringFirstIphone && (
                  <Step icon={Smartphone} done={(passed && !clearing && !noCodes) || dialDone} title={isIphone ? "Turn off Live Voicemail" : "On an iPhone? Turn off Live Voicemail"}>
                    <p className="text-sm text-pretty">{IPHONE_RING_FIRST_STEP}</p>
                  </Step>
                )}

                {/* 3. Turn forwarding on: the code (typed on an iPhone) or, for every call where the iPhone has it, the
                    Settings switch. A green check once the owner came back from the Phone app, the same done mark as
                    every other step, with "Dial it again". The test below says whether it worked. */}
                <Step icon={Hash} done={(passed && !clearing && !noCodes) || dialDone} title={noCodes ? "Let’s set it up together" : clearing ? "Clear the old forwarding first" : retry === "instead" ? "Try this code instead" : viaSettings ? (isIphone ? IPHONE_SETTINGS_TITLE : "Forward calls in iPhone Settings") : isIphone && dialCode ? IPHONE_TYPE_TITLE : noRingFirst ? "Google Fi has no ring first" : "Turn forwarding on"}>
                  {dialDone ? (
                    <Button type="button" variant="link" className={linkButton} onClick={dialAgain}>{isIphone ? "Show again" : "Dial it again"}</Button>
                  ) : <>
                  {forwardsAll && !noRingFirst && (
                    <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-950">
                      <strong className="font-semibold">{retry && retry !== "clear" ? "Your phone still never rang." : "Your phone never rang."}</strong> Otto answered {line.check.forwardedAfterSec != null ? `in ${Math.max(1, line.check.forwardedAfterSec)} seconds` : "right away"}{retry === "instead" || noCodes ? "." : ", so every call is still being forwarded."}{" "}
                      {noCodes ? "Ring first didn’t work on this phone. Our team can set it up with you."
                        : retry === "instead" ? "This phone may not take that code. Dial this one instead."
                          : retry === "clear_again" && clearing ? "Dial this code to clear all forwarding."
                            : plan.off ? (clearing ? (viaSettings ? "Turn off Call Forwarding to clear it." : "Dial this code to clear it.") : "Now dial your code again.") : "Turn off forward all calls in your phone company’s website."}
                      {family !== "office" ? <span className="mt-1.5 block">Phone on Do Not Disturb, or did you decline the test? Those calls go straight to Otto now. Turn it off and test again instead.</span> : null}
                    </p>
                  )}
                  {/* The combined code went to voicemail on a T-Mobile-family line: it never took, so the other code. */}
                  {!forwardsAll && retry === "instead" && (
                    <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-950"><strong className="font-semibold">Your voicemail answered the test.</strong> This phone didn’t take that code. Dial this one instead.</p>
                  )}
                  {/* After a voicemail miss the test's own note below says what happened; here, why this code comes first. */}
                  {voicemailClear && clearing && !viaSettings && <p className="text-sm text-muted-foreground">That code didn’t take. Clear the line with this code, then type your codes again.</p>}
                  {/* Leaving a proven every call, before any ring-first test: one line on why this code comes first. */}
                  {clearing && !forwardsAll && !voicemailClear && !viaSettings && <p className="text-sm text-muted-foreground">Ring first can’t work while every call is on.</p>}
                  {noCodes
                    ? <NoMoreCodes bookLink={bookLink} />
                    : viaSettings && ottoDigits
                    ? (clearing ? <SwitchOff before={!forwardsAll} /> : <SettingsSwitch number={line.number!} digits={ottoDigits} codeRef={codeRef} copied={copied === ottoDigits} onCopied={() => setCopied(ottoDigits)} />)
                    : dialCode
                      ? <>
                        {/* One code at a time, with which of the three this is and what it covers. */}
                        {ringCodes && !clearing && <p className="text-[15px] font-semibold" role="status">Code {seqIndex + 1} of {ringCodes.length}: {RING_FIRST_CODE_LABELS[seqIndex]}{progress.typed.includes(seqIndex) ? <span className="ml-1.5 inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-800"><Check className="size-3" />Typed</span> : null}</p>}
                        <DialCode key={dialCode} code={dialCode} dialLink={dialLink} family={family} codeRef={codeRef} copied={copied === dialCode} onCopied={() => setCopied(dialCode)} ottoNumber={picked && line.number ? formatPhone(line.number) : null} />
                        {/* AT&T's published form has no 1 before the number; some lines want it. */}
                        {ringCodes && !clearing && plan.network === "att" && !retry && <p className="text-sm text-muted-foreground">If your phone says it failed, type it again without the 1 before the area code.</p>}
                        {/* An iPhone types the code, so nothing on the page sees it dialed: the owner says so. Leaving the
                            page alone never counts (review 12-03: a detour to Settings read as dialed). */}
                        {isIphone && !ringCodes && !clearing && markKey && <Button type="button" size="tap" variant="outline" className={cn(fullButton, outlineButton)} onClick={() => { saveMark({ key: markKey, checkAt }); window.setTimeout(() => { testRef.current?.scrollIntoView({ block: "center" }); testRef.current?.focus({ preventScroll: true }) }, 50) }}>I typed it. Next: test</Button>}
                        {/* One of the three: marked typed here, and only here. The test waits for all three marks. */}
                        {ringCodes && !clearing && <Button type="button" size="tap" variant="outline" className={cn(fullButton, outlineButton)} onClick={typedIt}>{typedLabel}</Button>}
                        {ringCodes && !clearing && seqIndex > 0 && <Button type="button" variant="link" className={linkButton} onClick={() => saveSeq(showCode(ringCodes, seq, seqIndex - 1))}>Back to code {seqIndex}</Button>}
                      </>
                      : <p className="text-sm">{what}</p>}
                  {/* Always there while clearing: the code may be dialed from the QR page, typed by hand, or after a reload. */}
                  {clearing && (
                    <Button type="button" size="tap" variant="outline" className={cn(fullButton, outlineButton)} onClick={clearDone}>{viaSettings ? "I turned it off. Next: your code" : "I dialed it. Next: your code"}</Button>
                  )}
                  {/* iPhone, every call, a carrier with the switch: the other way, in plain view (a plain number can be
                      pasted into Forward To, where a code can't be pasted into the keypad). */}
                  {hasSwitch && isIphone && (viaSettings
                    ? <Button type="button" variant="link" className={linkButton} onClick={() => setSwitchWay(!switchWay)}>{BACK_TO_TYPING_LINK}</Button>
                    : <Button type="button" size="tap" variant="outline" className={cn(fullButton, outlineButton)} onClick={() => setSwitchWay(!switchWay)}><Settings />{IPHONE_SETTINGS_LINK}</Button>
                  )}
                  {/* A computer (the owner may carry an iPhone): the switch stays behind the quiet link, with the same link back. */}
                  {hasSwitch && !isIphone && (
                    <Button type="button" variant="link" className={linkButton} aria-expanded={switchWay} onClick={() => setSwitchWay(!switchWay)}>{switchWay ? BACK_TO_CODE_LINK : codeFailedLink}</Button>
                  )}
                  {/* The quiet link under a code. iPhone: the Phone app blocked a pasted code, and what clears that.
                      Elsewhere, where no switch exists (Verizon, ring first): the fix that needs no phone settings. */}
                  {!isIphone && !hasSwitch && Boolean(dialCode) && !noCodes && (
                    <>
                      <Button type="button" variant="link" className={linkButton} aria-expanded={codeHelp} onClick={() => setCodeHelp(!codeHelp)}>{CODE_FAILED_LINK}</Button>
                      {codeHelp && (
                        <div className="grid gap-1.5 text-sm">
                          <p className="font-medium">{RETRY_CODE_LINE}</p>
                          <p className="text-muted-foreground">Still stuck? {tapWord} <strong className="font-semibold text-foreground">Call me now</strong> below and we walk you through it.</p>
                        </div>
                      )}
                    </>
                  )}
                  </>}
                </Step>

                {/* 4. Test it. Never for a choice this line can't do (ring first on Google Fi): nothing to test. */}
                {!noRingFirst && <Step icon={PhoneCall} last done={passed} title="Test it">
                  {checking ? (
                    <div className="grid gap-2">
                      <p className="flex items-start gap-2 rounded-md border border-sky-200 bg-sky-50 px-3 py-2.5 text-sm text-sky-950" role="status">
                        <Loader2 className="mt-0.5 size-4 shrink-0 motion-safe:animate-spin" />
                        {line.check.method === "auto"
                          // A live timer, so the owner sees it working (walk 11-30: 60 s on one still line). The timer is
                          // hidden from screen readers: the status says what's happening once, not every second.
                          ? <span><strong>Calling your phone… <TestTimer startedAt={line.check.startedAt} now={dashboard.now} /></strong> {testCallingLine(plan.forwardsAll)}{callerId ? <span className="mt-1 block text-[13px]">From <span className="tabular whitespace-nowrap">{callerId}</span>.</span> : null}</span>
                          // Our call couldn't be placed: say so first, then the one thing to do instead.
                          : <span>{line.check.capped ? <strong>You’ve hit today’s limit on test calls. </strong> : line.check.autoFailed ? <strong>We couldn’t call you. </strong> : null}Call {formatPhone(business.number!)} from another phone.{plan.forwardsAll ? " Your phone shouldn’t ring." : " Let it ring. Don’t answer it."}</span>}
                      </p>
                      <Button type="button" variant="link" className={linkButton} disabled={busy === "check"} onClick={cancelTest}>Cancel</Button>
                    </div>
                  ) : (
                    <>
                      {!forwardsAll && <CheckResult status={status} plan={plan} viaSettings={onViaSettings} instead={retry === "instead"} clearFirst={voicemailClear && clearing} personHungUp={line.check.personHungUp === true} />}
                      <p className="text-[15px] font-semibold">{clearing ? (viaSettings ? "After both steps, test again." : ringCodes ? "After the clear code and your codes, test again." : "After both codes, test again.") : plan.forwardsAll ? `${tapWord} ${testLabel}. Your phone won’t ring.` : `${tapWord} ${testLabel}. Your phone will ring. Let it ring.`}</p>
                      {/* Ring first is three codes: the test waits for all three, so codes 2 and 3 are never skipped. */}
                      {holdTest && <p className="text-sm text-muted-foreground" role="status">Type all {ringCodes!.length} codes and mark each one typed, then test.</p>}
                      <Button ref={testRef} size="tap" variant={clearing || noCodes ? "outline" : "brand"} className={cn(fullButton, (clearing || noCodes) && outlineButton)} disabled={busy === "check" || holdTest} onClick={startTest}>
                        {busy === "check" ? <><Loader2 className="motion-safe:animate-spin" />Starting…</> : testLabel}
                      </Button>
                      {callerId && <span className="text-center text-[13px] text-muted-foreground">Our test call comes from <span className="tabular whitespace-nowrap">{callerId}</span></span>}
                      {/* An iPhone screens unknown callers; a saved contact always rings. Offered, never required. */}
                      {callerId && isIphone && <p className="text-sm text-pretty text-muted-foreground"><a className="font-semibold text-brand-ink underline underline-offset-4" href="/api/app/line/call-otto.vcf">Save Call Otto as a contact</a> so your iPhone lets our test call through. You don’t need to answer it.</p>}
                      {failedTest && <FailLadder verizon={family === "verizon"} everyCall={plan.forwardsAll} hasSwitch={Boolean(steps?.iphoneSwitch.on) && isIphone} hasCode={Boolean(plan.on)} att={plan.network === "att"} ottoNumber={line.number ? formatPhone(line.number) : null} onShowCode={dialAgain} />}
                    </>
                  )}
                </Step>}
            </>
          )}
        </ol>

        {!asking && !editing && (
          <>
            {current && (
              <div className="grid gap-3 text-sm">
                {/* Walk 13: a passed test for today's choice says so with a green check, in plain words (it read as
                    nothing happened). Only from the server's own line and test data (current), never from a tap. */}
                <div role="status" className="flex items-start gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-3 text-emerald-950">
                  <CheckCircle2 aria-hidden className="mt-0.5 size-6 shrink-0 text-emerald-700" />
                  <span className="grid gap-0.5">
                    <strong className="text-base leading-snug font-semibold">{doneLine(line.mode)}</strong>
                    <span className="text-sm">{proofLine(business, dashboard.shop.timezone)}</span>
                  </span>
                </div>
                {/* On setup too (walk 11-30: the two choices vanished after a pass, though Settings shows them). */}
                <p className="-mb-1 text-[15px] font-semibold">How calls work</p>
                <ModeChoice choice={choice} busy={busy === "mode"} locked={checking} family={family} network={plan?.network ?? null} noRingFirst={fiLine} ringFirstSeconds={business.ringFirstSeconds ?? null} onPick={(next) => { if (busy !== "mode") void setMode(next) }} />
                {plan?.off && (
                  <details className="group">
                    <summary className="cursor-pointer font-semibold underline underline-offset-4">How to turn forwarding off</summary>
                    <div className="mt-2 grid gap-2">
                      {offViaSettings ? (
                        // Behind "Code didn't work?": the iPhone's switch turns every call off too (it may be what turned it on).
                        <>
                          <p>{RETRY_CODE_LINE}</p>
                          <p className="font-semibold">{SWITCH_INSTEAD_LINE}</p>
                          <p>{SETTINGS_OFF_LINE}</p>
                          {/* The switch only turns off every call: ring-first rules set by code before stay until ##002#. */}
                          {plan.off && <p className="text-muted-foreground">Used Ring my phone first before? Also dial <code className="rounded bg-muted px-1.5 py-0.5 font-mono font-semibold">{plan.off}</code> and press Call.</p>}
                        </>
                      ) : (
                        <>
                          <p>On {formatPhone(business.number!)}, type <code className="rounded bg-muted px-1.5 py-0.5 font-mono font-semibold">{plan.off}</code> on the Phone keypad and press Call. That turns off all forwarding.</p>
                          {plan.offEach && plan.offEach.length > 0 && <p className="text-muted-foreground">Or one rule at a time: {plan.offEach.map((code, index) => <span key={code}>{index > 0 ? ", " : ""}<code className="rounded bg-muted px-1.5 py-0.5 font-mono font-semibold text-foreground">{code}</code></span>)}.</p>}
                          {dialHref(platform, plan.offDialLink) && <Button size="tap" variant="outline" className={fullButton} asChild><a href={dialHref(platform, plan.offDialLink)!}>Tap to dial {plan.off}</a></Button>}
                        </>
                      )}
                      {steps?.iphoneSwitch.off && (
                        <Button type="button" variant="link" className={linkButton} aria-expanded={switchWay} onClick={() => setSwitchWay(!switchWay)}>{switchWay ? BACK_TO_CODE_LINK : codeFailedLink}</Button>
                      )}
                    </div>
                  </details>
                )}
                {/* A pass with codes still to type (a test from before all three, or another device): finish them here. */}
                {ringCodes && remind !== null && (
                  <div className="grid gap-2.5 rounded-lg border border-brand-ink/15 p-3.5" data-finish-ring-first>
                    <p className="text-[15px] font-semibold">Finish ring first: code {remind + 1} of {ringCodes.length}, {RING_FIRST_CODE_LABELS[remind]}</p>
                    <DialCode key={ringCodes[remind]} code={ringCodes[remind]!} dialLink={extraDialLink(ringCodes[remind]!)} family={family} copied={copied === ringCodes[remind]} onCopied={() => setCopied(ringCodes[remind]!)} handoff={false} />
                    <Button type="button" size="tap" variant="outline" className={cn(fullButton, outlineButton)} onClick={() => { setCopied(null); saveSeq(markTyped(ringCodes, seq, remind)) }}>I typed it</Button>
                  </div>
                )}
                <Button type="button" variant="link" className={linkButton} disabled={busy === "check"} onClick={startTest}>Test it again</Button>
              </div>
            )}
          </>
        )}

        {error && <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">{error}</p>}

        {!current && line.number && (
          <div className="grid gap-1.5 border-t pt-3">
            {helpLive ? (
              <p className="flex items-start gap-2 rounded-md border border-sky-200 bg-sky-50 px-3 py-2.5 text-sm text-sky-950" role="status">
                <PhoneCall className="mt-0.5 size-4 shrink-0" />
                {helpCalling
                  ? <span><strong>Calling you now at <span className="whitespace-nowrap">{maskPhone(line.helpCall!.to)}</span>.</strong> Pick up{callerId ? <> (it’s from <span className="whitespace-nowrap">{callerId}</span>)</> : null}.</span>
                  : <span><strong>On the call with <span className="whitespace-nowrap">{maskPhone(line.helpCall!.to)}</span>.</strong> Otto walks you through it.</span>}
              </p>
            ) : helpEnded ? (
              <p className="flex items-start gap-2 text-sm" role="status">{helpEnded.ok ? <Check className="mt-0.5 size-4 shrink-0 text-emerald-700" /> : <PhoneCall className="mt-0.5 size-4 shrink-0 text-muted-foreground" />}<span>{helpEnded.text}</span></p>
            ) : helpLine ? (
              <p className="flex items-start gap-2 text-sm" role="status"><Check className="mt-0.5 size-4 shrink-0 text-emerald-700" />{helpLine}</p>
            ) : helpFailed ? (
              // Nothing could carry it (no support call, no email): say where to write, never "try again" forever.
              <p className="text-sm" role="status">That didn’t reach us. {line.helpEmail ? <>Email <a className="font-semibold underline underline-offset-4" href={`mailto:${line.helpEmail}`}>{line.helpEmail}</a> and we’ll help.</> : "Please try again."}</p>
            ) : null}
            {!helpLive && !helpDone && (
              // A card, not a small link (walk 11-26, HELP-02): who calls, and the one button.
              <div className="grid gap-2.5 rounded-lg bg-brand-paper p-3.5">
                <p className="flex items-start gap-2 text-[15px]"><LifeBuoy aria-hidden className="mt-0.5 size-4.5 shrink-0" /><span><strong className="font-semibold">Stuck?</strong> We call your mobile and walk you through it.</span></p>
                <Button type="button" size="tap" variant="outline" className={cn(fullButton, outlineButton)} disabled={busy === "help"} onClick={callMe}>
                  {busy === "help" ? <Loader2 className="size-4 motion-safe:animate-spin" /> : <PhoneCall className="size-4" />}{busy === "help" ? "Calling…" : callMeLabel}
                </Button>
                {missedBack && <p className="text-sm text-pretty" role="status">{missedBackLine(maskPhone(line.helpCall!.to), callMeLabel)}</p>}
              </div>
            )}
            {looped && (
              <div className="grid gap-2.5 rounded-lg bg-brand-paper p-3.5">
                {/* Google Fi can't ring the phone first, and its held call can't lift here: no button that can't work. */}
                {fiLine ? null : choice === "always" ? (
                  <Button type="button" size="tap" variant="outline" className={cn(fullButton, outlineButton)} disabled={busy === "mode"} onClick={() => void setMode("ring")}>
                    {busy === "mode" ? <Loader2 className="motion-safe:animate-spin" /> : <PhoneIncoming />}Ring my phone first
                  </Button>
                ) : (
                  <Button type="button" size="tap" variant="outline" className={cn(fullButton, outlineButton)} disabled={busy === "help"} onClick={callMe}>
                    {busy === "help" ? <Loader2 className="size-4 motion-safe:animate-spin" /> : <PhoneCall className="size-4" />}{busy === "help" ? "Calling…" : callMeLabel}
                  </Button>
                )}
                {/* Walk 13: what happened, right under the button (never a bare retry button). */}
                <p className="flex items-start gap-2 text-[15px]" role="status"><PhoneCall aria-hidden className="mt-0.5 size-4.5 shrink-0" /><span>{helpPlaced ? `We called ${maskPhone(line.helpCall!.to)}, but your phone sent our call to Otto. ` : ""}{fiLine ? fiLoopedLine(Boolean(bookLink)) : choice === "always" ? loopedLine(Boolean(bookLink)) : loopedRingLine(Boolean(bookLink), callMeLabel)}</span></p>
                {bookLink
                  ? <a className={cn(linkButton, "inline-flex items-center gap-2 font-normal")} href={bookLink}><CalendarClock aria-hidden className="size-4" />Book a time with our team</a>
                  // Booking isn't open (no team calendar yet): our team's email, never a page that says so (walk 12).
                  : line.helpEmail ? <a className={cn(linkButton, "inline-flex items-center gap-2 font-normal")} href={`mailto:${line.helpEmail}`}><Mail aria-hidden className="size-4" />Email our team</a> : null}
              </div>
            )}
            {/* The quiet way out: a time with our team, whenever the call didn't ring or didn't get there. */}
            {bookLink && (helpCalling || (helpEnded && !helpEnded.ok) || missedBack) && (
              <a className={cn(linkButton, "inline-flex items-center gap-2 font-normal")} href={bookLink}><CalendarClock aria-hidden className="size-4" />{helpCalling ? "Didn’t ring? Book a time" : "Book a time with our team"}</a>
            )}
          </div>
        )}
        {footer?.({ confirmed: current })}
      </div>
    </Card>
  )
}

/**
 * One step: its icon in a circle, a green check once it's done (every step the same green, walk 11-30: the dialed
 * step's gray check read as not done). No numbers: setup's header is the only counter.
 */
/** Each part of the step is known by its icon; the name is put on the element so tests can find the part. */
const STEP_NAMES = new Map<LucideIcon, string>([[Phone, "number"], [PhoneIncoming, "mode"], [Smartphone, "prep"], [Hash, "forward"], [PhoneCall, "test"]])
function Step({ icon: Icon, title, done = false, last = false, children }: { icon: LucideIcon; title: ReactNode; done?: boolean; last?: boolean; children?: ReactNode }) {
  return (
    <li className={cn("grid gap-2.5 border-t pt-3.5", !last && "pb-3.5")} data-step={STEP_NAMES.get(Icon)} data-done={done || undefined}>
      {/* The mark sits with the title; what's under it gets the card's full width (the code never wraps on a phone). */}
      <div className="flex items-start gap-3">
        <span aria-hidden className={cn("grid size-7 shrink-0 place-items-center rounded-full", done ? "bg-emerald-600 text-white" : "border-2 border-brand-ink text-brand-ink")}>
          {done ? <Check className="size-4" strokeWidth={3} /> : <Icon className="size-3.5" strokeWidth={2.5} />}
        </span>
        <p data-step-title className="text-base leading-snug font-semibold">{done ? <span className="sr-only">Done: </span> : null}{title}</p>
      </div>
      {/* A finished part folded to its one line has nothing under it. */}
      {children != null && children !== false && <div className="grid min-w-0 gap-2.5">{children}</div>}
    </li>
  )
}

/** What our team's email to the owner was: a booking link, or (no calendar connected yet) a note asking for a reply. */
type SupportCall = NonNullable<ApiDashboard["line"]["helpCall"]>

/**
 * Otto's support call as the screen shows it: calling (ringing, up to 2 minutes), on_call (picked up, under the
 * 6-minute cap plus a minute), ended (in the last hour), or nothing.
 */
function supportCallState(call: ApiDashboard["line"]["helpCall"], now: string): "calling" | "on_call" | "ended" | null {
  if (!call) return null
  const nowMs = Date.parse(now)
  if (!call.endedAt) {
    if (!call.answeredAt) return nowMs - Date.parse(call.startedAt) < 2 * 60_000 ? "calling" : null
    return nowMs - Date.parse(call.answeredAt) < 7 * 60_000 ? "on_call" : null
  }
  return nowMs - Date.parse(call.endedAt) < 60 * 60_000 ? "ended" : null
}

/** How the support call ended, in one line. ok: nothing more to do. */
function endedLine(call: SupportCall): { text: string; ok: boolean } {
  if (call.booked) return { text: "You’re booked with our team. Check your email.", ok: true }
  switch (call.outcome) {
    case "voicemail": return { text: "Our call went to voicemail.", ok: false }
    case "looped": return { text: loopedLine(true), ok: false }
    case "missed": return { text: "We couldn’t reach you.", ok: false }
    case "failed": return { text: "That call didn’t connect.", ok: false }
    default: return { text: "Call ended.", ok: true }
  }
}

/**
 * Every call is on, going by the latest test, so our setup call would only reach Otto (walk 11-30). The way out:
 * a time with our team, or (booking not open) our team's email.
 */
/** Google Fi, held: Fi has no ring first and forwards in its own app, so the way to talk is our team's time or email. */
function fiLoopedLine(book: boolean): string {
  return `Google Fi sends every call to Otto, so our call would reach Otto, not you. ${book ? "Book a time" : "Email our team"} and we’ll call you to set it up.`
}
function loopedLine(book: boolean): string {
  return `Otto answers every call on your mobile, so our call would reach Otto, not you. Pick Ring my phone first while we talk, or ${book ? "book a time" : "email our team"}.`
}
/**
 * The same, once Ring my phone first is already picked. W3-11: the help stage shows no code, so this never points at
 * one ("Dial the code above" with nothing above); it names the fix in words that are true on every screen. Only a
 * new test that rings the phone lifts the hold (everyCallLikelyOn), so the test comes before tapping again.
 */
function loopedRingLine(book: boolean, label = "Call me again"): string {
  return `Your mobile still sends every call to Otto, so our call would reach Otto, not you. Turn off forward all calls (your phone company can do it for you), test again, then tap ${label}. Or ${book ? "book a time" : "email our team"}.`
}

/**
 * Walk 13: our setup call ended without the owner picking up. The server's "missed" also covers a busy or declined
 * call, so it says the likely cause as a likely cause: the phone sending our call on to Otto. What to change, in this
 * device's words, then the same button again. Every call needs no iPhone settings, so it's the other way out.
 */
function missedBackLine(masked: string, label: string): string {
  const fix = isAndroid ? "turn off Do Not Disturb" : "turn off Live Voicemail (Settings, Apps, Phone, Live Voicemail)"
  return `We called ${masked}, but it didn’t reach you. Your phone likely sent our call to Otto before you picked up: ${fix}, then tap ${label}. Or pick Otto answers every call above: it needs no ${isAndroid ? "phone" : "iPhone"} settings.`
}

/** "•••• 0199": only the last four on screen. */
function maskPhone(phone: string): string {
  return `•••• ${phone.replace(/\D/g, "").slice(-4)}`
}

function teamEmailLine(email: { sentAt: string; link: boolean }): string {
  return email.link ? "Our team emailed you a link to book a 10‑minute call." : "Our team emailed you to set up a quick call."
}

/** What the last passed test proved, and when: for ring first, how long the phone rang before Otto answered. */
function proofLine(business: ApiDashboard["line"]["business"], timeZone: string): string {
  const test = business.lastTest
  const number = formatPhone(business.number!)
  if (!test) return `Calls to ${number} reach Otto.`
  const when = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone }).format(new Date(test.at))
  // "Won't ring" only when our own timed call showed it; a test from another phone only shows calls reach Otto.
  if (test.mode === "every-call") return test.timed ? `Tested ${when}: Otto answers every call to ${number}. Your phone won’t ring for these.` : `Tested ${when}: calls to ${number} reach Otto.`
  return test.rangSeconds
    ? `Tested ${when}: your phone rang about ${test.rangSeconds} seconds, then Otto answered.`
    : `Tested ${when}: calls you miss on ${number} go to Otto.`
}

/**
 * The two ways calls can work, every call first (the default for new shops). One short line each, with the same
 * ring time everywhere: the carrier's own (GSM timer, Verizon's fixed ~30 s).
 */
function ModeChoice({ choice, busy, locked, family, network = null, noRingFirst = false, ringFirstSeconds, onPick }: { choice: Choice; busy: boolean; locked: boolean; family: CarrierFamily | null; network?: string | null; noRingFirst?: boolean; ringFirstSeconds: number | null; onPick: (choice: Choice) => void }) {
  const ringLine = noRingFirst ? "Google Fi doesn’t offer this. Pick Otto answers every call." : ringFirstLine({ family, network, seconds: ringFirstSeconds })
  // Walk 13: every call is the recommended choice, the one with nothing to set on the phone.
  const options: Array<{ id: Choice; title: string; line: string; note?: string }> = [
    { id: "always", title: "Otto answers every call", line: family === "office" ? "Otto picks up right away." : "Your phone won’t ring for this number.", note: family === "office" || !isAndroid ? "Easiest." : "Easiest. No phone settings." },
    { id: "ring", title: "Ring my phone first", line: ringLine },
  ]
  return (
    // Locked while a test call is out: the test proves the code that was on screen when it started. While a pick
    // saves, the radios stay enabled (aria-busy) so the arrow keys never drop focus to the page.
    <fieldset className="grid gap-2" disabled={locked} aria-busy={busy || undefined}>
      <legend className="sr-only">How calls to your business number work</legend>
      {options.map((option) => {
        const on = choice === option.id
        return (
          <label key={option.id} className={cn(
            "flex cursor-pointer items-start gap-3 rounded-lg border-2 px-3 py-3 transition-colors has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-brand-ink has-[:disabled]:cursor-wait",
            on ? "border-brand-ink bg-accent" : "border-brand-ink/15 bg-card hover:border-brand-ink/40",
          )}>
            <input type="radio" name="forward-mode" value={option.id} checked={on} onChange={() => onPick(option.id)} className="mt-0.5 size-5 shrink-0 accent-brand-ink focus-visible:outline-none" />
            <span className="grid min-w-0 gap-0.5">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-base leading-snug font-semibold">{option.title}{option.note ? <span className="rounded-md bg-emerald-50 px-1.5 py-px text-[12px] font-semibold text-emerald-800">Recommended</span> : null}{busy && on ? <Loader2 className="size-4 motion-safe:animate-spin" aria-label="Saving" /> : null}</span>
              <span className="text-sm text-muted-foreground">{option.line}</span>
              {option.note && <span className="text-[13px] font-medium text-emerald-800">{option.note}</span>}
            </span>
          </label>
        )
      })}
    </fieldset>
  )
}

/**
 * "Calling your phone… 0:12": seconds since the test started, on the server's clock (the screen's clock may be off),
 * ticking each second while the test calls. Hidden from screen readers (the status line around it says it once).
 */
function TestTimer({ startedAt, now }: { startedAt: string | null; now: string }) {
  // How far the server's clock is ahead of this screen's, measured when the dashboard last loaded.
  const offset = useMemo(() => Date.parse(now) - Date.now(), [now])
  const [, tick] = useState(0)
  useEffect(() => {
    const id = window.setInterval(() => tick((value) => value + 1), 1_000)
    return () => window.clearInterval(id)
  }, [])
  if (!startedAt) return null
  return <span aria-hidden className="tabular">{elapsedLabel(Date.now() + offset - Date.parse(startedAt))}</span>
}

/** Copy from a tap: the Clipboard API, or the old hidden-textarea copy where it's refused. */
function copyNow(code: string): Promise<boolean> {
  return copyText(code, {
    clipboard: typeof navigator !== "undefined" ? navigator.clipboard : undefined,
    fallback: (text) => {
      const area = document.createElement("textarea")
      area.value = text
      area.setAttribute("readonly", "")
      area.style.position = "fixed"
      area.style.opacity = "0"
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand("copy")
      area.remove()
      return ok
    },
  })
}

/**
 * Behind "Code didn't work?", every call on an iPhone (GSM family): first the fix that needs no Settings (the code
 * again, typed), then the phone's own Call Forwarding switch. Otto's number big, one Copy button that says Copied,
 * then the steps. A computer shows the same steps for the iPhone.
 */
function SettingsSwitch({ number, digits, codeRef, copied, onCopied }: { number: string; digits: string; codeRef?: Ref<HTMLDivElement>; copied: boolean; onCopied: () => void }) {
  const [failed, setFailed] = useState(false)
  const copy = () => void copyNow(digits).then((ok) => { if (ok) { setFailed(false); onCopied() } else setFailed(true) })
  const desktop = platform === "desktop"
  return (
    <div className="grid gap-2.5">
      {/* An iPhone owner chose this way in plain view; a computer reaches it behind "Code didn't work?". */}
      {isIphone ? <p className="text-sm text-muted-foreground">No code to type. Copy your Otto line, then paste it into Forward To.</p> : <>
        <p className="text-sm font-medium">{RETRY_CODE_LINE}</p>
        <p className="text-[15px] font-semibold">{SWITCH_INSTEAD_LINE}</p>
      </>}
      <div ref={codeRef} data-otto-number={digits} className="tabular scroll-mt-24 rounded-xl border-2 border-brand-ink bg-brand-yellow px-2 py-3 text-center text-xl leading-snug font-bold whitespace-nowrap select-all sm:text-2xl">
        <span className="sr-only">Your Otto line: </span>{formatPhone(number)}
      </div>
      <Button type="button" size="tap" variant={copied || desktop ? "outline" : "brand"} className={cn(fullButton, (copied || desktop) && outlineButton)} onClick={copy} aria-live="polite">
        {copied ? <><Check />Copied</> : <><Copy />Copy number</>}
      </Button>
      {failed && <p className="text-sm font-medium" role="status">Couldn’t copy. Type the number in Forward To instead.</p>}
      <ol className="grid list-decimal gap-1.5 pl-5 text-[15px] font-medium">
        {SETTINGS_ON_STEPS.map((step) => <li key={step}>{step}</li>)}
      </ol>
      {isIphone && <p className="text-sm font-medium">{SETTINGS_ARROW_LINE}</p>}
      <p className="text-sm text-muted-foreground">{OLDER_IPHONE_LINE}</p>
    </div>
  )
}

/**
 * Behind "Code didn't work?" on a clear step: the code again first, then the same Settings switch, off. `before`: no
 * test found it on yet, so say why.
 */
function SwitchOff({ before }: { before: boolean }) {
  return (
    <div className="grid gap-2.5">
      {!isIphone && <>
        <p className="text-sm font-medium">{RETRY_CODE_LINE}</p>
        <p className="text-[15px] font-semibold">{SWITCH_INSTEAD_LINE}</p>
      </>}
      <p className="text-[15px] font-medium">{SETTINGS_OFF_LINE}</p>
      {before && <p className="text-sm text-muted-foreground">Ring first can’t work while it’s on.</p>}
    </div>
  )
}

/**
 * The code to dial, the way this device can dial it: the big code, one button, and two short lines (where to paste
 * it, and what the carrier shows). A computer also gets the QR and "Email me these steps". The Otto line's digits are
 * labelled "your Otto line" (walk 11-30: the two choices' codes read as two different phone numbers), with one line
 * under it saying both choices use that same line (`ottoNumber`).
 */
function DialCode({ code, dialLink, family, codeRef, copied, onCopied, handoff = true, ottoNumber = null }: { code: string; dialLink: string | null; family: CarrierFamily | null; codeRef?: Ref<HTMLDivElement>; copied: boolean; onCopied: () => void; handoff?: boolean; ottoNumber?: string | null }) {
  const href = dialHref(platform, dialLink)
  const [failed, setFailed] = useState(false)
  const copy = () => void copyNow(code).then((ok) => { if (ok) { setFailed(false); onCopied() } else setFailed(true) })
  const parts = codeParts(code)
  if (isIphone) {
    // iPhone: typed on the Phone keypad, key by key. No Copy button and no selecting (a pasted forwarding code is
    // blocked by iOS 27, and keeps being blocked until the Phone app is closed). Large, in keypad groups that only
    // wrap between groups.
    const groups = codeChunks(code)
    const numberAt = parts ? (parts.before ? 1 : 0) : -1
    return (
      <div className="grid gap-2.5">
        <p className="text-[15px] text-pretty">{pasteLine(platform)}</p>
        {/* One chunk per line, top to bottom, the way it is typed. */}
        <div ref={codeRef} data-typed-code data-code={code} className="grid scroll-mt-24 justify-items-center gap-1 rounded-xl border-2 border-brand-ink bg-brand-yellow px-2 py-4 text-center font-mono text-[30px] leading-tight font-bold select-none">
          <span className="sr-only">{spokenCode(code)}</span>
          <span aria-hidden className="grid justify-items-center gap-0.5">
            {groups.map((group, index) => {
              // The Otto line's own digits (area code, exchange, line) are underlined; the keys around them aren't.
              const digits = parts && index >= numberAt && index < numberAt + 3
              const tail = digits && index === numberAt + 2 && group.endsWith("#")
              return <span key={`${index}:${group}`} className="whitespace-nowrap">{digits ? <><span className="underline decoration-2 underline-offset-[6px]">{tail ? group.slice(0, -1) : group}</span>{tail ? "#" : ""}</> : group}</span>
            })}
          </span>
          {parts && <span aria-hidden className="mt-1 font-sans text-[12px] leading-tight font-semibold tracking-normal">Underlined: your Otto line. Type it all as one number.</span>}
        </div>
        <p className="text-sm font-medium text-pretty">{IPHONE_TYPE_NOTE}</p>
        <p className="text-sm text-pretty text-muted-foreground">{afterDialLine(family, platform)}</p>
        {/* Always shown: once the Phone app has blocked a code it keeps blocking until it is closed. */}
        <p className="rounded-md border border-brand-ink/15 bg-brand-paper px-3 py-2.5 text-sm text-pretty">{IPHONE_BLOCKED_LINE}</p>
        {family === "verizon" && code.startsWith("*72") && <p className="text-sm text-pretty text-muted-foreground">{VERIZON_APP_LINE}</p>}
        {parts && ottoNumber && <p className="text-sm text-muted-foreground">{sameLineLine(ottoNumber)}</p>}
        {/* Paste only as a closed second option: it works when Call is tapped at once, and is blocked after leaving Phone. */}
        <details>
          <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold underline underline-offset-4">{IPHONE_PASTE_LINK}</summary>
          <div className="mt-1 grid gap-2">
            <p className="text-sm text-pretty">{IPHONE_PASTE_LINE}</p>
            <Button type="button" size="tap" variant="outline" className={cn(fullButton, outlineButton)} onClick={copy} aria-live="polite">
              {copied ? <><Check />Copied</> : <><Copy />Copy code</>}
            </Button>
            {failed && <p className="text-sm font-medium" role="status">Couldn’t copy. Type the code instead.</p>}
          </div>
        </details>
      </div>
    )
  }
  return (
    <div className="grid gap-2.5">
      {/* Walk 13: the code and its label each centered on the pill (the label used to sit under the number part,
          right of center). The Otto line's digits are underlined, and the label under the whole code names them. */}
      <div ref={codeRef} data-code={code} className="grid scroll-mt-24 justify-items-center gap-1 rounded-xl border-2 border-brand-ink bg-brand-yellow px-2 py-3 text-center font-mono text-[17px] leading-snug font-bold select-all min-[400px]:text-xl sm:text-2xl">
        <span className="sr-only">{spokenCode(code)}</span>
        {/* Wrap only between chunks, never inside one ("060 / 4#" read as two numbers). */}
        {parts ? (
          <>
            <span aria-hidden className="flex flex-wrap justify-center gap-x-[0.5ch]">
              {parts.before && <span className="whitespace-nowrap">{parts.before}</span>}
              <span className="whitespace-nowrap"><span className="underline decoration-2 underline-offset-[5px]">{parts.number.join(" ")}</span>{parts.after === "#" ? "#" : ""}</span>
              {parts.after && parts.after !== "#" && <span className="whitespace-nowrap">{parts.after}</span>}
            </span>
            <span aria-hidden className="font-sans text-[12px] leading-tight font-semibold tracking-normal select-none">Underlined: your Otto line</span>
          </>
        ) : <span aria-hidden className="whitespace-nowrap">{code}</span>}
      </div>
      {href ? (
        // Android: the dialer opens with the code filled in. Tapping it counts as dialed.
        <Button size="tap" variant={copied ? "outline" : "brand"} className={cn(fullButton, copied && outlineButton)} asChild>
          <a href={href} onClick={onCopied}>{copied ? <Check /> : <PhoneForwarded />}{copied ? "Opened in Phone" : "Tap to dial"}</a>
        </Button>
      ) : (
        // On a computer the QR below is the main way; copying is a side option.
        <Button type="button" size="tap" variant={copied || platform === "desktop" ? "outline" : "brand"} className={cn(fullButton, (copied || platform === "desktop") && outlineButton)} onClick={copy} aria-live="polite">
          {copied ? <><Check />Copied</> : <><Copy />Copy code</>}
        </Button>
      )}
      {failed ? (
        <p className="text-sm font-medium" role="status">Couldn’t copy. {platform === "desktop" ? "Type it on your phone’s keypad, then Call." : "Type it in your Phone app’s keypad, then Call."}</p>
      ) : (
        <p className="text-sm font-medium">{href ? "Then tap Call." : pasteLine(platform)}</p>
      )}
      <p className="text-sm text-muted-foreground">{afterDialLine(family, platform)}</p>
      {parts && ottoNumber && <p className="text-sm text-muted-foreground">{sameLineLine(ottoNumber)}</p>}
      {platform === "desktop" && handoff && <PhoneHandoff />}
    </div>
  )
}

/** The QR's link works for 15 minutes: a fresh one every 10, and whenever the page comes back into view. */
const HANDOFF_REFRESH_MS = 10 * 60_000

/**
 * A computer can't dial. The QR opens a short-lived page on the phone that shows this shop's code, with no sign-in
 * in the way; "Email me these steps" sends the same page to the owner's own email (texting waits on carrier approval).
 */
function PhoneHandoff() {
  const [link, setLink] = useState<string | null>(null)
  const [mail, setMail] = useState<{ state: "idle" | "sending" | "sent" | "failed"; text?: string }>({ state: "idle" })
  useEffect(() => {
    let live = true
    let fetchedAt = 0
    const refresh = () => {
      fetchedAt = Date.now()
      void api<{ url: string }>("/api/app/line/handoff", { method: "POST", body: {} }).then((result) => { if (live) setLink(result.url) }).catch(() => undefined)
    }
    // Back on this tab or window after a while: the old link may be close to expiring.
    const onVisible = () => { if (document.visibilityState === "visible" && Date.now() - fetchedAt > 60_000) refresh() }
    refresh()
    const id = window.setInterval(refresh, HANDOFF_REFRESH_MS)
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener("focus", onVisible)
    return () => {
      live = false
      window.clearInterval(id)
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener("focus", onVisible)
    }
  }, [])
  const email = async () => {
    setMail({ state: "sending" })
    try {
      const result = await api<{ sentTo: string }>("/api/app/line/handoff/email", { method: "POST", body: {} })
      setMail({ state: "sent", text: result.sentTo })
    } catch (caught) {
      setMail({ state: "failed", text: caught instanceof Error ? caught.message : "That didn’t send. Please try again." })
    }
  }
  return (
    <div className="grid gap-3 rounded-lg border bg-muted/40 p-3">
      <p className="text-[15px] font-semibold">Easier on your phone</p>
      {link && (
        <div className="flex flex-wrap items-center gap-4">
          <div className="rounded-md bg-white p-2"><QrCode value={link} size={184} label="QR code that opens this code on your phone" /></div>
          <p className="min-w-40 flex-1 text-sm">Point your phone’s camera here. Tap the link that pops up to see these steps there.</p>
        </div>
      )}
      <Button type="button" size="tap" variant="outline" className={cn(fullButton, outlineButton)} disabled={mail.state === "sending" || mail.state === "sent"} onClick={() => void email()}>
        {mail.state === "sending" ? <><Loader2 className="motion-safe:animate-spin" />Sending…</> : mail.state === "sent" ? <><Check />Sent</> : <><Mail />Email me these steps</>}
      </Button>
      {mail.state === "sent" && <p className="text-sm" role="status">Sent to {mail.text}. Open it on your phone.</p>}
      {mail.state === "failed" && <p className="text-sm" role="alert">{mail.text}</p>}
    </div>
  )
}

/**
 * Ring first still never rang after the clear step and the other code: no more codes. The help that exists: Call me
 * now (below the card) and a time with our team. Every call stays a normal choice at the top, never pushed as the fix
 * (walk 11-30).
 */
function NoMoreCodes({ bookLink }: { bookLink: string | null }) {
  return (
    <div className="grid gap-2.5">
      <p className="text-[15px]">Tap <strong className="font-semibold">Call me now</strong> below{bookLink ? ", or:" : "."}</p>
      {bookLink && (
        <Button size="tap" variant="outline" className={cn(fullButton, outlineButton)} asChild>
          <a href={bookLink}><CalendarClock aria-hidden />Book a time with our team</a>
        </Button>
      )}
    </div>
  )
}

/**
 * After a failed test, what to try, in order (2026-12-03): the code again, the other way to write it, the Settings
 * route (every call where the iPhone has the switch), a script to read to the phone company, then Call me now.
 */
function FailLadder({ everyCall, hasSwitch, hasCode, att, verizon, ottoNumber, onShowCode }: { everyCall: boolean; hasSwitch: boolean; hasCode: boolean; att: boolean; verizon: boolean; ottoNumber: string | null; onShowCode: () => void }) {
  return (
    <details className="rounded-md border border-brand-ink/15 px-3 py-1">
      <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold underline underline-offset-4">Still not working? Try these in order</summary>
      <ol className="mb-2 grid list-decimal gap-2 pl-5 text-sm text-pretty">
        {hasCode && <li>Type the code again and check every key. <button type="button" className="font-semibold underline underline-offset-4" onClick={onShowCode}>Show the code</button></li>}
        {/* Verizon's *71 has no 1 to drop and no other form. The no-1 form shows after the second failed test (ringFirstTry). */}
        {hasCode && !everyCall && !verizon && <li>{att ? "On AT&T, try it without the 1 before the area code." : "Try it without the 1 before the area code."} After a second failed test the screen shows that code for you.</li>}
        {hasSwitch && everyCall && <li>Use iPhone Settings instead: {IPHONE_PHONE_SETTINGS}, Call Forwarding.</li>}
        {ottoNumber && <li>Call your phone company and read this: “Please turn on {everyCall ? "forward all calls" : "conditional forwarding for no answer, busy and unreachable"} on my line to <span className="tabular whitespace-nowrap">{ottoNumber}</span>, voice calls.”</li>}
        <li>{tapWord} <strong className="font-semibold">Call me now</strong> below and we walk you through it.</li>
        <li>Still stuck? We can move your number to Call Otto or give you a new one: {tapWord.toLowerCase()} Call me now.</li>
      </ol>
    </details>
  )
}

/**
 * Which of the three ring-first codes is on screen and which are marked typed. Kept on this device (localStorage),
 * keyed by the first code, so an app relaunch never reads as "start over" (review 12-03).
 */
function readSeq(): RingSeq | null {
  try { return parseRingSeq(localStorage.getItem(RING_SEQ_STORAGE_KEY)) } catch { return null }
}
function writeSeq(value: RingSeq): void {
  try { localStorage.setItem(RING_SEQ_STORAGE_KEY, JSON.stringify(value)) } catch { /* Storage blocked: kept for this visit only. */ }
}

/** Android-safe tel: link for an extra code (same encoding as the server's dial links). */
function extraDialLink(code: string): string {
  return `tel:${code.replace(/\*/g, "%2A").replace(/#/g, "%23")}`
}

/**
 * What happened to the last test call, in a line or two, with the one fix that matches it. Never a "someone picked up
 * the test" and never "switch to every call" as the fix for ring first (walk 11-30): a test our call answered by the
 * phone itself says so, then the one setting that lets the carrier see a missed call. `instead`: the combined code
 * never took on this phone and the dial step above shows the other code.
 */
function CheckResult({ status, plan, viaSettings = false, instead = false, clearFirst = false, personHungUp = false }: { status: Status; plan: ForwardingPlan; viaSettings?: boolean; instead?: boolean; clearFirst?: boolean; personHungUp?: boolean }) {
  if (status === "idle" || status === "passed" || status === "calling" || status === "forwards_all") return null
  const phoneAnswered = status === "phone_answers" || status === "you_answered"
  if (plan.forwardsAll && phoneAnswered) {
    // Our test reached the phone, so forwarding isn't on (walk 12-03: iOS had blocked the pasted code, the iPhone's
    // screening answered, and this only said "Now dial the new code above"). What happened, then the one thing to do.
    const [title, happened, fix] = everyCallNotOnLines({ device: isIphone ? "iphone" : isAndroid ? "android" : "other", personHungUp, viaSettings, hasCode: Boolean(plan.on) })
    return (
      <div role="alert" className="grid gap-1 rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-950">
        <strong className="font-semibold">{title}</strong>
        <span>{happened}</span>
        <span>{fix}</span>
      </div>
    )
  }
  const lines: string[] = status === "rings_first"
    ? (viaSettings
      ? ["Your phone rang first, so Call Forwarding isn’t on yet.", "Turn it on in Settings, then test again."]
      : ["Your phone rang first, so the every-call code isn’t on yet.", plan.on ? "Dial the code above, then test again." : "Turn on forward all calls with your phone company, then test again."])
    : plan.forwardsAll
    ? ["That test didn’t reach Otto.", viaSettings ? "Check Call Forwarding is on and Forward To is Otto’s number, then test again." : plan.on ? "Dial the code above, then test again." : "Check forwarding is on with your phone company, then test again."]
    : phoneAnswered
      ? phoneAnsweredLines(isIphone ? "iphone" : isAndroid ? "android" : "other", personHungUp)
      : status === "voicemail"
        // Dial the code again first (or the other code above); on an iPhone, the Live Voicemail line too.
        ? ["Your voicemail answered the test.", instead ? "Dial the new code above, then test again." : clearFirst ? "The code didn’t take. Dial the clear code above, then your codes again, then test again." : redial(plan.family), ...(isIphone ? [IPHONE_RING_FIRST_LINE] : [])]
        : status === "declined"
          ? ["The test was declined and didn’t reach Otto.", redial(plan.family)]
          : ["Nothing reached Otto, so forwarding isn’t on yet.", redial(plan.family)]
  return (
    <div role="alert" className="grid gap-1 rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-950">
      <strong className="font-semibold">{lines[0]}</strong>
      {lines.slice(1).map((text) => <span key={text}>{text}</span>)}
    </div>
  )
}

function redial(family: CarrierFamily): string {
  return family === "verizon"
    ? "Dial the code again, wait for the tone, then test again."
    : family === "gsm"
      ? "Dial the code again, wait for “Succeeded,” then test again."
      : "Check forwarding is on in your phone company’s website, then test again."
}
