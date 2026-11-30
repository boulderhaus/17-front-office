import { createHmac, timingSafeEqual } from "node:crypto";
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
 *   - seven as 3-4 ("555-0123", "555 0142"): a phone number, unless it is plainly an address (a unit before it, or a
 *     street after it: "Suite 300 - 2100 Main St", "300 2100 Broadway") or a price ("$450-1200", "quote was 450-1200");
 *   - seven to nine said one digit at a time ("5 5 5 0 1 2 3"): a phone number.
 * A number broken over two or more lines is read as one run too.
 * What it leaves alone: street and suite numbers, ZIP codes and ZIP+4, prices, times, dates, and forwarding codes
 * like *73. Links under keepLinks (our own site) are left exactly as they are.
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
    if (total === 7 && groups.length === 2 && groups[0]!.length === 3 && groups[1]!.length === 4) {
      if (UNIT_BEFORE.test(before) || STREET_AFTER.test(after) || PRICE_BEFORE.test(before) || PRICE_AFTER.test(after)) return run;
      return "(number)";
    }
    return run;
  });
}

const DATE = String.raw`(?:(?:0?[1-9]|1[0-2])/(?:0?[1-9]|[12]\d|3[01])(?:/(?:\d{2}|(?:19|20)\d{2}))?|(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))`;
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
 * The owner's new-call text. It names the sender first ("Otto: "), then short "- " lines that wrap well on a phone,
 * a blank line, and one link: a call-back page that opens signed out, with the caller's number as a big Call button
 * and a button to the full transcript in the app. GSM-7 only (no cents sign, no curly quotes, no "·") so it stays
 * cheap and renders everywhere, the caller's first name only, and never a phone number (see withoutPhoneNumbers).
 *
 *   Otto: New call: Maria
 *   - AC not cooling
 *   - 41 Palm Ave, Sarasota
 *   - Wants someone today
 *
 *   Call back or read the transcript: https://.../c/...
 *
 * No name: the first line is just "New call", never "Unknown caller". A booked call shows "- Booked tomorrow 10a".
 * A handoff sent while the caller is still on the line says "Call back now:" (the transcript isn't written yet).
 * Urgent and emergency calls start with an "Otto: URGENT: {reason}" line, then "New call..." and the same lines.
 * The STOP line is added at send time, only on the first owner text a number ever gets (see withOwnerSmsCompliance).
 */
export function ownerCallSms(input: { call: Pick<CallRecord, "fields" | "emergency">; urgentReason?: string | null; wants?: string | null; booked?: string | null; link: string; live?: boolean }): string {
  const clean = (value: string, max: number) => clip(withoutPhoneNumbers(gsm7(value)), max);
  const place = streetAndCity(input.call.fields.address);
  const next = input.booked ? `Booked ${gsm7(input.booked)}` : input.wants ? gsm7(input.wants) : null;
  const name = callerFirstName(input.call.fields.callerName);
  const lines = [
    ...(input.urgentReason ? [`URGENT: ${clean(input.urgentReason, 34)}`] : []),
    name ? `New call: ${name}` : "New call",
    `- ${clean(input.call.fields.problemDescription, 40) || "Problem not captured"}`,
    ...(place ? [`- ${clean(place, 36)}`] : []),
    ...(next ? [`- ${next}`] : []),
    "",
    `${input.live ? "Call back now" : "Call back or read the transcript"}: ${input.link}`,
  ];
  return `${OWNER_SMS_PREFIX}${lines.join("\n")}`;
}

/**
 * The "your line is live" text. Owners keep their own business number on their cards and trucks and forward missed
 * calls to Otto's line. No phone number in the text (see withoutPhoneNumbers): the link opens the app, which shows
 * the line and how to forward to it.
 *
 *   Otto: Your Otto line for Suncoast Heating is live. Customers keep calling your number. Forward missed calls to it: https://.../app
 */
export function lineLiveSms(businessName: string, link: string): string {
  const shop = clip(withoutPhoneNumbers(gsm7(businessName)), 30);
  return `${OWNER_SMS_PREFIX}Your Otto line${shop ? ` for ${shop}` : ""} is live. Customers keep calling your number. Forward missed calls to it: ${link}`;
}

/**
 * The morning recap: what's ahead, counted when it was sent so the owner knows it is current.
 *
 *   Otto: Morning recap, as of 7:05a
 *   - 3 calls to return (1 urgent)
 *   - 2 visits booked in the next 24 hours
 *   See them: https://.../app
 *
 * A recap hour set after noon reads "Daily recap". One text segment with typical counts, even with the STOP line.
 */
export function dailyRecapSms(input: { callsToReturn: number; urgent: number; visitsBooked: number; link: string; now: Date; timeZone: string }): string {
  const { hour, time } = clockTime(input.now, input.timeZone);
  const calls = input.callsToReturn === 0 ? "No calls to return" : `${input.callsToReturn} call${input.callsToReturn === 1 ? "" : "s"} to return${input.urgent ? ` (${input.urgent} urgent)` : ""}`;
  const visits = input.visitsBooked === 0 ? "No visits booked in the next 24 hours" : `${input.visitsBooked} visit${input.visitsBooked === 1 ? "" : "s"} booked in the next 24 hours`;
  return [
    `${OWNER_SMS_PREFIX}${hour < 12 ? "Morning" : "Daily"} recap, as of ${time}`,
    `- ${calls}`,
    `- ${visits}`,
    `See them: ${input.link}`,
  ].join("\n");
}

/**
 * The link in an owner text about a call. For an owner app shop it is a signed /c/ link (no sign-in, this shop only,
 * 7 days) to a page with a big Call button and a button to the full transcript in the app, because no phone number
 * ever goes in an owner text: the texting campaign is registered without embedded phone numbers.
 */
export function ownerCallLink(input: { publicBaseUrl: string; ownerPortal: "/app" | "/admin"; tenantId: string; callId: string; now: Date; key: string | null }): string {
  const base = input.publicBaseUrl.replace(/\/$/, "");
  if (input.key && input.ownerPortal === "/app" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.callId)) {
    return `${base}/c/${callbackLinkToken({ tenantId: input.tenantId, callId: input.callId, now: input.now, key: input.key })}`;
  }
  return `${base}${input.ownerPortal}/calls/${encodeURIComponent(input.callId)}`;
}

/**
 * A text Otto sent the caller (booking confirmation, "we got disconnected") failed for good, so the owner should call.
 * No phone number in the text (see withoutPhoneNumbers): the link is the call-back page.
 *
 *   Otto: Maria didn't get our text. Please call them back: https://.../c/...
 */
export function customerTextFailedSms(call: Pick<CallRecord, "fields">, link: string | null): string {
  const who = callerFirstName(call.fields.callerName) ?? "A caller";
  return `${OWNER_SMS_PREFIX}${who} didn't get our text. ${link ? `Please call them back: ${link}` : "Please call them back from the Call Otto app."}`;
}

/**
 * A voicemail left while the plan is paused for billing. It names the caller when we know them, else "A caller",
 * never their number (see withoutPhoneNumbers): the link is the call-back page, with the Call button and what they
 * said. Plain quotes only. `note` is the "your plan is paused" sentence, when there is one.
 *
 *   Call Otto voicemail for Suncoast Heating: Maria said: "AC is out, please call me back". Read it and call back: https://.../c/...
 *   Call Otto voicemail for Suncoast Heating: A caller left a message we couldn't transcribe. Call them back: https://.../c/...
 */
export function voicemailSms(input: { shop: string; callerName: string | null; transcript: string | null; transcribed: boolean; note?: string; link: string }): string {
  const who = callerFirstName(input.callerName) ?? "A caller";
  const shop = clip(withoutPhoneNumbers(gsm7(input.shop)), 40);
  const said = clip(withoutPhoneNumbers(gsm7(input.transcript ?? "")).replace(/"/g, "'"), 200);
  const note = input.note?.trim() ? ` ${gsm7(input.note)}` : "";
  const what = !input.transcribed ? `${who} left a message we couldn't transcribe.${note} Call them back: ${input.link}`
    : said ? `${who} said: "${said.replace(/[.\s]+$/, "")}".${note} Read it and call back: ${input.link}`
      : `${who} left a message with no words we could make out.${note} Call them back: ${input.link}`;
  return `Call Otto voicemail for ${shop}: ${what}`;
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
 * with it ("Call Otto is paused: ...", "Call Otto voicemail for ...", the opt-in confirmation) stay as written.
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
 * A time the way a text says it, in the shop's timezone: "today 3p", "tomorrow 10a", "tomorrow 10:30a",
 * "Wed 2p" within the week, "Dec 4 12p" after that.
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
  if (days === 0) return `today ${time}`;
  if (days === 1) return `tomorrow ${time}`;
  if (days > 1 && days < 7) return `${when.weekday} ${time}`;
  const month = new Intl.DateTimeFormat("en-US", { timeZone, month: "short" }).format(at);
  return `${month} ${Number(when.day)} ${time}`;
}

/** "3p", "10:30a". */
function shortTime(hour: number, minute: number): string {
  return `${hour % 12 === 0 ? 12 : hour % 12}${minute ? `:${String(minute).padStart(2, "0")}` : ""}${hour < 12 ? "a" : "p"}`;
}

/** The clock in the shop's timezone: its hour (0-23) and how a text says it ("7:05a"). */
function clockTime(at: Date, timeZone: string): { hour: number; time: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(at).map((part) => [part.type, part.value])) as Record<string, string>;
  const hour = Number(parts.hour) % 24;
  return { hour, time: shortTime(hour, Number(parts.minute)) };
}

/** Why an urgent text is urgent, in a few words: the emergency evidence, or that the caller asked for the owner. */
export function urgentReason(call: Pick<CallRecord, "emergency" | "fields">, humanRequested: boolean): string | null {
  const emergency = call.emergency;
  if (emergency?.emergency) {
    const evidence = emergency.evidence.find((item) => item.trim());
    if (emergency.severity === "life_safety") return evidence ? `safety risk, ${evidence}` : "safety risk";
    return evidence ?? "emergency";
  }
  return humanRequested ? "caller asked for you" : null;
}

/**
 * "Maria Gonzalez" → "Maria" (first name only); nothing → null. A name is never a phone number: a number said as
 * the name, or after it, is dropped ("941 555 0123" → null, "Maria 9415550123" → "Maria").
 */
export function callerFirstName(name: string | null): string | null {
  const first = withoutPhoneNumbers(gsm7(name ?? "")).split(/\s+/).find((word) => /[A-Za-z]/.test(word) && !word.includes("(number)"));
  return first ? clip(first, 20) : null;
}

/** "41 Palm Ave, Sarasota, FL 34236" → "41 Palm Ave, Sarasota". */
export function streetAndCity(address: string | null): string | null {
  const parts = gsm7(address ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  return clip(parts.slice(0, 2).join(", "), 44);
}

const GSM7_SAFE = /[^A-Za-z0-9 !"#%&'()*+,\-./:;<=>?@$_\n]/g;
/** Plain GSM-7: accents dropped, smart quotes and dashes straightened, anything else removed. */
export function gsm7(value: string): string {
  return value
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/[–—·•]/g, "-").replace(/…/g, "...")
    .replace(/[\r\t]+/g, " ").replace(/\n+/g, " ")
    .replace(GSM7_SAFE, "")
    .replace(/ {2,}/g, " ")
    .trim();
}

/** At most `max` characters, cut at a word where possible, with "..." when cut. */
function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 3);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[ ,.;:-]+$/, "")}...`;
}

const LINK_DAYS = 7;

/**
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
