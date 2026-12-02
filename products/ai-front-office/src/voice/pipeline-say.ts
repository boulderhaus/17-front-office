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
import { CALENDAR_UNAVAILABLE_MESSAGE, OUTSIDE_AREA_TIMES_MESSAGE, TIMES_OFF_MESSAGE } from "../application/call-service.js";
import { sayWithVariants } from "./owner-words.js";

export interface PipelineSay {
  say: string;
  say_variants: string[];
}

/** At most this many open times are read out at once. */
const MAX_TIMES = 3;

function dayKey(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

/** "today", "tomorrow", or "Thursday the 4th"-style words for the slot's day, as a person says them. */
function spokenDay(start: Date, timeZone: string, now: Date): string {
  const key = dayKey(start, timeZone);
  if (key === dayKey(now, timeZone)) return "today";
  if (key === dayKey(new Date(now.getTime() + 24 * 60 * 60_000), timeZone)) return "tomorrow";
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(start);
  const sixDays = start.getTime() - now.getTime() < 6 * 24 * 60 * 60_000;
  return sixDays ? weekday : `${weekday}, ${new Intl.DateTimeFormat("en-US", { timeZone, month: "long", day: "numeric" }).format(start)}`;
}

/** "8 AM", "1:30 PM": no ":00", no zone (the caller is in the shop's zone). */
function spokenTime(start: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(start).replace(":00", "").replace(/ /g, " ");
}

/** The open times as a person reads them out, from the first day that has any, in a few wordings. */
export function spokenSlotLines(slots: readonly AvailabilitySlot[], timeZone: string, now: Date): string[] {
  if (slots.length === 0) return [];
  const first = new Date(slots[0]!.start);
  const day = spokenDay(first, timeZone, now);
  const sameDay = slots.filter((slot) => dayKey(new Date(slot.start), timeZone) === dayKey(first, timeZone)).slice(0, MAX_TIMES);
  const times = new Intl.ListFormat("en-US", { style: "long", type: "disjunction" }).format(sameDay.map((slot) => spokenTime(new Date(slot.start), timeZone)));
  const Day = day.charAt(0).toUpperCase() + day.slice(1);
  return [
    `Okay, I've got ${day} at ${times}.`,
    `The first opening is ${day} at ${times}.`,
    `${Day} I can do ${times}.`,
  ];
}

/**
 * The say line for a pipeline call's lookup answer, or null when the model has to word the answer itself (an
 * incomplete address, no open times yet: the model may check a wider window first).
 */
export function pipelineSay(
  tool: "check_service_area" | "check_availability",
  result: { status?: unknown; message?: unknown; slots?: unknown },
  options: { owner: string | null; timeZone: string; now: Date },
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
  if (result.message === CALENDAR_UNAVAILABLE_MESSAGE) return sayWithVariants("calendar_down", options.owner);
  if (result.message === TIMES_OFF_MESSAGE) return sayWithVariants("times_off", options.owner);
  if (result.message === OUTSIDE_AREA_TIMES_MESSAGE) return sayWithVariants("outside_area", options.owner);
  return null;
}
