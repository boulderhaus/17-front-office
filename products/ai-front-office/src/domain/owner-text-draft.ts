import type { BookingRecord, CallRecord } from "./models.js";
import { shortWhen } from "./owner-sms.js";

/**
 * "Text them" on a call: the reply the owner sends from their own phone (the iPhone app's Messages sheet, or an sms:
 * link). We only write the draft; nothing is ever sent from here. Person to person, so no carrier registration, and
 * none of the 10DLC wording (opt-in, HELP, STOP) belongs in it. This is the only place drafts are written.
 *
 * Plain text: the shop's name first, no phone numbers, no links, no prices, no em dashes. Every field put into it is
 * cleaned first and the whole text checked last; anything still off falls back to the plain "sorry we missed you".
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

const LINK = /\bhttps?:\/\/\S+|\bwww\.\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|co|io|us|biz|info|app)\b\S*/gi;
/**
 * A run of digits split by spaces, dots, dashes, slashes or parentheses (941/555/0142, (941) 555-0142, 941.555.0142,
 * +1 941 555 0142): a phone number when it holds 7 or more digits in all. Shorter runs stay (a street number, a zip,
 * "2:30pm").
 */
const DIGIT_RUN = /\+?\(?\d[\d\s./()\-]*\d\)?|\d/g;
const PHONE_DIGITS = 7;
function isPhoneRun(run: string): boolean {
  return (run.match(/\d/g)?.length ?? 0) >= PHONE_DIGITS;
}
/**
 * A price in any spelling, the currency touching the digits or not: $500, 500$, USD500, 500USD, USD 500, 500 usd,
 * 500 dollars, 500 bucks, 50 cents, 50¢; and the bare words and signs.
 */
const PRICE = /(?:\$|(?<![A-Za-z])USD)\s*\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s*(?:\$|¢|USD(?![A-Za-z])|dollars?\b|bucks\b|cents?\b)|\$|¢|(?<![A-Za-z])USD(?![A-Za-z])|\bdollars?\b|\bbucks\b|\bcents?\b/gi;
/** The long dashes a draft never shows (em, en, figure, minus): reported as such, then written as "-". */
const DASH = /[\u2012-\u2015\u2212]/g;
/** Every Unicode dash or hyphen (non-breaking U+2011 included) and every Unicode space, matched as their ASCII kin. */
const ANY_DASH = /[\u2010-\u2015\u2212\u2043\uFE58\uFE63\uFF0D\u00AD]/g;
const ANY_SPACE = /[\u00A0\u1680\u2000-\u200B\u202F\u205F\u3000\uFEFF]/g;

/**
 * What the patterns see: NFKC (full-width digits and signs become ASCII), every dash a "-", every space a " ".
 * "941\u2011555\u20110142" is matched as 941-555-0142.
 */
function asAscii(text: string): string {
  return text.normalize("NFKC").replace(ANY_DASH, "-").replace(ANY_SPACE, " ");
}

/** Takes out every phone-number-length digit run, leaving shorter ones. */
function withoutPhones(text: string): string {
  return text.replace(DIGIT_RUN, (run) => (isPhoneRun(run) ? " " : run));
}

/** Anything a draft must never carry; checked on the finished text, each kind on its own. */
export function draftProblems(raw: string): string[] {
  const found: string[] = [];
  const text = asAscii(raw);
  if (new RegExp(LINK.source, "i").test(text)) found.push("link");
  if ((text.match(DIGIT_RUN) ?? []).some(isPhoneRun) || /\d{7,}/.test(text.replace(/\D+/g, (gap) => (gap.length <= 3 && /^[\s./()\-+]+$/.test(gap) ? "" : " ")))) found.push("phone number");
  if (new RegExp(PRICE.source, "i").test(text) || /\d\s*(?:usd|\$)|(?:usd|\$)\s*\d/i.test(text)) found.push("price");
  if (new RegExp(DASH.source).test(raw) || new RegExp(DASH.source).test(raw.normalize("NFKC"))) found.push("dash");
  return found;
}

/**
 * One field, safe to put in a draft: links, phone numbers, prices and long dashes taken out, control characters and
 * runs of spaces collapsed. `dirty` says something was taken out, so a caller-supplied field can be dropped whole
 * (half a sentence about a price reads worse than no sentence).
 */
export function cleanDraftField(value: string | null | undefined): { text: string; dirty: boolean } {
  const original = asAscii((value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ")).replace(/\s+/g, " ").trim();
  const text = withoutPhones(original.replace(LINK, " ")).replace(PRICE, " ")
    .replace(/\s+([,.;:!?])/g, "$1").replace(/\(\s*\)/g, " ").replace(/\s+/g, " ").replace(/^[\s,.;:-]+|[\s,;:-]+$/g, "").trim();
  return { text, dirty: text !== original };
}

export function ownerTextDraft(input: OwnerTextDraftInput): OwnerTextDraft | null {
  const to = input.phone && /^\+[1-9]\d{7,14}$/.test(input.phone) ? input.phone : null;
  if (!to || input.call.outcome === "ignored_spam") return null;
  // The shop's own name: what's left once cleaned (a name with a phone or price in it loses only that part).
  const shop = cleanDraftField(input.shop).text || null;
  const fallback = (): OwnerTextDraft => ({ to, kind: "missed", body: shop ? `Hi, this is ${shop}. Sorry we missed you. What can we help with?` : "Hi, sorry we missed you. What can we help with?" });
  const draft = writeDraft(input, to, shop, fallback);
  // Last check on the whole text: a draft that still carries a number, price, link or dash is never offered.
  if (draftProblems(draft.body).length > 0) {
    const safe = fallback();
    return draftProblems(safe.body).length > 0 ? { to, kind: "missed", body: "Hi, sorry we missed you. What can we help with?" } : safe;
  }
  return draft;
}

function writeDraft(input: OwnerTextDraftInput, to: string, shop: string | null, fallback: () => OwnerTextDraft): OwnerTextDraft {
  if (!shop) return fallback();
  const first = firstName(input.call.fields.callerName);
  const hi = first ? `Hi ${first}` : "Hi";
  // A safety call never gets "when’s a good time" (walk 12): the owner is calling now. Curly apostrophes, as
  // everywhere in the app (walk 12-03).
  if (input.call.emergency?.emergency) return { to, kind: "emergency", body: `${hi}, this is ${shop}. Got your urgent call. Are you safe? I’m calling you now.` };
  const visit = visitStart(input);
  if (visit) {
    const street = streetOf(input.call.fields.address);
    const when = cleanDraftField(shortWhen(visit, input.now, input.timeZone));
    if (when.dirty || !when.text) return fallback();
    return { to, kind: "confirm", body: `${hi}, this is ${shop}. Confirming ${when.text}${street ? ` at ${street}` : ""}. Reply here if anything changes.` };
  }
  const about = aboutWhat(input.call.fields.serviceCategory, input.call.fields.problemDescription, first);
  if ((!about && !first) || (input.call.durationSeconds !== null && input.call.durationSeconds < HUNG_UP_SECONDS && !about)) return fallback();
  return { to, kind: "callback", body: `${hi}, this is ${shop}${about ? ` about your ${about}` : ""}. When’s a good time to call you back?` };
}

/** The caller's first name, only when it is a plain name (letters, apostrophe, hyphen); never "unknown caller". */
function firstName(name: string | null): string | null {
  const cleaned = cleanDraftField(name);
  if (cleaned.dirty) return null;
  const first = cleaned.text.split(/\s+/)[0] ?? "";
  if (!/^[A-Za-z][A-Za-z'-]{0,19}$/.test(first)) return null;
  if (/^(?:unknown|anonymous|caller|customer|client|homeowner|none|n\/?a|na|private|blocked|restricted|unnamed|the|a|an|no|not)$/i.test(first)) return null;
  return first;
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

/**
 * "HVAC repair", "water heater", or the problem's first few words. A field that had a number, price or link in it is
 * left out whole, and so is a summary written about the caller ("Caller reports...", "She says...").
 */
function aboutWhat(category: string | null, problem: string | null, first: string | null): string | null {
  const tidy = (value: string | null) => {
    const cleaned = cleanDraftField(value);
    if (cleaned.dirty || !cleaned.text) return null;
    const text = cleaned.text.split(/[.;,!?]/)[0]!.trim();
    if (!text || /^(?:the )?(?:caller|customer|client|homeowner|he|she|they)\b/i.test(text)) return null;
    // "Linda's AC stopped cooling" to Linda reads "about your AC stopped cooling".
    const own = first && text.split(/\s+/)[0]!.replace(/'s$/i, "") === first ? text.split(/\s+/).slice(1).join(" ") : text;
    if (!own) return null;
    const words = own.split(/\s+/).slice(0, 6).join(" ");
    // Never end on a dangling little word ("leaking from the").
    const clipped = (words.length > 40 ? words.slice(0, 40).replace(/\s+\S*$/, "") : words)
      .replace(/(?:\s+(?:the|a|an|from|of|to|and|or|in|on|at|with|for|is|are|was|by))+$/i, "");
    // "Water heater" reads "about your water heater"; an acronym (HVAC, AC) keeps its capitals.
    return /^[A-Z]{2,}\b/.test(clipped) ? clipped : clipped.charAt(0).toLowerCase() + clipped.slice(1);
  };
  return tidy(category) ?? tidy(problem);
}

/** "41 Palm Ave" from "41 Palm Ave, Sarasota, FL 34236"; nothing when that part isn't a plain street. */
function streetOf(address: string | null): string | null {
  const first = (address ?? "").split(",")[0]!;
  const cleaned = cleanDraftField(first);
  return !cleaned.dirty && /^\d{1,6}[A-Za-z]? [A-Za-z0-9 .'#-]{2,60}$/.test(cleaned.text) ? cleaned.text : null;
}
