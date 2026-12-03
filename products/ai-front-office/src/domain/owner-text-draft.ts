import type { BookingRecord, CallRecord } from "./models.js";
import { callerFirstName, shortWhen } from "./owner-sms.js";

/**
 * "Text them" on a call: the reply the owner sends from their own phone (the iPhone app's Messages sheet, or an sms:
 * link). We only write the draft; nothing is ever sent from here. Person to person, so no carrier registration, and
 * none of the 10DLC wording (opt-in, HELP, STOP) belongs in it.
 *
 * Plain text: the shop's name first, no links, no prices, no em dashes. The owner can edit it before sending.
 */
export type OwnerTextDraftKind = "missed" | "callback" | "confirm" | "emergency";

export interface OwnerTextDraft {
  /** The caller's number (E.164). */
  to: string;
  body: string;
  kind: OwnerTextDraftKind;
}

export interface OwnerTextDraftInput {
  shop: string;
  timeZone: string;
  now: Date;
  /** The number to text: the callback number the caller gave, else the number that called (apiCall's phone). Null: blocked or none. */
  phone: string | null;
  call: Pick<CallRecord, "outcome" | "durationSeconds" | "fields" | "emergency">;
  booking?: Pick<BookingRecord, "status" | "requestedStart"> | null;
  /** The callback task: a time the owner booked by hand (bookedFor), or a time still waiting on a yes (open). */
  task?: { status: string; bookedFor?: string | null } | null;
}

/** Under this long, with nothing captured, the caller hung up before Otto could help. */
const HUNG_UP_SECONDS = 15;

export function ownerTextDraft(input: OwnerTextDraftInput): OwnerTextDraft | null {
  const to = input.phone && /^\+[1-9]\d{7,14}$/.test(input.phone) ? input.phone : null;
  if (!to || input.call.outcome === "ignored_spam") return null;
  const shop = plain(input.shop) || "us";
  const first = callerFirstName(input.call.fields.callerName);
  const hi = first ? `Hi ${plain(first)}` : "Hi";
  // A safety call never gets "when's a good time" (walk 12): the owner is calling now.
  if (input.call.emergency?.emergency) return { to, kind: "emergency", body: `${hi}, this is ${shop}. Got your urgent call. Are you safe? I'm calling you now.` };
  const visit = visitStart(input);
  if (visit) {
    const street = streetOf(input.call.fields.address);
    const when = shortWhen(visit, input.now, input.timeZone);
    return { to, kind: "confirm", body: `${hi}, this is ${shop}. Confirming ${when}${street ? ` at ${street}` : ""}. Reply here if anything changes.` };
  }
  const about = aboutWhat(input.call.fields.serviceCategory, input.call.fields.problemDescription);
  const captured = Boolean(about) || Boolean(first);
  if (!captured || (input.call.durationSeconds !== null && input.call.durationSeconds < HUNG_UP_SECONDS && !about)) {
    return { to, kind: "missed", body: `Hi, this is ${shop}. Sorry we missed you. What can we help with?` };
  }
  return { to, kind: "callback", body: `${hi}, this is ${shop}${about ? ` about your ${about}` : ""}. When's a good time to call you back?` };
}

/** A booked visit, or a time the caller asked for that still waits on the owner's yes. */
function visitStart(input: OwnerTextDraftInput): string | null {
  const valid = (value: string | null | undefined) => (value && !Number.isNaN(Date.parse(value)) ? value : null);
  if (valid(input.task?.bookedFor)) return input.task!.bookedFor!;
  if (input.booking && (input.booking.status === "confirmed" || input.booking.status === "pending") && valid(input.booking.requestedStart)) return input.booking.requestedStart!;
  const asked = valid(input.call.fields.requestedStart);
  if (!asked) return null;
  if (input.call.outcome === "booked" || input.call.outcome === "pending_confirmation") return asked;
  return input.task && input.task.status !== "completed" && input.task.status !== "cancelled" ? asked : null;
}

/** "HVAC repair", "water heater", or the problem's first few words; nothing with a price in it. */
function aboutWhat(category: string | null, problem: string | null): string | null {
  const tidy = (value: string | null) => {
    const text = plain(value ?? "").split(/[.;,!?]/)[0]!.trim();
    if (!text || /\$|\b\d+\s*(?:dollars?|bucks)\b/i.test(text)) return null;
    const words = text.split(/\s+/).slice(0, 6).join(" ");
    const clipped = words.length > 40 ? words.slice(0, 40).replace(/\s+\S*$/, "") : words;
    // "Water heater" reads "about your water heater"; an acronym (HVAC, AC) keeps its capitals.
    return /^[A-Z]{2,}\b/.test(clipped) ? clipped : clipped.charAt(0).toLowerCase() + clipped.slice(1);
  };
  return tidy(category) ?? tidy(problem);
}

/** "41 Palm Ave" from "41 Palm Ave, Sarasota, FL 34236". */
function streetOf(address: string | null): string | null {
  const street = plain(address ?? "").split(",")[0]!.trim();
  return street && /\d/.test(street) ? street : null;
}

/** One line of plain text: no em or en dashes, no links, no control characters. */
function plain(value: string): string {
  return value.replace(/[–—]/g, "-").replace(/https?:\/\/\S+/gi, "").replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
}
