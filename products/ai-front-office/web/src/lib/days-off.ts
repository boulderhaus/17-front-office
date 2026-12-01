/**
 * Days off as a month calendar (walk 11-30: "they could just be off one day"). The owner taps any days; the form
 * still stores the server's ranges ("2026-12-24" or "2026-12-24..2026-12-26", one per line), a single day as
 * start = end, so the booking code (slotTouchesDayOff) keeps working. Pure, no imports, so the server tests check it.
 */
export interface DayRange { start: string; end: string }

/** The server's limits (src/domain/days-off.ts): entries kept at once, the longest stretch, and how far ahead. */
export const MAX_DAYS_OFF = 100
export const MAX_DAYS_OFF_SPAN = 92
export const MAX_MONTHS_AHEAD = 23

const civil = (key: string): Date => { const [y, m, d] = key.split("-").map(Number); return new Date(Date.UTC(y!, m! - 1, d!)) }
const keyOf = (date: Date): string => date.toISOString().slice(0, 10)

export function addDays(key: string, days: number): string {
  const date = civil(key)
  date.setUTCDate(date.getUTCDate() + days)
  return keyOf(date)
}

/** "2026-12" plus months, as "YYYY-MM". */
export function addMonths(month: string, months: number): string {
  const [y, m] = month.split("-").map(Number)
  const date = new Date(Date.UTC(y!, m! - 1 + months, 1))
  return keyOf(date).slice(0, 7)
}

/**
 * The same day of the month in another month ("2026-01-31" in "2026-02" is "2026-02-28"): never a day that month
 * doesn't have, so Page Up and Page Down from the 29th, 30th or 31st always land on a real day.
 */
export function sameDayInMonth(day: string, month: string): string {
  const [y, m] = month.split("-").map(Number)
  const last = new Date(Date.UTC(y!, m!, 0)).getUTCDate()
  return `${month}-${String(Math.min(Number(day.slice(8, 10)), last)).padStart(2, "0")}`
}

export function splitDaysOff(value: string): DayRange[] {
  return value.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => { const [start = "", end = start] = line.split(".."); return { start, end } })
}

export function joinDaysOff(list: DayRange[]): string {
  return list.map(({ start, end }) => (start === end ? start : `${start}..${end}`)).join("\n")
}

/** Every day the ranges cover, today or later. */
export function daysFromRanges(list: DayRange[], today: string): Set<string> {
  const days = new Set<string>()
  for (const { start, end } of list) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || end < start) continue
    // Never walk an absurd range: the server refuses anything over 92 days anyway.
    for (let day = start < today ? today : start, count = 0; day <= end && count < 800; day = addDays(day, 1), count += 1) days.add(day)
  }
  return days
}

/** The picked days back as ranges: days in a row join into one entry (up to 92 days each), sorted. */
export function rangesFromDays(days: Iterable<string>): DayRange[] {
  const sorted = [...new Set(days)].sort()
  const ranges: DayRange[] = []
  for (const day of sorted) {
    const last = ranges[ranges.length - 1]
    if (last && addDays(last.end, 1) === day && spanDays(last.start, day) <= MAX_DAYS_OFF_SPAN) last.end = day
    else ranges.push({ start: day, end: day })
  }
  return ranges
}

export function spanDays(start: string, end: string): number {
  return Math.round((civil(end).getTime() - civil(start).getTime()) / 86_400_000) + 1
}

/** Every day from one to the other, either order. */
export function daysBetween(first: string, second: string): string[] {
  const [start, end] = first <= second ? [first, second] : [second, first]
  const days: string[] = []
  for (let day = start; day <= end && days.length < 800; day = addDays(day, 1)) days.push(day)
  return days
}

/**
 * Tap a day (or finish a run): on becomes off and off becomes on. A run takes the state of its first day flipped,
 * so tapping the first and last day of an off week marks the whole week, and doing it again clears it.
 */
export function toggleDays(picked: Set<string>, days: string[], today: string): Set<string> {
  const next = new Set(picked)
  const on = !picked.has(days[0]!)
  for (const day of days) {
    if (day < today) continue
    if (on) next.add(day)
    else next.delete(day)
  }
  return next
}

/** The weeks of a month, Sunday first, with null for the days before the 1st and after the last. */
export function monthWeeks(month: string): Array<Array<string | null>> {
  const first = `${month}-01`
  const lead = civil(first).getUTCDay()
  const days: Array<string | null> = Array.from({ length: lead }, () => null)
  for (let day = first; day.startsWith(month); day = addDays(day, 1)) days.push(day)
  while (days.length % 7) days.push(null)
  return Array.from({ length: days.length / 7 }, (_, index) => days.slice(index * 7, index * 7 + 7))
}

/** A problem with the picked days that the server would refuse, in words an owner reads, or null. */
export function daysOffProblem(ranges: DayRange[]): string | null {
  return ranges.length > MAX_DAYS_OFF ? `That’s more than ${MAX_DAYS_OFF} separate days off. Join some, or remove a few.` : null
}
