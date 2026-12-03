import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { ArrowDown, ArrowUp, ChevronDown, ChevronLeft, ChevronRight, Settings2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { CallLink } from "@/components/app/bits"
import { CallPanel } from "./today"
import { derive } from "@/lib/derive"
import { callerLabel, dateKey, timeOnly } from "@/lib/format"
import { useMediaQuery, useMode } from "@/lib/mode"
import { JUMP } from "@/lib/nav"
import { clockMinutes, dayWindow, hiddenVisits, layoutVisits, minSpanFor, openingMinutes, panelRoom, scrollToShow, VISIT_MIN_SPAN } from "@/lib/calendar-layout"
import { useFreshDashboard } from "@/lib/fresh"
import { CALENDAR_IN_BROWSER } from "@/lib/calendar-connect"
import { isNativeApp } from "@/lib/native"
import type { ApiCall } from "@/lib/types"
import { cn } from "@/lib/utils"

type View = "day" | "week" | "month"

/* Civil dates ("2026-11-23") in the shop's time zone; arithmetic in UTC so daylight saving never shifts a day. */
const toUtc = (key: string) => { const [y, m, d] = key.split("-").map(Number); return new Date(Date.UTC(y!, m! - 1, d!)) }
const keyOf = (date: Date) => date.toISOString().slice(0, 10)
const addDays = (key: string, days: number) => { const date = toUtc(key); date.setUTCDate(date.getUTCDate() + days); return keyOf(date) }
const weekday = (key: string) => toUtc(key).getUTCDay()
const startOfWeek = (key: string) => addDays(key, -weekday(key))
const fmt = (key: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...options }).format(toUtc(key))
function minutesIn(value: string, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(new Date(value))
  return Number(parts.find((part) => part.type === "hour")?.value ?? 0) * 60 + Number(parts.find((part) => part.type === "minute")?.value ?? 0)
}

/** "9a", "1:30p": fits a seventh of a phone screen. */
const shortTime = (minutes: number) => `${Math.floor(minutes / 60) % 12 || 12}${minutes % 60 ? `:${String(minutes % 60).padStart(2, "0")}` : ""}${minutes < 720 ? "a" : "p"}`

/**
 * booked: Otto booked it, or the owner marked it Booked. confirm: the caller asked for this time and Otto didn't book
 * it; the owner calls to confirm, then Done > Booked. done: closed another way (handled, not a fit).
 */
type VisitState = "booked" | "confirm" | "done"
interface Visit { call: ApiCall; day: string; minutes: number; state: VisitState }

// "Call to confirm" also has a dashed edge, so it differs from booked by shape, not only color.
const BLOCK: Record<VisitState, string> = { booked: "border-emerald-600 bg-emerald-100 text-emerald-950", confirm: "border-dashed border-amber-600 bg-amber-100 text-amber-950", done: "border-stone-400 bg-stone-100 text-stone-700" }
/** Not by color alone: a mark before the name says the same thing. Closed has its own (walk 12: a grey ✓ read as booked). */
const MARK: Record<VisitState, string> = { booked: "✓", confirm: "?", done: "–" }
const STATE_WORD: Record<VisitState, string> = { booked: "Booked", confirm: "Asked for, not booked", done: "Closed" }

/** What a click can land on without closing an open visit: another visit, a dialog or menu it opened, a toast. */
const KEEP_OPEN = "[data-visit], [role=dialog], [role=alertdialog], [role=menu], [data-sonner-toaster]"

/** Computer: the page header's one action. A phone shows the same link as a row under the calendar, with Google's state. */
export function CalendarHeaderActions() {
  const { base, member, preview, dashboard } = useMode()
  const wide = useMediaQuery("(min-width: 1024px)")
  // Not until the dashboard says who is looking (a team member never gets a Settings link), and not in the demo (no Settings there).
  if (!dashboard || member || preview || !wide) return null
  return <Link to={`${base}/settings/calendar`} state={JUMP} className="inline-flex h-11 items-center gap-2 rounded-lg border bg-card px-3 text-[15px] font-semibold hover:bg-muted"><Settings2 className="size-4" />Hours and Google Calendar</Link>
}

/** The open visit's panel on a computer: wide enough for the call's buttons and details, and no wider. */
const PANEL = 400

/**
 * Computer: while a visit's panel is open, where it starts (under the calendar's controls) and how much of the
 * grid's right side it would cover (lib/calendar-layout panelRoom). Kept up to date as the page scrolls or resizes.
 */
function usePanelRoom(open: boolean, controls: RefObject<HTMLElement | null>, calendar: RefObject<HTMLElement | null>) {
  const [room, setRoom] = useState<{ top: number; right: number } | null>(null)
  useLayoutEffect(() => {
    if (!open) { setRoom(null); return }
    const fit = () => {
      const bar = controls.current?.getBoundingClientRect()
      const box = calendar.current?.getBoundingClientRect()
      if (!bar || !box) return
      // clientWidth: the panel's right edge is the page's, left of any scrollbar.
      const next = panelRoom({ controlsBottom: bar.bottom, calendarRight: box.right, viewportWidth: document.documentElement.clientWidth, panelWidth: PANEL })
      setRoom((current) => current?.top === next.top && current.right === next.right ? current : next)
    }
    fit()
    window.addEventListener("resize", fit)
    // Capture: the page may scroll inside an element, not the window.
    window.addEventListener("scroll", fit, true)
    return () => { window.removeEventListener("resize", fit); window.removeEventListener("scroll", fit, true) }
  }, [open, controls, calendar])
  return room
}

export function CalendarPage() {
  const { dashboard, base, member, preview } = useMode()
  const [params, setParams] = useSearchParams()
  const wide = useMediaQuery("(min-width: 1024px)")
  // A phone opens on one day (a week of columns is too cramped there); a computer opens on the week.
  const phone = useMediaQuery("(max-width: 767px)")
  const touch = useRef<{ x: number; y: number } | null>(null)
  const calendarBox = useRef<HTMLElement>(null)
  const controls = useRef<HTMLDivElement>(null)
  const room = usePanelRoom(wide && Boolean(dashboard) && params.has("call"), controls, calendarBox)
  useFreshDashboard()
  if (!dashboard) return null
  const d = derive(dashboard)
  const today = dateKey(new Date(d.nowMs), d.tz)
  // The demo opens on the week, so its visits show on a phone too (its day can be empty).
  const view: View = (["day", "week", "month"] as View[]).find((item) => item === params.get("view")) ?? (phone && !preview ? "day" : "week")
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(params.get("date") ?? "") ? params.get("date")! : today
  // Days off (Settings › Hours and calendar): shaded quietly; Otto books nothing on them.
  const daysOff = dashboard.shop.daysOff ?? []
  const isOff = (day: string) => daysOff.some((entry) => entry.start <= day && day <= entry.end)
  const selected = params.get("call") ? d.callsById.get(params.get("call")!) ?? null : null
  // d.calls: a call the owner marked Booked sits at the time they picked (walk 11-30); one marked spam leaves the calendar.
  const visits: Visit[] = d.calls
    .filter((call) => call.fields.requestedStart && call.outcome !== "ignored_spam" && d.taskFor(call.id)?.ownerOutcome !== "spam")
    .map((call) => ({ call, day: dateKey(new Date(call.fields.requestedStart!), d.tz), minutes: minutesIn(call.fields.requestedStart!, d.tz), state: (call.outcome === "booked" ? "booked" : d.taskFor(call.id)?.status === "completed" ? "done" : "confirm") as VisitState }))
    .sort((left, right) => left.call.fields.requestedStart!.localeCompare(right.call.fields.requestedStart!))
  const go = (next: { view?: View; date?: string }) => {
    const search = new URLSearchParams(params)
    if (next.view) search.set("view", next.view)
    if (next.date) search.set("date", next.date)
    search.delete("call")
    setParams(search, { replace: true })
  }
  const step = (direction: 1 | -1) => {
    if (view === "day") return go({ date: addDays(anchor, direction) })
    if (view === "week") return go({ date: addDays(anchor, 7 * direction) })
    const date = toUtc(anchor)
    date.setUTCDate(1)
    date.setUTCMonth(date.getUTCMonth() + direction)
    return go({ date: keyOf(date) })
  }
  const weekStart = startOfWeek(anchor)
  const title = view === "day" ? fmt(anchor, { weekday: "short", month: "short", day: "numeric" })
    : view === "week" ? `${fmt(weekStart, { month: "short", day: "numeric" })} – ${fmt(addDays(weekStart, 6), fmt(weekStart, { month: "short" }) === fmt(addDays(weekStart, 6), { month: "short" }) ? { day: "numeric" } : { month: "short", day: "numeric" })}`
    : fmt(anchor, { month: "long", year: "numeric" })
  const close = () => { const search = new URLSearchParams(params); search.delete("call"); setParams(search, { replace: true }) }
  // Beside an open visit's panel the week scrolls sideways; a swipe there scrolls it instead of changing weeks.
  const sideways = view === "week" && Boolean(selected && room?.right)
  return (
    <div className="grid grid-cols-1 gap-6">
      <section ref={calendarBox} className="grid min-w-0 content-start gap-3">
        {/* Not connected yet: the way to connect sits at the top, where people look first. */}
        {!member && !preview && !dashboard.googleConnected && dashboard.googleAvailable && (
          <div className="grid gap-3 rounded-xl border bg-card px-4 py-3 sm:flex sm:items-center sm:justify-between">
            <span className="grid"><strong className="text-base font-semibold">Put jobs on your Google Calendar</strong><span className="text-sm text-muted-foreground">Otto checks when you’re busy and adds the jobs you confirm.</span></span>
            {/* The app can't finish Google's sign-in (lib/calendar-connect.ts): it says where to connect instead. */}
            {isNativeApp()
              ? <p className="rounded-md bg-secondary px-3 py-2.5 text-[15px] text-pretty sm:max-w-80">{CALENDAR_IN_BROWSER}</p>
              : <Button size="tap" variant="brand" className="w-full sm:w-auto" asChild><a href="/app/integrations/google/start">Connect Google Calendar</a></Button>}
          </div>
        )}
        {/* A phone: one row (walk 13: three rows of controls left little room for the hours). Day, Week or Month is a
            short menu; Today shows only away from today. A computer keeps the three tabs. */}
        {phone ? (
          <div ref={controls} className="flex min-w-0 items-center gap-1.5">
            <button type="button" aria-label="Previous" onClick={() => step(-1)} className="grid size-11 shrink-0 place-items-center rounded-lg border bg-card hover:bg-muted"><ChevronLeft className="size-5" /></button>
            <button type="button" aria-label="Next" onClick={() => step(1)} className="grid size-11 shrink-0 place-items-center rounded-lg border bg-card hover:bg-muted"><ChevronRight className="size-5" /></button>
            <h2 className="tabular ml-1 min-w-0 flex-1 text-base leading-tight font-semibold tracking-tight">{title}</h2>
            {anchor !== today && <button type="button" onClick={() => go({ date: today })} className="h-11 shrink-0 rounded-lg border bg-card px-3 text-[15px] font-semibold hover:bg-muted">Today</button>}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" aria-label={`Calendar view: ${view}`} className="inline-flex h-11 shrink-0 items-center gap-1 rounded-lg border bg-card pr-2 pl-3 text-[15px] font-semibold capitalize hover:bg-muted">{view}<ChevronDown className="size-4 text-muted-foreground" /></button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" collisionPadding={16} className="w-40">
                <DropdownMenuRadioGroup value={view} onValueChange={(value) => go({ view: value as View })}>
                  {(["day", "week", "month"] as View[]).map((item) => <DropdownMenuRadioItem key={item} value={item} className="min-h-11 text-[15px] capitalize">{item}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : (
        <div ref={controls} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
          <div className="flex items-center gap-1.5">
            <button type="button" aria-label="Previous" onClick={() => step(-1)} className="grid size-11 shrink-0 place-items-center rounded-lg border bg-card hover:bg-muted"><ChevronLeft className="size-5" /></button>
            <button type="button" aria-label="Next" onClick={() => step(1)} className="grid size-11 shrink-0 place-items-center rounded-lg border bg-card hover:bg-muted"><ChevronRight className="size-5" /></button>
            <button type="button" onClick={() => go({ date: today })} disabled={anchor === today} className="h-11 shrink-0 rounded-lg border bg-card px-3.5 text-[15px] font-semibold hover:bg-muted disabled:opacity-50">Today</button>
            <h2 className="tabular ml-2 text-lg font-semibold tracking-tight">{title}</h2>
          </div>
          <div className="flex items-center gap-2 max-sm:w-full">
            <div role="tablist" aria-label="Calendar view" className="grid grid-cols-3 gap-1 rounded-lg bg-secondary p-1 max-sm:flex-1">
              {(["day", "week", "month"] as View[]).map((item) => (
                <button key={item} role="tab" aria-selected={view === item} type="button" onClick={() => go({ view: item })}
                  // 44px tall: a full-size target, like every other control.
                  className={cn("h-11 rounded-md px-4 text-[15px] font-semibold capitalize", view === item ? "bg-card shadow-sm ring-1 ring-border" : "text-muted-foreground hover:bg-card/60")}>{item}</button>
              ))}
            </div>
          </div>
        </div>
        )}

        {/* Day and Week beside an open visit's panel end left of it; the week scrolls sideways to the opened day. */}
        <div className="min-w-0" style={room && selected && view !== "month" ? { marginRight: room.right } : undefined}
          onTouchStart={(event) => { const point = event.touches[0]!; touch.current = { x: point.clientX, y: point.clientY } }}
          onTouchEnd={(event) => {
            const start = touch.current; touch.current = null
            const point = event.changedTouches[0]
            if (!start || !point || sideways) return
            const dx = point.clientX - start.x
            if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(point.clientY - start.y) * 1.5) step(dx < 0 ? 1 : -1)
          }}
        >
          {view === "month"
            ? <MonthGrid anchor={anchor} today={today} visits={visits} isOff={isOff} wide={wide} onDay={(day) => go({ view: "day", date: day })} selectedId={selected?.id ?? null} />
            : view === "week" && phone ? <WeekList days={Array.from({ length: 7 }, (_, index) => addDays(weekStart, index))} today={today} visits={visits} isOff={isOff} tz={d.tz} onDay={(day) => go({ view: "day", date: day })} />
            : <TimeGrid days={view === "day" ? [anchor] : Array.from({ length: 7 }, (_, index) => addDays(weekStart, index))} today={today} visits={visits} isOff={isOff} tz={d.tz} nowMs={d.nowMs} detailed={view === "day" || wide} selectedId={selected?.id ?? null} sideways={sideways} onDay={(day) => go({ view: "day", date: day })}
                fit={phone && view === "day" ? { opens: clockMinutes(dashboard.shop.opensAt, 8 * 60), closes: clockMinutes(dashboard.shop.closesAt, 17 * 60) } : undefined} />}
        </div>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-muted-foreground">
          <span className="inline-flex items-center gap-2"><i aria-hidden className="grid size-4 place-items-center rounded-sm bg-emerald-500 text-[11px] font-bold text-white not-italic">✓</i>Booked</span>
          <span className="inline-flex items-center gap-2"><i aria-hidden className="grid size-4 place-items-center rounded-sm bg-amber-400 text-[11px] font-bold text-amber-950 not-italic">?</i>Your caller asked for this time. You still need to call to confirm, then you can mark it booked.</span>
          {visits.some((visit) => visit.state === "done") && <span className="inline-flex items-center gap-2"><i aria-hidden className="grid size-4 place-items-center rounded-sm bg-stone-300 text-[11px] font-bold text-stone-700 not-italic">{MARK.done}</i>Closed, no visit</span>}
        </div>
        {/* A jump into Settings: its "‹ Settings" goes to Settings, not back here. */}
        {!member && !preview && <Link to={`${base}/settings/calendar`} state={JUMP} className="flex min-h-14 items-center justify-between gap-3 rounded-xl border bg-card px-4 py-2.5 lg:hidden">
          <span className="grid"><strong className="text-base font-semibold">Hours and Google Calendar</strong><span className="text-sm text-muted-foreground">{dashboard.googleConnected ? "Google Calendar connected" : dashboard.googleAvailable ? "Google Calendar not connected" : "Appointment hours and booking"}</span></span>
          <ChevronRight className="size-5 shrink-0 text-muted-foreground" />
        </Link>}
      </section>
      {/* Computer: the visit opens in a panel at the calendar's right, not a side column (walk 12: a side column
          squeezed the week until every visit was cut off and moved the Day/Week/Month control). It starts under the
          controls, so Day/Week/Month stays in view, and the week beside it scrolls sideways to the opened visit
          (walk 12: the panel hid Thu to Sat, the control and a Fri or Sat visit's own block). Not modal: another
          visit in view opens with one click; Esc or Close shuts it. A phone opens the call's own page instead. */}
      {wide && (
        <Sheet open={Boolean(selected)} onOpenChange={(open) => { if (!open) close() }} modal={false}>
          <SheetContent side="right" showCloseButton={false} aria-describedby={undefined}
            // Closes on a click on the calendar, never when focus moves to Done's question or a toast. A click on another
            // visit opens that one, instead of closing this one after it opened.
            onFocusOutside={(event) => event.preventDefault()}
            // A drag on the week's scrollbar scrolls it, and keeps the panel open.
            onPointerDownOutside={(event) => { const original = event.detail.originalEvent; if ((original.target as Element | null)?.closest?.(KEEP_OPEN) || onScrollbar(original)) event.preventDefault() }}
            style={room ? { top: room.top } : undefined}
            // block: as a flex item the call's panel was squeezed to the screen's height and cut its details off.
            className={cn("block overflow-y-auto bg-background p-5 shadow-2xl data-[side=right]:h-auto data-[side=right]:w-[400px] data-[side=right]:sm:max-w-[400px]", room && room.top > 0 && "data-[side=right]:rounded-tl-xl data-[side=right]:border-t")}>
            <SheetTitle className="sr-only">{selected ? callerLabel(selected) : "Visit"}</SheetTitle>
            <div className="mb-2 flex justify-end"><button type="button" onClick={close} className="inline-flex h-11 items-center gap-1.5 rounded-lg px-3 text-[15px] font-semibold hover:bg-muted"><X className="size-4" />Close</button></div>
            {/* The sheet scrolls as one, so the panel's own height cap and scroll are off here. */}
            {selected && <div className="[&>section]:max-h-none [&>section]:overflow-visible"><CallPanel call={selected} task={d.taskFor(selected.id)} tz={d.tz} standalone={false} /></div>}
          </SheetContent>
        </Sheet>
      )}
    </div>
  )
}

/** A pointer press on an element's own scrollbar, not its content. */
function onScrollbar(event: Event): boolean {
  const target = event.target
  if (!(target instanceof HTMLElement) || !("offsetX" in event)) return false
  const { offsetX, offsetY } = event as PointerEvent
  return (target.scrollWidth > target.clientWidth && offsetY > target.clientHeight) || (target.scrollHeight > target.clientHeight && offsetX > target.clientWidth)
}

function DayNumber({ day, today, className }: { day: string; today: boolean; className?: string }) {
  return <span className={cn("tabular grid size-8 place-items-center rounded-full text-[15px] font-semibold", today && "bg-brand-yellow text-brand-ink", className)}>{fmt(day, { day: "numeric" })}</span>
}

/** Pixels an hour: a computer's grid, and a phone's Day (walk 13: shorter, so the day needs little scrolling). */
const DESK_HOUR = 52
const PHONE_HOUR = 40
/** Minutes a Day block needs for its third line, the problem: 68/60 x 52px - 3 = 56px for 8 + 15 + 16.25 + 16.25. */
const THREE_LINES = 68

/**
 * Day and Week: a time grid like Google Calendar, today's column tinted, a line at the current time. The whole day,
 * midnight to midnight, scrolls inside its frame (walk 12: at night a 7 AM to 6 PM grid hid the line). It opens on the
 * first visit in view (see openingMinutes), and a visit the frame hides is named at its edge ("2 more visits below"),
 * one tap away.
 */
function TimeGrid({ days, today, visits, isOff, tz, nowMs, detailed, selectedId, sideways = false, onDay, fit }: { days: string[]; today: string; visits: Visit[]; isOff: (day: string) => boolean; tz: string; nowMs: number; detailed: boolean; selectedId: string | null; sideways?: boolean; onDay: (day: string) => void; fit?: { opens: number; closes: number } }) {
  const shown = visits.filter((visit) => days.includes(visit.day))
  const nowMinutes = minutesIn(new Date(nowMs).toISOString(), tz)
  // A phone's Day (fit): shorter hours, and only the shop's hours plus that day's visits and the now line, in the
  // page's one scroll (walk 13: the day scrolled inside the page and the two fought). "Show all hours" opens the rest.
  const [fullFor, setFullFor] = useState<string | null>(null)
  const full = !fit || fullFor === days.join()
  const HOUR = fit ? PHONE_HOUR : DESK_HOUR
  const { first, last } = full ? { first: 0, last: 24 } : dayWindow({ ...fit!, visitMinutes: shown.map((visit) => visit.minutes), nowMinutes: days.includes(today) ? nowMinutes : null, block: 90 })
  const minSpan = fit ? minSpanFor(HOUR) : VISIT_MIN_SPAN
  const threeLines = fit ? minSpanFor(HOUR, 3) : THREE_LINES
  const hours = Array.from({ length: last - first }, (_, index) => first + index)
  const scroller = useRef<HTMLDivElement>(null)
  const head = useRef<HTMLDivElement>(null)
  // Each visit's top edge in the scrolling frame: pt-3 (12px) above midnight's line.
  const tops = shown.map((visit) => 12 + ((visit.minutes - first * 60) / 60) * HOUR)
  const [edges, setEdges] = useState<{ above: number[]; below: number[] }>({ above: [], below: [] })
  const measure = useCallback(() => {
    const frame = scroller.current
    if (!frame) return
    const next = hiddenVisits(tops, frame.scrollTop, frame.clientHeight)
    setEdges((current) => current.above.join() === next.above.join() && current.below.join() === next.below.join() ? current : next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tops.join()])
  // On opening and on moving to other days, not on every reload (the owner may have scrolled).
  useLayoutEffect(() => {
    const frame = scroller.current
    if (!frame) return
    const opening = openingMinutes({ hasToday: days.includes(today), nowMinutes, visitMinutes: shown.map((visit) => visit.minutes), viewMinutes: (frame.clientHeight / HOUR) * 60 })
    frame.scrollTop = (opening / 60) * HOUR
    measure()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days.join(","), today])
  useLayoutEffect(() => {
    measure()
    window.addEventListener("resize", measure)
    return () => window.removeEventListener("resize", measure)
  }, [measure])
  // A tap on "2 more visits below" brings the nearest one into view, with half an hour above it.
  const reveal = (y: number) => scroller.current?.scrollTo({ top: Math.max(0, y - HOUR / 2), behavior: "smooth" })
  const single = days.length === 1
  // Beside an open visit's panel (sideways), days keep a readable width and the week scrolls sideways under its
  // day names, instead of squeezing every visit's name off (walk 12).
  const cols = { gridTemplateColumns: `3rem repeat(${days.length}, minmax(${sideways && !single ? "7rem" : "0"}, 1fr))` }
  const scrolled = () => {
    const frame = scroller.current
    if (frame && head.current) head.current.scrollLeft = frame.scrollLeft
    measure()
  }
  // The opened visit's day comes into view (walk 12: a Fri or Sat visit's own block sat under the panel).
  const selectedDay = shown.find((visit) => visit.call.id === selectedId)?.day ?? null
  useLayoutEffect(() => {
    const frame = scroller.current
    const column = selectedDay ? frame?.querySelector<HTMLElement>(`[data-day="${selectedDay}"]`) : null
    if (!frame || !column || !sideways) return
    const gutter = frame.querySelector<HTMLElement>("[data-day]")?.offsetLeft ?? 48
    const left = scrollToShow({ left: column.offsetLeft, width: column.offsetWidth }, { scrollLeft: frame.scrollLeft, width: frame.clientWidth, gutter })
    if (left !== null) frame.scrollLeft = left
    if (head.current) head.current.scrollLeft = frame.scrollLeft
  }, [sideways, selectedDay])
  // A block shows 1.5 hours (1.2 in a phone's week), shorter when the next visit starts sooner; closer visits sit side by side.
  const placed = (day: string) => {
    const mine = shown.filter((visit) => visit.day === day).sort((left, right) => left.minutes - right.minutes)
    const slots = layoutVisits(mine.map((visit) => visit.minutes), detailed ? 90 : 72, minSpan)
    return mine.map((visit, index) => ({ visit, slot: slots[index]! }))
  }
  // A phone's week: side-by-side lanes in a 30-40px column would be slivers, so visits that share the column show as
  // one block ("+1") that opens the day, where they sit side by side at full width.
  const shared = (items: ReturnType<typeof placed>) => {
    const groups = new Map<number, ReturnType<typeof placed>>()
    for (const item of items) if (!detailed && item.slot.lanes > 1) groups.set(item.slot.group, [...(groups.get(item.slot.group) ?? []), item])
    return [...groups.values()]
  }
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <div ref={head} className={cn("grid border-b", single && "hidden", sideways && "overflow-hidden")} style={cols}>
        <span className={cn(sideways && "sticky left-0 z-10 bg-card")} />
        {days.map((day) => (
          <button key={day} type="button" onClick={() => onDay(day)} disabled={single} className={cn("grid justify-items-center gap-0.5 border-l py-2 disabled:cursor-default", day === today && "bg-brand-yellow/15")}>
            <span className={cn("text-[12px] font-semibold uppercase", day === today ? "text-brand-ink" : "text-muted-foreground")}>{fmt(day, { weekday: single ? "long" : "short" })}</span>
            <DayNumber day={day} today={day === today} />
            {isOff(day) && <span className="text-[11px] font-semibold text-muted-foreground uppercase">Off</span>}
          </button>
        ))}
      </div>
      {single && isOff(days[0]!) && <p className="border-b bg-muted/60 px-4 py-3 text-[15px] text-muted-foreground"><strong className="font-semibold text-foreground">Day off.</strong> Otto books nothing {days[0] === today ? "today" : "this day"}.</p>}
      {single && !isOff(days[0]!) && !shown.length && <p className="border-b px-4 py-3 text-[15px] text-muted-foreground">Nothing booked or requested {days[0] === today ? "today" : "this day"}.</p>}
      {/* pt-3: room for the first hour's label above its line. The frame leaves the controls above it in view. */}
      <div className="relative">
      {edges.above.length > 0 && <EdgeButton direction="up" count={edges.above.length} onClick={() => reveal(edges.above[0]!)} />}
      {edges.below.length > 0 && <EdgeButton direction="down" count={edges.below.length} onClick={() => reveal(edges.below[0]!)} />}
      <div ref={scroller} data-testid="day-scroll" onScroll={scrolled} className={cn(!fit && "max-h-[max(22rem,calc(100dvh-18rem))] overflow-y-auto")}>
      <div className="relative grid pt-3" style={cols}>
        <div className={cn(sideways && "sticky left-0 z-[35] bg-card")}>{hours.map((hour) => <div key={hour} style={{ height: HOUR }} className="relative"><span className="tabular absolute -top-2.5 right-2 text-[12px] font-medium text-muted-foreground">{`${hour % 12 || 12}${hour < 12 ? "a" : "p"}`}</span></div>)}</div>
        {days.map((day) => (
          <div key={day} data-day={day} className={cn("relative border-l", day === today && "bg-brand-yellow/10", isOff(day) && "bg-muted/60")}>
            {hours.map((hour) => <div key={hour} style={{ height: HOUR }} className="border-t border-border/70" />)}
            {day === today && (
              <span aria-hidden data-testid="now-line" className="absolute inset-x-0 z-30 h-0.5 bg-red-600" style={{ top: ((nowMinutes - first * 60) / 60) * HOUR }}><i className="absolute -top-1 -left-1 size-2.5 rounded-full bg-red-600" /></span>
            )}
            {/* auto-rows-max: each line keeps its height and a short block clips at its foot, instead of the lines squeezing into each other. */}
            {placed(day).filter(({ slot }) => detailed || slot.lanes === 1).map(({ visit, slot }) => (
              <CallLink key={visit.call.id} callId={visit.call.id} aria-current={selectedId === visit.call.id} data-visit
                aria-label={`${callerLabel(visit.call)}, ${timeOnly(visit.call.fields.requestedStart!, tz)}, ${STATE_WORD[visit.state]}`}
                className={cn("absolute z-20 grid auto-rows-max content-start overflow-hidden rounded-md border-l-[3px] px-1.5 py-1 text-left leading-tight", BLOCK[visit.state], selectedId === visit.call.id && "ring-2 ring-brand-ink")}
                style={{ top: ((slot.start - first * 60) / 60) * HOUR + 1, height: ((Math.min(slot.end, last * 60) - slot.start) / 60) * HOUR - 3, left: `calc(${(slot.lane / slot.lanes) * 100}% + 2px)`, width: `calc(${100 / slot.lanes}% - 4px)` }}>
                <span className="tabular truncate text-[12px] font-semibold">{detailed && <span aria-hidden>{MARK[visit.state]} </span>}{detailed ? timeOnly(visit.call.fields.requestedStart!, tz) : shortTime(visit.minutes)}</span>
                {detailed ? (
                  <>
                    <strong className="truncate text-[13px] font-semibold">{callerLabel(visit.call)}</strong>
                    {single && slot.end - slot.start >= threeLines && <span className="truncate text-[13px]">{visit.call.fields.problemDescription}</span>}
                  </>
                ) : <span className="truncate text-[11px]">{(visit.call.fields.callerName ?? "Caller").split(" ")[0]}</span>}
              </CallLink>
            ))}
            {shared(placed(day)).map((group) => {
              const start = group[0]!.slot.start
              const end = Math.max(...group.map(({ slot }) => slot.end))
              const state: VisitState = group.every(({ visit }) => visit.state === "booked") ? "booked" : group.some(({ visit }) => visit.state === "confirm") ? "confirm" : "done"
              return (
                <button key={group[0]!.visit.call.id} type="button" onClick={() => onDay(day)} aria-label={`${group.length} visits from ${shortTime(start)}. Open ${fmt(day, { weekday: "long", month: "long", day: "numeric" })}`}
                  className={cn("absolute z-20 grid auto-rows-max content-start overflow-hidden rounded-md border-l-[3px] px-1.5 py-1 text-left leading-tight", BLOCK[state], group.some(({ visit }) => visit.call.id === selectedId) && "ring-2 ring-brand-ink")}
                  style={{ top: ((start - first * 60) / 60) * HOUR + 1, height: ((Math.min(end, last * 60) - start) / 60) * HOUR - 3, left: 2, width: "calc(100% - 4px)" }}>
                  <span className="tabular text-[12px] font-semibold">{shortTime(start)}</span>
                  <span className="truncate text-[11px]">{(group[0]!.visit.call.fields.callerName ?? "Caller").split(" ")[0]}</span>
                  <span className="text-[11px] font-semibold">+{group.length - 1}</span>
                </button>
              )
            })}
          </div>
        ))}
      </div>
      </div>
      </div>
      {!full && (first > 0 || last < 24) && (
        <button type="button" onClick={() => setFullFor(days.join())} className="flex h-11 w-full items-center justify-center gap-1.5 border-t text-[15px] font-semibold text-muted-foreground hover:bg-muted hover:text-foreground">
          Show all 24 hours
        </button>
      )}
    </div>
  )
}

/** "2 more visits below": floats at the frame's edge while the frame hides a visit there; a tap scrolls to it. */
function EdgeButton({ direction, count, onClick }: { direction: "up" | "down"; count: number; onClick: () => void }) {
  const Icon = direction === "up" ? ArrowUp : ArrowDown
  return (
    <button type="button" onClick={onClick} data-testid={`more-${direction === "up" ? "above" : "below"}`}
      className={cn("absolute left-1/2 z-40 inline-flex h-11 -translate-x-1/2 items-center gap-1.5 rounded-full border bg-card px-4 text-[15px] font-semibold whitespace-nowrap shadow-md hover:bg-muted", direction === "up" ? "top-2" : "bottom-2")}>
      <Icon className="size-4" />{count} more {count === 1 ? "visit" : "visits"} {direction === "up" ? "above" : "below"}
    </button>
  )
}

/** Month: every day of the month, today circled; tap a day to open it. */
function MonthGrid({ anchor, today, visits, isOff, wide, onDay, selectedId }: { anchor: string; today: string; visits: Visit[]; isOff: (day: string) => boolean; wide: boolean; onDay: (day: string) => void; selectedId: string | null }) {
  const monthStart = `${anchor.slice(0, 7)}-01`
  const gridStart = startOfWeek(monthStart)
  const month = anchor.slice(0, 7)
  const daysInMonth = new Date(Date.UTC(Number(anchor.slice(0, 4)), Number(anchor.slice(5, 7)), 0)).getUTCDate()
  const weeks = Math.ceil((weekday(monthStart) + daysInMonth) / 7)
  const days = Array.from({ length: weeks * 7 }, (_, index) => addDays(gridStart, index))
  const cell = (day: string): ReactNode => {
    const items = visits.filter((visit) => visit.day === day)
    const outside = day.slice(0, 7) !== month
    const off = isOff(day)
    return (
      <div key={day} className={cn("relative grid min-h-20 content-start gap-1 border-t border-l p-1 first:border-l-0 lg:min-h-28 lg:p-1.5 [&:nth-child(7n+1)]:border-l-0", outside && "bg-muted/40", day === today && "bg-brand-yellow/10", off && "bg-muted/60")}>
        {/* Phone and tablet: the whole day is the tap target, not just its 28px number. */}
        <button type="button" onClick={() => onDay(day)} className={cn("justify-self-center lg:justify-self-start", !wide && "after:absolute after:inset-0")} aria-label={`${fmt(day, { weekday: "long", month: "long", day: "numeric" })}${off ? ", day off" : ""}`}>
          <DayNumber day={day} today={day === today} className={cn(outside && "text-muted-foreground", "size-7 text-sm")} />
        </button>
        {off && <span aria-hidden className="text-center text-[11px] font-semibold text-muted-foreground uppercase lg:w-7">Off</span>}
        {wide ? items.slice(0, 3).map((visit) => (
          <CallLink key={visit.call.id} callId={visit.call.id} aria-current={selectedId === visit.call.id} data-visit
            aria-label={`${visit.call.fields.callerName ?? "Caller"}, ${STATE_WORD[visit.state]}`}
            className={cn("truncate rounded px-1.5 py-0.5 text-[12px] font-medium", BLOCK[visit.state], selectedId === visit.call.id && "ring-2 ring-brand-ink")}>
            <span aria-hidden>{MARK[visit.state]} </span>{visit.call.fields.callerName ?? "Caller"}
          </CallLink>
        )) : items.length > 0 && (
          <button type="button" onClick={() => onDay(day)} className="flex flex-wrap justify-center gap-1" aria-label={`${items.length} visits: ${items.map((visit) => STATE_WORD[visit.state]).join(", ")}`}>
            {/* Shape as well as color: booked is a filled dot, "call to confirm" a ring, done a grey dot. */}
            {items.slice(0, 3).map((visit) => <i key={visit.call.id} className={cn("size-2.5 rounded-full", visit.state === "booked" ? "bg-emerald-600" : visit.state === "confirm" ? "border-2 border-amber-600 bg-transparent" : "bg-stone-400")} />)}
          </button>
        )}
        {wide && items.length > 3 && <button type="button" onClick={() => onDay(day)} className="text-left text-[12px] font-semibold text-muted-foreground">{items.length - 3} more</button>}
      </div>
    )
  }
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <div className="grid grid-cols-7">
        {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((name) => <span key={name} className="py-2 text-center text-[12px] font-semibold text-muted-foreground uppercase">{name}</span>)}
      </div>
      <div className="grid grid-cols-7">{days.map(cell)}</div>
    </div>
  )
}

/**
 * A phone's week: seven columns of 40px cut every name to "Mo…", so it is a list instead. One row per day, today
 * marked, each visit its time, name and state; a day with nothing says so. Tap a day to open it.
 */
function WeekList({ days, today, visits, isOff, tz, onDay }: { days: string[]; today: string; visits: Visit[]; isOff: (day: string) => boolean; tz: string; onDay: (day: string) => void }) {
  return (
    <ol className="divide-y overflow-hidden rounded-xl border bg-card">
      {days.map((day) => {
        const items = visits.filter((visit) => visit.day === day)
        const now = day === today
        return (
          <li key={day} className={cn(now && "bg-brand-yellow/10", isOff(day) && "bg-muted/60")}>
            <button type="button" onClick={() => onDay(day)} aria-label={`Open ${fmt(day, { weekday: "long", month: "long", day: "numeric" })}`}
              className="flex min-h-14 w-full items-start gap-3 px-3 py-2.5 text-left hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-ink">
              <span className="grid w-11 shrink-0 justify-items-center pt-0.5">
                <span className={cn("text-[12px] font-semibold uppercase", now ? "text-brand-ink" : "text-muted-foreground")}>{fmt(day, { weekday: "short" })}</span>
                <DayNumber day={day} today={now} />
              </span>
              <span className="grid min-w-0 flex-1 content-center gap-1.5 self-center">
                {items.length === 0 ? <span className="text-[15px] text-muted-foreground">{isOff(day) ? "Day off" : "Nothing booked"}</span> : items.map((visit) => (
                  <span key={visit.call.id} className={cn("ph-no-capture flex min-w-0 items-center gap-2 rounded-md border-l-[3px] px-2 py-1.5 text-[15px]", BLOCK[visit.state])}>
                    <span aria-hidden className="text-[13px] font-bold">{MARK[visit.state]}</span>
                    <span className="tabular shrink-0 font-semibold">{timeOnly(visit.call.fields.requestedStart!, tz)}</span>
                    <span className="truncate">{callerLabel(visit.call)}</span>
                    <span className="sr-only">, {STATE_WORD[visit.state]}</span>
                  </span>
                ))}
              </span>
            </button>
          </li>
        )
      })}
    </ol>
  )
}
