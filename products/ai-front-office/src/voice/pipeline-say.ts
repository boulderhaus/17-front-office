/**
 * The say lines the voice pipeline speaks the moment a lookup answers (its fast path: no second model pass to phrase
 * the result, which cost 1.4 to 2.2 s of silence on real call 3). Only for pipeline calls: the Telnyx assistant's
 * answers are unchanged.
 *
 * A say line holds only what the tool itself returned (the times it found, covered or not, or the reason the owner
 * calls instead), so a price, an open time or coverage is never spoken unless a tool just returned it. Each comes with
 * a few variants (say_variants) so a second lookup on the same call does not sound canned.
 */
import type { AvailabilitySlot } from "../domain/models.js";
import { CALENDAR_UNAVAILABLE_MESSAGE, NO_SLOTS_MESSAGE, OUTSIDE_AREA_TIMES_MESSAGE, TIMES_OFF_MESSAGE } from "../application/call-service.js";
import { sayWithVariants } from "./owner-words.js";

/** The calendar error that means the shop has no calendar Otto can read (rather than a failed read). */
export function isNoCalendar(error: string | null | undefined): boolean {
  return /not configured|not connected|revoked|expired|reconnect/i.test(error ?? "");
}

export interface PipelineSay {
  say: string;
  say_variants: string[];
}

/** Booking policy: two or more open times are offered as a choice of exactly two; one is offered as it is. */
const OFFERED = 2;

function dayKey(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

/** The calendar day after `key` (YYYY-MM-DD), by the calendar, not by adding 24 hours (a DST night is 23 or 25). */
function nextDayKey(key: string): string {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, day! + 1)).toISOString().slice(0, 10);
}

/** "today", "tomorrow", or "Thursday the 4th"-style words for the slot's day, as a person says them. */
function spokenDay(start: Date, timeZone: string, now: Date): string {
  const key = dayKey(start, timeZone);
  const today = dayKey(now, timeZone);
  if (key === today) return "today";
  if (key === nextDayKey(today)) return "tomorrow";
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(start);
  const sixDays = start.getTime() - now.getTime() < 6 * 24 * 60 * 60_000;
  return sixDays ? weekday : `${weekday}, ${new Intl.DateTimeFormat("en-US", { timeZone, month: "long", day: "numeric" }).format(start)}`;
}

/** "8 AM", "1:30 PM": no ":00", no zone (the caller is in the shop's zone). */
function spokenTime(start: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(start).replace(":00", "").replace(/\u202f/g, " ");
}

/**
 * The open times as a person reads them out, in a few wordings: two of them as a choice when the tool found two or
 * more ("tomorrow at 8 AM or 1:30 PM", "tomorrow at 8 AM, or Thursday at 1 PM"), else the one. Only the words: the
 * voice's model asks which works, in its own words, in the same breath.
 */
export function spokenSlotLines(slots: readonly AvailabilitySlot[], timeZone: string, now: Date): string[] {
  const picked = [...slots].sort((a, b) => Date.parse(a.start) - Date.parse(b.start)).slice(0, OFFERED).map((slot) => new Date(slot.start));
  if (picked.length === 0) return [];
  const first = picked[0]!;
  const firstDay = spokenDay(first, timeZone, now);
  if (picked.length === 1) {
    const one = `${firstDay} at ${spokenTime(first, timeZone)}`;
    return [`Okay, I've got ${one}.`, `The first opening is ${one}.`, `${capitalized(one)} is open.`];
  }
  const second = picked[1]!;
  const both = dayKey(first, timeZone) === dayKey(second, timeZone)
    ? `${firstDay} at ${spokenTime(first, timeZone)} or ${spokenTime(second, timeZone)}`
    : `${firstDay} at ${spokenTime(first, timeZone)}, or ${spokenDay(second, timeZone, now)} at ${spokenTime(second, timeZone)}`;
  return [`Okay, I've got ${both}.`, `I can do ${both}.`, `There's ${both}.`, `So ${both} are open.`];
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The say line for a pipeline call's lookup answer, or null when the model has to word the answer itself (an
 * incomplete address; no open times on the first look: the model checks a wider window first). `widened`: an earlier
 * look on this call also found nothing, so this one says so (the reason and the owner, never a callback promise: the
 * goodbye makes that once).
 */
export function pipelineSay(
  tool: "check_service_area" | "check_availability",
  result: { status?: unknown; message?: unknown; slots?: unknown },
  options: { owner: string | null; timeZone: string; now: Date; widened?: boolean; coverage?: string | null; calendarError?: string | null },
): PipelineSay | null {
  if (tool === "check_service_area") {
    if (result.status === "covered") {
      const lines = ["Good news, you're in our area.", "Yep, we go out that way all the time.", "Okay, good, that's in our area."];
      return { say: lines[0]!, say_variants: lines };
    }
    if (result.status === "outside") return sayWithVariants("outside_area", options.owner);
    if (result.status === "unconfigured") return sayWithVariants("area_unconfirmed", options.owner);
    return null;
  }
  if (result.status === "available" && Array.isArray(result.slots) && result.slots.length > 0) {
    const lines = spokenSlotLines(result.slots as AvailabilitySlot[], options.timeZone, options.now);
    return lines.length ? { say: lines[0]!, say_variants: lines } : null;
  }
  if (result.message === NO_SLOTS_MESSAGE) return options.widened ? sayWithVariants("no_times", options.owner) : null;
  // No calendar to read (none connected, or its access lapsed) is not a system failure: the owner sets the time.
  if (result.message === CALENDAR_UNAVAILABLE_MESSAGE) return sayWithVariants(isNoCalendar(options.calendarError) ? "no_calendar" : "calendar_down", options.owner);
  if (result.message === TIMES_OFF_MESSAGE) return sayWithVariants("times_off", options.owner);
  // Not confirmed in the area: "outside" only when the check said outside. A shop with no area set is unconfirmed.
  if (result.message === OUTSIDE_AREA_TIMES_MESSAGE) return sayWithVariants(options.coverage === "outside" ? "outside_area" : "area_unconfirmed", options.owner);
  return null;
}

/**
 * Voice v5: the pipeline's talking model has no save_intake (the server takes the notes from the caller's own words), so
 * a lookup's instructions never tell it to call one: the preferred time is noted by the office from the caller's answer.
 */
export function pipelineMessage(message: string): string {
  return message
    .replace(/,? put it in save_intake access_notes \("Prefers: \.\.\."\),?/g, " (the office notes their answer),")
    .replace(/Put when they'd like it in save_intake access_notes \("Prefers: \.\.\."\)/g, "Ask when they'd like it (the office notes it)")
    .replace(/\s+,/g, ",")
    .replace(/,,/g, ",");
}
