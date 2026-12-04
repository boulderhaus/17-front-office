import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Link, useLocation, useSearchParams } from "react-router-dom"
import { BellRing, Check, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, CreditCard, Download, ExternalLink, Loader2, Lock, LogOut, Pencil, PhoneIncoming, PhoneOff, Plus, X } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { CallAlertsCard } from "@/components/app/call-alerts"
import { MapsAppSetting } from "@/components/app/maps-chooser"
import { cents, monthlyOf, PlanCards, PriceSummary, shortDay, UnlimitedAddOn } from "@/components/app/plan-picker"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { api, ApiError } from "@/lib/api"
import { ADDON_NAME, CREATOR_ADDON_NOTE, money, perCall } from "@/lib/format"
import { useMode } from "@/lib/mode"
import type { ApiPlan, BillingDetails, BillingQuote, BillingSummary, CardChangeStart, PlanId } from "@/lib/types"
import { mountEmbeddedCheckout } from "@/lib/stripe-embed"
import { isNativeApp } from "@/lib/native"
import { openMoneyPage, opensInSafari, useMoneyReturns, usesSheet, type SheetPage } from "@/lib/handoff"
import { readSheetMode } from "@/lib/sheet-mode"
import { CALENDAR_IN_BROWSER } from "@/lib/calendar-connect"
import { deleteConfirmed, deleteConfirmProblem, deleteForwardingNote } from "@/lib/delete-account"
import { ringChoicesWith, VERIZON_RING_LINE } from "@/lib/dial"
import { pauseHint } from "@/lib/pause-hint"
import { recordingHint } from "@/lib/recording-hint"
import { alertPercents, emergencyChoicesFor, joinEmergencies, joinServices, otherServicesProblem, splitEmergencies, splitServices, type Picks } from "@/lib/settings-picks"
import { SMS_CONSENT_END, SMS_CONSENT_JOIN, SMS_CONSENT_LEAD, SMS_CONSENT_PRIVACY, SMS_CONSENT_TERMS } from "@/lib/sms-consent"
import { doneLine, forwardingOn } from "@/lib/line-status"
import { addDays, addMonths, daysBetween, daysFromRanges, daysOffProblem, joinDaysOff, MAX_MONTHS_AHEAD, monthWeeks, rangesFromDays, sameDayInMonth, spanDays, splitDaysOff, toggleDays, type DayRange } from "@/lib/days-off"
import { ANYTIME_STEPS, AREA_NEEDED_HINT, callFlow, feeHint, hasSaved, type StepNeeds, type StepRow, FEE_SWITCH_LABEL, joinQuestions, MAX_QUESTION_LENGTH, MAX_QUESTIONS, questionLength, questionProblem, questionsLine, savedQuestions, stepState, withQuestion } from "@/lib/call-steps"
import type { ApiBackup, ApiRecordings, ApiSettings } from "@/lib/types"
import { cn } from "@/lib/utils"
import { NamesAndWords } from "@/components/app/say-it"
import { VoicePicker } from "@/components/app/voice-picker"
import { shownVoice, voiceName, type OttoVoiceChoice } from "@/lib/voices"
import { joinPrice, offeringSample, priceTextFor, splitPrice } from "@/lib/offerings"
import { addable, addAllRows, markRows, suggestionRows, withRows, type SuggestionRow, type WebsiteSuggestionsReply } from "@/lib/website-suggestions"
import { wordKey } from "@/lib/words"
import { useSettings } from "./settings"
import { backupSaveCalls, backupSaveLabel } from "@/lib/backup"
import { COUNT_NOTE } from "@/lib/usage-tile"
import { recordingsCardShown, recordingsSwitchDisabled } from "@/lib/recordings"
import type { ApiChase, ChaseMode, ChaseReach } from "@/lib/types"

const ZONES: Array<[string, string]> = [["America/New_York", "Eastern"], ["America/Chicago", "Central"], ["America/Denver", "Mountain"], ["America/Phoenix", "Arizona"], ["America/Los_Angeles", "Pacific"], ["America/Anchorage", "Alaska"], ["Pacific/Honolulu", "Hawaii"]]
/** Fields read easily (DESIGN): 17px, weight 500, dark ink on white, 48px tall, a solid ink focus edge. The arrow sits inside (see NativeSelect). */
const selectClass = "h-12 w-full min-w-0 appearance-none truncate rounded-lg border border-input bg-card pr-10 pl-3 text-[17px] font-medium text-foreground outline-none focus-visible:border-brand-ink focus-visible:ring-[3px] focus-visible:ring-brand-ink/20"
const fieldClass = "h-12 bg-card"
const areaClass = "bg-card"
/** Card actions: full width on a phone; on a computer every button in a card is the same width, left-aligned. */
const actionClass = "w-full sm:w-60"
// The server accepts any whole percent from 50 to 95 (75 is the default): see alertPercents in lib/settings-picks.
const unique = (list: number[]) => list.filter((value, index, all) => all.indexOf(value) === index).sort((left, right) => left - right)

/**
 * One topic: a heading, one grey line, then plain rows. Topics sit one under another on dividers (the page draws
 * them), never as boxes inside boxes.
 */
export function SettingsCard({ title, description, children, danger, id, action }: { title: string; description?: ReactNode; children?: ReactNode; danger?: boolean; id?: string; action?: ReactNode }) {
  return (
    <section id={id} className="grid scroll-mt-24 content-start gap-4 py-6 first:pt-2 lg:first:pt-6">
      <header className="flex items-start justify-between gap-4">
        <div className="grid gap-1">
          <h3 className={cn("text-[17px] font-semibold text-balance", danger && "text-red-700")}>{title}</h3>
          {description && <p className="text-[15px] text-muted-foreground text-pretty">{description}</p>}
        </div>
        {action}
      </header>
      {children}
    </section>
  )
}

function Field({ label, hint, children, className, error }: { label: string; hint?: ReactNode; children: ReactNode; className?: string; error?: string | null }) {
  return (
    // content-start: in a two-up row, a field without a hint keeps its box level with the one beside it.
    <label className={cn("grid min-w-0 content-start gap-1.5", className)}>
      <span className="text-[15px] font-medium">{label}</span>
      {children}
      {error ? <span role="alert" className="text-sm font-medium text-red-700">{error}</span> : hint && <span className="text-sm text-muted-foreground text-pretty">{hint}</span>}
    </label>
  )
}

/** A native select (the phone's own picker) with its arrow inside the box, at the usual padding. */
function NativeSelect({ className, children, ...props }: React.ComponentProps<"select">) {
  return (
    <span className="relative block min-w-0">
      <select className={cn(selectClass, className)} {...props}>{children}</select>
      <ChevronDown aria-hidden className="pointer-events-none absolute top-1/2 right-3.5 size-5 -translate-y-1/2 text-muted-foreground" />
    </span>
  )
}

/** "Saved" for a control that saves on its own: shows for two seconds after each save, beside the control. */
function useSavedMark(): [ReactNode, () => void] {
  const [shown, setShown] = useState(0)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const flash = () => {
    setShown(Date.now())
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setShown(0), 2200)
  }
  const mark = <span role="status" aria-live="polite" className={cn("inline-flex items-center gap-1 text-sm font-semibold text-emerald-800 transition-opacity duration-200", shown ? "opacity-100" : "opacity-0")}>{shown ? <><Check className="size-4" />Saved</> : null}</span>
  return [mark, flash]
}

/** A switch on the right, its label and one line of help on the left. */
function ToggleRow({ id, label, hint, checked, onChange, disabled, saved }: { id: string; label: string; hint?: ReactNode; checked: boolean; onChange: (value: boolean) => void; disabled?: boolean; saved?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <Label htmlFor={id} className="grid min-w-0 gap-0.5 leading-normal font-normal">
        <span className="text-[15px] font-medium text-balance">{label}</span>
        {hint && <span className="text-sm text-muted-foreground text-pretty">{hint}</span>}
      </Label>
      <span className="flex shrink-0 flex-col items-end gap-1">
        <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} className="mt-0.5" />
        {saved}
      </span>
    </div>
  )
}

function Pair({ children }: { children: ReactNode }) {
  return <div className="grid gap-4 sm:grid-cols-2">{children}</div>
}

/** Tick boxes in a grid, each a full 44px row to tap. */
function TickGrid({ legend, options, picked, onChange, children }: { legend: string; options: Array<{ key: string; label: string }>; picked: string[]; onChange: (picked: string[]) => void; children?: ReactNode }) {
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1.5 text-[15px] font-medium">{legend}</legend>
      <div className="grid gap-x-4 sm:grid-cols-2">
        {options.map((option) => (
          <label key={option.key} className="flex min-h-11 cursor-pointer items-center gap-3 text-[15px]">
            <Checkbox className="size-5 bg-card" checked={picked.includes(option.key)} onCheckedChange={(on) => onChange(on === true ? [...picked, option.key] : picked.filter((key) => key !== option.key))} />
            <span>{option.label}</span>
          </label>
        ))}
        {children}
      </div>
    </fieldset>
  )
}

/**
 * Boxes plus "Other" over one stored comma list. The Other text is kept as typed while the owner types (the stored
 * list drops a trailing comma), and reset whenever the stored list changes from outside (save, discard).
 * Ticks and Other back as they were saved give back the saved list itself (walk 12: ticking a box and unticking it
 * rewrote every ticked box's words, so the Save bar stayed up with nothing changed on screen).
 */
function usePicks(value: string, saved: string, split: (value: string) => Picks, join: (picks: Picks) => string, onChange: (value: string) => void) {
  const parsed = split(value)
  const words = (text: string) => [...new Set(text.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean))].sort().join("\n")
  const emit = (next: string) => {
    const now = split(next)
    const before = split(saved)
    const same = [...now.picked].sort().join("\n") === [...before.picked].sort().join("\n") && words(now.other) === words(before.other)
    onChange(same ? saved : next)
  }
  const [otherText, setOtherText] = useState(parsed.other)
  const [otherOpen, setOtherOpen] = useState(parsed.other !== "")
  useEffect(() => {
    const now = split(value)
    const typed = otherText.split(",").map((item) => item.trim()).filter(Boolean).join(", ")
    if (typed !== now.other) setOtherText(now.other)
    if (now.other !== "") setOtherOpen(true)
  }, [value]) // eslint-disable-line react-hooks/exhaustive-deps
  return {
    picked: parsed.picked,
    otherText,
    otherOpen,
    setPicked: (picked: string[]) => emit(join({ ...parsed, picked, other: otherText })),
    setOther: (text: string) => { setOtherText(text); emit(join({ ...parsed, other: text })) },
    setOtherOpen: (open: boolean) => { setOtherOpen(open); if (!open) { setOtherText(""); emit(join({ ...parsed, other: "" })) } },
  }
}

/* ---------------------------------------------------------------- Business details */

export function BusinessSection() {
  const { text, flag, set, bind, settings, patchSettings } = useSettings()
  const zones = ZONES.some(([zone]) => zone === text("timezone")) ? ZONES : [[text("timezone"), text("timezone")] as [string, string], ...ZONES]
  // Renamed the business while the greeting still says the old name: offer to change it there too, in one tap.
  const savedName = String(settings.values.businessName ?? "").trim()
  const newName = text("businessName").trim()
  const staleGreeting = savedName.length > 1 && newName.length > 1 && newName !== savedName && text("greeting").includes(savedName)
  // Only one whole state ("FL") so far: offer the owner's own area, from their mobile's area code.
  const suggestion = settings.areaSuggestion && /^\s*[A-Za-z]{2}\s*$/.test(text("serviceAreaTerms")) ? settings.areaSuggestion : null
  // The area check is on (it needs the address) and there are no cities: the step's link lands here.
  const areaEmpty = flag("stepAskAddress") && flag("stepCheckServiceArea") && !hasSaved(text("serviceAreaTerms"))
  const { hash } = useLocation()
  useEffect(() => {
    if (hash !== "#where-you-work") return
    requestAnimationFrame(() => {
      document.getElementById("where-you-work")?.scrollIntoView({ block: "start" })
      document.getElementById("service-area")?.focus({ preventScroll: true })
    })
  }, [hash])
  return (
    <>
      <SettingsCard title="Your business">
        <Field label="Business name"><Input required className={fieldClass} {...bind("businessName")} /></Field>
        {staleGreeting && (
          <p role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-brand-ink/15 bg-accent px-3 py-2 text-sm text-accent-foreground">
            <span>Your greeting still says “{savedName}”.</span>
            <button type="button" className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4" onClick={() => set("greeting", text("greeting").split(savedName).join(newName))}>Use “{newName}” there too</button>
          </p>
        )}
        <Pair>
          <Field label="Time zone"><NativeSelect {...bind("timezone")}>{zones.map(([zone, label]) => <option key={zone} value={zone}>{label}</option>)}</NativeSelect></Field>
          <Field label="Email callers can write to"><Input type="email" className={fieldClass} placeholder="office@yourshop.com" spellCheck={false} autoCapitalize="none" {...bind("supportEmail")} /></Field>
        </Pair>
        <Field label="What Otto says when it picks up"><Textarea required rows={2} className={areaClass} {...bind("greeting")} /></Field>
      </SettingsCard>
      <OttoVoiceCard />
      <SettingsCard title="Recording notice">
        <ToggleRow id="recordingNotice" label="Play a recording notice when a call is put through to you" checked={flag("recordingNotice")} onChange={(value) => set("recordingNotice", value)}
          hint={recordingHint(flag("recordingNotice"), text("serviceAreaTerms"))} />
      </SettingsCard>
      {recordingsCardShown(settings.recordings) && <CallRecordingsCard recordings={settings.recordings} onChange={(recordings) => patchSettings((current) => ({ ...current, recordings }))} />}
      <SettingsCard id="where-you-work" title="Where you work" description="Otto checks each caller’s address against this list.">
        <Field label="Cities and ZIP codes" hint="A city with its state, like “Sarasota FL”, or a 5-digit ZIP."><Textarea id="service-area" rows={2} placeholder="Sarasota FL, 34236" className={areaClass} {...bind("serviceAreaTerms")} /></Field>
        {/* Walk 12 (D10): the area check is on with no cities, so say what Otto does until there are some. */}
        {areaEmpty && <p role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">{AREA_NEEDED_HINT}</p>}
        {suggestion && (
          <div role="status" className="grid gap-2 rounded-lg bg-accent px-3 py-2.5 text-[15px] text-accent-foreground sm:flex sm:items-center sm:justify-between sm:gap-4">
            <span>Your area, from your phone number: <strong className="font-semibold">{suggestion}</strong></span>
            <Button type="button" size="tap" variant="outline" className="bg-card" onClick={() => set("serviceAreaTerms", suggestion)}>Use these</Button>
          </div>
        )}
      </SettingsCard>
      <ServicesPicker />
      <SettingsCard title="Names and words" description="Help Otto say your street names and brands right.">
        <NamesAndWordsField />
      </SettingsCard>
    </>
  )
}

/**
 * "Otto's voice" (Dec 2): free on every plan. A pick saves right away, on its own, like the call-step switches; a
 * refused save puts the old pick back and says why. Shown only where the pick is what callers hear (the lean voice).
 */
function OttoVoiceCard() {
  const { settings, text, saveField } = useSettings()
  const [pending, setPending] = useState<OttoVoiceChoice | null>(null)
  const [mark, flash] = useSavedMark()
  if (!settings.integrations.voiceChoiceAvailable) return null
  // Any tap saves, the voice already shown included (it may be the default, never picked); only the saved pick is a no-op.
  const pick = async (key: OttoVoiceChoice) => {
    if (pending !== null || key === text("ottoVoice")) return
    setPending(key)
    const problem = await saveField("ottoVoice", key)
    setPending(null)
    if (problem) { toast.error(problem); return }
    flash()
    toast.success(`Otto now uses ${voiceName(key)}’s voice.`)
  }
  return (
    <SettingsCard id="otto-voice" title="Otto’s voice" description="Pick who answers your calls. Tap Play to hear each one." action={mark}>
      <VoicePicker value={pending ?? shownVoice(text("ottoVoice"), settings.integrations.defaultVoice)} disabled={pending !== null} onPick={(key) => void pick(key)} />
    </SettingsCard>
  )
}

/** Names and words (walk 11-26, SET-05): say each word; what we hear fills "sounds like", which stays editable. */
function NamesAndWordsField() {
  const { text, set, settings, markSaved, patchSettings } = useSettings()
  const clips = settings.wordClips ?? []
  return (
    <NamesAndWords shop={settings.shopId} text={text("pronunciations")} onText={(value) => set("pronunciations", value)} clips={clips}
      onSaid={(result, local) => {
        const clip = { term: result.term, heard: result.heard, savedAt: result.savedAt }
        const withClip = (current: ApiSettings) => ({ ...current, wordClips: [...(current.wordClips ?? []).filter((item) => wordKey(item.term) !== wordKey(result.term)), clip] })
        if (result.pronunciations === null) {
          patchSettings(withClip)
          // Heard but not saved (the live line didn't take it): it waits in the field for Save.
          if (result.heard) set("pronunciations", local)
          return
        }
        // Saved on the server: the new line shows as saved, and any other unsaved edit in the list stays.
        const unsaved = text("pronunciations") !== String(settings.values.pronunciations ?? "")
        markSaved("pronunciations", result.pronunciations, unsaved ? local : result.pronunciations, withClip)
      }}
      onUnsaid={(term) => patchSettings((current) => ({ ...current, wordClips: (current.wordClips ?? []).filter((item) => wordKey(item.term) !== wordKey(term)) }))} />
  )
}

/** "What you fix": the trades on the website as tick boxes, plus Other with a short text box. */
function ServicesPicker() {
  const { text, set, settings } = useSettings()
  const trades = settings.catalog?.trades ?? []
  const picks = usePicks(text("serviceCategories"), String(settings.values.serviceCategories ?? ""), (value) => splitServices(value, trades), (value) => joinServices(value, trades), (value) => set("serviceCategories", value))
  const problem = picks.otherOpen ? otherServicesProblem(picks.otherText) : null
  const nothing = picks.picked.length === 0 && !picks.otherText.trim()
  return (
    <SettingsCard title="What you fix" description="Otto takes calls for these and offers times for them.">
      <TickGrid legend="Pick all that apply" options={trades} picked={picks.picked} onChange={picks.setPicked}>
        <label className="flex min-h-11 cursor-pointer items-center gap-3 text-[15px]">
          <Checkbox className="size-5 bg-card" checked={picks.otherOpen} onCheckedChange={(on) => picks.setOtherOpen(on === true)} />
          <span>Other</span>
        </label>
      </TickGrid>
      {picks.otherOpen && (
        <Field label="Other services" hint="Separate with commas, like “Pool repair, Septic”." error={problem}>
          <Input className={fieldClass} value={picks.otherText} onChange={(event) => picks.setOther(event.target.value)} aria-invalid={problem ? true : undefined} placeholder="Pool repair" />
        </Field>
      )}
      {nothing && <p role="alert" className="text-sm font-medium text-red-700">Pick at least one, so Otto knows which calls are yours.</p>}
    </SettingsCard>
  )
}

/* ---------------------------------------------------------------- How calls are answered */

// The same names as setup.
const MODES: Array<[string, string, string]> = [
  ["always", "Otto answers every call", "Your phone won’t ring for these."],
  ["overflow", "Ring my phone first", "Otto takes the calls you miss."],
]
// How sure Otto must be about anything not ticked. Saved values in between show as the nearest choice.
const URGENCY: Array<[number, string, string]> = [
  [0.5, "Anything that might be urgent", "More alerts. Some turn out to be routine."],
  [0.7, "Likely emergencies", "Otto’s best judgment. Most shops pick this."],
  [0.9, "Only sure emergencies", "Fewest alerts."],
]
const urgencyChoice = (value: number) => (value < 0.6 ? 0.5 : value <= 0.8 ? 0.7 : 0.9)

export function AnsweringSection() {
  const { text, set, settings, patchSettings } = useSettings()
  const { dashboard } = useMode()
  // Links from Alerts and Your offerings land on their part of this page (after the page's own scroll to the top).
  const { hash } = useLocation()
  useEffect(() => {
    const id = hash.slice(1)
    if (id === "emergency-calls" || id === "call-steps") requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: "start" }))
  }, [hash])
  // Said when they pick Paused, and only when every call may go to Otto (the saved choice or the last passed test).
  const business = dashboard?.line.business
  const paused = text("serviceState") === "paused"
  const hint = pauseHint({ active: settings.status === "active", paused, mayForwardAll: Boolean(business?.mayForwardAll), off: business?.plan?.off })
  // Two ways calls work. A shop saved as "after hours" works like ring first today (forwarding sends Otto only the
  // calls nobody picks up, at any hour), so it shows as Ring my phone first.
  const everyCall = text("operationMode") === "always"
  const mode = everyCall ? "always" : "overflow"
  // A saved change still waiting on its code: dial it (office lines change it in the phone company's website). One
  // way to say it here, in the row below and in the menu (walk 12: "Finish your change" read as setup not done).
  const update = Boolean(dashboard?.line.business.update)
  const newCode = dashboard?.line.business.plan?.on ? "Dial your new code" : "Change forwarding in your phone company’s website"
  // An unsaved change to how calls ring: the "after you save" line, never next to the saved change's box.
  const routingEdited = text("operationMode") !== String(settings.values.operationMode ?? "") || text("answerAfterRings") !== String(settings.values.answerAfterRings ?? "")
  // The row says what to do next: never "turn it off" before it's on (walk 12).
  // Walk 13: once today's choice is tested and working, the row says so with a green check ("Done. Otto now answers
  // every call."), from the server's line data only (the saved choice and its passed test), never from a tap here.
  const forwardingDone = Boolean(dashboard?.line.number) && forwardingOn(dashboard?.line) && !update
  const forwarding = dashboard?.line.number
    ? (forwardingOn(dashboard.line) ? (update ? `${newCode}, then test it.` : doneLine(dashboard.line.mode)) : "Not on yet. Set it up and test it.")
    : null
  return (
    <>
      <SettingsCard title="Answering">
        <ToggleRow id="serviceState" label="Otto answers calls" checked={settings.status === "active" && !paused} disabled={settings.status !== "active"} onChange={(on) => set("serviceState", on ? "active" : "paused")}
          hint={hint ?? (paused ? "Paused. Otto isn’t taking calls." : "Turn off to pause Otto.")} />
        <div className="border-t pt-4"><fieldset className="grid gap-2">
          <legend className="mb-1.5 text-[15px] font-medium">When customers call</legend>
          <RadioGroup value={mode} onValueChange={(value) => set("operationMode", value === "overflow" && text("operationMode") === "after_hours" ? "after_hours" : value)} className="gap-1">
            {MODES.map(([value, label, line]) => (
              <label key={value} className="flex min-h-11 cursor-pointer items-start gap-3 py-1.5">
                <RadioGroupItem value={value} className="mt-0.5 size-5 bg-card" />
                <span className="grid gap-0.5"><span className="text-[15px] font-medium">{label}</span><span className="text-sm text-muted-foreground">{line}</span></span>
              </label>
            ))}
          </RadioGroup>
        </fieldset></div>
        {/* Ring time only matters when the phone rings first. */}
        {!everyCall && <div className="sm:max-w-80"><RingFirstField rings={Number(text("answerAfterRings"))} onChange={(value) => set("answerAfterRings", value)} family={dashboard?.line.business.carrier?.family ?? null} confirmed={Boolean(dashboard?.line.confirmedAt)} edited={routingEdited} /></div>}
        {update && !routingEdited && (
          <p className="rounded-md border border-brand-ink/15 bg-accent px-3 py-2.5 text-sm text-accent-foreground" role="status">
            {newCode}. Until you do, calls still work the old way. <Link className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4" to="/app/start?step=forward&from=settings">Show me how</Link>
          </p>
        )}
        {forwarding && (
          <Link to="/app/start?step=forward&from=settings" className="group flex min-h-12 items-center justify-between gap-3 border-t pt-3 text-[15px]">
            <span className="grid"><strong className="font-semibold group-hover:underline">Call forwarding</strong>
              {forwardingDone
                ? <span className="flex items-start gap-1.5 text-sm font-medium text-emerald-800"><CheckCircle2 aria-hidden className="mt-px size-4 shrink-0 text-emerald-700" />{forwarding}</span>
                : <span className="text-sm text-muted-foreground">{forwarding}</span>}
            </span>
            <ChevronRight className="size-5 shrink-0 text-muted-foreground" />
          </Link>
        )}
      </SettingsCard>
      <CallStepsCard />
      {settings.chase && <ChaseCard chase={settings.chase} onChange={(chase) => patchSettings((current) => ({ ...current, chase }))} />}
      <EmergenciesSection />
    </>
  )
}

const CHASE_REACH: Array<[ChaseReach, string]> = [["call", "Call them back"], ["text_then_call", "Text first, then call if no reply"], ["text", "Text only"]]
const CHASE_MODES: Array<[ChaseMode, string]> = [["intake", "Get their details for me"], ["book", "Book a time if the calendar’s open"], ["notify", "Just let them know I’ll call back"]]

/**
 * Chase, a paid add-on: when a caller hangs up or the call drops before Otto helps them, Otto calls them back for
 * the shop. One switch with the plan's price in plain words, then how, how many tries (Otto picks when, and says it
 * here) and what Otto does on the call. Every change saves at once. The text options show switched off: texting
 * callers isn't approved yet.
 */
function ChaseCard({ chase, onChange }: { chase: ApiChase; onChange: (chase: ApiChase) => void }) {
  const { reload } = useSettings()
  // Free creator access: paid add-ons aren't included (no switch, no Stripe call).
  const creator = useMode().dashboard?.billing.status === "creator"
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, flashSaved] = useSavedMark()
  const save = async (next: Partial<Pick<ApiChase, "on" | "reach" | "attempts" | "mode">>) => {
    setBusy(true)
    setError(null)
    const body = { on: chase.on, reach: chase.reach, attempts: chase.attempts, mode: chase.mode, ...next }
    try {
      const result = await api<{ chase: ApiChase }>("/api/app/chase", { method: "POST", body })
      onChange(result.chase)
      flashSaved()
      if (next.on !== undefined) toast.success(next.on ? "Chase is on." : "Chase is off.")
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "That didn’t save. Try again.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <SettingsCard id="chase" title="Chase" description={!creator && chase.available && chase.priceLine ? chase.priceLine : "Otto calls back callers who hang up before they’re helped."} action={saved}>
      {creator && !chase.on ? <p className="text-[15px] text-muted-foreground">{CREATOR_ADDON_NOTE}</p> : !chase.available ? <p className="text-[15px] text-muted-foreground">Not available on your plan yet.</p> : (
        <>
          {usesSheet()
            ? <AddOnInSheet page="chase" label="Call back callers Otto didn’t help" on={chase.on} onDone={() => void reload()}
                hint={chase.on ? "Hung up early, dropped, or under 15 seconds. Never emergencies or spam." : "Off: Otto doesn’t call anyone back."} />
            : <ToggleRow id="chaseOn" label="Call back callers Otto didn’t help" checked={chase.on} disabled={busy} onChange={(on) => void save({ on })}
                hint={chase.on ? "Hung up early, dropped, or under 15 seconds. Never emergencies or spam." : "Off: Otto doesn’t call anyone back."} />}
          {chase.on && (
            <div className="grid gap-5 border-t pt-4">
              <fieldset className="grid gap-2">
                <legend className="mb-1.5 text-[15px] font-medium">How to reach them</legend>
                <RadioGroup value={chase.reach} onValueChange={(value) => void save({ reach: value as ChaseReach })} className="gap-1" disabled={busy}>
                  {CHASE_REACH.map(([value, label]) => {
                    const allowed = chase.reachAllowed.includes(value)
                    return (
                      <label key={value} className={cn("flex min-h-11 items-start gap-3 py-1.5", allowed ? "cursor-pointer" : "cursor-not-allowed text-muted-foreground")}>
                        <RadioGroupItem value={value} disabled={!allowed} className="mt-0.5 size-5 bg-card" aria-describedby={allowed ? undefined : "chase-text-note"} />
                        <span className="text-[15px] font-medium">{label}</span>
                      </label>
                    )
                  })}
                </RadioGroup>
                <p id="chase-text-note" className="text-sm text-muted-foreground text-pretty">{chase.textNote}</p>
              </fieldset>
              <Field label="How many times should Otto try?" hint={chase.schedule}>
                <span className="block sm:max-w-60">
                  <NativeSelect value={String(chase.attempts)} disabled={busy} onChange={(event) => void save({ attempts: (chase.attemptChoices.find((value) => value === Number(event.target.value)) ?? 1) })}>
                    {chase.attemptChoices.map((value) => <option key={value} value={value}>{value === 1 ? "1 time" : `${value} times`}</option>)}
                  </NativeSelect>
                </span>
              </Field>
              <fieldset className="grid gap-2">
                <legend className="mb-1.5 text-[15px] font-medium">What Otto does on the call</legend>
                <RadioGroup value={chase.mode} onValueChange={(value) => void save({ mode: value as ChaseMode })} className="gap-1" disabled={busy}>
                  {CHASE_MODES.map(([value, label]) => (
                    <label key={value} className="flex min-h-11 cursor-pointer items-start gap-3 py-1.5">
                      <RadioGroupItem value={value} className="mt-0.5 size-5 bg-card" />
                      <span className="text-[15px] font-medium">{label}</span>
                    </label>
                  ))}
                </RadioGroup>
              </fieldset>
            </div>
          )}
          {busy && <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status"><Loader2 className="size-4 motion-safe:animate-spin" />Saving…</p>}
          {error && <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">{error}</p>}
        </>
      )}
    </SettingsCard>
  )
}

/**
 * What Otto does on a call, drawn as the call itself (walk 11-30: "make it visually look like a call flow coming
 * through"): every step in call order on one line, from pickup to your alert. Each step the owner can switch off
 * has its switch; a step switched off shows as skipped. Each switch saves at once with its own "Saved", like the
 * questions (walk 11-30: two save models on one page, and a switch lost on reload). Nothing here waits on Save.
 */
function CallStepsCard() {
  const { settings, text } = useSettings()
  // Live transfer shows only where it is turned on: never a switch that does nothing.
  const flow = callFlow(Boolean(settings.integrations.warmTransferAvailable))
  const greeting = text("greeting").trim()
  return (
    <SettingsCard id="call-steps" title="What Otto does on a call" description="Each call goes top to bottom. Switch a step off and Otto skips it.">
      <ol className="grid">
        {flow.map((node, index) => {
          const last = index === flow.length - 1
          // Steps between pickup and wrap-up are numbered in call order; the two ends get an icon.
          const number = <span className="tabular text-xs font-bold">{index}</span>
          if (node.kind === "switch") {
            return <StepSwitch key={node.key} row={node.row} last={last} icon={number} />
          }
          if (node.kind === "locked") {
            return (
              <FlowStep key={node.key} last={last} icon={number}>
                <div className="flex items-start justify-between gap-4">
                  <span className="grid min-w-0 gap-0.5">
                    <span className="text-[15px] font-medium text-balance">{node.label}</span>
                    <span className="text-sm text-muted-foreground text-pretty">{node.line}</span>
                  </span>
                  <span className="mt-0.5 inline-flex shrink-0 items-center gap-1.5 text-sm font-medium text-muted-foreground"><Lock aria-hidden className="size-4" />Always on</span>
                </div>
              </FlowStep>
            )
          }
          if (node.kind === "questions") {
            const count = savedQuestions(text("customQuestions")).length
            return (
              <FlowStep key={node.key} last={last} skipped={count === 0} icon={number}>
                <CallQuestions />
              </FlowStep>
            )
          }
          const start = node.key === "ring"
          return (
            <FlowStep key={node.key} last={last} tone={start || last ? "ends" : undefined} icon={start ? <PhoneIncoming className="size-3.5" /> : last ? <BellRing className="size-3.5" /> : number}>
              <span className="grid min-w-0 gap-0.5">
                <span className="text-[15px] font-medium">{node.label}</span>
                {node.key === "greeting" && greeting
                  ? <span className="grid justify-items-start text-sm text-muted-foreground text-pretty">“{greeting}”<Link to="/app/settings/business" className="inline-flex min-h-11 items-center font-semibold text-brand-ink underline underline-offset-4">Change greeting</Link></span>
                  : <span className="text-sm text-muted-foreground text-pretty">{node.line}</span>}
              </span>
            </FlowStep>
          )
        })}
      </ol>
      {/* Walk 12: ending a sales call can happen at any point, so it sits under the flow, not numbered on it. */}
      <div className="grid gap-3 border-t pt-4">
        <h4 className="text-[15px] font-semibold">Any time on the call</h4>
        <ul className="grid">
          {ANYTIME_STEPS.map((row) => <StepSwitch key={row.field} row={row} last icon={<PhoneOff className="size-3.5" />} />)}
        </ul>
      </div>
    </SettingsCard>
  )
}

/**
 * One call step's switch. It saves the moment it is flipped, on its own (every other field stays as last saved), and
 * shows "Saved" beside it. While the save is out the switch shows the new side; a refused save puts it back and says why.
 */
function StepSwitch({ row, last, icon }: { row: StepRow; last: boolean; icon: ReactNode }) {
  const { flag, saveField, settings } = useSettings()
  const [pending, setPending] = useState<boolean | null>(null)
  const [mark, flash] = useSavedMark()
  // What Otto has to work from: the saved lists (walk 12: area and prices on with nothing saved checked nothing).
  const saved = settings.values
  const content = { area: hasSaved(saved.serviceAreaTerms), prices: hasSaved(saved.priceSnippets), answers: hasSaved(saved.approvedKnowledge) }
  // The row as it will be once the save lands (the service-area row follows the address switch).
  const state = stepState(row, (field) => (field === row.field && pending !== null ? pending : flag(field)), content)
  const change = async (value: boolean) => {
    if (pending !== null) return
    setPending(value)
    const problem = await saveField(row.field, value)
    setPending(null)
    if (problem) toast.error(problem)
    else flash()
  }
  return (
    <FlowStep last={last} skipped={!state.checked} icon={icon}>
      <ToggleRow id={row.field} label={row.label} hint={state.hint} checked={state.checked} disabled={state.disabled} onChange={(value) => void change(value)}
        saved={<>{mark}{!state.checked ? <span className="text-xs font-semibold text-muted-foreground uppercase">Skipped</span> : state.needs?.badge ? <span className="text-xs font-semibold whitespace-nowrap text-amber-800 uppercase">{state.needs.badge}</span> : null}</>} />
      {state.needs && <NeedsLink needs={state.needs} />}
    </FlowStep>
  )
}

/** The link that fills in what a switch needs ("Add your cities"): under its row, outside the switch's label. */
function NeedsLink({ needs }: { needs: StepNeeds }) {
  return <Link to={needs.to} className="inline-flex min-h-11 w-fit items-center text-sm font-semibold text-brand-ink underline underline-offset-4">{needs.label}</Link>
}

/**
 * One step on the call line: a dot on the left joined to the next step by a line, the step on the right. A skipped
 * step has a hollow, dashed dot, a dashed line on to the next, and grey text, so it reads as passed over.
 */
function FlowStep({ icon, children, last, skipped, tone }: { icon: ReactNode; children: ReactNode; last: boolean; skipped?: boolean; tone?: "ends" }) {
  return (
    <li className="grid grid-cols-[2rem_minmax(0,1fr)] gap-x-3">
      <span aria-hidden className="relative flex justify-center">
        {!last && <span className={cn("absolute top-8 bottom-0 left-1/2 -translate-x-1/2 border-l-2", skipped ? "border-dashed border-muted-foreground/40" : "border-brand-ink/30")} />}
        <span className={cn("relative z-[1] mt-0.5 grid size-7 place-items-center rounded-full",
          skipped ? "border-2 border-dashed border-muted-foreground/50 bg-card text-muted-foreground"
            : tone === "ends" ? "bg-brand-yellow text-brand-ink" : "bg-brand-ink text-white")}>{icon}</span>
      </span>
      <div className={cn("min-w-0 pb-5", last && "pb-0", skipped && "[&_label>span:first-child]:text-muted-foreground")}>{children}</div>
    </li>
  )
}

/**
 * "Your questions" (walk 11-30: "question one still looks like an editable field"): each saved question is a line of
 * text with a pencil and a remove button. Add a question opens one box with Save and Cancel, and Save saves it right
 * away ("Saved"), not with the page's Save button. The server keeps its limits (3 questions, 80 characters each).
 */
function CallQuestions() {
  const { text, flag, settings, saveField } = useSettings()
  const max = settings.callSteps?.maxQuestions ?? MAX_QUESTIONS
  const maxLength = settings.callSteps?.maxQuestionLength ?? MAX_QUESTION_LENGTH
  const saved = savedQuestions(text("customQuestions"))
  // The row being typed: an index into the saved list (editing), or saved.length (adding). One at a time.
  const [editing, setEditing] = useState<number | null>(null)
  const [draft, setDraft] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [mark, flash] = useSavedMark()
  const open = (index: number) => { setEditing(index); setDraft(saved[index] ?? ""); setError(null) }
  const cancel = () => { setEditing(null); setDraft(""); setError(null) }
  const commit = async (next: string[], message: string) => {
    setBusy(true)
    const problem = await saveField("customQuestions", joinQuestions(next))
    setBusy(false)
    if (problem) { setError(problem); return false }
    flash()
    toast.success(message)
    return true
  }
  const saveDraft = async () => {
    if (editing === null || busy) return
    if (!draft.trim()) { setError("Type a question, or tap Cancel."); return }
    const tooLong = questionProblem(draft, maxLength)
    if (tooLong) { setError(tooLong); return }
    if (await commit(withQuestion(saved, editing, draft), editing >= saved.length ? "Question saved." : "Question changed.")) cancel()
  }
  const remove = async (index: number) => {
    if (busy) return
    if (await commit(saved.filter((_, at) => at !== index), "Question removed.") && editing !== null) cancel()
  }
  const editor = (index: number) => {
    const problem = error ?? questionProblem(draft, maxLength)
    return (
      <div className="grid gap-2">
        <label htmlFor="question-edit" className="text-[15px] font-medium">Question {index + 1}</label>
        <QuestionBox id="question-edit" value={draft} placeholder={index === 0 ? "Do you own or rent the home?" : "Is there a gate code?"} invalid={Boolean(problem)} describedBy="question-edit-help"
          onChange={(value) => { setDraft(value); setError(null) }} onEnter={() => void saveDraft()} />
        {problem
          ? <p id="question-edit-help" role="alert" className="text-sm font-medium text-red-700">{problem}</p>
          : <p id="question-edit-help" className="text-sm text-muted-foreground tabular-nums">{questionLength(draft)} of {maxLength} characters</p>}
        <div className="flex gap-2">
          <Button type="button" size="tap" className="min-w-28" disabled={busy} onClick={() => void saveDraft()}>{busy ? <Loader2 className="animate-spin" /> : <Check />}Save</Button>
          <Button type="button" size="tap" variant="ghost" disabled={busy} onClick={cancel}>Cancel</Button>
        </div>
      </div>
    )
  }
  return (
    <div className="grid gap-3">
      <div className="flex items-start justify-between gap-3">
        <span className="grid min-w-0 gap-0.5">
          <span className="text-[15px] font-medium">Your questions</span>
          <span className="text-sm text-muted-foreground text-pretty">{saved.length ? questionsLine(max, flag("stepAskAddress"), flag("stepOfferTimes")) : `None yet. ${questionsLine(max, flag("stepAskAddress"), flag("stepOfferTimes"))}`}</span>
        </span>
        <span className="shrink-0 pt-0.5">{mark}</span>
      </div>
      {saved.length > 0 && (
        <ol className="grid divide-y rounded-lg border bg-card">
          {saved.map((question, index) => (
            <li key={`${index}-${question}`} className="px-3 py-2">
              {editing === index ? editor(index) : (
                <div className="flex items-center gap-2">
                  <span className="tabular w-5 shrink-0 text-sm font-semibold text-muted-foreground">{index + 1}.</span>
                  <span className="min-w-0 flex-1 text-[15px] break-words">{question}</span>
                  <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 text-muted-foreground" aria-label={`Edit question ${index + 1}`} disabled={busy || editing !== null} onClick={() => open(index)}><Pencil className="size-4.5" /></Button>
                  <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 text-muted-foreground" aria-label={`Remove question ${index + 1}`} disabled={busy || editing !== null} onClick={() => void remove(index)}><X className="size-5" /></Button>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
      {editing !== null && editing >= saved.length && <div className="rounded-lg border bg-card px-3 py-3">{editor(saved.length)}</div>}
      {editing === null && (saved.length < max
        ? <Button type="button" variant="outline" size="tap" className={actionClass} disabled={busy} onClick={() => open(saved.length)}><Plus />Add a question</Button>
        : <p className="text-sm text-muted-foreground">That’s all {max}. Remove one to add another.</p>)}
    </div>
  )
}

/**
 * One question: a box that grows with its text, so the whole question shows on a phone (two lines to start there,
 * one on a computer). Styled like the page's other fields. A question is one line: Enter adds no line break, and a
 * pasted one becomes a space.
 */
function QuestionBox({ id, value, onChange, placeholder, invalid, describedBy, className, onEnter }: { id: string; value: string; onChange: (value: string) => void; placeholder?: string | undefined; invalid: boolean; describedBy: string; className?: string; onEnter?: () => void }) {
  const box = useRef<HTMLTextAreaElement>(null)
  // Fit the height to the text on every change and when the box's width changes (not every browser sizes a text box to its content).
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const fit = () => {
      el.style.height = "auto"
      el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`
    }
    fit()
    if (typeof ResizeObserver === "undefined") return
    let width = el.clientWidth
    const observer = new ResizeObserver(() => { if (el.clientWidth !== width) { width = el.clientWidth; fit() } })
    observer.observe(el)
    return () => observer.disconnect()
  }, [value])
  return (
    <Textarea ref={box} id={id} rows={1} value={value} placeholder={placeholder} enterKeyHint="done" aria-invalid={invalid ? true : undefined} aria-describedby={describedBy}
      className={cn(areaClass, "min-h-[4.5rem] resize-none overflow-hidden py-2.5 sm:min-h-12", className)}
      onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); onEnter?.() } }}
      onChange={(event) => onChange(event.target.value.replace(/[\r\n]+/g, " "))} />
  )
}

function EmergenciesSection() {
  const { text, set, settings } = useSettings()
  const catalog = settings.catalog
  const choices = catalog?.emergencies ?? []
  const alwaysOn = catalog?.alwaysOnWords ?? []
  const picks = usePicks(text("emergencyKeywords"), String(settings.values.emergencyKeywords ?? ""), (value) => splitEmergencies(value, choices, alwaysOn), (value) => joinEmergencies(value, choices), (value) => set("emergencyKeywords", value))
  const trades = splitServices(text("serviceCategories"), catalog?.trades ?? []).picked
  const shown = emergencyChoicesFor(choices, trades, picks.picked)
  const level = urgencyChoice(Number(text("emergencyThreshold")))
  return (
    <SettingsCard title="Emergencies" description="Otto puts these calls at the top of Calls and alerts you right away.">
      <TickGrid legend="What counts as an emergency" options={shown} picked={picks.picked} onChange={picks.setPicked}>
        <label className="flex min-h-11 cursor-pointer items-center gap-3 text-[15px]">
          <Checkbox className="size-5 bg-card" checked={picks.otherOpen} onCheckedChange={(on) => picks.setOtherOpen(on === true)} />
          <span>Other</span>
        </label>
      </TickGrid>
      {picks.otherOpen && (
        <Field label="Other emergency words" hint="Words a caller would say, like “basement flooding”. Separate with commas.">
          <Input className={fieldClass} value={picks.otherText} onChange={(event) => picks.setOther(event.target.value)} placeholder="basement flooding" />
        </Field>
      )}
      {catalog?.alwaysOnLine && <p className="text-sm text-muted-foreground">{catalog.alwaysOnLine}</p>}
      <div className="border-t pt-4"><fieldset className="grid gap-2">
        <legend className="mb-1.5 text-[15px] font-medium">For everything else, flag</legend>
        <RadioGroup value={String(level)} onValueChange={(value) => set("emergencyThreshold", value)} className="gap-1">
          {URGENCY.map(([value, label, line]) => (
            <label key={value} className="flex min-h-11 cursor-pointer items-start gap-3 py-1.5">
              <RadioGroupItem value={String(value)} className="mt-0.5 size-5 bg-card" />
              <span className="grid gap-0.5"><span className="text-[15px] font-medium">{label}</span><span className="text-sm text-muted-foreground">{line}</span></span>
            </label>
          ))}
        </RadioGroup>
      </fieldset></div>
      {/* Walk 12: the phone call for an emergency sits here with the other emergency choices, not in Alerts. Only
          where the server can place the call: never a switch that does nothing (walk 11-30). */}
      {settings.urgentCalls?.available && <EmergencyCallSwitch />}
    </SettingsCard>
  )
}

/**
 * "Want a phone call too?": the automated emergency call to the owner's mobile. Saved on its own, right away (it
 * records or withdraws the owner's consent), with "Saved" beside it. Needs a mobile on file, which lives in Alerts.
 */
function EmergencyCallSwitch() {
  const { settings, urgentBusy, toggleUrgentCalls } = useSettings()
  const [saved, flashSaved] = useSavedMark()
  const urgent = settings.urgentCalls
  if (!urgent) return null
  const mobile = settings.integrations.ownerPhoneConfigured
  return (
    <div id="emergency-calls" className="grid scroll-mt-24 gap-2 border-t pt-4">
      {/* Walk 13: one plain line (the long disclaimer read as unnecessary); the switch is the owner's consent, recorded
          under the server's wording version for exactly this line. */}
      <ToggleRow id="urgentCalls" label="Call me about emergencies" checked={urgent.on} disabled={urgentBusy || (!mobile && !urgent.on)} saved={saved}
        hint={<>
          {urgent.disclosure}
          {/* The mobile is the business number and sends every call to Otto, so a call to it would ring Otto, not the
              owner. Walk 13: said as what happens and the one fix, never as a pending state. */}
          {urgent.on && urgent.held && <span className="mt-1 block font-medium text-amber-900">Your mobile sends every call to Otto, so Otto can’t ring it. You get an alert and an email instead. To get the call, pick Ring my phone first.</span>}
        </>}
        onChange={(on) => void toggleUrgentCalls(on).then((ok) => { if (ok) flashSaved() })} />
      {!mobile && <Link to="/app/settings/alerts" className="inline-flex min-h-11 w-fit items-center text-sm font-semibold underline underline-offset-4">Add your mobile in Alerts first</Link>}
    </div>
  )
}

/**
 * "Ring my phone first", in what the owner gets: the GSM forwarding timer (about 6 s a ring, 5–30 s). Verizon's
 * timer is fixed, and in "every call" mode the phone never rings, so both show it locked with the reason.
 */
function RingFirstField({ rings, onChange, family, confirmed, edited }: { rings: number; onChange: (value: string) => void; family: string | null; confirmed: boolean; edited: boolean }) {
  const verizon = family === "verizon"
  const choices = ringChoicesWith(rings)
  // "After you save" only while there is an unsaved change: once saved, the box below says what's left (walk 12).
  const hint = verizon ? VERIZON_RING_LINE
    : family === "gsm" && confirmed && edited ? "After you save, dial the new code once to apply it."
    : family === "office" ? "For an office line, set the ring time in your phone company’s website or app."
    : undefined
  return (
    <Field label="Ring time" hint={hint}>
      {verizon ? (
        <NativeSelect className="disabled:cursor-not-allowed disabled:opacity-70" disabled value="verizon" onChange={() => undefined}><option value="verizon">About 30 seconds (Verizon)</option></NativeSelect>
      ) : (
        <NativeSelect name="answerAfterRings" value={String(choices.find((choice) => choice.rings === rings)?.rings ?? 2)} onChange={(event) => onChange(event.target.value)}>
          {choices.map((choice) => <option key={choice.rings} value={String(choice.rings)}>{choice.label}</option>)}
        </NativeSelect>
      )}
    </Field>
  )
}

/* ---------------------------------------------------------------- Your offerings and prices */

interface PairWords {
  name: string
  /** What each half is called, for the boxes and screen readers. */
  columns: [string, string]
  /** A sample: shown (marked Sample) when the list is empty, filled in by "Fill in an example", and as placeholders. */
  example: [string, string]
  addLabel: string
  /** "Price saved." */
  savedToast: string
  empty: string
  /**
   * Offerings (walk 12): the second half is a price plus optional notes ("plus parts"), saved as one text after the
   * price (lib/offerings), so the saved shape stays {label, text}. The notes box's label and sample.
   */
  notes?: { label: string; example: string }
  /** Fill from your website: an offering the site gives no price for opens the boxes with its name, for the owner's price. */
  prefill?: { id: number; label: string; notes: string } | null
}

const parsePairs = (value: string): Array<[string, string]> => value.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
  const [first = "", ...rest] = line.split(":")
  return [first.trim(), rest.join(":").trim()]
})
const joinPairs = (list: Array<[string, string]>) => list.filter(([left, right]) => left.trim() && right.trim()).map(([left, right]) => `${left.trim()}: ${right.trim()}`).join("\n")

/**
 * Prices and answers (walk 11-30: "I need it to either tell me that it was saved... or I need a save button there"):
 * each saved line is text with a pencil and a remove button. Add opens the boxes with Save and Cancel, and Save saves
 * that line right away ("Saved"), not with the page's Save button. An empty list shows a sample, marked as one, that
 * "Fill in an example" puts in the boxes for the owner to change (walk 12: "why is a service call price an example?").
 */
function SavedPairs({ name, columns, example, addLabel, savedToast, empty, notes, prefill }: PairWords) {
  const { text, saveField } = useSettings()
  const saved = parsePairs(text(name))
  const [editing, setEditing] = useState<number | null>(null)
  const [draft, setDraft] = useState<[string, string]>(["", ""])
  const [draftNotes, setDraftNotes] = useState("")
  // The sample was filled in: the boxes say so until the owner changes them.
  const [sample, setSample] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [mark, flash] = useSavedMark()
  const open = (index: number, start?: { pair: [string, string]; notes?: string; fromSite?: boolean }) => {
    const pair = start?.pair ?? saved[index] ?? ["", ""]
    // An offering's saved words split back into its price and notes boxes.
    const parts = notes && !start ? splitPrice(pair[1]) : { price: pair[1], notes: start?.notes ?? "" }
    setEditing(index); setDraft([pair[0], notes ? parts.price : pair[1]]); setDraftNotes(notes ? parts.notes : ""); setSample(Boolean(start) && !start?.fromSite); setError(null)
  }
  // A suggestion from the website with no price: its name (and notes) in new boxes, waiting for the owner's price.
  useEffect(() => {
    if (prefill) open(saved.length, { pair: [prefill.label, ""], notes: prefill.notes, fromSite: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill?.id])
  const cancel = () => { setEditing(null); setDraft(["", ""]); setDraftNotes(""); setSample(false); setError(null) }
  const commit = async (next: Array<[string, string]>, message: string) => {
    setBusy(true)
    const problem = await saveField(name, joinPairs(next))
    setBusy(false)
    if (problem) { setError(problem); toast.error(problem); return false }
    flash()
    toast.success(message)
    return true
  }
  const saveDraft = async () => {
    if (editing === null || busy) return
    if (!draft[0].trim() || !draft[1].trim()) { setError(`Fill in both: ${columns[0].toLowerCase()} and ${columns[1].toLowerCase()}.`); return }
    // The sample is never saved as it is: it would become a real price Otto quotes.
    if (sample) { setError("That’s the sample. Change it to yours first."); return }
    const next = [...saved]
    const words: [string, string] = notes ? [draft[0], priceTextFor(saved[editing]?.[1] ?? null, draft[1], draftNotes)] : draft
    if (editing >= next.length) next.push(words)
    else next[editing] = words
    if (await commit(next, savedToast)) cancel()
  }
  const remove = async (index: number) => {
    if (busy) return
    await commit(saved.filter((_, at) => at !== index), "Removed.")
  }
  const edit = (change: () => void) => { change(); setSample(false); setError(null) }
  const onEnter = (event: React.KeyboardEvent) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void saveDraft() } }
  // Offerings: name, price and notes in a row on a computer. Answers: topic and answer.
  const grid = notes ? "sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,2fr)]" : "sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
  const editor = () => (
    <div className="grid gap-3">
      {sample && <p role="status" className="rounded-md bg-accent px-3 py-2 text-sm text-accent-foreground">This is a sample. Change it to yours, then tap Save.</p>}
      <div className={cn("grid gap-3", grid)}>
        <Field label={columns[0]}><Input className={fieldClass} placeholder={example[0]} value={draft[0]} autoFocus onChange={(event) => edit(() => setDraft([event.target.value.replace(/:/g, ""), draft[1]]))} /></Field>
        <Field label={columns[1]}><Input className={fieldClass} placeholder={example[1]} value={draft[1]} onChange={(event) => edit(() => setDraft([draft[0], event.target.value]))} onKeyDown={onEnter} /></Field>
        {notes && <Field label={notes.label}><Input className={fieldClass} placeholder={notes.example} value={draftNotes} onChange={(event) => edit(() => setDraftNotes(event.target.value))} onKeyDown={onEnter} /></Field>}
      </div>
      {error && <p role="alert" className="text-sm font-medium text-red-700">{error}</p>}
      <div className="flex gap-2">
        <Button type="button" size="tap" className="min-w-28" disabled={busy} onClick={() => void saveDraft()}>{busy ? <Loader2 className="animate-spin" /> : <Check />}Save</Button>
        <Button type="button" size="tap" variant="ghost" disabled={busy} onClick={cancel}>Cancel</Button>
      </div>
    </div>
  )
  // One saved row (or the sample): an offering reads name, price, notes; an answer reads topic, answer.
  const cells = (left: string, right: string) => {
    if (!notes) return <><span className="text-[15px] font-semibold break-words">{left}</span><span className="text-[15px] break-words text-foreground/85">{right}</span></>
    const parts = splitPrice(right)
    return (
      <>
        <span className="text-[15px] font-semibold break-words">{left}</span>
        <span className="tabular text-[15px] font-medium break-words">{parts.price}</span>
        {parts.notes ? <span className="text-[15px] break-words text-muted-foreground">{parts.notes}</span> : <span aria-hidden className="hidden sm:block" />}
      </>
    )
  }
  return (
    <div className="grid gap-3">
      {saved.length > 0 ? (
        <ul className="grid divide-y rounded-lg border bg-card">
          {saved.map(([left, right], index) => (
            <li key={`${index}-${left}`} className="px-3 py-2">
              {editing === index ? <div className="py-1">{editor()}</div> : (
                <div className="flex items-center gap-2">
                  <span className={cn("grid min-w-0 flex-1 gap-0.5 sm:gap-3", grid)}>{cells(left, right)}</span>
                  <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 text-muted-foreground" aria-label={`Edit ${left}`} disabled={busy || editing !== null} onClick={() => open(index)}><Pencil className="size-4.5" /></Button>
                  <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 text-muted-foreground" aria-label={`Remove ${left}`} disabled={busy || editing !== null} onClick={() => void remove(index)}><X className="size-5" /></Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : editing === null && (
        <div className="grid gap-2 rounded-lg border border-dashed bg-card/60 px-3 py-3">
          <p className="text-[15px] text-muted-foreground">{empty}</p>
          <div className="grid gap-1 rounded-md bg-secondary px-3 py-2">
            <span className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Sample</span>
            <p className={cn("grid gap-0.5 text-[15px] sm:gap-3", grid)}>{cells(example[0], notes ? joinPrice(example[1], notes.example) : example[1])}</p>
          </div>
          <Button type="button" size="tap" variant="outline" className={cn(actionClass, "bg-card")} onClick={() => open(0, { pair: example, notes: notes?.example })}>Fill in an example</Button>
        </div>
      )}
      {editing !== null && editing >= saved.length && <div className="rounded-lg border bg-card px-3 py-3">{editor()}</div>}
      <div className="flex flex-wrap items-center gap-3">
        {editing === null && <Button type="button" variant="outline" size="tap" className={actionClass} disabled={busy} onClick={() => open(saved.length)}><Plus />{addLabel}</Button>}
        {mark}
      </div>
    </div>
  )
}

/** One line of what a caller says and what Otto says back, so the owner sees when a row comes into play. */
function CallerExample({ caller, otto }: { caller: string; otto: string }) {
  return (
    <p className="grid gap-1 rounded-lg bg-secondary/70 px-3 py-2.5 text-[15px]">
      <span><span className="font-semibold">Caller:</span> “{caller}”</span>
      <span><span className="font-semibold">Otto:</span> “{otto}”</span>
    </p>
  )
}

/**
 * Fill from your website (walk 13: "let them put in their website so we can go scrape content from their website to
 * see what their prices and offerings might be and pre-fill some"): the owner's website in, suggested offerings and
 * answers out. Each one is added or skipped (or Add all); nothing saves until the owner adds it, through the same save
 * as the lists below. An offering the site gives no price for opens the Add boxes for the owner's price.
 */
function WebsiteFill({ onNeedsPrice }: { onNeedsPrice: (row: SuggestionRow) => void }) {
  const { text, saveField } = useSettings()
  const [site, setSite] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [rows, setRows] = useState<SuggestionRow[] | null>(null)
  const [saving, setSaving] = useState(false)
  const read = async () => {
    if (busy) return
    if (!site.trim()) { setError("Enter your website, like yourshop.com."); return }
    setBusy(true); setError(null)
    try {
      const reply = await api<WebsiteSuggestionsReply>("/api/app/website-suggestions", { method: "POST", body: { url: site.trim() } })
      if (!reply.available) { setRows(null); setError(reply.message); return }
      setRows(suggestionRows(reply, text("priceSnippets"), text("approvedKnowledge")))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "That didn’t work. Please try again.")
    } finally {
      setBusy(false)
    }
  }
  // Saved since (by Add, or by hand below): a waiting row whose name is on its own list now reads Added.
  const namesIn = (field: string) => new Set(text(field).split("\n").map((line) => line.split(":")[0]!.trim().toLowerCase()))
  const savedNames = { offering: namesIn("priceSnippets"), answer: namesIn("approvedKnowledge") }
  const shown = (rows ?? []).filter((row) => row.state !== "skipped").map((row) => (row.state === "new" && savedNames[row.kind].has(row.label.trim().toLowerCase()) ? { ...row, state: "added" as const } : row))
  const add = async (adding: SuggestionRow[]) => {
    if (saving || adding.length === 0) return
    setSaving(true)
    let added: string[] = []
    let full = false
    for (const [kind, field] of [["offering", "priceSnippets"], ["answer", "approvedKnowledge"]] as const) {
      const some = adding.filter((row) => row.kind === kind)
      if (some.length === 0) continue
      const next = withRows(text(field), some)
      full ||= next.full
      if (next.added.length === 0) continue
      const problem = await saveField(field, next.text)
      if (problem) { toast.error(problem); break }
      added = [...added, ...next.added.map((row) => row.key)]
    }
    setSaving(false)
    if (added.length > 0) {
      setRows((current) => current && markRows(current, added, "added"))
      toast.success(added.length === 1 ? "Added." : `Added ${added.length}.`)
    }
    if (full) toast.error("Your list holds 50. Remove some to add more.")
  }
  const waiting = addAllRows(shown)
  const group = (kind: SuggestionRow["kind"], title: string) => {
    const list = shown.filter((row) => row.kind === kind)
    if (list.length === 0) return null
    return (
      <div className="grid gap-1.5">
        <h4 className="text-sm font-semibold text-muted-foreground">{title}</h4>
        <ul className="grid divide-y rounded-lg border bg-card">
          {list.map((row) => (
            <li key={row.key} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
              <span className="grid min-w-0 flex-1 basis-56 gap-0.5">
                <span className="text-[15px] font-semibold break-words">{row.label}</span>
                {row.kind === "offering"
                  ? <span className="text-[15px] break-words">{row.price ? <span className="tabular font-medium">{row.price}</span> : <span className="text-muted-foreground">No price on your site</span>}{row.note && <span className="text-muted-foreground">{` · ${row.note}`}</span>}</span>
                  : <span className="text-[15px] break-words text-foreground/85">{row.text}</span>}
              </span>
              {row.state === "new" ? (
                <span className="flex shrink-0 gap-2">
                  {addable(row)
                    ? <Button type="button" size="tap" variant="outline" className="h-11 px-3" disabled={saving} aria-label={`Add ${row.label}`} onClick={() => void add([row])}><Plus />Add</Button>
                    : <Button type="button" size="tap" variant="outline" className="h-11 px-3" disabled={saving} aria-label={`Add a price for ${row.label}`} onClick={() => onNeedsPrice(row)}><Plus />Add price</Button>}
                  <Button type="button" size="tap" variant="ghost" className="h-11 px-3 text-muted-foreground" disabled={saving} aria-label={`Skip ${row.label}`} onClick={() => setRows((current) => current && markRows(current, [row.key], "skipped"))}>Skip</Button>
                </span>
              ) : (
                <span className="inline-flex min-h-11 shrink-0 items-center gap-1.5 text-sm font-medium text-muted-foreground"><Check className="size-4" />{row.state === "added" ? "Added" : "On your list"}</span>
              )}
            </li>
          ))}
        </ul>
      </div>
    )
  }
  return (
    <SettingsCard title="Fill from your website" description="We read your site and suggest offerings and answers. You pick what to add.">
      <form className="flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={(event) => { event.preventDefault(); void read() }}>
        <Field label="Your website" className="flex-1" error={error}>
          <Input type="text" inputMode="url" autoComplete="url" spellCheck={false} autoCapitalize="none" className={fieldClass} placeholder="yourshop.com" value={site} aria-invalid={Boolean(error)} onChange={(event) => { setSite(event.target.value); setError(null) }} />
        </Field>
        <Button type="submit" size="tap" variant="outline" className={cn(actionClass, "sm:w-auto sm:self-start sm:mt-[30px]")} disabled={busy}>{busy ? <Loader2 className="animate-spin" /> : null}{busy ? "Reading your site…" : "Fill from website"}</Button>
      </form>
      {rows && (shown.length === 0
        ? <p role="status" className="text-[15px] text-muted-foreground">No offerings or answers found on that site. Add them below.</p>
        : (
          <div className="grid gap-3" role="region" aria-label="Suggestions from your website">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p role="status" className="text-[15px] text-muted-foreground">{waiting.length > 0 ? "Check each one. Prices are only ones your site shows." : shown.some((row) => row.state === "new") ? "Add a price, or skip it." : "All done. Change any of them below."}</p>
              {waiting.length > 1 && <Button type="button" size="tap" className="h-11 px-3" disabled={saving} onClick={() => void add(waiting)}>{saving ? <Loader2 className="animate-spin" /> : <Check />}Add all ({waiting.length})</Button>}
            </div>
            {group("offering", "Offerings")}
            {group("answer", "Answers to common questions")}
          </div>
        ))}
    </SettingsCard>
  )
}

export function AnswersSection() {
  const { flag, text, settings } = useSettings()
  // Fill from your website: an offering with no price on the site opens the Add boxes below for the owner's price.
  const [priceFor, setPriceFor] = useState<{ id: number; label: string; notes: string } | null>(null)
  // "Add answers" on How calls are answered lands on the answers.
  const { hash } = useLocation()
  useEffect(() => { if (hash === "#answers") requestAnimationFrame(() => document.getElementById("answers")?.scrollIntoView({ block: "start" })) }, [hash])
  // The sample offering fits the shop's trade (a heating shop never sees a drain cleaning price).
  const sample = offeringSample(splitServices(text("serviceCategories"), settings.catalog?.trades ?? []).picked)
  return (
    <>
      <WebsiteFill onNeedsPrice={(row) => setPriceFor((current) => ({ id: (current?.id ?? 0) + 1, label: row.label, notes: row.note }))} />
      <SettingsCard title="Offerings" description="Otto quotes these word for word when a caller asks. It never makes a price up.">
        <CallerExample caller={sample.ask} otto={joinPrice(sample.price, sample.notes)} />
        {!flag("stepQuotePrices") && <OffNote>Otto isn’t giving prices right now.</OffNote>}
        <SavedPairs name="priceSnippets" columns={["Offering", "Price"]} example={[sample.name, sample.price]} notes={{ label: "Notes (optional)", example: sample.notes }} addLabel="Add an offering" savedToast="Offering saved." empty="No offerings yet. Without a price, Otto takes a message." prefill={priceFor} />
      </SettingsCard>
      <SettingsCard id="answers" title="Answers to common questions" description="When a caller asks about one of these topics, Otto says your answer. Anything else, Otto takes a message.">
        <CallerExample caller="Do you work on Trane?" otto="We service all major brands." />
        {!flag("stepAnswerQuestions") && <OffNote>Otto isn’t answering questions right now.</OffNote>}
        <SavedPairs name="approvedKnowledge" columns={["Topic", "What Otto says"]} example={["Brands", "We service all major brands."]} addLabel="Add an answer" savedToast="Answer saved." empty="No answers yet. Add the questions callers ask most, like brands, warranty or payment." />
      </SettingsCard>
    </>
  )
}

/** The call step that uses this list is switched off: say so, with the way back to it. */
function OffNote({ children }: { children: ReactNode }) {
  return (
    <p className="flex flex-wrap items-center gap-x-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
      <span>{children}</span>
      <Link to="/app/settings/answering#call-steps" className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4">Turn it on</Link>
    </p>
  )
}

/**
 * Call recordings, a paid add-on: one switch, the price in plain words. On adds it to the plan and Otto starts every
 * greeting with "calls are recorded"; off takes it off the plan and stops recording at once.
 */
/**
 * A paid add-on in the iPhone app: its state and a button out to callotto.co in Safari, never a switch that charges
 * the card from inside the app (Apple allows a link out to buy, not an in-app charge; walk 12-02, phase 3). Changes
 * made there show here when the owner comes back.
 */
/**
 * Opens Plan and billing or an add-on outside the app (lib/handoff.ts): in Safari, the page is refreshed when the
 * owner comes back (by its return link or by hand); on build 2, when its sheet closes.
 */
function useBillingOpener(page: SheetPage, onDone: () => void, failed: string) {
  const [busy, setBusy] = useState(false)
  useMoneyReturns("billing", { onReturn: onDone, onResume: onDone })
  const open = async () => {
    setBusy(true)
    try {
      const opened = await openMoneyPage(page)
      if (opened.via === "sheet") onDone()
    } catch (problem) {
      toast.error(problem instanceof Error ? problem.message : failed)
    } finally {
      setBusy(false)
    }
  }
  return { busy, open }
}

function AddOnInSheet({ page, label, on, hint, onDone }: { page: SheetPage; label: string; on: boolean; hint: string; onDone: () => void }) {
  const { busy, open: manage } = useBillingOpener(page, onDone, "That didn’t open. Please try again.")
  return (
    <div className="grid gap-3">
      <div className="flex min-h-11 items-center justify-between gap-3">
        <span className="text-[15px] font-medium">{label}</span>
        <span className={cn("rounded-full px-2.5 py-0.5 text-sm font-semibold", on ? "bg-emerald-50 text-emerald-800" : "bg-secondary text-muted-foreground")}>{on ? "On" : "Off"}</span>
      </div>
      <p className="-mt-2 text-sm text-muted-foreground text-pretty">{hint}</p>
      <Button size="tap" variant="outline" className={actionClass} disabled={busy} onClick={() => void manage()}>
        {busy ? <Loader2 className="motion-safe:animate-spin" /> : <ExternalLink />}Manage add-ons
      </Button>
    </div>
  )
}

/**
 * The iPhone app's billing sheet for one add-on (pages/sheet.tsx): that add-on's card alone, with its real switch (the
 * sheet is the web, where add-ons are changed), saved at once like everywhere else.
 */
export function AddOnSheetSection({ page }: { page: "chase" | "recordings" }) {
  const { settings, patchSettings } = useSettings()
  if (page === "chase") {
    return settings.chase
      ? <ChaseCard chase={settings.chase} onChange={(chase) => patchSettings((current) => ({ ...current, chase }))} />
      : <p className="py-4 text-[15px] text-muted-foreground">Chase isn’t available on your plan yet.</p>
  }
  return recordingsCardShown(settings.recordings)
    ? <CallRecordingsCard recordings={settings.recordings} onChange={(recordings) => patchSettings((current) => ({ ...current, recordings }))} />
    : <p className="py-4 text-[15px] text-muted-foreground">Call recordings aren’t available on your plan yet.</p>
}

function CallRecordingsCard({ recordings, onChange }: { recordings: ApiRecordings; onChange: (recordings: ApiRecordings) => void }) {
  const { reload } = useSettings()
  // Free creator access: paid add-ons aren't included (no switch, no Stripe call).
  const creator = useMode().dashboard?.billing.status === "creator"
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, flashSaved] = useSavedMark()
  const price = `$${(recordings.priceCents / 100).toFixed(recordings.priceCents % 100 ? 2 : 0)}`
  const toggle = async (on: boolean) => {
    setBusy(true)
    setError(null)
    try {
      const result = await api<{ recordings: ApiRecordings }>("/api/app/recordings", { method: "POST", body: { on } })
      onChange(result.recordings)
      flashSaved()
      toast.success(on ? "Call recordings are on." : "Call recordings are off.")
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "That didn’t go through. Try again.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <SettingsCard id="call-recordings" title="Call recordings" description={creator && !recordings.on ? CREATOR_ADDON_NOTE : `${price} a month, added to your plan. Turn it off anytime.`}>
      {creator && !recordings.on ? null : usesSheet()
        ? <AddOnInSheet page="recordings" label="Record calls" on={recordings.on} onDone={() => void reload()}
            hint={recordings.on ? `Otto’s greeting says “calls are recorded.” Recordings are kept for ${recordings.keepDays} days.` : "Off: no call is recorded."} />
        : <ToggleRow id="callRecordings" label="Record calls" checked={recordings.on} disabled={recordingsSwitchDisabled(recordings, busy)} saved={saved}
            hint={recordings.on ? `Otto’s greeting says “calls are recorded.” Recordings are kept for ${recordings.keepDays} days.` : "Off: no call is recorded."}
            onChange={(on) => void toggle(on)} />}
      {busy && <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status"><Loader2 className="size-4 motion-safe:animate-spin" />Saving…</p>}
      {error && <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">{error}</p>}
    </SettingsCard>
  )
}

/* ---------------------------------------------------------------- Alerts */

export function AlertsSection() {
  const { text, flag, set, bind, settings, patchSettings } = useSettings()
  const { reload: reloadDashboard } = useMode()
  const { integrations: i } = settings
  const { hash } = useLocation()
  // Texts: kept here (not in the form), so turning them on never throws away an unsaved edit on this page.
  const [texts, setTexts] = useState<NonNullable<ApiSettings["texts"]>>(settings.texts ?? { live: false, on: false, mobile: i.ownerPhoneMasked ?? null })
  useEffect(() => { if (settings.texts) setTexts(settings.texts) }, [settings.texts])
  const [textsBusy, setTextsBusy] = useState(false)
  const [textsError, setTextsError] = useState<string | null>(null)
  const [textsSaved, flashTextsSaved] = useSavedMark()
  const mobile = texts.mobile ?? i.ownerPhoneMasked ?? null
  // Sent here from the card step: the card waits until there is a mobile on file.
  const [params] = useSearchParams()
  const needsMobileForCard = params.get("mobile") === "required"
  const [editingMobile, setEditingMobile] = useState(!mobile)
  useEffect(() => { setEditingMobile(!i.ownerPhoneMasked) }, [i.ownerPhoneMasked])
  // "Turn on" from the banner lands on the consent box.
  useEffect(() => { if (hash === "#texts") requestAnimationFrame(() => document.getElementById("texts")?.scrollIntoView({ block: "start" })) }, [hash])
  const toggleTexts = async (on: boolean) => {
    const typed = text("ownerPhone").trim()
    setTextsError(null)
    if (on && !mobile && !typed) {
      setTextsError("Add your mobile number above first.")
      setEditingMobile(true)
      requestAnimationFrame(() => document.getElementById("owner-phone")?.focus())
      return
    }
    setTextsBusy(true)
    // The box shows the tap at once; it goes back if the server says no.
    const before = texts
    setTexts({ ...texts, on })
    try {
      const result = await api<{ texts: NonNullable<ApiSettings["texts"]> }>("/api/app/alerts/texts", { method: "POST", body: { on, ...(on && typed ? { phone: typed } : {}) } })
      setTexts(result.texts)
      // The saved settings learn it too, so another settings page and back (and the Settings list) show it.
      patchSettings((current) => ({
        ...current,
        texts: result.texts,
        integrations: { ...current.integrations, ownerPhoneConfigured: current.integrations.ownerPhoneConfigured || Boolean(result.texts.mobile), ownerPhoneMasked: result.texts.mobile ?? current.integrations.ownerPhoneMasked ?? null },
      }))
      if (on && typed) { set("ownerPhone", ""); setEditingMobile(false) }
      await reloadDashboard()
      flashTextsSaved()
      toast.success(on ? (result.texts.live ? "Text alerts are on." : "Saved. Texts start as soon as texting turns on.") : "Text alerts are off.")
    } catch (error) {
      setTexts(before)
      setTextsError(error instanceof Error ? error.message : "That didn’t change. Please try again.")
    } finally {
      setTextsBusy(false)
    }
  }
  // The text switches work once the owner ticked the box; before texting turns on, their picks wait.
  const switchHint = (on: string) => (!texts.on ? "Tap the box above first." : on)
  // Each new call by text (once ticked) and by email: one switch on the server (ownerRealtimeSmsEnabled).
  const eachCall = flag("ownerRealtimeSmsEnabled")
  const urgent = settings.urgentCalls
  return (
    <>
      <SettingsCard title="Your mobile">
        {needsMobileForCard && (i.ownerPhoneConfigured
          ? <Link to="/app/start" className="inline-flex min-h-11 w-fit items-center text-[15px] font-semibold underline underline-offset-4">Continue to your card</Link>
          : <p role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-950">Add your mobile number first, then add your card.</p>)}
        {mobile && !editingMobile ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="grid gap-0.5">
              <span className="text-[15px] font-medium">Mobile number</span>
              <strong className="tabular text-[17px] font-semibold">{mobile}</strong>
              <span className="text-sm text-muted-foreground">{texts.on ? "Emergency calls and texts come here." : "Emergency calls come here."}</span>
            </div>
            <Button type="button" size="tap" variant="outline" onClick={() => { setEditingMobile(true); requestAnimationFrame(() => document.getElementById("owner-phone")?.focus()) }}>Change</Button>
          </div>
        ) : (
          <Field label="Mobile number" hint={texts.on ? "Emergency calls and texts come here." : "Emergency calls come here."}>
            <Input id="owner-phone" type="tel" inputMode="tel" autoComplete="tel" className={fieldClass} placeholder="(555) 555-0100" {...bind("ownerPhone")} />
          </Field>
        )}
        {mobile && editingMobile && <button type="button" className="-mt-2 inline-flex min-h-11 w-fit items-center text-sm font-semibold underline underline-offset-4" onClick={() => { set("ownerPhone", ""); setEditingMobile(false) }}>Keep {mobile}</button>}
        {/* Walk 12: the emergency phone call's switch moved to How calls are answered, next to the emergency choices. */}
        {urgent?.available && (
          <Link to="/app/settings/answering#emergency-calls" className="group flex min-h-12 items-center justify-between gap-3 border-t pt-3 text-[15px]">
            <span className="grid"><strong className="font-semibold group-hover:underline">Emergency calls</strong><span className="text-sm text-muted-foreground">{urgent.on ? "On" : "Off"}. Change it in How calls are answered.</span></span>
            <ChevronRight className="size-5 shrink-0 text-muted-foreground" />
          </Link>
        )}
      </SettingsCard>
      {settings.backup?.available && <BackupCard backup={settings.backup} onChange={(backup) => patchSettings((current) => ({ ...current, backup }))} />}
      <SettingsCard id="texts" title="Texts" action={textsSaved}>
        {/* The consent box: its words are carrier-reviewed and never change (see lib/sms-consent). */}
        <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-3">
          <input id="sms-consent" type="checkbox" checked={texts.on} disabled={textsBusy} aria-describedby={textsError ? "sms-consent-error" : undefined} onChange={(event) => void toggleTexts(event.target.checked)} className="mt-0.5 size-5 cursor-pointer accent-brand-ink disabled:cursor-wait" />
          <label htmlFor="sms-consent" className="block cursor-pointer text-sm leading-normal text-muted-foreground"><span className="font-medium text-foreground">{SMS_CONSENT_LEAD.split(".")[0]}.</span>{SMS_CONSENT_LEAD.slice(SMS_CONSENT_LEAD.indexOf(".") + 1)}<a className="font-semibold text-foreground underline underline-offset-4" href={SMS_CONSENT_TERMS.href}>{SMS_CONSENT_TERMS.label}</a>{SMS_CONSENT_JOIN}<a className="font-semibold text-foreground underline underline-offset-4" href={SMS_CONSENT_PRIVACY.href}>{SMS_CONSENT_PRIVACY.label}</a>{SMS_CONSENT_END}</label>
        </div>
        {textsBusy && <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status"><Loader2 className="size-4 motion-safe:animate-spin" />Saving…</p>}
        {textsError && <p id="sms-consent-error" role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">{textsError}</p>}
        {!texts.live && texts.on && <p className="rounded-md bg-accent px-3 py-2.5 text-sm text-accent-foreground">Texting turns on soon. Your picks below are saved and start then.</p>}
        <ToggleRow id="ownerRealtimeSmsEnabled" label="Text me about each new call" hint={switchHint("Right after the call ends.")} checked={texts.on && flag("ownerRealtimeSmsEnabled")} disabled={!texts.on} onChange={(value) => set("ownerRealtimeSmsEnabled", value)} />
        <ToggleRow id="ownerDailySmsEnabled" label="Morning summary text" hint={switchHint("Who to call back and today’s jobs, once a day.")} checked={texts.on && flag("ownerDailySmsEnabled")} disabled={!texts.on} onChange={(value) => set("ownerDailySmsEnabled", value)} />
        {texts.on && flag("ownerDailySmsEnabled") && (
          <Field label="Send it at" className="sm:max-w-60">
            <NativeSelect {...bind("ownerDailySmsHour")}><HourOptions /></NativeSelect>
          </Field>
        )}
      </SettingsCard>
      {/* Shown only once email can actually be sent: never a switch that says "not available". Its own card, not
          under Texts (walk 11-26). */}
      {i.weeklyEmailAvailable && (
        <SettingsCard title="Email">
          {/* Walk 12 (P2): the email for each call is the one alert that always works; say it's on, and where. It
              follows the each-call switch (src/application/call-service.ts: urgent calls are always emailed). */}
          {eachCall ? (
            <p className="flex items-start gap-2 text-[15px]"><CheckCircle2 aria-hidden className="mt-0.5 size-4.5 shrink-0 text-emerald-700" /><span>Each new call is emailed to you right away.</span></p>
          ) : (
            <div className="grid gap-1">
              <p className="text-[15px]">Only urgent calls are emailed to you right away.</p>
              {texts.on
                ? <p className="text-sm text-muted-foreground">Turn on “Text me about each new call” above to get every call by email too.</p>
                : <button type="button" className="inline-flex min-h-11 w-fit items-center text-sm font-semibold underline underline-offset-4" onClick={() => set("ownerRealtimeSmsEnabled", true)}>Email me each new call</button>}
            </div>
          )}
          <ToggleRow id="ownerWeeklyEmailEnabled" label="Sunday email" hint="Who to call back and next week’s jobs." checked={flag("ownerWeeklyEmailEnabled")} onChange={(value) => set("ownerWeeklyEmailEnabled", value)} />
          {flag("ownerWeeklyEmailEnabled") && (
            <Field label="Send it at" className="sm:max-w-60">
              <NativeSelect {...bind("ownerWeeklyEmailHour")}><HourOptions /></NativeSelect>
            </Field>
          )}
        </SettingsCard>
      )}
      {/* Phone notifications after texts and email: they're the only alerts that need the Home Screen app on an
          iPhone, and nothing else on this page does (walk 11-30). */}
      <CallAlertsCard className="my-6 p-4 md:p-5" reach={{ texts: texts.live && texts.on && eachCall, email: i.weeklyEmailAvailable && eachCall, textsAvailable: texts.live }} />
      {/* Padding, not margin: the page's divider is this block's bottom edge, so the card keeps clear of it (walk 12-03). */}
      <MapsAppSetting className="-mt-2 pb-6" />
      <SettingsCard title="Running low on calls" description={settings.plan.unlimited && settings.plan.unlimitedOffer ? `One alert when you reach this share of your ${settings.plan.unlimitedOffer.fairUseCalls.toLocaleString("en-US")} calls a month, and one if you use them all.` : `One alert when you reach this share of your ${settings.plan.includedCalls} calls, and one if you use them all.`}>
        <Field label="Alert me" className="sm:max-w-60">
          <NativeSelect {...bind("usageAlertPercent")}>
            {/* One list, smallest first (walk 11-30: 75 and 90 sat above 50). */}
            {alertPercents(Number(text("usageAlertPercent"))).map((percent) => <option key={percent} value={percent}>At {percent}% used</option>)}
          </NativeSelect>
        </Field>
        <p className="text-sm text-muted-foreground text-pretty">{COUNT_NOTE}</p>
      </SettingsCard>
    </>
  )
}

/**
 * Backup for emergencies: "If you don't answer an emergency, Otto goes to your backup." A first name, a mobile and a
 * wait. Saving calls the backup once to agree (press 1); until then it says so and nobody is called.
 */
function BackupCard({ backup, onChange }: { backup: ApiBackup; onChange: (backup: ApiBackup) => void }) {
  const person = backup.person
  const [editing, setEditing] = useState(!person)
  const [name, setName] = useState(person?.name ?? "")
  const [phone, setPhone] = useState("")
  const [wait, setWait] = useState(String(person?.waitMinutes ?? backup.defaultWait))
  const [busy, setBusy] = useState<null | "save" | "remove" | "call">(null)
  const [error, setError] = useState<string | null>(null)
  const [saved, flashSaved] = useSavedMark()
  useEffect(() => { if (!person) setEditing(true) }, [person])
  const run = async (kind: "save" | "remove" | "call", request: () => Promise<{ backup: ApiBackup }>, done: string) => {
    setBusy(kind)
    setError(null)
    try {
      const result = await request()
      onChange(result.backup)
      if (kind !== "call") setEditing(!result.backup.person)
      if (kind === "remove") { setName(""); setPhone(""); setWait(String(backup.defaultWait)) }
      if (kind === "save") setPhone("")
      flashSaved()
      toast.success(done)
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "That didn’t save. Try again.")
      if (kind === "save") requestAnimationFrame(() => document.getElementById(phone || !person ? "backup-phone" : "backup-name")?.focus())
    } finally {
      setBusy(null)
    }
  }
  const save = (event: React.FormEvent) => {
    event.preventDefault()
    // Same person (no new number typed): keep their number.
    const typed = phone.trim()
    if (!person && !typed) return setError("Enter your backup’s mobile number.")
    const body = { name, phone: typed || person!.phone, waitMinutes: Number(wait) }
    const fresh = backupSaveCalls(person, typed)
    void run("save", () => api("/api/app/alerts/backup", { method: "POST", body }), fresh ? `Saved. Otto is calling ${name.trim() || "them"} to agree.` : "Saved.")
  }
  const remove = () => void run("remove", () => api("/api/app/alerts/backup", { method: "DELETE", body: {} }), "Backup removed.")
  const callAgain = () => void run("call", () => api("/api/app/alerts/backup/call-again", { method: "POST", body: {} }), `Otto is calling ${person?.name ?? "them"} now.`)
  const waitLabel = (minutes: number) => `${minutes} minutes`
  return (
    <SettingsCard id="backup" title="Backup for emergencies" description="If you don’t answer an emergency, Otto calls your backup." action={saved}>
      {person && !editing ? (
        <div className="grid gap-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="grid gap-0.5">
              <strong className="text-[17px] font-semibold">{person.name}</strong>
              <span className="tabular text-[15px]">{person.phone}</span>
              <span className="text-sm text-muted-foreground">Otto waits {waitLabel(person.waitMinutes)}</span>
            </div>
            <Button type="button" size="tap" variant="outline" onClick={() => { setEditing(true); setPhone(person.phone); requestAnimationFrame(() => document.getElementById("backup-name")?.focus()) }}>Change</Button>
          </div>
          {person.agreed ? (
            <p className="flex items-center gap-2 text-[15px] font-semibold text-emerald-800"><CheckCircle2 className="size-5 shrink-0" />{person.name} agreed to be your backup</p>
          ) : (
            <div role="status" className="grid gap-1 rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-[15px] text-amber-950">
              <strong className="font-semibold">Waiting for {person.name} to agree</strong>
              <span className="text-sm">They press 1 on Otto’s call to agree. Until then, Otto won’t call them.</span>
              <button type="button" className="inline-flex min-h-11 w-fit items-center text-sm font-semibold underline underline-offset-4 disabled:opacity-50" disabled={busy !== null} onClick={callAgain}>{busy === "call" ? "Calling…" : `Call ${person.name} again`}</button>
            </div>
          )}
          <button type="button" className="inline-flex min-h-11 w-fit items-center text-sm font-semibold text-red-700 underline underline-offset-4 disabled:opacity-50" disabled={busy !== null} onClick={remove}>{busy === "remove" ? "Removing…" : "Remove backup"}</button>
        </div>
      ) : (
        <form className="grid gap-4" onSubmit={save} noValidate>
          {error && <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">{error}</p>}
          <Pair>
            <Field label="First name">
              <Input id="backup-name" className={fieldClass} autoComplete="off" maxLength={30} placeholder="Dana" value={name} onChange={(event) => setName(event.target.value)} />
            </Field>
            <Field label="Mobile number" hint="Otto calls a new number once so they can agree.">
              <Input id="backup-phone" type="tel" inputMode="tel" autoComplete="off" className={fieldClass} placeholder="(555) 555-0123" value={phone} onChange={(event) => setPhone(event.target.value)} />
            </Field>
          </Pair>
          <Field label="Wait before calling them" className="sm:max-w-60">
            <NativeSelect value={wait} onChange={(event) => setWait(event.target.value)}>
              {backup.waitChoices.map((minutes) => <option key={minutes} value={minutes}>{waitLabel(minutes)}</option>)}
            </NativeSelect>
          </Field>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" size="tap" variant="brand" className={actionClass} disabled={busy !== null} aria-busy={busy === "save" || undefined}>{busy === "save" ? <Loader2 className="motion-safe:animate-spin" /> : null}{backupSaveLabel(person, phone)}</Button>
            {person && <Button type="button" size="tap" variant="ghost" onClick={() => { setEditing(false); setError(null); setName(person.name); setPhone(""); setWait(String(person.waitMinutes)) }}>Cancel</Button>}
          </div>
        </form>
      )}
    </SettingsCard>
  )
}

/** Every hour of the day, 12 AM to 11 PM: the morning text's and the Sunday email's time. */
function HourOptions() {
  return <>{Array.from({ length: 24 }, (_, hour) => <option key={hour} value={hour}>{new Intl.DateTimeFormat("en-US", { hour: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(2026, 0, 1, hour)))}</option>)}</>
}

/* ---------------------------------------------------------------- Calendar */

/** Half-hour times, 5 AM to 11 PM, plus a saved time off the grid. */
function timeChoices(current: string): Array<[string, string]> {
  const values = Array.from({ length: 37 }, (_, index) => { const minutes = 300 + index * 30; return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}` })
  if (/^\d{2}:\d{2}$/.test(current) && !values.includes(current)) values.push(current)
  return values.sort().map((value) => {
    const [hours, minutes] = value.split(":").map(Number) as [number, number]
    return [value, new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(new Date(Date.UTC(2026, 0, 1, hours, minutes)))]
  })
}

export function CalendarSection() {
  const { text, flag, set, bind, settings } = useSettings()
  const i = settings.integrations
  const minutes = Number(text("minimumLeadTimeMinutes"))
  const notice: Array<[number, string]> = [[0, "No minimum"], [60, "1 hour"], [120, "2 hours"], [240, "4 hours"], [1440, "Next day"], [2880, "2 days"]]
  if (!notice.some(([value]) => value === minutes)) notice.push([minutes, `${minutes} minutes`])
  // The prices switch and the price list save on their own, so the saved values are what Otto reads today.
  const fee = feeHint({ on: flag("requireDiagnosticFeeAcceptance"), quotePrices: flag("stepQuotePrices"), pricesSaved: hasSaved(settings.values.priceSnippets) })
  return (
    <>
      <SettingsCard title="Google Calendar">
        {i.googleConnected ? (
          // Working: who it's connected as, and Disconnect. Connect shows only when it isn't, or Google stopped it (walk 11-30).
          <GoogleConnected account={i.googleAccount ?? null} />
        ) : i.googleAvailable ? (
          <>
            {i.googleNeedsReconnect && (
              <p role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-[15px] text-amber-950"><strong className="font-semibold">Your calendar stopped working.</strong> Google ended the connection. Connect it again so Otto sees when you’re busy.</p>
            )}
            <p className="text-[15px]">Connect the calendar your jobs live on. Otto checks when you’re busy, and confirmed jobs land on it.</p>
            {/* Walk 12-02: Google's sign-in can't finish from the app (its page opens outside the app's sign-in), so the
                app says where to do it instead of starting a connection that can't finish. */}
            {isNativeApp()
              ? <p className="rounded-md bg-secondary px-3 py-2.5 text-[15px] text-pretty">{CALENDAR_IN_BROWSER}</p>
              : <Button size="tap" variant="brand" className={actionClass} asChild><a href="/app/integrations/google/start">{i.googleNeedsReconnect ? "Connect it again" : "Connect Google Calendar"}</a></Button>}
            <a className="inline-flex min-h-11 w-fit items-center text-sm text-muted-foreground underline underline-offset-4" href="/privacy#google-calendar">How Otto uses your calendar</a>
          </>
        ) : (
          <p className="text-[15px]">Not available yet. Until it is, Otto takes the time the caller asks for and you confirm it. Those jobs show as <strong className="font-semibold">Confirm time</strong> in Calls.</p>
        )}
      </SettingsCard>
      <SettingsCard title="Appointment hours" description="Times callers can ask for.">
        <Pair>
          <Field label="First appointment"><NativeSelect name="bookableWeekdayStart" value={text("bookableWeekdayStart")} onChange={(event) => set("bookableWeekdayStart", event.target.value)}>{timeChoices(text("bookableWeekdayStart")).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</NativeSelect></Field>
          <Field label="Last one ends by"><NativeSelect name="bookableWeekdayEnd" value={text("bookableWeekdayEnd")} onChange={(event) => set("bookableWeekdayEnd", event.target.value)}>{timeChoices(text("bookableWeekdayEnd")).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</NativeSelect></Field>
        </Pair>
        <ToggleRow id="bookableWeekends" label="Book weekends too" hint={flag("bookableWeekends") ? "Saturday and Sunday, same hours." : "Monday to Friday only."} checked={flag("bookableWeekends")} onChange={(value) => set("bookableWeekends", value)} />
      </SettingsCard>
      <DaysOffCard />
      <SettingsCard title="Booking">
        <Pair>
          <Field label="Typical job length">
            <NativeSelect {...bind("defaultServiceDurationMinutes")}>{unique([30, 45, 60, 90, 120, 180, 240, Number(text("defaultServiceDurationMinutes"))]).map((value) => <option key={value} value={value}>{value < 60 ? `${value} min` : `${value / 60} hr${value === 60 ? "" : "s"}`}</option>)}</NativeSelect>
          </Field>
          <Field label="Notice you need" hint="From the call to the job start. Count your drive time in this."><NativeSelect {...bind("minimumLeadTimeMinutes")}>{notice.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</NativeSelect></Field>
        </Pair>
        {i.directBookingAvailable ? (
          <Field label="When a caller picks a time"><NativeSelect {...bind("bookingMode")}><option value="confirm">Take the details; I’ll confirm</option><option value="direct">Book it on my calendar</option></NativeSelect></Field>
        ) : <p className="text-sm text-muted-foreground">Otto takes the time the caller wants. You confirm it.</p>}
        {/* Walk 12 (D23): where the fee comes from, and what happens when there is none to read. */}
        <ToggleRow id="requireDiagnosticFeeAcceptance" label={FEE_SWITCH_LABEL} hint={fee.hint} checked={flag("requireDiagnosticFeeAcceptance")} onChange={(value) => set("requireDiagnosticFeeAcceptance", value)} />
        {fee.needs && <NeedsLink needs={fee.needs} />}
      </SettingsCard>
      <SettingsCard title="Teammates’ calendars" description="Each teammate connects their own calendar and sets their own hours on the Team page.">
        <Button size="tap" variant="outline" className={actionClass} asChild><a href="/app/team">Open the Team page</a></Button>
      </SettingsCard>
    </>
  )
}

/**
 * The shop calendar, working: which account, and Disconnect (asked first). No Reconnect while it works; when Google
 * stops accepting it, the card shows Connect again with one line on why.
 */
function GoogleConnected({ account }: { account: string | null }) {
  const { patchSettings } = useSettings()
  const { reload: reloadDashboard } = useMode()
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const disconnect = async () => {
    setBusy(true)
    try {
      await api("/api/app/integrations/google/disconnect", { method: "POST", body: {} })
      patchSettings((current) => ({ ...current, integrations: { ...current.integrations, googleConnected: false, googleAccount: null, googleNeedsReconnect: false } }))
      setAsking(false)
      await reloadDashboard().catch(() => undefined)
      toast.success("Google Calendar is disconnected.")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "That didn’t work. Please try again.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="grid gap-1">
      <p className="flex items-center gap-2 text-[17px] font-semibold text-emerald-800"><CheckCircle2 className="size-5 shrink-0" />Connected</p>
      {account && <p className="text-[15px] font-medium break-all">{account}</p>}
      <p className="text-[15px] text-muted-foreground">Otto checks when you’re busy, and confirmed jobs go on your calendar.</p>
      <p className="flex flex-wrap items-center gap-x-5 text-sm">
        <button type="button" className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4 focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-brand-ink focus-visible:outline-none" onClick={() => setAsking(true)}>Disconnect</button>
        <a className="inline-flex min-h-11 items-center text-muted-foreground underline underline-offset-4" href="/privacy#google-calendar">How Otto uses your calendar</a>
      </p>
      <AlertDialog open={asking} onOpenChange={(open) => { if (!busy) setAsking(open) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect Google Calendar?</AlertDialogTitle>
            <AlertDialogDescription>
              Otto stops checking when you’re busy and stops adding jobs to it. Jobs already on it stay. Call Otto stays listed in your Google account until you <a className="font-semibold underline underline-offset-4" href="https://myaccount.google.com/permissions" target="_blank" rel="noreferrer">remove it there</a>.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Keep it</AlertDialogCancel>
            <Button type="button" variant="destructive" size="tap" disabled={busy} onClick={() => void disconnect()}>{busy ? <Loader2 className="motion-safe:animate-spin" /> : null}Disconnect</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

const dayLabel = (key: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...options }).format(new Date(`${key}T00:00:00Z`))
function shopToday(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date())
    const read = (type: string) => parts.find((part) => part.type === type)?.value ?? ""
    return `${read("year")}-${read("month")}-${read("day")}`
  } catch {
    return new Date().toISOString().slice(0, 10)
  }
}
const WEEKDAYS: Array<[string, string]> = [["S", "Sunday"], ["M", "Monday"], ["T", "Tuesday"], ["W", "Wednesday"], ["T", "Thursday"], ["F", "Friday"], ["S", "Saturday"]]

/**
 * Holidays, a trade show, a week away: whole days Otto books nothing (walk 11-30: a month calendar, not first and
 * last day boxes). Each tap turns one day off or back on (walk 12: no "Several days in a row" mode). Saved with the
 * page's Save, like the hours, as the same ranges the server always took.
 */
function DaysOffCard() {
  const { text, set, settings } = useSettings()
  const today = shopToday(text("timezone") || "America/New_York")
  const thisMonth = today.slice(0, 7)
  const picked = daysFromRanges(splitDaysOff(text("daysOff")), today)
  const ranges = rangesFromDays(picked)
  const problem = daysOffProblem(ranges)
  const unsaved = text("daysOff") !== String(settings.values.daysOff ?? "")
  // Always opens on this month (walk 11-30: on the 30th it opened on next month, with today nowhere in sight).
  const [month, setMonth] = useState(thisMonth)
  // The one day button in the tab order (arrow keys move it), APG date grid style.
  const [focusDay, setFocusDay] = useState<string>(() => (month === thisMonth ? today : `${month}-01`))
  const gridRef = useRef<HTMLTableElement>(null)
  const lastMonth = addMonths(thisMonth, MAX_MONTHS_AHEAD)
  const apply = (next: Set<string>) => set("daysOff", joinDaysOff(rangesFromDays(next)))
  const tap = (day: string) => {
    if (day < today) return
    apply(toggleDays(picked, [day], today))
  }
  const showMonth = (next: string, focus?: string) => {
    const bounded = next < thisMonth ? thisMonth : next > lastMonth ? lastMonth : next
    setMonth(bounded)
    setFocusDay(focus && focus.slice(0, 7) === bounded ? focus : bounded === thisMonth ? today : `${bounded}-01`)
  }
  const moveFocus = (day: string) => {
    if (day < today || day.slice(0, 7) > lastMonth) return
    if (day.slice(0, 7) !== month) showMonth(day.slice(0, 7), day)
    else setFocusDay(day)
    requestAnimationFrame(() => gridRef.current?.querySelector<HTMLButtonElement>(`[data-day="${day}"]`)?.focus())
  }
  const onKeyDown = (event: React.KeyboardEvent) => {
    const steps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }
    if (event.key in steps) { event.preventDefault(); moveFocus(addDays(focusDay, steps[event.key]!)) }
    else if (event.key === "PageUp" || event.key === "PageDown") { event.preventDefault(); 
      // The same day a month away, on a day that month has (the 31st to the 28th), and never before today.
      const target = sameDayInMonth(focusDay, addMonths(focusDay.slice(0, 7), event.key === "PageUp" ? -1 : 1))
      moveFocus(target < today ? today : target)
    }
  }
  const words = (entry: DayRange) => entry.start === entry.end
    ? dayLabel(entry.start, { weekday: "short", month: "short", day: "numeric" })
    : `${dayLabel(entry.start, { month: "short", day: "numeric" })} – ${dayLabel(entry.end, { month: "short", day: "numeric" })}`
  const title = dayLabel(`${month}-01`, { month: "long", year: "numeric" })
  return (
    <SettingsCard title="Days off" description="Tap the days you’re off. Otto books nothing on them. Emergencies still reach you.">
      <div className="grid gap-3 rounded-xl border bg-card p-3 sm:max-w-md">
        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" size="icon" className="size-11" aria-label="Previous month" disabled={month <= thisMonth} onClick={() => showMonth(addMonths(month, -1))}><ChevronLeft className="size-5" /></Button>
          <h4 id="days-off-month" aria-live="polite" className="text-base font-semibold">{title}</h4>
          <Button type="button" variant="ghost" size="icon" className="size-11" aria-label="Next month" disabled={month >= lastMonth} onClick={() => showMonth(addMonths(month, 1))}><ChevronRight className="size-5" /></Button>
        </div>
        <table ref={gridRef} role="grid" aria-labelledby="days-off-month" className="w-full table-fixed border-separate border-spacing-1" onKeyDown={onKeyDown}>
          <thead>
            <tr>{WEEKDAYS.map(([short, long], index) => <th key={index} scope="col" abbr={long} className="pb-1 text-center text-[13px] font-medium text-muted-foreground">{short}</th>)}</tr>
          </thead>
          <tbody>
            {monthWeeks(month).map((week, row) => (
              <tr key={row}>
                {week.map((day, column) => {
                  if (!day) return <td key={column} />
                  const off = picked.has(day)
                  const past = day < today
                  return (
                    <td key={column} className="p-0">
                      <button type="button" data-day={day} tabIndex={day === focusDay ? 0 : -1} disabled={past} aria-pressed={off}
                        aria-label={`${dayLabel(day, { weekday: "long", month: "long", day: "numeric" })}${off ? ", day off" : ""}${day === today ? ", today" : ""}`}
                        onClick={() => { setFocusDay(day); tap(day) }}
                        className={cn(
                          "tabular grid h-11 w-full place-items-center rounded-lg text-[15px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-ink",
                          past ? "cursor-default text-muted-foreground/50" : off ? "bg-brand-ink font-semibold text-white" : "hover:bg-muted",
                          day === today && !off && "ring-1 ring-brand-ink/40",
                        )}>
                        {Number(day.slice(8))}
                      </button>
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-sm text-muted-foreground">Tap a day again to clear it.</p>
      </div>
      {problem && <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-950">{problem}</p>}
      {ranges.length > 0 ? (
        <div className="grid gap-2">
          <h4 className="text-[15px] font-medium">{unsaved ? "Your days off (not saved yet)" : "Your days off"}</h4>
          <ul className="divide-y rounded-lg border bg-card">
            {ranges.map((entry) => (
              <li key={`${entry.start}..${entry.end}`} className="flex min-h-14 items-center justify-between gap-3 py-1 pr-1 pl-4">
                <button type="button" className="grid min-w-0 text-left" onClick={() => showMonth(entry.start.slice(0, 7))}>
                  <span className="tabular text-[15px] font-medium">{words(entry)}</span>
                  {entry.start !== entry.end && <span className="text-sm text-muted-foreground">{spanDays(entry.start, entry.end)} days</span>}
                </button>
                <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${words(entry)}`} className="size-11 shrink-0 text-muted-foreground" onClick={() => apply(toggleDays(picked, daysBetween(entry.start, entry.end).filter((day) => picked.has(day)), today))}><X className="size-5" /></Button>
              </li>
            ))}
          </ul>
        </div>
      ) : <p className="text-[15px] text-muted-foreground">No days off yet.</p>}
    </SettingsCard>
  )
}

/* ---------------------------------------------------------------- Plan and billing */

function Price({ cents, size = "lg" }: { cents: number; size?: "lg" | "md" }) {
  return (
    <span className="flex items-baseline gap-1">
      <strong className={cn("tabular font-semibold tracking-tight", size === "lg" ? "text-[40px] leading-none" : "text-[28px] leading-none")}>{money(cents)}</strong>
      <span className="text-[15px] text-muted-foreground">/month</span>
    </span>
  )
}

/** "You paid $24.99 on Nov 26. $49.99 a month from Dec 26." from Stripe, or null while it loads. */
function paidLine(summary: BillingSummary | null, tz: string): string | null {
  if (!summary) return null
  const paid = summary.lastPaid ? `You paid ${cents(summary.lastPaid.amountCents)} on ${shortDay(summary.lastPaid.paidAt, tz)}.` : null
  if (summary.endsAt) return [paid, `Your plan ends ${shortDay(summary.endsAt, tz)}.`].filter(Boolean).join(" ")
  if (!summary.next) return paid
  const day = shortDay(summary.next.at, tz)
  const next = summary.next.amountCents === summary.monthlyCents
    ? `${cents(summary.monthlyCents)} a month from ${day}.`
    : `Next bill ${day}: ${cents(summary.next.amountCents)}${summary.next.amountCents < summary.monthlyCents ? " after your credit" : ""}. Then ${cents(summary.monthlyCents)} a month.`
  return paid ? `${paid} ${next}` : next
}

/** What the confirm dialog says: the exact amount and when, in one or two plain sentences. */
function confirmWords(input: { quote: BillingQuote; from: { label: string; unlimited: boolean }; to: ApiPlan; tz: string }): { title: string; body: string; action: string } {
  const { quote, from, to, tz } = input
  const about = quote.estimated ? "about " : ""
  const day = quote.renewsAt ? shortDay(quote.renewsAt, tz) : "your next bill"
  const planChanged = from.label !== to.label
  const today = quote.todayCents > 0
    ? `${about}${cents(quote.todayCents)} is charged to your card today for the days left until ${day}.`
    : quote.creditCents > 0
      ? `Nothing is charged today. The unused ${about}${cents(quote.creditCents)} comes off your next bill on ${day}.`
      : "Nothing is charged today."
  if (!planChanged && quote.unlimited && to.unlimited) {
    return { title: `Add ${ADDON_NAME}?`, body: `Add ${ADDON_NAME} for ${cents(to.unlimited.addOnCents)} a month: ${to.unlimited.fairUseCalls.toLocaleString("en-US")} calls a month with no extra charges. ${today}`, action: quote.todayCents > 0 ? `Add for ${about}${cents(quote.todayCents)}` : `Add ${ADDON_NAME}` }
  }
  if (!planChanged && !quote.unlimited) {
    return { title: `Turn off ${ADDON_NAME}?`, body: `You go back to ${cents(quote.monthlyCents)} a month. ${today}`, action: "Turn off" }
  }
  return { title: `Switch to ${to.label}?`, body: `${to.label}${quote.unlimited ? ` with ${ADDON_NAME}` : ""} is ${cents(quote.monthlyCents)} a month. ${today}`, action: quote.todayCents > 0 ? `Switch for ${about}${cents(quote.todayCents)}` : `Switch to ${to.label}` }
}

const BRANDS: Record<string, string> = { visa: "Visa", mastercard: "Mastercard", amex: "Amex", discover: "Discover", diners: "Diners", jcb: "JCB", unionpay: "UnionPay" }

/** "Visa ending 4242", "Expires 08/28". A Link wallet has no card number: "Link (you@shop.com)". */
function cardWords(card: NonNullable<BillingDetails["card"]>): { name: string; expires: string } {
  if (card.brand === "link") return { name: card.email ? `Link (${card.email})` : "Link", expires: "Paid with Stripe Link" }
  return { name: `${BRANDS[card.brand] ?? "Card"} ending ${card.last4}`, expires: `Expires ${String(card.expMonth).padStart(2, "0")}/${String(card.expYear).slice(-2)}` }
}

/** The card on file, and changing it right here: Stripe's form opens inside this card, never on another site unless it can't. */
function CardOnFileCard({ details, onChanged }: { details: BillingDetails | null; onChanged: (next: BillingDetails) => void }) {
  const [open, setOpen] = useState(false)
  const [starting, setStarting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const target = useRef<HTMLDivElement>(null)
  const mounted = useRef<{ destroy: () => void } | null>(null)
  const close = () => { mounted.current?.destroy(); mounted.current = null; setOpen(false) }
  useEffect(() => () => { mounted.current?.destroy() }, [])

  const finish = async (sessionId: string) => {
    setSaving(true)
    try {
      onChanged(await api<BillingDetails>("/api/app/billing/card/complete", { method: "POST", body: { sessionId } }))
      close()
      toast.success("Card updated")
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "We couldn’t switch to the new card. Try again.")
    } finally {
      setSaving(false)
    }
  }
  // Stripe's own card page: it sends the owner back here by itself when the card is saved.
  const hosted = async () => {
    const start = await api<CardChangeStart>("/api/app/billing/card", { method: "POST", body: { hosted: true } })
    if (start.mode === "hosted") window.location.assign(start.url)
  }
  const change = async () => {
    setProblem(null)
    setStarting(true)
    try {
      const start = await api<CardChangeStart>("/api/app/billing/card", { method: "POST", body: {} })
      if (start.mode === "hosted") { window.location.assign(start.url); return }
      setOpen(true)
      // The form box is on screen after this render.
      await new Promise((resolve) => window.requestAnimationFrame(resolve))
      if (!target.current) throw new Error("no form box")
      const sessionId = start.clientSecret.split("_secret_")[0]!
      try {
        mounted.current = await mountEmbeddedCheckout({ publishableKey: start.publishableKey, clientSecret: start.clientSecret, uiMode: start.uiMode, target: target.current, onComplete: () => void finish(sessionId) })
      } catch {
        // Stripe's script was blocked or refused: its own card page instead.
        setOpen(false)
        await hosted()
      }
    } catch (error) {
      setOpen(false)
      setProblem(error instanceof Error ? error.message : "We couldn’t open the card form. Nothing changed. Try again.")
    } finally {
      setStarting(false)
    }
  }
  const words = details?.card ? cardWords(details.card) : null
  return (
    <SettingsCard title="Card">
      {details === null
        ? <span aria-hidden className="h-12 w-3/5 animate-pulse rounded bg-muted motion-reduce:animate-none" />
        : (
          <div className="flex items-center gap-3">
            <CreditCard className="size-6 shrink-0 text-muted-foreground" aria-hidden />
            <span className="grid min-w-0">
              <span className="text-[16px] font-semibold">{words ? words.name : details.cardUnknown ? "We couldn’t load your card" : "No card on file"}</span>
              {!words && details.cardUnknown && <span className="text-[15px] text-muted-foreground">Nothing changed. Try again in a minute.</span>}
              {words && <span className="tabular text-[15px] text-muted-foreground">{words.expires}</span>}
              {/* Saved on the account, but nothing is set to pay: say so, never call it the card on file. */}
              {words && details.card?.notSetToPay && <span className="text-[15px] font-medium text-amber-900 text-pretty">Saved, but not set to pay your bills. Tap Change card to set it.</span>}
            </span>
          </div>
        )}
      {problem && <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-950">{problem}</p>}
      {open && (
        <div className="grid gap-3">
          {/* Stripe's own form, inside our page. It saves the card; nothing is charged. */}
          <div ref={target} className="min-h-80 overflow-hidden rounded-lg border bg-white" aria-busy={saving} />
          <Button size="tap" variant="ghost" className={actionClass} disabled={saving} onClick={close}>{saving ? <Loader2 className="animate-spin" /> : null}{saving ? "Saving your card…" : "Not now"}</Button>
        </div>
      )}
      {!open && details !== null && (
        <Button size="tap" variant="outline" className={actionClass} disabled={starting} onClick={() => void change()}>{starting ? <Loader2 className="animate-spin" /> : null}Change card</Button>
      )}
    </SettingsCard>
  )
}

const BILL_STATUS: Record<BillingDetails["invoices"][number]["status"], { label: string; className: string }> = {
  paid: { label: "Paid", className: "border-emerald-200 bg-emerald-50 text-emerald-900" },
  failed: { label: "Failed", className: "border-red-200 bg-red-50 text-red-800" },
  due: { label: "Due", className: "border-amber-200 bg-amber-50 text-amber-950" },
}

/** Past bills: date, amount, paid or failed, and Stripe's own PDF in a new tab. */
function BillsCard({ details, tz }: { details: BillingDetails | null; tz: string }) {
  const bills = details?.invoices ?? []
  // The app's billing sheet has one window: Stripe's bill opens in it, and the sheet's Back comes here again.
  const inSheet = readSheetMode(useMode().dashboard?.sheet) !== null
  return (
    <SettingsCard title="Bills">
      {details === null
        ? <span aria-hidden className="h-14 w-full animate-pulse rounded bg-muted motion-reduce:animate-none" />
        : bills.length === 0
          ? <p className="text-[15px] text-muted-foreground">No bills yet.</p>
          : (
            <ul className="divide-y rounded-lg border">
              {bills.map((bill) => (
                <li key={bill.id} className="flex min-h-14 items-center gap-3 py-1 pr-1 pl-4">
                  <span className="tabular w-16 shrink-0 text-[15px]">{new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" }).format(new Date(bill.at))}</span>
                  <span className="tabular min-w-0 flex-1 text-[15px] font-semibold">{cents(bill.amountCents)}</span>
                  <span className={cn("shrink-0 rounded-md border px-2 py-0.5 text-sm font-medium", BILL_STATUS[bill.status].className)}>{BILL_STATUS[bill.status].label}</span>
                  {/* Stripe's own invoice page, in a new tab: it opens on any phone and has its own Download button. Walk 12:
                      the PDF link in a new tab left an iPhone on a blank page with a download bar. Only a bill without
                      that page links the PDF, in this tab, so the phone's download sheet shows over the app. */}
                  {bill.viewUrl
                    ? <Button variant="ghost" size="tap" className="shrink-0 px-3" asChild><a href={bill.viewUrl} {...(inSheet ? {} : { target: "_blank" })} rel="noopener noreferrer" aria-label={`View the ${cents(bill.amountCents)} bill`}>View<ExternalLink /></a></Button>
                    : bill.pdfUrl
                      ? <Button variant="ghost" size="tap" className="shrink-0 px-3" asChild><a href={bill.pdfUrl} aria-label={`PDF of the ${cents(bill.amountCents)} bill`}>PDF<Download /></a></Button>
                      : <span className="w-[4.5rem] shrink-0" aria-hidden />}
                </li>
              ))}
            </ul>
          )}
    </SettingsCard>
  )
}

/** Cancel right here: it stops at the end of the paid month, and "Keep my plan" undoes it until then. */
function CancelCard({ summary, tz, onSummary }: { summary: BillingSummary | null; tz: string; onSummary: (next: BillingSummary) => void }) {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const endsAt = summary?.endsAt ?? null
  // The date the line stops: the end of what's paid for (the next bill date).
  const stopDay = summary?.next?.at ? shortDay(summary.next.at, tz) : null
  const send = async (path: "/api/app/billing/cancel" | "/api/app/billing/keep") => {
    setBusy(true)
    try {
      const next = await api<BillingSummary>(path, { method: "POST", body: {} })
      onSummary(next)
      setConfirmOpen(false)
      toast.success(path.endsWith("/cancel") ? (next.endsAt ? `Your plan ends ${shortDay(next.endsAt, tz)}.` : "Your plan is cancelled.") : "You’re keeping your plan.")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Nothing changed. Please try again.")
    } finally {
      setBusy(false)
    }
  }
  if (!summary) return null
  return (
    <SettingsCard title={endsAt ? `Ends ${shortDay(endsAt, tz)}` : "Stop Call Otto"} description={endsAt ? "Otto answers until then. You won’t be charged again." : "Otto keeps answering until your paid month ends."}>
      {endsAt
        ? <Button size="tap" variant="brand" className={actionClass} disabled={busy} onClick={() => void send("/api/app/billing/keep")}>{busy ? <Loader2 className="animate-spin" /> : null}Keep my plan</Button>
        : <Button size="tap" variant="outline" className={cn(actionClass, "text-red-700")} disabled={busy} onClick={() => setConfirmOpen(true)}>Cancel plan</Button>}
      <AlertDialog open={confirmOpen} onOpenChange={(value) => { if (!busy) setConfirmOpen(value) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel your plan?</AlertDialogTitle>
            <AlertDialogDescription className="text-[16px] text-pretty text-brand-ink">
              {stopDay ? `Otto answers until ${stopDay}, then your line stops. No more charges.` : "Otto answers until your paid month ends, then your line stops. No more charges."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Keep my plan</AlertDialogCancel>
            <Button size="tap" variant="destructive" disabled={busy} onClick={() => void send("/api/app/billing/cancel")}>{busy ? <Loader2 className="animate-spin" /> : null}Cancel plan</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsCard>
  )
}

function ManageBillingCard({ onDone }: { onDone: () => void }) {
  const { busy, open: manage } = useBillingOpener("billing", onDone, "Billing didn’t open. Please try again.")
  return (
    <SettingsCard title="Plan, card and bills" description={opensInSafari() ? "Change your plan or card, or see your bills, on callotto.co. Opens your browser." : "Change your plan or card, or see your bills, on callotto.co."}>
      <Button size="tap" variant="outline" className={actionClass} disabled={busy} onClick={() => void manage()}>
        {busy ? <Loader2 className="motion-safe:animate-spin" /> : <ExternalLink />}Manage plan and billing
      </Button>
    </SettingsCard>
  )
}

/** "Jan 27, 2027": free creator access runs through this day (it ends at the midnight after it). */
function creatorDay(endsAt: string, tz: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric", year: "numeric" }).format(new Date(Date.parse(endsAt) - 1))
}

export function PlanSection() {
  const native = isNativeApp()
  const { settings, reload } = useSettings()
  const { dashboard } = useMode()
  const plan = settings.plan
  const csrf = settings.csrf
  // What the owner is looking at: the switch and the plan cards move at once, and nothing is charged until confirmed.
  const [proposal, setProposal] = useState<{ plan: PlanId; unlimited: boolean }>({ plan: plan.id, unlimited: plan.unlimited })
  const [quote, setQuote] = useState<BillingQuote | null>(null)
  const [quoteError, setQuoteError] = useState<string | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [summary, setSummary] = useState<BillingSummary | null>(null)
  const [details, setDetails] = useState<BillingDetails | null>(null)
  // Bumped on every new pick or cancel, so a slow price reply for an old pick never overwrites the new one.
  const quoteGeneration = useRef(0)
  // Back from Stripe's billing page, or it couldn't open: say so here, in one line.
  const [params, setParams] = useSearchParams()
  const billing = params.get("billing")
  const usage = dashboard?.usage
  const tz = dashboard?.shop.timezone ?? "America/New_York"
  // Free creator access: on the plan with no card, until its end date. No billing, no card prompt, no plan change.
  const creatorUntil = dashboard?.billing.status === "creator" ? dashboard.billing.creatorUntil : null
  const creator = dashboard?.billing.status === "creator"
  // Complimentary (the review account) or creator access: no card, bills or cancel, and the same free plan card.
  const comp = dashboard?.billing.status === "comp" || creator
  // A complimentary shop has no card, bills or cancel: say so up front, not only after a trip to billing (walk 11-26).
  const billingNote = creator ? (creatorUntil ? `Free creator access until ${creatorDay(creatorUntil, tz)}. No card needed.` : "Free creator access. No card needed.")
    : comp ? "Complimentary account: no card, no bills, nothing to cancel."
    : dashboard?.billing.status === "creator_ended" ? "Your free creator access has ended. Start a plan to keep Otto answering."
    : billing === "none" ? "There’s no paid plan to manage yet." : billing === "unavailable" ? "Billing couldn’t open just now. Nothing changed. Try again in a minute." : null
  const leads = dashboard?.guarantee.state === "watching" ? dashboard.guarantee.leads : null
  const monthly = plan.unlimited && plan.unlimitedOffer ? plan.unlimitedOffer.priceCents : plan.flatMonthlyPriceCents
  const target = plan.plans.find((item) => item.id === proposal.plan) ?? null
  const proposalUnlimited = Boolean(proposal.unlimited && target?.unlimited)
  const changed = proposal.plan !== plan.id || proposalUnlimited !== plan.unlimited
  const shownUnlimitedPlan = target ?? plan.plans.find((item) => item.id === plan.id) ?? null

  useEffect(() => { setProposal({ plan: plan.id, unlimited: plan.unlimited }) }, [plan.id, plan.unlimited])
  useEffect(() => {
    if (!plan.paid || comp) return
    let alive = true
    api<BillingSummary>("/api/app/billing/summary")
      .then((value) => { if (alive) setSummary(value) })
      // Couldn't read it: show no top line rather than a placeholder that never ends.
      .catch(() => { if (alive) setSummary({ lastPaid: null, next: null, endsAt: null, monthlyCents: 0 }) })
    return () => { alive = false }
  }, [plan.paid, comp, plan.id, plan.unlimited])
  // Back from Stripe's form after a bank check (card=done), or from Stripe's own card page (card=back):
  // say "Card updated" by itself and tidy the address.
  const cardReturn = params.get("card")
  const cardSession = params.get("session_id")
  const returningWithCard = cardReturn === "done" || cardReturn === "back"
  useEffect(() => {
    // While a returning card is being switched, wait: the card shown afterwards is the new one.
    if (!plan.paid || comp || returningWithCard) return
    let alive = true
    api<BillingDetails>("/api/app/billing/details")
      .then((value) => { if (alive) setDetails(value) })
      .catch(() => { if (alive) setDetails({ card: null, invoices: [], cardChange: null }) })
    return () => { alive = false }
  }, [plan.paid, comp, returningWithCard])
  useEffect(() => {
    if (cardReturn !== "done" && cardReturn !== "back") return
    const tidy = () => setParams((current) => { const next = new URLSearchParams(current); next.delete("card"); next.delete("session_id"); return next }, { replace: true })
    if (cardReturn === "done" && !cardSession) { tidy(); return }
    // Stripe's own card page saves the card for the customer only: the plan is switched to it here, then "Card updated".
    const finished = cardReturn === "back"
      ? api<BillingDetails>("/api/app/billing/card/sync", { method: "POST", body: {} })
      : api<BillingDetails>("/api/app/billing/card/complete", { method: "POST", body: { sessionId: cardSession } })
    finished
      .then((value) => { setDetails(value); toast.success("Card updated") })
      .catch((error) => toast.error(error instanceof Error ? error.message : "We couldn’t switch to the new card. Try again."))
      .finally(tidy)
  }, [cardReturn, cardSession, setParams])
  // The live total: Stripe's own price for the change on screen, refreshed on every pick.
  useEffect(() => {
    const generation = ++quoteGeneration.current
    setQuote(null)
    setQuoteError(null)
    if (!changed || !target) return
    let alive = true
    const timer = window.setTimeout(() => {
      api<BillingQuote>("/api/app/billing/preview", { method: "POST", body: { plan: proposal.plan, unlimited: proposalUnlimited } })
        .then((value) => { if (alive && generation === quoteGeneration.current) setQuote(value) })
        .catch((error) => { if (alive && generation === quoteGeneration.current) setQuoteError(error instanceof Error ? error.message : "We couldn’t get the price. Try again.") })
    }, 150)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [changed, target, proposal.plan, proposalUnlimited])

  const revert = () => { quoteGeneration.current++; setProposal({ plan: plan.id, unlimited: plan.unlimited }); setConfirmOpen(false) }
  // Like a plan pick: the switch only proposes. The price bar's one button asks for the exact amount (walk 11-26
  // re-walk: the switch used to open the question too, so Unlimited was confirmed twice).
  const flipUnlimited = (on: boolean) => setProposal((current) => ({ ...current, unlimited: on }))
  const apply = async () => {
    if (!target) return
    setBusy(true)
    try {
      const confirm = quote && quote.prorationDate !== null ? { prorationDate: quote.prorationDate, todayCents: quote.todayCents, creditCents: quote.creditCents, estimated: quote.estimated } : undefined
      await api("/api/app/billing/change", { method: "POST", body: { plan: target.id, unlimited: proposalUnlimited, confirm } })
      setConfirmOpen(false)
      await reload()
      toast.success(quote && quote.todayCents > 0 ? `Done. ${cents(quote.todayCents)} charged.` : proposalUnlimited !== plan.unlimited && proposal.plan === plan.id ? (proposalUnlimited ? `${ADDON_NAME} turned on.` : `${ADDON_NAME} turned off.`) : `You’re on ${target.label}.`)
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        // The price moved (or went stale): show the new one in the same dialog. Nothing was charged.
        setQuote(null)
        const generation = ++quoteGeneration.current
        api<BillingQuote>("/api/app/billing/preview", { method: "POST", body: { plan: target.id, unlimited: proposalUnlimited } })
          .then((value) => { if (generation === quoteGeneration.current) setQuote(value) })
          .catch(() => undefined)
      } else {
        revert()
      }
      toast.error(error instanceof Error ? error.message : "Nothing changed. Please try again.")
    } finally {
      setBusy(false)
    }
  }
  // Walk 13: the plan card reads top down: plan name and price, then calls used against the plan's calls (a bar),
  // then when the period renews. The other facts stay as short rows under it.
  const allowance = plan.unlimited && plan.unlimitedOffer ? plan.unlimitedOffer.fairUseCalls : plan.includedCalls
  const used = usage ? usage.countedCalls : null
  const periodEnd = usage ? new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" }).format(new Date(usage.periodEnd)) : null
  // Renewal from Stripe's own dates only (never the usage window's): the next bill, or the end of a cancelled plan.
  // Without them, the usage window's end, as before.
  const renewLine = summary?.endsAt ? `Ends ${shortDay(summary.endsAt, tz)}` : summary?.next ? `Renews ${shortDay(summary.next.at, tz)}` : periodEnd ? `Period ends ${periodEnd}` : null
  const facts: Array<[string, string]> = [
    ...(used === null ? [[plan.unlimited ? "Calls with no extra charge" : "Answered calls included", allowance.toLocaleString("en-US")] as [string, string]] : []),
    // Free creator access never bills an extra call.
    ...(creator ? [] : [["Each extra call", perCall(plan.overageCentsPerCall)] as [string, string]]),
    ...(leads !== null ? [["Real leads so far", String(leads)] as [string, string]] : []),
  ]
  const topLine = plan.paid && !comp ? paidLine(summary, tz) : null
  const words = quote && target ? confirmWords({ quote, from: { label: plan.label, unlimited: plan.unlimited }, to: target, tz }) : null
  const newMonthly = target ? monthlyOf(target, proposalUnlimited) : monthly
  const todayLine = !plan.paid ? "Charged when you add your card" : quoteError ? quoteError : !quote ? "Checking the price…"
    : quote.todayCents > 0 ? `${quote.estimated ? "About " : ""}${cents(quote.todayCents)} charged today`
    : quote.creditCents > 0 ? `${quote.estimated ? "About " : ""}${cents(quote.creditCents)} off your next bill` : "Nothing charged today"
  return (
    <>
      {billing === "back" && <p role="status" className="flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-[15px] text-emerald-950"><CheckCircle2 className="size-4.5 shrink-0" />You’re back from billing. Your plan below is up to date.</p>}
      <section className="grid gap-4 rounded-xl border-2 border-brand-ink bg-card p-4 md:p-5">
        {plan.paid && !comp && (
          topLine
            ? <p className="text-[16px] font-semibold text-brand-ink text-balance">{topLine}</p>
            : !summary && <span aria-hidden className="h-6 w-4/5 animate-pulse rounded bg-muted motion-reduce:animate-none" />
        )}
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
          <div className="grid gap-1">
            <span className="text-[13px] font-semibold tracking-wide text-muted-foreground uppercase">Your plan</span>
            <strong className="text-[28px] leading-none font-semibold tracking-tight">{plan.label}</strong>
            {plan.unlimited && <span className="w-fit rounded-md bg-brand-yellow px-2 py-0.5 text-[13px] font-semibold text-brand-ink">+ {ADDON_NAME}</span>}
          </div>
          {comp ? <strong className="text-[32px] leading-none font-semibold tracking-tight">Free</strong> : <Price cents={monthly} size="md" />}
        </div>
        {!plan.sold && <span className="-mt-2 text-sm text-muted-foreground">No longer offered. Yours to keep.</span>}
        {used !== null && (
          <div className="grid gap-1.5 rounded-lg bg-brand-paper px-3.5 py-3">
            <p className="flex flex-wrap items-baseline justify-between gap-x-3 text-[15px]">
              <span><strong className="tabular text-[20px] font-semibold">{used.toLocaleString("en-US")}</strong><span className="text-muted-foreground"> of {allowance.toLocaleString("en-US")} calls used</span></span>
              {renewLine && <span className="text-sm text-muted-foreground">{renewLine}</span>}
            </p>
            <span aria-hidden className="h-2 overflow-hidden rounded-full bg-brand-ink/10"><span className={cn("block h-full rounded-full", used > allowance ? "bg-amber-500" : "bg-brand-ink")} style={{ width: `${Math.min(100, allowance > 0 ? (used / allowance) * 100 : 0)}%` }} /></span>
          </div>
        )}
        <dl className="divide-y border-t">
          {facts.map(([key, value]) => (
            <div key={key} className="flex items-baseline justify-between gap-4 py-2">
              <dt className="text-[15px] text-muted-foreground">{key}</dt>
              <dd className="tabular text-[15px] font-semibold">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="text-sm text-muted-foreground text-pretty">{COUNT_NOTE}</p>
        {/* A complimentary shop (the Google review account) has no card or Stripe billing to open. */}
        {comp && billingNote && <p role={billing ? "alert" : undefined} className="rounded-md bg-secondary px-3 py-2.5 text-[15px] text-pretty">{billingNote}</p>}
      </section>

      {/* The app never charges anything itself (App Store rule 3.1.1): in the iPhone app the plan, card, bills and
          add-ons open on callotto.co in Safari, under a billing-only sign-in, and this page refreshes when the owner
          comes back (lib/handoff.ts). The Android app still opens them in the browser. */}
      {native && !comp && (usesSheet()
        ? <ManageBillingCard onDone={() => void reload()} />
        : (
          <SettingsCard title="Change plan or card" description="Opens callotto.co in your browser.">
            <Button size="tap" variant="outline" className={actionClass} asChild><a href="/app/settings/plan" target="_blank" rel="noreferrer"><ExternalLink />Open in browser</a></Button>
          </SettingsCard>
        ))}
      {!native && !creator && plan.plans.length > 0 && (
        <SettingsCard title="Change plan" description={plan.paid ? "Your team shares the plan’s calls. You see the price before anything is charged." : "Your team shares the plan’s calls. We’ll use this plan when you add your card."}>
          <PlanCards compact plans={plan.plans} picked={proposal.plan} currentId={plan.id} disabled={busy} onPick={(id) => setProposal((current) => ({ ...current, plan: id }))} />
          {shownUnlimitedPlan?.unlimited && <UnlimitedAddOn id="settings-unlimited" plan={shownUnlimitedPlan} checked={proposalUnlimited} disabled={busy} onCheckedChange={flipUnlimited} />}
          {changed && <PriceSummary label="New price" big={<>{cents(newMonthly)}<span className="text-[15px] font-medium text-muted-foreground"> a month</span></>} line={todayLine}>
            <span className="grid gap-2 sm:flex sm:items-center">
              <Button size="tap" variant="brand" className={actionClass} disabled={busy || (plan.paid && !quote)} onClick={() => (plan.paid ? setConfirmOpen(true) : void apply())}>
                {target && target.id !== plan.id ? `Switch to ${target.label}` : proposalUnlimited ? `Add ${ADDON_NAME}` : `Turn off ${ADDON_NAME}`}
              </Button>
              <Button size="tap" variant="ghost" className="sm:w-auto" disabled={busy} onClick={revert}>Keep my plan</Button>
            </span>
          </PriceSummary>}
        </SettingsCard>
      )}

      <AlertDialog open={confirmOpen} onOpenChange={(open) => { if (!open && !busy) revert() }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{words?.title ?? "Checking the price…"}</AlertDialogTitle>
            <AlertDialogDescription className="text-[16px] text-pretty text-brand-ink">
              {words?.body ?? (quoteError ?? "One moment. Nothing is charged until you confirm.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy} onClick={revert}>Cancel</AlertDialogCancel>
            <Button size="tap" variant="brand" disabled={busy || !quote} onClick={() => void apply()}>{busy ? <Loader2 className="animate-spin" /> : null}{words?.action ?? "Confirm"}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Paying: card, bills and cancel, all on this page. */}
      {!comp && plan.paid && (
        <>
          {billingNote && <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-950">{billingNote}</p>}
          {!native && <CardOnFileCard details={details} onChanged={setDetails} />}
          <BillsCard details={details} tz={tz} />
          <CancelCard summary={summary} tz={tz} onSummary={setSummary} />
        </>
      )}
      {!comp && !plan.paid && !native && (
        <SettingsCard title="Start your plan" description="Add a card to start answering calls.">
          {billingNote && <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-950">{billingNote}</p>}
          <form method="post" action={readSheetMode(dashboard?.sheet) ? "/app/billing/checkout?as=billing" : "/app/billing/checkout"}>
            <input type="hidden" name="csrf" value={csrf} />
            {/* Paying from here continues setup, where the line turns on the moment the owner is back. */}
            <input type="hidden" name="from" value="start" />
            {/* The plan and add-on picked above, so Stripe opens on exactly that price. */}
            <input type="hidden" name="plan" value={proposal.plan} />
            <input type="hidden" name="unlimited" value={proposalUnlimited ? "yes" : "no"} />
            <Button size="tap" variant="brand" className={actionClass}>Start your plan</Button>
          </form>
        </SettingsCard>
      )}
    </>
  )
}

/* ---------------------------------------------------------------- Team */

export function TeamSection() {
  return (
    <SettingsCard title="Teammates" description="Invite people who handle calls with you. Each one signs in with their own email.">
      <dl className="divide-y border-y">
        {[
          ["They can", "See Calls, Jobs and Calendar, call customers back and mark jobs done."],
          ["They can’t", "Change billing, these settings, or delete calls."],
          ["Their calendar", "Each connects their own Google Calendar and sets their own hours."],
          ["Calls", "Your team shares your plan’s calls."],
        ].map(([key, value]) => (
          <div key={key} className="grid gap-0.5 py-3 sm:grid-cols-[9rem_1fr] sm:gap-4">
            <dt className="text-[15px] text-muted-foreground">{key}</dt>
            <dd className="text-[15px]">{value}</dd>
          </div>
        ))}
      </dl>
      <Button size="tap" variant="outline" className={actionClass} asChild><a href="/app/team">Invite or manage teammates</a></Button>
    </SettingsCard>
  )
}

/* ---------------------------------------------------------------- Your data */

/** Which calls the spreadsheet holds; the server counts the days in the shop's time zone (src/http/calls-csv.ts). */
const CSV_RANGES: Array<[string, string]> = [["today", "Today"], ["7d", "Last 7 days"], ["30d", "Last 30 days"], ["all", "All time"]]

/**
 * Walk 12: the export is a calls spreadsheet only, no settings (the owner: one "everything" file was not what they
 * wanted). Pick the range, then Download.
 */
function CallsDownload({ shopId }: { shopId: string }) {
  const [range, setRange] = useState("30d")
  return (
    <div className="grid gap-4">
      <fieldset className="grid gap-2">
        <legend className="mb-1.5 text-[15px] font-medium">Which calls</legend>
        <RadioGroup value={range} onValueChange={setRange} className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
          {CSV_RANGES.map(([value, label]) => (
            <label key={value} className="flex min-h-11 cursor-pointer items-center gap-3">
              <RadioGroupItem value={value} className="size-5 bg-card" />
              <span className="text-[15px] font-medium">{label}</span>
            </label>
          ))}
        </RadioGroup>
      </fieldset>
      <Button size="tap" variant="outline" className={actionClass} asChild><a href={`/api/app/shops/${encodeURIComponent(shopId)}/calls.csv?range=${range}`} download><Download />Download spreadsheet</a></Button>
    </div>
  )
}

/** Back from a refused delete: what went wrong, said next to the form. */
// "confirm" is worded for the boxes on screen (lib/delete-account.ts).
const DELETE_PROBLEMS: Record<string, string> = {
  confirm: "Type DELETE in the box.",
  password: "That password isn’t right. Try again, or sign in again with Google or an email link instead.",
  slow: "Too many tries. Wait 15 minutes, or sign in again with Google or an email link.",
  plan: "We couldn’t cancel your plan, so nothing was deleted. Please try again.",
  line: "We couldn’t disconnect your line, so nothing was deleted. Try again.",
  recording: "A call recording couldn’t be deleted. Your line is paused and nothing else was removed. Try again.",
}
/** Re-sign-in lands back here with the delete form open. */
const SIGN_IN_TO_DELETE = `/login?next=${encodeURIComponent("/app/settings/data?delete=open")}`

export function DataSection() {
  const { settings } = useSettings()
  const forwardingNote = deleteForwardingNote(useMode().dashboard?.line)
  const [params] = useSearchParams()
  const deleteParam = params.get("delete")
  const deleteBack = deleteParam === "open" || deleteParam === "signin" || (deleteParam && Object.prototype.hasOwnProperty.call(DELETE_PROBLEMS, deleteParam)) ? deleteParam : null
  const [confirmDelete, setConfirmDelete] = useState(Boolean(deleteBack))
  // Signed in within the last 10 minutes (any way): that proves it's the owner, no password needed.
  // Otherwise a password account types its password; Google, Microsoft or email-link accounts sign in again.
  const hasPassword = settings.signIn?.hasPassword ?? true
  const recent = settings.signIn?.recent ?? false
  const needsFreshSignIn = !hasPassword && !recent
  const askPassword = hasPassword && !recent
  // Caught here before sending: the wrong word typed (walk 12-03). Shown where the owner is, never after a reload.
  const [typedWrong, setTypedWrong] = useState(false)
  const serverProblem = deleteBack === "signin"
    ? (hasPassword ? "It’s been over 10 minutes since you signed in. Enter your password, or sign in again." : null)
    : deleteBack === "confirm" ? deleteConfirmProblem(askPassword)
    : deleteBack && Object.prototype.hasOwnProperty.call(DELETE_PROBLEMS, deleteBack) ? DELETE_PROBLEMS[deleteBack]! : null
  const problem = typedWrong ? deleteConfirmProblem(askPassword) : serverProblem
  const badPassword = !typedWrong && (deleteBack === "password" || deleteBack === "signin")
  const badConfirm = typedWrong || deleteBack === "confirm"
  // Back from the server with a problem: the card in view and the field to fix focused. After the page's own move to
  // the top (SectionPage), or that move wins and the problem sits below the fold (walk 12-03).
  useEffect(() => {
    if (!deleteBack) return
    const frame = requestAnimationFrame(() => {
      document.getElementById("delete-account")?.scrollIntoView({ block: "center" })
      document.getElementById(badConfirm ? "delete-confirm" : badPassword && askPassword ? "delete-password" : "delete-problem")?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [deleteBack, badPassword, badConfirm, askPassword])
  // Return in either box never sends the form: only the red button deletes (walk 12-03 re-check).
  const holdReturn = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault()
  }
  const checkConfirm = (event: React.FormEvent<HTMLFormElement>) => {
    const typed = new FormData(event.currentTarget).get("confirm")
    if (deleteConfirmed(typeof typed === "string" ? typed : "")) return
    event.preventDefault()
    setTypedWrong(true)
    const field = document.getElementById("delete-confirm")
    field?.focus({ preventScroll: true })
    field?.scrollIntoView({ block: "center", behavior: "smooth" })
  }
  return (
    <>
      <SettingsCard title="Download your calls" description="Your calls as a spreadsheet. Opens in Excel or Google Sheets.">
        <CallsDownload shopId={settings.shopId} />
      </SettingsCard>
      <SettingsCard title="Sign out">
        <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-center sm:gap-6">
          <span className="text-[15px]">Sign out of this phone or computer.</span>
          <Button size="tap" variant="outline" className="w-full sm:w-52" asChild><a href="/logout"><LogOut />Sign out</a></Button>
        </div>
        <form method="post" action="/app/account/sign-out-everywhere" className="grid gap-3 border-t pt-4 sm:grid-cols-[1fr_auto] sm:items-center sm:gap-6">
          <input type="hidden" name="csrf" value={settings.csrf} />
          <span className="text-[15px]">Sign out of every phone and computer, this one too. Use it if a phone is lost.</span>
          <Button size="tap" variant="outline" className="w-full sm:w-52">Sign out everywhere</Button>
        </form>
      </SettingsCard>
      <SettingsCard danger id="delete-account" title="Delete your account" description="This cancels your plan, disconnects your line and deletes every call, transcript, recording, follow-up and setting. Jobs on your calendar stay there.">
        {!confirmDelete ? (
          <Button size="tap" variant="outline" className={cn(actionClass, "border-red-200 text-red-700 hover:bg-red-50")} type="button" onClick={() => setConfirmDelete(true)}>Delete my account…</Button>
        ) : needsFreshSignIn ? (
          <div className="grid gap-3">
            <p className="text-[15px]">For your safety, sign in again first. Then you have 10 minutes to delete.</p>
            <Button size="tap" variant="outline" className={actionClass} asChild><a href={SIGN_IN_TO_DELETE}>Sign in again</a></Button>
          </div>
        ) : (
          <form method="post" action="/app/account/delete" className="grid gap-4" onSubmit={checkConfirm}>
            <input type="hidden" name="csrf" value={settings.csrf} />
            <p className="text-[15px]">This deletes <strong>{settings.businessName || "this shop"}</strong> for good.</p>
            {forwardingNote && <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-950">Before you delete: your Call Otto number is given up, so calls still forwarded to it will go nowhere. {forwardingNote}</p>}
            {problem && <p role="alert" id="delete-problem" tabIndex={-1} className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-900">{problem}</p>}
            <Pair>
              <Field label="Type DELETE"><Input id="delete-confirm" name="confirm" autoComplete="off" required defaultValue={problem && !badConfirm && askPassword ? "DELETE" : undefined} aria-invalid={badConfirm || undefined} aria-describedby={badConfirm ? "delete-problem" : undefined} onInput={() => setTypedWrong(false)} onKeyDown={holdReturn} enterKeyHint="done" className={fieldClass} /></Field>
              {askPassword ? (
                <Field label="Your password">
                  <Input id="delete-password" name="password" type="password" autoComplete="current-password" required onKeyDown={holdReturn} enterKeyHint="done" aria-invalid={deleteBack === "password" || undefined} aria-describedby={badPassword && problem ? "delete-problem" : undefined} className={fieldClass} />
                </Field>
              ) : null}
            </Pair>
            {askPassword && <p className="text-sm text-muted-foreground">Forgot it? <a className="font-medium text-foreground underline underline-offset-4" href={SIGN_IN_TO_DELETE}>Sign in again with Google or an email link</a>, then delete here within 10 minutes.</p>}
            <Button size="tap" className={cn(actionClass, "bg-red-600 text-white hover:bg-red-700")}>Delete my account for good</Button>
          </form>
        )}
      </SettingsCard>
    </>
  )
}
