import { createHmac, timingSafeEqual } from "node:crypto";
import { isExplicitHumanRequest } from "./human-request.js";
import type { CallRecord } from "./models.js";

/**
 * No phone number ever goes in a text we send: the carrier-registered texting campaign says messages carry links
 * but no embedded phone numbers, and texts that break that may be filtered. Anything that reads like one (a number
 * the caller said, in the problem, a name or a shop name) becomes "(number)". Every text passes through this once
 * more as it is sent (TelnyxSmsAdapter), whoever wrote it.
 *
 * How it reads the text: every digit (full-width and other scripts' digits count as digits) is gathered with its
 * neighbours into one run when only punctuation, spaces, symbols, invisible characters or a lone "x" sit between
 * them, so the grouping and the separators do not matter. Then, by how many digits the run holds:
 *   - ten or more: a phone number, however it is grouped ("941 555 0123", "94 15 55 01 23", "941*555*0123",
 *     "001 941 555 0123"), unless the run is plainly a date, a time window or a price ("11/30/2026 9:00 - 11:00");
 *   - eight or more after a "+": a phone number;
 *   - seven or more digits run together: a phone number (no street, suite or ZIP is that long);
 *   - seven to nine in groups joined only by spaces, dashes and dots ("555-0123", "555 01 23", "5 55 0123",
 *     "5555-0123", "9415 5501"), or seven as 3-4 with anything between: a phone number, unless it is plainly an address
 *     (a unit before it, a street after it, a PO box and its ZIP, a ZIP+4: "Suite 300 - 2100 Main St",
 *     "1200 2100 34th St", "34236-1234"), a price ("$450-1200", "quote was 4500-12000") or a date ("11-30-2026");
 *   - seven to nine said one digit at a time ("5 5 5 0 1 2 3"): a phone number.
 * A number broken over two or more lines is read as one run too.
 * What it leaves alone: street and suite numbers, ZIP codes and ZIP+4, prices, times, dates, and forwarding codes
 * like *73. Links under keepLinks (our own site) are left exactly as they are.
 * Known gap: a number in letters gets through, as a vanity number ("1-800-FLOWERS", "941-555-HEAT") or spelled out
 * ("five five five, oh one two three").
 */
export function withoutPhoneNumbers(text: string, options: { keepLinks?: readonly string[] } = {}): string {
  const keep = (options.keepLinks ?? []).map((base) => base.replace(/\/+$/, "")).filter(Boolean);
  return text.split(/(https?:\/\/[^\s]+)/).map((part, index) => {
    // Odd parts are links. Ours stay whole (a signed token must never be touched); anyone else's is plain text.
    if (index % 2 === 1 && keep.some((base) => part === base || part.startsWith(`${base}/`))) return part;
    return scrubRuns(scrubDigitLines(asciiDigits(part)));
  }).join("");
}

/** Every Unicode decimal digit as 0-9 (full-width, Arabic-Indic and the rest), so they are counted as digits. */
function asciiDigits(text: string): string {
  return text.replace(/[^\x00-\x7f]/gu, (char) => {
    if (!/\p{Nd}/u.test(char)) return char;
    // Unicode's decimal digits come in runs of ten, zero first.
    let zero = char.codePointAt(0)!;
    while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero -= 1;
    return String((char.codePointAt(0)! - zero) % 10);
  });
}

/** Two or more lines in a row holding only digits and punctuation: one number written down the page. */
function scrubDigitLines(text: string): string {
  if (!text.includes("\n")) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  for (let at = 0; at < lines.length;) {
    let end = at;
    while (end < lines.length && /^[^\p{L}]*\d[^\p{L}]*$/u.test(lines[end]!)) end += 1;
    const digits = lines.slice(at, end).join("").replace(/\D/g, "").length;
    if (end - at >= 2 && digits >= 7) { out.push("(number)"); at = end; } else { out.push(lines[at]!); at += 1; }
  }
  return out.join("\n");
}

/** Between the groups of one number: up to five characters that are not letters, digits or a line break, or a lone "x". */
const BETWEEN = String.raw`(?:[^\p{L}\p{N}\n]{1,5}|[xX](?=\d))`;
/** One group of digits. An ordinal ("34th" in "2100 34th St") is a street's name, never part of a number. */
const GROUP = String.raw`(?!\d+(?:st|nd|rd|th|ST|ND|RD|TH)\b)\d+`;
const DIGIT_RUN = new RegExp(String.raw`[+(]{0,2}${GROUP}(?:${BETWEEN}${GROUP})*`, "gu");

/** Runs on neighbouring lines, with nothing but punctuation between them. */
const RUN_ON_LINES = new RegExp(String.raw`[+(]{0,2}${GROUP}(?:${BETWEEN}${GROUP})*(?:[^\p{L}\p{N}\n]{0,3}\n[^\p{L}\p{N}\n]{0,3}${GROUP}(?:${BETWEEN}${GROUP})*)+`, "gu");

function scrubRuns(text: string): string {
  // A number broken over lines ("941\n555\n0123"): ten or more digits, each line a group or two, none a time or a date.
  const joined = text.replace(RUN_ON_LINES, (run: string) =>
    run.replace(/\D/g, "").length >= 10 && run.split("\n").every((line) => (line.match(/\d+/g) ?? []).length <= 2 && !/[:/$]/.test(line)) ? "(number)" : run);
  return joined.replace(DIGIT_RUN, (run: string, offset: number, whole: string) => {
    const groups = run.match(/\d+/g) ?? [];
    const total = groups.reduce((sum, group) => sum + group.length, 0);
    if (total < 7) return run;
    const before = whole.slice(0, offset);
    const after = whole.slice(offset + run.length);
    if (groups.some((group) => group.length >= 7)) return "(number)";
    if (total >= 10 || (run.includes("+") && total >= 8)) return datesTimesAndPrices(run, before) || boxAndZip(run, before) ? run : "(number)";
    if (groups.every((group) => group.length === 1)) return "(number)";
    if (PHONE_JOINS.test(run) || (total === 7 && groups.length === 2 && groups[0]!.length === 3 && groups[1]!.length === 4)) {
      if (UNIT_BEFORE.test(before) || STREET_AFTER.test(after) || boxAndZip(run, before) || ZIP_PLUS_4.test(run)) return run;
      if (PRICE_BEFORE.test(before) || PRICE_AFTER.test(after) || datesTimesAndPrices(run, before)) return run;
      return "(number)";
    }
    return run;
  });
}

/** Groups of digits joined only by spaces, dashes and dots: how a phone number is written ("555 01 23", "5555-0123"). */
const PHONE_JOINS = /^\d+(?:[\s.\-‐-―]+\d+)+$/u;
const ZIP_PLUS_4 = /^\d{5}-\d{4}$/;

const DATE = String.raw`(?:(?:0?[1-9]|1[0-2])/(?:0?[1-9]|[12]\d|3[01])(?:/(?:\d{2}|(?:19|20)\d{2}))?|(?:0?[1-9]|1[0-2])-(?:0?[1-9]|[12]\d|3[01])-(?:19|20)\d{2}|(?:0?[1-9]|1[0-2])\.(?:0?[1-9]|[12]\d|3[01])\.(?:19|20)\d{2}|(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))`;
const TIME = String.raw`(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?`;
const PRICE = String.raw`\$\s?(?:\d{1,3}(?:,\d{3}){0,2}|\d{1,6})(?:\.\d{2})?`;
const GAP = String.raw`[\s\-‐-―,.()]*`;
const DATED = new RegExp(String.raw`^${GAP}(?:(?<date>${DATE})|(?<time>${TIME})|(?<price>${PRICE}))(?!\d)`);
/**
 * True when a long run of digits is only dates, times and prices: at most two of each, as in a visit window
 * ("11/30/2026 9:00 - 11:00") or a price range ("$1,200.00 - $1,500.00"). Anything else in the run makes it a number,
 * and so do three bare times in a row ("9:41 5:55 01:23").
 */
function datesTimesAndPrices(run: string, before: string): boolean {
  let rest = before.endsWith("$") ? `$${run}` : run;
  const seen = { date: 0, time: 0, price: 0 };
  while (/\d/.test(rest)) {
    const match = DATED.exec(rest);
    if (!match) return false;
    const kind = match.groups?.date ? "date" : match.groups?.time ? "time" : "price";
    seen[kind] += 1;
    rest = rest.slice(match[0].length);
  }
  // Two times make a window; more than that needs a date for each pair ("12/01 9:00-11:00, 12/02 1:00-3:00").
  return seen.date <= 2 && seen.price <= 2 && seen.time <= Math.max(2, seen.date * 2) && new RegExp(`^${GAP}$`).test(rest);
}

/** "PO Box 12000 34236": a box number and its ZIP (or ZIP+4), nothing else. */
function boxAndZip(run: string, before: string): boolean {
  return /\bbox\s*#?\s*$/i.test(before) && /^\d{1,6}[\s,]{1,3}\d{5}(?:-\d{4})?$/.test(run);
}

/** "Suite", "Apt", "Unit" and the like, right before the digits. Not "#", "no" or "number": those introduce phone numbers too. */
const UNIT_BEFORE = /\b(?:suite|ste|apt|apartment|unit|bldg|building|lot|room|rm|floor|fl)\.?[\s#]*$/i;
/** Words that are never a street's name: "555 0123 call me on the way" is not an address. */
const NOT_A_STREET = String.raw`(?!(?:call|me|my|us|on|the|is|at|to|a|an|and|or|for|in|it|its|this|that|please|back|text|now|today|tomorrow|by|of|if|so|i|you|your|our|we|they|them|was|will|can|number|phone|cell|mobile)\b)`;
/** A street right after the digits: "Main St", "N Tamiami Trail", "34th Ave", "Martin Luther King Jr Blvd", "Broadway". */
const STREET_AFTER = new RegExp(String.raw`^\s+(?:[NSEW]{1,2}\.?\s+)?(?:broadway\b|(?:\d+(?:st|nd|rd|th)|${NOT_A_STREET}[A-Za-z][A-Za-z.']*)(?:\s+${NOT_A_STREET}[A-Za-z][A-Za-z.']*){0,4}\s+(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way|ct|court|pl|place|pkwy|parkway|hwy|highway|cir|circle|trl|trail|ter|terrace|loop|run)\b)`, "i");
/** A price range, not a number: "$450-1200", "quote was 450-1200", "450-1200 dollars". */
const PRICE_BEFORE = /(?:\$\s?|\b(?:quote|quoted|price|priced|cost|costs|estimate|estimated|budget|between|around|about|roughly)\s+(?:(?:is|was|of|at|for|from)\s+)?)$/i;
const PRICE_AFTER = /^\s*(?:dollars|bucks|usd|sq\.?\s?ft|sqft|square\s+feet|btu)\b/i;

/**
 * How pressing an owner alert about a call is. A life-safety emergency outranks any other emergency, which outranks
 * the caller asking for the owner, which outranks a routine call. An alert goes out during the call only when it
 * outranks every alert already sent for that call, so the owner never gets the same alert twice.
 */
export type OwnerAlertKind = "emergency" | "urgent" | "owner" | "routine";
export const OWNER_ALERT_RANK: Readonly<Record<OwnerAlertKind, number>> = { emergency: 3, urgent: 2, owner: 1, routine: 0 };

export function ownerAlertKind(call: Pick<CallRecord, "emergency" | "fields">): OwnerAlertKind {
  if (call.emergency?.emergency) return call.emergency.severity === "life_safety" ? "emergency" : "urgent";
  return call.fields.humanRequested ? "owner" : "routine";
}

/** What an owner text reads from a call. The call's flags, when it has them, say whether the address is outside the area. */
export type OwnerTextCall = Pick<CallRecord, "fields" | "emergency"> & Partial<Pick<CallRecord, "qualityFlags">>;

export interface OwnerCallTextInput {
  call: OwnerTextCall;
  link: string;
  /** The caller's own words asking for the owner (request_human's quote), shown while there's no problem yet. */
  callerQuote?: string | null;
  /** What the caller wants, when known: "Wants someone today", "Wants Tue 10am". */
  wants?: string | null;
  /** When Otto booked the visit: "Tue 10am". */
  booked?: string | null;
  /** Another time the caller asked for that book_slot refused: "Also asked about Mon 10am". Dropped first when too long. */
  alsoAsked?: string | null;
}

/** The line an owner text adds when the caller's address is outside the shop's area (walk 12: only the summary said so, when it did). */
export const OUTSIDE_AREA_LINE = "Outside your area";
/** The call's flag for an address Otto checked against the shop's area and didn't find in it. */
export const OUTSIDE_AREA_FLAG = "outside_service_area";

/**
 * "Outside your area" when the call's address is outside the shop's area, unless the summary already says so ("Address
 * is outside your area."). From the call's own flag, so a text with no summary says it too.
 */
function outsideAreaLine(call: Partial<Pick<CallRecord, "qualityFlags">>, summary: string | null): string | null {
  if (!call.qualityFlags?.includes(OUTSIDE_AREA_FLAG)) return null;
  return summary && /\boutside\b[^.!?]*\barea\b/i.test(summary) ? null : OUTSIDE_AREA_LINE;
}

/**
 * The owner's text about a call. Line 1 says what happened and who, then a blank line, then the call's summary (see
 * domain/call-summary.ts: one or two short sentences of what the caller wanted, written when the call ends) or, with
 * none, the problem as Otto saved it, then the place, "Outside your area" when the address is outside the shop's area
 * (from the call's flag), then what they want or when (each only when known), a blank line, and one link with a short
 * label. The caller's first name only ("a caller" when there is none, never
 * "Unknown caller"), GSM-7 only, never a phone number (see withoutPhoneNumbers). The link is the call-back page: no
 * sign-in, a big Call button, the transcript one tap away.
 *
 *   Otto: New call - Maria                    Otto: URGENT - Claire wants you
 *
 *   Kitchen sink is backing up. Wants         "May I please speak to Brock?"
 *   someone tomorrow morning.
 *   41 Palm Ave, Sarasota                     Call back: https://.../c/xK9pQ2mT1a
 *   Wants tomorrow 9am
 *
 *   Call back: https://.../c/xK9pQ2mT1a
 *
 *   Otto: EMERGENCY - gas leak at Dana's      Otto: Booked - Maria, Tue 10am
 *
 *   Smells gas at home and wants help fast.   No hot water since this morning
 *   Address is outside your area.             41 Palm Ave, Sarasota
 *   8 Bay St, Venice
 *                                             Details: https://.../c/xK9pQ2mT1a
 *   Call now: https://.../c/xK9pQ2mT1a
 *
 *   Otto: Call ended - no details left        Otto: New call - Wendy
 *
 *   See the call: https://.../c/xK9pQ2mT1a    AC not cooling, wants a tune-up
 *                                             900 Ocean Blvd, Far Town
 *                                             Outside your area
 *                                             Wants Wed 10am
 *
 *                                             Call back: https://.../c/xK9pQ2mT1a
 *
 * A call that left nothing reads "Call ended" (walk 12: "Missed call" read as Otto not answering; Otto answered). Never
 * "hung up": the call may have dropped, or the caller said nothing. A booked time is the weekday, never "tomorrow"
 * (see shortWhen).
 * Any other emergency reads "URGENT - no heat at Maria's", with "Call back". The urgent alert sent during a call has
 * no summary yet: it shows the problem, or the caller's own words asking for the owner. The STOP line is added at
 * send time, only on the first owner text a number ever gets (see withOwnerSmsCompliance). Two segments at most with
 * it: the summary is cut to fit (after a whole sentence where it can).
 */
export function ownerCallSms(input: OwnerCallTextInput): string {
  const base = ownerCallSmsWith(input, null);
  const also = input.alsoAsked ? clean(input.alsoAsked, 40) || null : null;
  if (!also) return base;
  // The extra line is the first thing dropped: it goes in only when nothing else gets shorter for it (the summary is cut
  // to fit, so it would shrink first) and the whole text, STOP line included, still fits two segments.
  const withAlso = ownerCallSmsWith(input, also);
  return withAlso.replace(`\n${also}`, "") === base && withAlso.length + `\n${OWNER_SMS_STOP_LINE}`.length <= 2 * 153 ? withAlso : base;
}

function ownerCallSmsWith(input: OwnerCallTextInput, also: string | null): string {
  const kind = ownerAlertKind(input.call);
  const name = callerFirstName(input.call.fields.callerName);
  const { problem, place } = callDetails(input.call);
  const summary = summaryLine(input.call.fields.summary);
  const wants = input.wants ? clean(input.wants, 30) || null : null;
  const outside = outsideAreaLine(input.call, summary);
  if ((kind === "emergency" || kind === "urgent") && input.call.emergency) {
    const what = alertPhrase(input.call.emergency.evidence, kind, `${input.call.fields.problemDescription ?? ""}. ${input.call.fields.summary ?? ""}`);
    const head = `${kind === "emergency" ? "EMERGENCY" : "URGENT"} - ${what}`;
    const lead = summary ?? (problem && sameWords(problem) === sameWords(what) ? null : problem);
    // The problem line gets the room first: the city, the name, the street and the extra lines go before it is shortened.
    return ownerCallText([name ? `${head} at ${name}'s` : head, head], lead, place, [outside, wants, also], kind === "emergency" ? "Call now" : "Call back", input.link, true);
  }
  if (kind === "owner") {
    return ownerCallText([`URGENT - ${name ?? "a caller"} wants you`, "URGENT - a caller wants you"], summary ?? askLine(input.call.fields.problemDescription, input.callerQuote), place, [outside, wants, also], "Call back", input.link);
  }
  const booked = input.booked ? clean(input.booked, 24) : "";
  if (input.booked) return ownerCallText([`Booked - ${name ? `${name}, ` : ""}${booked}`, `Booked - ${booked}`], summary ?? problem, place, [outside, also], "Details", input.link);
  if (!summary && !problem && !place && !wants) return ownerCallText([name ? `Call ended - ${name} left no details` : "Call ended - no details left", "Call ended - no details left"], null, null, [], "See the call", input.link);
  return ownerCallText([name ? `New call - ${name}` : "New call", "New call"], summary ?? problem, place, [outside, wants, also], "Call back", input.link);
}

/** What the end of a call learned that the owner's urgent alert during it didn't say. */
export interface OwnerCallNews {
  problem: string | null;
  place: string | null;
  when: string | null;
}

/**
 * One call, one text: after an urgent or emergency alert during the call, the end of the call texts only what is
 * new (the problem, the place, a booking or a time), each only when no alert already said it. `told` is every alert
 * already sent for the call (text, email and push bodies). Null when there is nothing new: no second text goes out.
 */
export function ownerCallNews(input: { call: Pick<CallRecord, "fields" | "emergency">; wants?: string | null; booked?: string | null; told: string }): OwnerCallNews | null {
  const told = input.told.toLowerCase();
  const fresh = (line: string | null): string | null => line && !told.includes(line.toLowerCase()) ? line : null;
  const { place } = callDetails(input.call);
  // The problem past the ask for the owner and the caller's words the alert quoted ("May I please speak to Brock?"):
  // news only when its line reads differently and it says something no alert said.
  const quoted = input.told.split("\n").map((line) => /^"(.+)"$/.exec(line.trim())?.[1] ?? "").filter(Boolean);
  const rest = beyondTheAsk(input.call.fields.problemDescription, quoted);
  const toldWords = ` ${sameWords(input.told)} `;
  const saysMore = clauses(rest).some((clause) => sameWords(clause) !== "" && !toldWords.includes(` ${sameWords(clause)} `));
  const news: OwnerCallNews = {
    problem: saysMore ? fresh(fitSentences(withoutPhoneNumbers(gsm7(rest)), 300, DETAILS_IN_THE_CALL)) : null,
    place: fresh(place),
    when: fresh(input.booked ? `Booked ${clean(input.booked, 24)}` : input.wants ? clean(input.wants, 30) || null : null),
  };
  return news.problem || news.place || news.when ? news : null;
}

/**
 * The follow-up when the call that raised an urgent alert ends and captured something new (see ownerCallNews). With
 * the call's summary, it leads with that; without one, the headline says what's new:
 *
 *   Otto: Claire's call ended                 Otto: Claire's call ended - wants a quote for a water heater
 *
 *   Wants a quote for a new water heater.     41 Palm Ave, Sarasota
 *   41 Palm Ave, Sarasota
 *                                             See the call: https://.../c/xK9pQ2mT1a
 *   See the call: https://.../c/xK9pQ2mT1a
 *
 * With no name it reads "Urgent call ended" (or "Emergency call ended"), after the alert it follows.
 */
export function ownerCallUpdateSms(input: { call: Pick<CallRecord, "fields">; news: OwnerCallNews; toldKind: OwnerAlertKind; link: string }): string {
  const name = callerFirstName(input.call.fields.callerName);
  const generic = `${input.toldKind === "emergency" ? "Emergency" : "Urgent"} call`;
  const who = name ? `${name}'s call` : generic;
  const summary = summaryLine(input.call.fields.summary);
  if (summary) return ownerCallText([`${who} ended`, `${generic} ended`], summary, input.news.place, [input.news.when], "See the call", input.link);
  // A short problem says it in the headline; a longer one is the lead, fitted like any other (never cut in a headline).
  const problem = input.news.problem;
  if (problem && problem.length <= 50 && problem !== DETAILS_IN_THE_CALL) {
    return ownerCallText([`${who} ended - ${lowerFirst(problem)}`, `${generic} ended - ${lowerFirst(problem)}`, `${generic} ended`], null, input.news.place, [input.news.when], "See the call", input.link);
  }
  return ownerCallText([`${who} ended`, `${generic} ended`], problem, input.news.place, [input.news.when], "See the call", input.link);
}

/** The longest shop name the line-live text names: longer ones are left out, never cut mid-name (walk 12). */
export const LINE_LIVE_NAME_MAX = 30;

/**
 * The "your line is live" text, laid out like every owner text: "Otto: " and the headline, a blank line, a short
 * summary, a blank line, and the one step left with the link straight to it (/app/start?step=forward, the forwarding
 * step). "Finish forwarding", never "forward missed calls": the owner may pick every call (walk 12). No phone number
 * in the text (see withoutPhoneNumbers): the page shows the line and the code to dial. A shop name too long for one
 * segment (with the STOP line, on callotto.co) is left out, never cut with "..." (walk 12: "Suncoast Heating... is
 * set up").
 *
 *   Otto: Your Otto line is ready
 *
 *   Suncoast Heating is set up.
 *
 *   Finish forwarding: https://.../app/start?step=forward
 */
export function lineLiveSms(businessName: string, link: string): string {
  const shop = withoutPhoneNumbers(gsm7(businessName)).replace(/\s+/g, " ").trim();
  const named = shop && shop.length <= LINE_LIVE_NAME_MAX ? `${shop} is set up.` : "Your shop is set up.";
  return `${OWNER_SMS_PREFIX}${["Your Otto line is ready", "", named, "", `Finish forwarding: ${link}`].join("\n")}`;
}

/**
 * The morning recap: what's ahead, in everyday words. A recap hour set after noon reads "daily recap".
 *
 *   Otto: Your morning recap
 *   3 to call back (1 urgent)
 *   2 visits in the next 24 hrs
 *
 *   Open Otto: https://.../app
 */
export function dailyRecapSms(input: { callsToReturn: number; urgent: number; visitsBooked: number; link: string; now: Date; timeZone: string }): string {
  const calls = input.callsToReturn === 0 ? "Nothing to call back" : `${input.callsToReturn} to call back${input.urgent ? ` (${input.urgent} urgent)` : ""}`;
  const visits = input.visitsBooked === 0 ? "No visits in the next 24 hrs" : `${input.visitsBooked} visit${input.visitsBooked === 1 ? "" : "s"} in the next 24 hrs`;
  return ownerText(`Your ${localHour(input.now, input.timeZone) < 12 ? "morning" : "daily"} recap`, [calls, visits], "Open Otto", input.link);
}

/**
 * A call the owner put off ("Later", "In 1 hour") is due: the same shape as the call's own text (walk 12: the old
 * one-liner put the caller's raw words after "about"). Who to call back, a blank line, the call's summary (or its
 * problem when there is no summary, cut at a whole word), the place, "Outside your area" when it is, a blank line, the
 * call-back page. Never a phone number.
 *
 *   Otto: Reminder - call Maria back
 *
 *   No hot water since this morning. Wants someone today.
 *   41 Palm Ave, Sarasota
 *
 *   Call back: https://.../c/xK9pQ2mT1a
 */
export function snoozeReminderSms(call: Pick<CallRecord, "fields"> & Partial<Pick<CallRecord, "qualityFlags">>, link: string): string {
  const name = callerFirstName(call.fields.callerName);
  const summary = summaryLine(call.fields.summary);
  const { problem, place } = callDetails(call);
  return ownerCallText([`Reminder - call ${name ?? "your caller"} back`, "Reminder - call your caller back"], summary ?? problem, place, [outsideAreaLine(call, summary)], "Call back", link);
}

/**
 * A text Otto sent the caller (booking confirmation, "we got disconnected") failed for good, so the owner should call.
 * No phone number in the text (see withoutPhoneNumbers): the link is the call-back page.
 *
 *   Otto: Maria didn't get our text
 *
 *   Call them back: https://.../c/xK9pQ2mT1a
 */
export function customerTextFailedSms(call: Pick<CallRecord, "fields">, link: string | null): string {
  const head = `${callerFirstName(call.fields.callerName) ?? "A caller"} didn't get our text`;
  return link ? ownerText(head, [], "Call them back", link) : `${OWNER_SMS_PREFIX}${head}\n\nCall them back from the Call Otto app`;
}

/**
 * A voicemail left while the plan is paused for billing. It names the caller when we know them, never their number
 * (see withoutPhoneNumbers): the link is the call-back page, with the Call button and the whole message. Plain quotes
 * only. `note` is the short "plan paused" line (pausedVoicemailNote), when there is one.
 *
 *   Otto: New voicemail - Maria
 *   "AC is out, please call me back"
 *   Plan paused: update billing, or dial *73 to stop forwarding
 *
 *   Call back: https://.../c/xK9pQ2mT1a
 *
 * No transcript yet reads "We couldn't transcribe it"; a recording with no words, "No words we could make out".
 */
export function voicemailSms(input: { callerName: string | null; transcript: string | null; transcribed: boolean; note?: string; link: string }): string {
  const name = callerFirstName(input.callerName);
  const words = withoutPhoneNumbers(gsm7(input.transcript ?? ""));
  const said = quoteWords(noTrailOff(input.transcript ?? "", words).replace(/[.\s]+$/, ""), 88);
  // Words we can't shorten without changing what they say: the call has them all.
  const what = !input.transcribed ? "We couldn't transcribe it" : said ? `"${said}"` : /[A-Za-z]/.test(words) ? DETAILS_IN_THE_CALL : "No words we could make out";
  const note = input.note?.trim() ? clean(input.note, 64) || null : null;
  return ownerText(name ? `New voicemail - ${name}` : "New voicemail", [what, note], "Call back", input.link);
}

/** The voicemail text's line while the plan is paused: what fixes it, with the code that stops forwarding when we know it. */
export function pausedVoicemailNote(stopForwardingCode: string | null): string {
  return `Plan paused: update billing, or ${stopForwardingCode ? `dial ${stopForwardingCode} to stop forwarding` : "turn off call forwarding"}`;
}

/**
 * A caller's words for a quote: plain quotes inside turned to apostrophes, at most `max` characters, in whole
 * sentences only (see fitSentences). "" when not even the first sentence fits.
 */
function quoteWords(words: string, max: number): string {
  return fitSentences(words.replace(/"/g, "'"), max);
}

/** "Otto: " and the headline, the detail lines that are known, a blank line, and the one labelled link. */
function ownerText(headline: string, details: ReadonlyArray<string | null>, label: string, link: string): string {
  return `${OWNER_SMS_PREFIX}${[headline, ...details.filter((line): line is string => Boolean(line)), "", `${label}: ${link}`].join("\n")}`;
}

/** The most a text may be before the STOP line: two GSM-7 segments with room for it, the first text to a number carries. */
function ownerTextBudget(): number {
  return 2 * 153 - `\n${OWNER_SMS_STOP_LINE}`.length;
}

/**
 * A call text: "Otto: " and the headline, a blank line, the lead (the summary or the problem), the place and the other
 * detail lines that are known, a blank line, and the one labelled link. Two segments is a hard limit (Codex on #183).
 * The lead gets all the room left, so most fit whole. Over budget, the text shrinks in this order: the place drops its
 * city, the lead becomes its whole sentences that fit (or "Details in the call."), the headline drops the name
 * (`headlines`: with the name first, then without), and last the lead and the other lines go. Nothing is cut with
 * "..." or cut into a claim it didn't make (Brock, Dec 2: no cliffhangers).
 */
function ownerCallText(headlines: readonly string[], lead: string | null, place: string | null, details: ReadonlyArray<string | null>, label: string, link: string, leadFirst = false): string {
  const extras = details.filter((line): line is string => Boolean(line));
  const text = (head: string, leadLine: string | null, placeLine: string | null, rest: readonly string[]) => {
    const lines = [leadLine, placeLine, ...rest].filter((line): line is string => Boolean(line));
    return `${OWNER_SMS_PREFIX}${[head, ...(lines.length ? ["", ...lines] : []), "", `${label}: ${link}`].join("\n")}`;
  };
  const fits = (value: string) => value.length <= ownerTextBudget();
  const street = place?.includes(", ") ? place.slice(0, place.indexOf(", ")) : place;
  // The lead as much as the room allows with this headline and place: whole, whole sentences, or the neutral line.
  const fitted = (head: string, placeLine: string | null): string | null => {
    if (!lead) return null;
    const room = ownerTextBudget() - text(head, null, placeLine, extras).length - (placeLine || extras.length ? 1 : 2);
    const line = fitSentences(lead, room, DETAILS_IN_THE_CALL);
    return line && line.length <= room ? line : null;
  };
  const [full = "", ...shorter] = headlines;
  if (fits(text(full, lead, place, extras))) return text(full, lead, place, extras);
  if (leadFirst && lead) {
    // An emergency or urgent text: everything else gives way before the problem line does. The problem whole with the
    // most that still fits around it; else the most of it the sparest text has room for, and back what then fits.
    const last = shorter.at(-1) ?? full;
    const layouts: Array<readonly [string, string | null, readonly string[]]> = [
      [full, street, extras], [last, street, extras], [last, null, extras], [last, null, extras.slice(0, 1)], [last, null, []],
    ];
    for (const [head, placeLine, rest] of layouts) if (fits(text(head, lead, placeLine, rest))) return text(head, lead, placeLine, rest);
    const room = ownerTextBudget() - text(last, null, null, []).length - 2;
    const line = fitSentences(lead, room, DETAILS_IN_THE_CALL);
    const best = line.length <= room ? line : DETAILS_IN_THE_CALL;
    for (const [head, placeLine, rest] of [[full, place, extras] as const, ...layouts]) {
      if (fits(text(head, best, placeLine, rest))) return text(head, best, placeLine, rest);
    }
  }
  if (street !== place && fits(text(full, lead, street, extras))) return text(full, lead, street, extras);
  for (const head of [full, ...shorter]) {
    const line = fitted(head, street);
    if ((line || !lead) && fits(text(head, line, street, extras))) return text(head, line, street, extras);
  }
  const last = shorter.at(-1) ?? full;
  for (const rest of [extras, extras.slice(0, 1), []]) {
    if (fits(text(last, null, street, rest))) return text(last, null, street, rest);
  }
  return text(last, null, null, []);
}

/** The call's summary as a text shows it: GSM-7, one line, no phone number; null when there is none. */
function summaryLine(summary: string | null | undefined): string | null {
  const line = noTrailOff(summary ?? "", withoutPhoneNumbers(gsm7(summary ?? "")).replace(/\s*\(number\)/g, "").replace(/\s+([.,!?])/g, "$1").trim());
  return line.replace(/[^A-Za-z]/g, "").length >= 6 ? line : null;
}

/** What a text says in place of a line it can't shorten without changing what it means (Codex on #183). */
export const DETAILS_IN_THE_CALL = "Details in the call.";

/**
 * At most `max` characters that say only what the text said, never "..." (Brock, Dec 2: no cliffhangers). Whole when
 * it fits, else its whole sentences that fit. Never a cut inside a sentence (Codex on #183, round 3): any clause can be
 * the condition the rest depends on ("It is safe to enter the basement, assuming the power is off"), so a sentence is
 * whole or not used. With not even the first sentence fitting, `fallback` ("Details in the call." in a text; "" for a
 * summary or a quote).
 */
export function fitSentences(text: string, max: number, fallback = ""): string {
  if (text.length <= max) return text;
  let kept = "";
  for (const sentence of sentencesOf(text)) {
    const joined = kept ? `${kept} ${sentence}` : sentence;
    if (joined.length > max) break;
    kept = joined;
  }
  return kept || fallback;
}

/**
 * Text that trailed off where it came from (a transcript or a model that stopped mid-thought: "I'm having some trouble.
 * I I need..."): back to its last whole sentence, else nothing (the sentence it trailed off in is never finished for
 * it), so a text never repeats a cliffhanger. `raw` is the text as written; `cleaned` the same after gsm7 (which drops
 * the "..." itself).
 */
function noTrailOff(raw: string, cleaned: string): string {
  if (!/(?:\.{2,}|\u2026)\s*$/.test(raw.trim()) || !cleaned) return cleaned;
  const sentences = sentencesOf(cleaned);
  return sentences.length > 1 ? sentences.slice(0, -1).join(" ") : "";
}

/** Words a full stop ends without ending the sentence ("3 p.m.", "Dr. Lee", "41 Palm Ave."): lower case, no last stop. */
const ABBREVIATIONS = new Set(["a.m", "p.m", "mr", "mrs", "ms", "dr", "st", "ave", "rd", "blvd", "apt", "e.g", "i.e", "etc", "vs"]);

/**
 * The sentences of `text`, split only where one really ends: after ".", "!" or "?" and a space, when the next word
 * starts a new sentence (a capital, a digit or a quote), and never after an abbreviation ("at 3 p.m. only if the power
 * is off" and "Dr. Lee" stay whole; "No." only before a number, "No. 5"), or a single capital letter ("J. Smith").
 */
export function sentencesOf(text: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  for (const match of text.matchAll(/([.!?])\s+(?=\S)/g)) {
    const next = text.charAt(match.index + match[0].length);
    if (!/[A-Z0-9"'(]/.test(next)) continue;
    if (match[1] === ".") {
      const word = (text.slice(start, match.index).split(/\s+/).at(-1) ?? "").replace(/^["'(]+/, "");
      if (ABBREVIATIONS.has(word.toLowerCase()) || /^[A-Z]$/.test(word) || (/^no$/i.test(word) && /\d/.test(next))) continue;
    }
    sentences.push(text.slice(start, match.index + 1).trim());
    start = match.index + match[0].length;
  }
  const last = text.slice(start).trim();
  if (last) sentences.push(last);
  return sentences;
}

/** The start of `value` up to a word boundary at or before `max`; "" when the first word alone is longer (never mid-word). */
function atWord(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const space = value.charAt(max) === " " ? max : cut.lastIndexOf(" ");
  return space > 0 ? cut.slice(0, space) : "";
}

/** Without trailing punctuation or joining words ("the", "after", "and" go with what was cut off). */
function withoutDangling(value: string, max: number): string {
  let kept = value.replace(/[ ,.;:-]+$/, "");
  for (let words = 0; words < 4 && DANGLING.test(kept); words += 1) {
    const shorter = kept.replace(DANGLING, "").replace(/[ ,.;:-]+$/, "");
    if (shorter.length < max / 3) break;
    kept = shorter;
  }
  return kept;
}

/**
 * An owner call text in its parts: the headline, the detail lines, and what follows the last blank line (the
 * labelled link). Reads a text from before the blank line after the headline too ("Otto: New call - Maria\nAC out\n\n
 * Call back: ...").
 */
export function ownerTextParts(body: string): { headline: string; details: string[]; tail: string[] } {
  const lines = (body.startsWith(OWNER_SMS_PREFIX) ? body.slice(OWNER_SMS_PREFIX.length) : body).split("\n");
  const rest = lines.slice(1);
  const blank = rest.lastIndexOf("");
  const details = (blank === -1 ? rest : rest.slice(0, blank)).map((line) => line.trim()).filter(Boolean);
  return { headline: lines[0] ?? "", details, tail: blank === -1 ? [] : rest.slice(blank + 1) };
}

/**
 * The problem and the place as a text shows them: GSM-7, no phone number. The problem whole (a call text fits it to the
 * room it has, see ownerCallText); the place short.
 */
function callDetails(call: Pick<CallRecord, "fields">): { problem: string | null; place: string | null } {
  const where = streetAndCity(call.fields.address);
  const said = withoutPhoneNumbers(gsm7(call.fields.problemDescription)).replace(/\s+([.,!?])/g, "$1").trim();
  const problem = noTrailOff(call.fields.problemDescription, said);
  // Whole sentences, or the neutral line when the caller said something no whole sentence of fits (never dropped).
  const line = problem ? fitSentences(problem, 300, DETAILS_IN_THE_CALL) : /[A-Za-z]/.test(said) ? DETAILS_IN_THE_CALL : null;
  return { problem: line, place: where ? clean(where, 44) || null : null };
}

/**
 * Line 2 of "Claire wants you": what the problem says beyond the ask for the owner, else the caller's own words in
 * quotes ("May I please speak to Brock?"), else a problem that is only the ask, in quotes.
 */
function askLine(problem: string, callerQuote: string | null | undefined): string | null {
  const quote = callerQuote?.trim() ?? "";
  const rest = beyondTheAsk(problem, quote ? [quote] : []);
  if (rest) return fitSentences(noTrailOff(rest, withoutPhoneNumbers(gsm7(`${rest.charAt(0).toUpperCase()}${rest.slice(1)}`))), 300) || null;
  // Only the caller's own words go in quotes: an ask told about them ("Caller wants to talk to someone") just repeats
  // the headline.
  const words = quote || (clauses(problem).some((part) => askForSomeone(part)?.firstPerson === false) ? "" : problem);
  const said = quoteWords(noTrailOff(words, withoutPhoneNumbers(gsm7(words))).replace(/^'+|'+$/g, "").trim(), 48);
  return said ? `"${said}"` : null;
}

/**
 * The ask for a person in a part of a problem, told about the caller or in their words: "Caller wants to speak with the
 * owner", "She asked to talk to Brock", "I want to talk to the owner". The person is a person ("the owner",
 * "someone") or a name ("Brock"), never "her insurance". What the part says before the ask (less who asked) and after
 * it, and whether the caller said it themselves ("I", "we"); null when the part asks for no one, or says they don't
 * ("Caller does not want to talk to the owner").
 */
function askForSomeone(part: string): { before: string; after: string; firstPerson: boolean } | null {
  const ask = /\b(?:wants?|wanted|would\s+like|'d\s+like|asked|asks|asking|requested|requests|needs?)\s+to\s+(?:speak|talk)\s+(?:with|to)\s+(?:(?:a|an|the|your|some)\s+)?(\S+(?:\s+(?:person|human|else))?)/i.exec(part);
  const who = ask?.[1];
  if (!ask || !who || !(/^(?:owner|manager|boss|someone|somebody|anyone|anybody|human|person|real|live|representative|operator)\b/i.test(who) || /^[A-Z][a-z]/.test(who))) return null;
  const lead = part.slice(0, ask.index);
  if (/(?:\bnot|n't|\bnever|\bno longer)\s+(?:\S+\s+)?$/i.test(lead)) return null;
  const subject = /(?:^|\s)(?:(?:the|a)\s+)?(?:caller|customer|client|homeowner|tenant|i|we|he|she|they)\s*$/i.exec(lead) ?? /(?:^|\s)[A-Z][a-z]+\s*$/.exec(lead);
  return { before: subject ? lead.slice(0, subject.index) : lead, after: part.slice(ask.index + ask[0].length), firstPerson: /(?:^|\s)(?:i|we)\s*$/i.test(lead) };
}

/** A piece without the joining words at its ends: " and has no hot water" is "has no hot water". */
function withoutJoins(piece: string): string {
  return piece.replace(/^[\s,;:-]*(?:(?:and|but|so|then|also|plus)\b[\s,;:-]*)?/i, "").replace(/[\s,;:-]*(?:\b(?:and|but|so|then|also|plus))?[\s,;:-]*$/i, "").trim();
}

/** What is left of an ask that says nothing: "please", "right now", "today". */
const FILLER = /^(?:please|now|right now|right away|asap|again|directly|personally|first|back|soon|today|immediately|else)(?: please)?$/;

/** A problem's parts: its sentences and the pieces between commas. */
function clauses(text: string): string[] {
  return text.split(/\s*(?:[.;!?]+|,)\s*/).map((part) => part.trim()).filter(Boolean);
}

/** A part that is only a greeting or an introduction: "Hi", "Thanks", "It's Claire", "This is Pat Rivera". */
const GREETING = /^(?:hi|hello|hey|thanks|thank you|please|yes|yeah|ok|okay)$|^(?:it s|its|this is|i m|im|i am|my name is)(?: [a-z]+){1,2}$/;

/**
 * What a problem says beyond the caller asking for the owner: the parts that ask for a person, in the caller's words
 * or told about them ("Caller wants to speak with the owner"), all but what the ask is about, the parts that repeat
 * the caller's quoted words, and the parts that only greet are dropped ("Can I talk to the owner? No hot water" is
 * "No hot water"). The problem as written when nothing is dropped; "" when nothing is left.
 */
function beyondTheAsk(problem: string, quotes: readonly string[]): string {
  const said = new Set(quotes.flatMap(clauses).map(plainWords));
  const parts = clauses(problem);
  const kept = parts.flatMap((part) => {
    if (said.has(plainWords(part)) || GREETING.test(plainWords(part))) return [];
    // "Caller wants to talk to the owner and has no hot water": the ask and who asked go, the rest stays.
    const ask = askForSomeone(part);
    if (ask) return [ask.before, ask.after].map(withoutJoins).filter((piece) => piece && !FILLER.test(plainWords(piece)));
    if (!isExplicitHumanRequest(part)) return [part];
    // "Can I talk to the owner about a leaking water heater": the ask goes, what it's about stays.
    const about = /\b(?:about|regarding|because|since)\s+\S.*$/i.exec(part)?.[0];
    return about ? [about] : [];
  });
  return kept.length === parts.length && kept.every((part, index) => part === parts[index]) ? problem.trim() : kept.join(", ");
}

/**
 * What the hazard is, in the plain word triage found, for an emergency or urgent headline (Codex on #183, round 2: the
 * owner always sees it). In order: triage's own category ("possible gas leak" is "gas leak", "loss of heat" is "no
 * heat"; active water is "sewage backup", "burst pipe" or "flooding" when the caller's words say which), the owner's own
 * keyword, whole; a hazard named in a longer keyword, in the voice's or the model's reason or in the caller's words (only
 * from a sentence that negates nothing); "vulnerable person"; that reason when it is a few words and negates nothing;
 * "caller says it's urgent". Only when triage knows none of these: "safety risk" or
 * "urgent problem". Never cut: whole or not used.
 */
export function alertPhrase(evidence: readonly string[], kind: "emergency" | "urgent", words = ""): string {
  const items = evidence.map((item) => gsm7(item).trim()).filter(Boolean);
  const said = gsm7(words);
  const keywords = items.map((item) => /^configured keyword:\s*(.+)$/i.exec(item)?.[1]?.trim() ?? "");
  // The first that triage put on the call: its own category, or the owner's keyword when it fits a headline whole.
  for (const [index, item] of items.entries()) {
    const category = TRIAGE_HAZARD[item.toLowerCase()];
    if (category === ACTIVE_WATER_EVIDENCE) return waterHazard(said);
    if (category) return category;
    const keyword = keywords[index]!;
    if (keyword && keyword.length <= 60 && !withoutPhoneNumbers(keyword).includes("(number)")) return keyword;
  }
  // Everything else triage or the voice wrote: a model's or the voice's reason, or a plain note ("no cooling").
  const reasons = items
    .filter((item, index) => !keywords[index] && !/^(?:vulnerable occupant|caller asked for it to be urgent|voice judged it (?:urgent|emergency))$/i.test(item))
    .map((item) => item.replace(/^(?:model judgment|voice judged it (?:urgent|emergency)):\s*/i, "").trim())
    .filter(Boolean);
  // Then the caller's own words, when triage or the voice said only that it was urgent.
  for (const reason of [...keywords.filter(Boolean), ...reasons, said]) {
    const named = hazardIn(reason);
    if (named) return named;
  }
  if (items.some((item) => item.toLowerCase() === "vulnerable occupant")) return "vulnerable person";
  const reason = reasons.map((item) => withoutPhoneNumbers(item).replace(/[.!\s]+$/, "")).find((item) => item.length <= 28 && !item.includes("(number)") && !NEGATION.test(item) && !OVER.test(item));
  if (reason) return lowerFirst(reason);
  if (items.some((item) => item.toLowerCase() === "caller asked for it to be urgent")) return "caller says it's urgent";
  return kind === "emergency" ? "safety risk" : "urgent problem";
}

const ACTIVE_WATER_EVIDENCE = "active water";

/** Triage's evidence (src/domain/triage.ts) in the owner's words. */
const TRIAGE_HAZARD: Readonly<Record<string, string>> = {
  "reported immediate danger": "immediate danger",
  "reported smoke": "smoke",
  "possible gas leak": "gas leak",
  "possible carbon monoxide exposure": "carbon monoxide",
  "possible fire": "fire",
  "possible gas or smoke smell": "gas or smoke smell",
  "possible gas smell": "gas smell",
  "possible smoke smell": "smoke smell",
  // The voice gave the safety instruction (call-service.ts): it doesn't say which.
  "possible gas, smoke or fire": "gas, smoke or fire",
  "active water or sewage damage": ACTIVE_WATER_EVIDENCE,
  "loss of heat": "no heat",
  "loss of cooling": "no AC",
};

/** Which water hazard the caller's words name: sewage, a burst pipe, flooding; else "water leak". */
function waterHazard(words: string): string {
  return hazardIn(words, WATER_HAZARDS) ?? "water leak";
}

const WATER_HAZARDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:sewage|sewer|septic)\b/i, "sewage backup"],
  [/\b(?:(?:burst|bursting|busted|broken|split)\s+(?:water\s+)?pipes?|pipes?\s+(?:(?:has|have|just)\s+)?(?:burst|busted|broke|split))\b/i, "burst pipe"],
  [/\bflood(?:ed|ing|s)?\b/i, "flooding"],
  [/\b(?:water (?:is |keeps? )?(?:pouring|coming|gushing|spraying|rushing|leaking|everywhere|through)|(?:leaking|dripping) (?:water|through))\b/i, "water leak"],
];

const NAMED_HAZARDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:carbon[ -]?monoxide|co (?:alarms?|detectors?))\b/i, "carbon monoxide"],
  [/\b(?:gas (?:leak|leaking)|leaking gas)\b/i, "gas leak"],
  [/\b(?:gas (?:smell|odor)|smell(?:s|ed|ing)? (?:of |like )?(?:natural )?gas)\b/i, "gas smell"],
  [/\b(?:on fire|caught fire|fire in|flames?)\b/i, "fire"],
  [/\b(?:smoke|smoky|burning smell)\b/i, "smoke"],
  ...WATER_HAZARDS,
  [/\b(?:sparks?|sparking|exposed wires?|wires? (?:are |is )?(?:sparking|smoking|melting))\b/i, "sparks"],
  [/\b(?:no heat|heat (?:is )?out|furnace (?:is )?out|freezing)\b/i, "no heat"],
  [/\b(?:no ac|no a\/c|no cooling|ac (?:is )?out|air conditioner (?:is )?(?:out|broken))\b/i, "no AC"],
];

/**
 * The first hazard `words` name (in the table's order) that its clause still says is so (Codex on #183 and #189). A
 * clause is a part of a sentence between commas, semicolons, " and " or " but ". A hazard is ruled out by a plain
 * negation anywhere in its clause ("no gas smell", "sewage is not backing up"), or by an "it's over" word after it in
 * its clause ("the gas leak was repaired", "the smoke has stopped"), never by one about something else ("I replaced
 * the filter and smoke is coming out" is smoke). The hazard's own words ("no heat", "no AC") aren't a negation. Null
 * when every mention is ruled out: the caller falls back to triage's own category.
 */
function hazardIn(words: string, table: ReadonlyArray<readonly [RegExp, string]> = NAMED_HAZARDS): string | null {
  const clauses = words.split(/\n+/).flatMap((line) => sentencesOf(line)).flatMap((sentence) => sentence.split(/\s*[,;]\s*|\s+(?:and|but)\s+/i)).filter((clause) => clause.trim());
  for (const [pattern, name] of table) {
    if (clauses.some((clause) => stillSo(clause, pattern))) return name;
  }
  return null;
}

/** The clause names the hazard and doesn't rule it out: no plain negation in it, no "it's over" word after it. */
function stillSo(clause: string, pattern: RegExp): boolean {
  const match = pattern.exec(clause);
  if (!match) return false;
  return !NEGATION.test(withoutHazards(clause)) && !OVER.test(clause.slice(match.index + match[0].length));
}

/** A plain negation: says a thing isn't so, wherever it sits in the clause. */
const NEGATION = /\b(?:no|not|never|without|none|nothing|cannot|isnt|arent|wasnt|werent|dont|doesnt|didnt|wont|cant|hasnt|havent|hadnt)\b|n't\b/i;

/** Says a hazard is over: counts only after the hazard, in its clause ("the gas leak was repaired"). */
const OVER = /\b(?:repaired|resolved|replaced|fixed|stopped(?!\s+up)|gone|taken care of|no longer)\b/i;

/** The sentence without the hazards it names, so "no heat" itself isn't read as a negation. */
function withoutHazards(sentence: string): string {
  return NAMED_HAZARDS.reduce((rest, [pattern]) => rest.replace(new RegExp(pattern.source, "gi"), " "), sentence);
}

/** GSM-7, no phone number, at most `max` characters. */
function clean(value: string, max: number): string {
  return clip(withoutPhoneNumbers(gsm7(value)), max);
}

/** Lower case letters and digits, single spaces: how two pieces of text are compared. */
function plainWords(value: string): string {
  return gsm7(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** How a problem is held against a headline: plain words without "possible" or "reported" ("Possible gas leak." is "gas leak"). */
function sameWords(value: string): string {
  return plainWords(value).replace(/\b(?:possible|reported)\b/g, " ").replace(/ {2,}/g, " ").trim();
}

/** "Wants a quote" reads "wants a quote" mid-sentence; "AC out" and "I need" stay as they are. */
function lowerFirst(value: string): string {
  return /^[A-Z][a-z]/.test(value) && !/^I\b/.test(value) ? `${value.charAt(0).toLowerCase()}${value.slice(1)}` : value;
}

/** Every owner text names the sender first. */
export const OWNER_SMS_PREFIX = "Otto: ";
/** Added as the last line of the first owner text a number ever gets, and of the first one after it re-subscribes. */
export const OWNER_SMS_STOP_LINE = "Reply STOP to opt out";
/** Sent once when an owner opts in to texts. Matches the opt-in message registered with the carriers. */
export const OWNER_SMS_OPT_IN_CONFIRMATION = "Call Otto by Dutchworks: You're subscribed to Call Otto account notifications. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel.";

/**
 * True when the text already ends with our own opt-out instructions (the STOP line, or the registered opt-in
 * confirmation). Only the end counts: a caller's words ("STOP valve stuck") sit mid-text and never do.
 */
export function hasStopLanguage(body: string): boolean {
  return /(Reply STOP to opt out\.?|STOP to cancel\.)$/.test(body.trimEnd());
}

/**
 * "Otto: " in front of any owner text that does not already start with it or the product name. Texts written to open
 * with it ("Call Otto is paused: ...", the opt-in confirmation) stay as written.
 */
export function brandOwnerSms(body: string): string {
  return /^(Otto:|Call Otto\b)/.test(body) ? body : `${OWNER_SMS_PREFIX}${body}`;
}

/** The text an owner actually receives: branded, with the STOP line when this text carries the number's opt-out notice. */
export function withOwnerSmsCompliance(body: string, stopNotice: boolean): string {
  const branded = brandOwnerSms(body);
  return stopNotice && !hasStopLanguage(branded) ? `${branded}\n${OWNER_SMS_STOP_LINE}` : branded;
}

/**
 * A time the way a text says it, in the shop's timezone: the weekday within the week ("Mon 3pm", "Tue 10:30am"),
 * "Dec 4 12pm" after that. Never "today" or "tomorrow" (walk 12): a text read the next morning, or a notification left
 * on a lock screen overnight, would put the visit a day late.
 */
export function shortWhen(iso: string, now: Date, timeZone: string): string {
  const at = new Date(iso);
  const parts = (value: Date) => Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", minute: "2-digit", hourCycle: "h23", weekday: "short" })
    .formatToParts(value).map((part) => [part.type, part.value])) as Record<string, string>;
  const when = parts(at);
  const today = parts(now);
  const dayNumber = (p: Record<string, string>) => Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / 86_400_000;
  const days = dayNumber(when) - dayNumber(today);
  const time = shortTime(Number(when.hour) % 24, Number(when.minute));
  if (days >= 0 && days < 7) return `${when.weekday} ${time}`;
  const month = new Intl.DateTimeFormat("en-US", { timeZone, month: "short" }).format(at);
  return `${month} ${Number(when.day)} ${time}`;
}

/** "3pm", "10:30am". */
function shortTime(hour: number, minute: number): string {
  return `${hour % 12 === 0 ? 12 : hour % 12}${minute ? `:${String(minute).padStart(2, "0")}` : ""}${hour < 12 ? "am" : "pm"}`;
}

/** The hour (0-23) in the shop's timezone. */
function localHour(at: Date, timeZone: string): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(at)) % 24;
}

/**
 * "Maria Gonzalez" → "Maria" (first name only); nothing → null. A name is never a phone number: a number said as
 * the name, or after it, is dropped ("941 555 0123" → null, "Maria 9415550123" → "Maria"). A placeholder put where
 * no name was given is no name ("Unknown caller", "Caller", "Not provided", "N/A" → null).
 */
export function callerFirstName(name: string | null): string | null {
  const first = callerFirstWord(name);
  // Never cut mid-word (Codex on #183): a first name longer than 20 letters is left out of a text.
  return first && first.length <= 20 ? first : null;
}

/** The caller's first name whatever its length (an email has the room), or null when they gave none. */
export function callerFirstWord(name: string | null): string | null {
  const scrubbed = withoutPhoneNumbers(gsm7(name ?? ""));
  if (NO_NAME.test(plainWords(scrubbed.replace(/\(number\)/g, " ")))) return null;
  return scrubbed.split(/\s+/).find((word) => /[A-Za-z]/.test(word) && !word.includes("(number)")) ?? null;
}

/** The start of `value` up to `max`, in whole words only: "" when the first word alone is longer. */
export function wholeWords(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max + 1);
  const space = cut.lastIndexOf(" ");
  return space > 0 ? cut.slice(0, space).trimEnd() : "";
}

/** What a model or a form puts where no name was given, in plain words: "unknown caller", "caller", "not provided", "n a". */
const NO_NAME = /^(?:(?:the|a|an) )?(?:(?:unknown|anonymous|unnamed|unidentified|private|blocked|restricted|no)(?: (?:caller|customer|person|name|number|id))?|caller|customer|client|homeowner|n a|na|none|nil|null|undefined|tbd|not sure|(?:name )?(?:not|never) (?:provided|given|said|stated|known|captured|shared|available)|no name (?:given|provided|left)|name unknown)$/;

/** "41 Palm Ave, Sarasota, FL 34236" → "41 Palm Ave, Sarasota". */
export function streetAndCity(address: string | null): string | null {
  const parts = gsm7(address ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const both = parts.slice(0, 2).join(", ");
  // Too long with the city: the street alone; only a street too long by itself is cut (at a word).
  return both.length <= 44 ? both : clip(parts[0]!, 44);
}

const GSM7_SAFE = /[^A-Za-z0-9 !"#%&'()*+,\-./:;<=>?@$_\n]/g;
/**
 * Plain GSM-7: accents dropped, smart quotes and dashes straightened, anything else removed. No ellipsis either (Brock,
 * Dec 2: no cliffhangers): a trailing "..." or "…" in what a caller or a model wrote goes, and one mid-sentence is a
 * comma ("Water heater is leaking... call me" is "Water heater is leaking, call me").
 */
export function gsm7(value: string): string {
  return value
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/[–—·•]/g, "-").replace(/…/g, "...")
    .replace(/[\r\t]+/g, " ").replace(/\n+/g, " ")
    .replace(GSM7_SAFE, "")
    .replace(/\s*\.{2,}[\s.]*$/, "").replace(/\s*\.{2,}\s*(?=\S)/g, ", ").replace(/^, /, "")
    .replace(/ {2,}/g, " ")
    .trim();
}

/** A word a cut must not end on: it joins what was cut off. */
const DANGLING = /\s+(?:and|or|but|nor|so|then|plus|the|a|an|of|to|in|on|at|by|for|from|with|into|onto|near|about|over|under|after|before|than|that|which|who|is|are|was|were|has|have|had|my|your|his|her|their|our|its|this|these|those)$/i;

/**
 * At most `max` characters, cut at a word, never with "..." (Brock, Dec 2: no cliffhangers). A cut never ends on a
 * joining word (walk 12: "low water pressure in the shower and"): "and", "the", "of" and the like go with it. For the
 * short parts: a name, a place, a time, the few words of a headline.
 */
function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  return withoutDangling(atWord(value, max), max);
}

const LINK_DAYS = 7;

/**
 * The long signed call-back links in texts sent before short links (src/domain/call-links.ts). They still open
 * until they expire, 7 days after the text; nothing makes new ones (tests make old ones with this to check that).
 * Remove this and its readers once the last one has expired (after 2026-12-08).
 *
 * A call-back link that works from the text without signing in: the call id, a signature and an expiry, signed with
 * the server key over the shop id too, so it only opens that shop's call and stops working after 7 days.
 * 48 characters: the id (22) and signature (22, 128 bits of HMAC-SHA256) with no separators, then the expiry in
 * whole hours, base 36 (4). Signed under its own label ("callback-link-h"), so an older token's expiry, counted in
 * seconds, can never be replayed as hours.
 */
export function callbackLinkToken(input: { tenantId: string; callId: string; now: Date; key: string }): string {
  const id = Buffer.from(input.callId.replace(/-/g, ""), "hex").toString("base64url");
  const expires = Math.ceil(input.now.getTime() / 3_600_000 + LINK_DAYS * 24).toString(36);
  return `${id}${signature(input.key, input.tenantId, input.callId, expires, "hours")}${expires}`;
}

type CallbackLinkParts = { callId: string; expires: string; signature: string; unit: "hours" | "seconds" };

/**
 * The call id a token names, if it is well formed and not expired. The caller must still check the signature against
 * the call's shop. Reads today's tokens and the older "id.expires-in-seconds.signature" ones from texts already sent.
 */
export function readCallbackLinkToken(token: string, now: Date): CallbackLinkParts | null {
  const current = /^([A-Za-z0-9_-]{22})([A-Za-z0-9_-]{22})([0-9a-z]{1,8})$/.exec(token);
  const older = current ? null : /^([A-Za-z0-9_-]{22})\.([0-9a-z]{1,10})\.([A-Za-z0-9_-]{22})$/.exec(token);
  const parts = current
    ? { id: current[1]!, signature: current[2]!, expires: current[3]!, unit: "hours" as const }
    : older ? { id: older[1]!, expires: older[2]!, signature: older[3]!, unit: "seconds" as const } : null;
  if (!parts) return null;
  const hex = Buffer.from(parts.id, "base64url").toString("hex");
  if (hex.length !== 32) return null;
  if (parseInt(parts.expires, 36) * (parts.unit === "hours" ? 3_600_000 : 1_000) < now.getTime()) return null;
  const callId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return { callId, expires: parts.expires, signature: parts.signature, unit: parts.unit };
}

/** True when the token was made for this call in this shop with this server's key. */
export function callbackLinkMatches(parsed: CallbackLinkParts, tenantId: string, key: string): boolean {
  const expected = Buffer.from(signature(key, tenantId, parsed.callId, parsed.expires, parsed.unit));
  const given = Buffer.from(parsed.signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function signature(key: string, tenantId: string, callId: string, expires: string, unit: "hours" | "seconds"): string {
  return createHmac("sha256", key).update(`${unit === "hours" ? "callback-link-h" : "callback-link"}:${tenantId}:${callId}:${expires}`).digest().subarray(0, 16).toString("base64url");
}
