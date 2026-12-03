import type { ReactNode } from "react"
import { CalendarClock, ChevronDown, MapPin, MessageSquare, Phone, ShieldAlert, TriangleAlert } from "lucide-react"
import { toast } from "sonner"
import { useMode } from "@/lib/mode"
import { ToneBadge } from "./bits"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import type { Tone } from "@/lib/derive"
import { callerLabel, formatPhone, mapsUrl, visitWords } from "@/lib/format"
import { nativePlatform } from "@/lib/native"
import { openAddressInMaps } from "@/lib/maps-native"
import { textFromThisPhone } from "@/lib/sms-native"
import { smsDraft, smsHref } from "@/lib/sms-draft"
import type { ApiCall } from "@/lib/types"
import { cn } from "@/lib/utils"

export const ASSISTANT_NAME = "Otto"

/** `page`: the call's own screen, where the caller's name is the page's one h1; in a panel beside a list it's an h2. */
export function CallHeader({ call, tone, label, page = false }: { call: ApiCall; tone: Tone; label: string; page?: boolean }) {
  const Heading = page ? "h1" : "h2"
  return (
    // ph-no-capture on every block that shows a caller's name, number or address: never sent to PostHog.
    <div className="ph-no-capture grid gap-1.5">
      <div className="flex items-start justify-between gap-3">
        <Heading className="text-2xl leading-tight font-semibold tracking-tight">{callerLabel(call)}</Heading>
        <ToneBadge tone={tone} className="mt-0.5 h-7 px-2.5 text-sm">{label}</ToneBadge>
      </div>
      <p className="text-base text-foreground/85">{call.fields.problemDescription || (call.outcome === "ignored_spam" ? "Robocall or sales pitch. Nothing to do." : "No problem summary captured")}</p>
    </div>
  )
}

/**
 * What Otto told the caller to do in an emergency, said as that (walk 12: on its own it read as an order to the owner
 * to leave the house). The same words as the owner's email.
 */
export function SafetyNote({ call }: { call: ApiCall }) {
  if (!call.emergency?.immediateInstruction) return null
  return (
    <p className="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2.5 text-[15px] text-red-800 ring-1 ring-red-200 ring-inset">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" />
      <span>Otto told the caller: <strong className="font-semibold">{call.emergency.immediateInstruction}</strong></span>
    </p>
  )
}

/** Likely spam: no Call back or Text, so a robocaller never gets a call back by accident. */
export function SpamNote() {
  return (
    <p className="flex items-start gap-2 rounded-lg bg-secondary px-3 py-2.5 text-[15px] text-foreground/85">
      <ShieldAlert className="mt-0.5 size-4 shrink-0" />
      <span>Call Otto flagged this as likely spam. It doesn’t count toward your calls and needs no call back.</span>
    </p>
  )
}

/**
 * A time the caller asked for that nobody has confirmed (walk 11-30: "does the user have to call to confirm, then
 * tap Done?"). Yes, and it says so: Otto didn't book it, the owner calls the customer, then Done > Booked puts it on
 * the calendar. We can't see calls made from the owner's own phone, so nothing marks it by itself.
 */
export function ConfirmNote({ call, when }: { call: ApiCall; when: string }) {
  const name = call.fields.callerName?.trim().split(/\s+/)[0] ?? "The caller"
  return (
    <p className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2.5 text-[15px] text-amber-950 ring-1 ring-amber-200 ring-inset">
      <CalendarClock className="mt-0.5 size-4 shrink-0" />
      <span>{name} asked for {when}. Otto didn’t book it. Call or text {name === "The caller" ? "them" : name} to confirm, then tap Done and pick Booked.</span>
    </p>
  )
}

/**
 * The Text button's link: the phone's message app on a draft written from the call (lib/sms-draft). A booked visit's
 * draft confirms its time; `confirming` (a time the caller asked for that nobody has confirmed yet) asks whether that
 * time still works.
 */
export function textHref(call: ApiCall, shop: string | null, tz: string, confirming = false): string | null {
  if (!call.phone) return null
  const start = call.fields.requestedStart
  const bookedFor = call.outcome === "booked" && start ? visitWords(start, tz) : null
  const askedFor = !bookedFor && confirming && start ? visitWords(start, tz) : null
  const draft = smsDraft({ callerName: call.fields.callerName, problem: call.fields.problemDescription, shop, bookedFor, askedFor, emergency: Boolean(call.emergency?.emergency) })
  const touchMac = typeof navigator !== "undefined" && navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1
  return smsHref(call.phone, draft, typeof navigator === "undefined" ? "" : navigator.userAgent, touchMac)
}

/**
 * A time the caller asked for is still waiting on the owner's yes: it isn't booked and the follow-up is still open.
 * The note says "Call or text", and Text's draft asks whether that time still works.
 */
export function confirmingTime(call: ApiCall, task: { status: string } | null | undefined): boolean {
  return call.outcome !== "ignored_spam" && Boolean(call.fields.requestedStart) && call.outcome !== "booked" && Boolean(task) && task!.status !== "completed" && task!.status !== "cancelled"
}

/** "Call Linda": who you're about to call. No name: a plain "Call" (walk 12: "Call back" beside a "Call back" badge read as a status). */
export function callLabel(call: ApiCall): string {
  const first = call.fields.callerName?.trim().split(/\s+/)[0]
  return first && first.length <= 10 ? `Call ${first}` : "Call"
}

/**
 * What the green button really does: a tel: link. On a phone it opens the dialer and the call goes out from
 * the owner's own phone, so the customer sees the owner's number. On a computer it hands off to the computer's
 * calling app (FaceTime / iPhone on a Mac, Phone Link on Windows) or does nothing if none is set up.
 */
export function CallBackNote({ call }: { call: ApiCall }) {
  if (!call.phone || call.outcome === "ignored_spam") return null
  const name = call.fields.callerName?.trim().split(/\s+/)[0] ?? "The caller"
  return (
    <p className="ph-no-capture -mt-1 text-sm text-muted-foreground text-pretty">
      <span className="lg:hidden">Calls {formatPhone(call.phone)} from your phone. {name} sees your number.</span>
      <span className="max-lg:hidden">Dials {formatPhone(call.phone)} with your computer’s calling app, or call it from your phone. {name} sees your number.</span>
    </p>
  )
}

export interface Action {
  key: string; label: string; icon: ReactNode; href?: string; external?: boolean; onClick?: () => void; primary?: boolean; disabled?: boolean
  /**
   * Reach out (Call, Text) and look up (Map) share the top row, each in its own color; status (Done, Later, Change time, Reopen)
   * sits below a divider, with one line on what they do (StatusBar).
   */
  group: "reach" | "look" | "status"
  /** A save is in flight for this call (with `disabled`). */
  busy?: boolean
  /** A tile that opens a short menu (Later: 1 hour, 4 hours, tomorrow), each choice with the time it means (`detail`). */
  menu?: Array<{ label: string; onSelect: () => void; detail?: string }>
  /** One line at the top of the menu: what every choice does (Later: it moves to Waiting and comes back). */
  menuNote?: string
}

/**
 * Every call action, by kind. Top row, equal widths: reach out (one filled Call Linda, a navy-outline Text) and look
 * up (Map, the same outline). `reachNote` (what Call does) sits right under that row. Status below a divider
 * (StatusBar): a gray-outline Done (or Reopen) and a quiet Later. Call back, Text and Map never show for likely spam.
 * The call's own page passes no status here and shows StatusBar after the call's details instead (walk 12).
 */
export function ActionBar({ call, extra = [], reachNote, confirming = false, draft }: { call: ApiCall; extra?: Action[]; reachNote?: ReactNode; confirming?: boolean; draft?: { to: string; body: string } | null }) {
  const { preview, dashboard } = useMode()
  const address = call.fields.address?.trim() || null
  const spam = call.outcome === "ignored_spam"
  const actions: Action[] = []
  if (call.phone && !spam) {
    // The demo's numbers are made up: Call and Text say what they'd do instead of dialing a fake number.
    const demo = (what: string) => () => toast(`In your account, this ${what} ${call.fields.callerName?.split(" ")[0] ?? "the caller"} from your phone.`)
    // Three equal buttons in a phone row leave no room for a name: "Call" there, "Call Linda" when it's Call and Text.
    actions.push({ key: "call", label: address ? "Call" : callLabel(call), icon: <Phone />, ...(preview ? { onClick: demo("calls") } : { href: `tel:${call.phone}` }), primary: true, group: "reach" })
    // A draft written from the call ("Hi Linda, this is ... Saw you called about ..."): the owner only taps Send.
    // A booked visit: the draft confirms its time instead of asking for one; an asked-for time: whether it still works.
    // The call's page brings the server's draft (domain/owner-text-draft.ts); elsewhere the draft is written here.
    // The iPhone app opens the Messages sheet with it; a browser opens Messages with an sms: link. Either way the
    // owner taps Send: it goes from their own phone.
    const touchMac = typeof navigator !== "undefined" && navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1
    const href = draft ? smsHref(draft.to, draft.body, typeof navigator === "undefined" ? "" : navigator.userAgent, touchMac) : textHref(call, dashboard?.shop.businessName ?? null, dashboard?.shop.timezone ?? "America/New_York", confirming)!
    const text = preview ? { onClick: demo("texts") }
      : nativePlatform() === "ios" && draft ? { onClick: () => void textFromThisPhone({ to: draft.to, body: draft.body }) }
      : { href }
    actions.push({ key: "text", label: "Text", icon: <MessageSquare />, ...text, group: "reach" })
  }
  // Map: the iPhone app asks once which maps app (Google Maps, Waze, Apple Maps) and remembers it; Android opens
  // the phone's default maps app (geo:); a browser opens Google Maps.
  if (address && !spam) actions.push(nativePlatform() === "ios"
    ? { key: "map", label: "Map", icon: <MapPin />, onClick: () => void openAddressInMaps(address), group: "look" }
    : { key: "map", label: "Map", icon: <MapPin />, href: mapsUrl(address, nativePlatform()), external: true, group: "look" })
  actions.push(...extra)
  if (!actions.length) return null
  const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-ink"
  const tile = (action: Action) => cn(
    "flex min-h-14 flex-col items-center justify-center gap-1 rounded-xl px-1 text-[14px] font-semibold transition-colors [&_svg]:size-5",
    // Walk 11-26 re-walk: one row of equal widths, one filled action and the rest in one outline style.
    action.primary
      ? "min-h-13 min-w-0 flex-row gap-1.5 bg-primary px-2 text-[15px] text-primary-foreground hover:bg-primary/90"
      : "min-h-13 min-w-0 flex-row gap-1.5 rounded-xl border-2 border-primary bg-card px-2 text-[15px] font-semibold text-primary hover:bg-primary/5",
    focus,
    action.disabled && "pointer-events-none opacity-50",
  )
  const render = (action: Action) => action.href
    ? <a key={action.key} href={action.href} className={tile(action)} {...(action.external ? { target: "_blank", rel: "noreferrer" } : {})}>{action.icon}<span className="truncate">{action.label}</span></a>
    : <button key={action.key} type="button" className={tile(action)} disabled={action.disabled} aria-busy={action.busy || undefined} onClick={action.onClick}>{action.icon}<span className="truncate">{action.label}</span></button>
  const top = actions.filter((action) => action.group !== "status").sort((left, right) => Number(Boolean(right.primary)) - Number(Boolean(left.primary)))
  const status = actions.filter((action) => action.group === "status")
  return (
    <div className="ph-no-capture grid gap-3">
      {top.length > 0 && <div className="grid auto-cols-fr grid-flow-col gap-2">{top.map(render)}</div>}
      {reachNote}
      {status.length > 0 && <StatusBar actions={status} className={cn(top.length > 0 && "border-t pt-3")} />}
    </div>
  )
}

/**
 * What the owner does with the call once it's dealt with: Done (or Change time, Reopen) and Later. One line says what
 * they do (walk 12: "After the call" over them read like a heading for something else). Later's menu says the rest.
 */
export function StatusBar({ actions, className }: { actions: Action[]; className?: string }) {
  if (!actions.length) return null
  const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-ink"
  // Status buttons: the tap size (48px) on a phone or tablet, 40px with a mouse on a wide screen.
  const tile = (action: Action) => cn(
    "inline-flex items-center justify-center transition-colors [&_svg]:size-4",
    action.menu
      ? "h-12 gap-1.5 rounded-lg px-3 text-[15px] font-semibold text-muted-foreground hover:bg-muted hover:text-foreground lg:pointer-fine:h-11"
      : "h-12 gap-2 rounded-lg border border-muted-foreground bg-card px-4 text-[15px] font-semibold hover:bg-muted lg:pointer-fine:h-11",
    focus,
    action.disabled && "pointer-events-none opacity-50",
  )
  const open = actions.some((action) => action.key === "done")
  // Two plain buttons (Change time and Reopen): an equal-width pair across the whole width (walk 13: Reopen stopped
  // short of the edge). Done beside Later's quiet menu keeps its own widths.
  const pair = actions.length > 1 && actions.every((action) => !action.menu)
  return (
    <div className={cn("ph-no-capture grid gap-2", className)}>
      <div className={cn("gap-2", pair ? "grid auto-cols-fr grid-flow-col [&>*]:min-w-0" : "flex")}>{actions.map((action) => action.menu ? (
        <DropdownMenu key={action.key}>
          <DropdownMenuTrigger asChild><button type="button" className={tile(action)} disabled={action.disabled} aria-busy={action.busy || undefined}>{action.icon}{action.label}<ChevronDown /></button></DropdownMenuTrigger>
          <LaterMenu items={action.menu} note={action.menuNote} />
        </DropdownMenu>
      ) : <button key={action.key} type="button" className={tile(action)} disabled={action.disabled} aria-busy={action.busy || undefined} onClick={action.onClick}>{action.icon}<span className="truncate">{action.label}</span></button>)}</div>
      {open && <p className="text-sm text-muted-foreground text-pretty">Done takes it off your list. Later brings it back at a time you pick.</p>}
    </div>
  )
}

/**
 * Later's menu: what it does, once at the top, then each choice with the time it means. collisionPadding: on a phone
 * the menu is pushed in from the screen's edge, never flush against it (walk 12: its words touched the left edge).
 */
export function LaterMenu({ items, note }: { items: NonNullable<Action["menu"]>; note?: string }) {
  return (
    <DropdownMenuContent align="end" collisionPadding={16} className="w-72 max-w-[calc(100vw-2rem)]">
      {note && <DropdownMenuLabel className="px-2 pt-2 pb-1.5 text-[13px] leading-snug font-normal text-muted-foreground text-pretty">{note}</DropdownMenuLabel>}
      {items.map((item) => (
        <DropdownMenuItem key={item.label} className="min-h-11 justify-between gap-3 text-[15px]" onSelect={item.onSelect}>
          <span>{item.label}</span>
          {item.detail && <span className="tabular text-sm text-muted-foreground">{item.detail}</span>}
        </DropdownMenuItem>
      ))}
    </DropdownMenuContent>
  )
}

/** Label / value pairs. Long values wrap; nothing is joined with dots. */
export function Facts({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <dl className="ph-no-capture divide-y overflow-hidden rounded-xl border bg-card">
      {rows.map(([key, value]) => (
        <div key={key} className="grid grid-cols-[108px_1fr] gap-3 px-4 py-3">
          <dt className="text-sm text-muted-foreground">{key}</dt>
          <dd className="text-[15px] break-words">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/**
 * The caller's answers to the shop's own questions (Settings > "Ask every caller"): the question above its answer,
 * since a question is too long for the facts table's label column. Nothing when the call has none.
 */
export function ExtraAnswers({ call }: { call: ApiCall }) {
  const answers = call.fields.extraAnswers ?? []
  if (answers.length === 0) return null
  return (
    <section className="ph-no-capture grid gap-2">
      <h3 className="text-[15px] font-semibold">Your questions</h3>
      <dl className="divide-y overflow-hidden rounded-xl border bg-card">
        {answers.map((item) => (
          <div key={item.question} className="grid gap-0.5 px-4 py-3">
            <dt className="text-sm text-muted-foreground text-pretty">{item.question}</dt>
            <dd className="text-[15px] break-words">{item.answer}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

/**
 * The Address row: left out for a shop that takes no address, unless this call has one anyway. "Not given" when the
 * caller gave none (walk 12: "Not confirmed" read as given but unchecked); "(outside your area)" when Otto found it so.
 */
export function addressFact(call: ApiCall, asksAddress: boolean | undefined): Array<[string, string]> {
  const address = call.fields.address?.trim()
  if (!address) return asksAddress !== false ? [["Address", "Not given"]] : []
  return [["Address", call.outsideArea ? `${address} (outside your area)` : address]]
}

export function phoneFact(call: ApiCall): [string, string] {
  return ["Phone", call.phone ? formatPhone(call.phone) : "Not confirmed"]
}

interface Turn { speaker: "assistant" | "caller" | "other"; label: string; text: string }

const SPEAKERS: Array<[RegExp, Turn["speaker"]]> = [
  [/^(otto|ai assistant|assistant|agent|ai|call otto|front office|receptionist)\s*:\s*/i, "assistant"],
  [/^(caller|customer|user|client)\s*:\s*/i, "caller"],
]

/** "Assistant: …\nCaller: …" into turns; lines without a speaker continue the turn before them. */
export function parseTranscript(transcript: string, callerName: string | null): Turn[] {
  const turns: Turn[] = []
  for (const raw of transcript.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const match = SPEAKERS.find(([pattern]) => pattern.test(line))
    if (match) {
      const [pattern, speaker] = match
      turns.push({ speaker, label: speaker === "assistant" ? ASSISTANT_NAME : callerName ?? "Caller", text: line.replace(pattern, "") })
    } else if (turns.length) {
      turns[turns.length - 1]!.text += `\n${line}`
    } else {
      turns.push({ speaker: "other", label: "", text: line })
    }
  }
  return turns
}

/** The call, turn by turn: who spoke on its own line, clear space between speakers. */
export function Transcript({ call }: { call: ApiCall }) {
  if (!call.transcript) return <p className="text-[15px] text-muted-foreground">Transcript unavailable.</p>
  const turns = parseTranscript(call.transcript, call.fields.callerName)
  return (
    <ol className="ph-no-capture grid gap-5">
      {turns.map((turn, index) => (
        <li key={index} className={cn("grid gap-1 border-l-2 pl-3", turn.speaker === "assistant" ? "border-brand-yellow" : turn.speaker === "caller" ? "border-brand-ink/70" : "border-transparent")}>
          {turn.label && <span className={cn("text-[13px] font-semibold", turn.speaker === "assistant" ? "text-muted-foreground" : "text-foreground")}>{turn.label}</span>}
          <p className="text-[15px] leading-relaxed whitespace-pre-wrap">{turn.text}</p>
        </li>
      ))}
    </ol>
  )
}
