import { createHmac, timingSafeEqual } from "node:crypto";
import type { CallRecord } from "./models.js";

/**
 * The owner's new-call text. It names the sender first ("Otto: "), then short "- " lines that wrap well on a phone,
 * a blank line, the caller's number to call back (plain, so the phone makes it tappable) and a link to the call in
 * the app (transcript and details). GSM-7 only (no cents sign, no curly quotes, no "·") so it stays cheap and
 * renders everywhere, and the caller's first name only.
 *
 *   Otto: New call: Maria
 *   - AC not cooling
 *   - 41 Palm Ave, Sarasota
 *   - Wants someone today
 *
 *   Call back: (929) 555-0123
 *   Transcript: https://.../app/calls/...
 *
 * No name: the number takes its place in the first line ("New call: (929) 555-0123") and is not repeated. No number
 * Otto can stand behind (caller ID blocked, no callback given): "No caller ID" instead. A booked call shows
 * "- Booked tomorrow 10a" and "Caller:" instead of "Call back:". A handoff sent while the caller is still on the line
 * links "Details:" (the transcript isn't written yet). Urgent and emergency calls start with an
 * "Otto: URGENT: {reason}" line, then "New call: ..." and the same lines.
 * The STOP line is added at send time, only on the first owner text a number ever gets (see withOwnerSmsCompliance).
 */
export function ownerCallSms(input: { call: Pick<CallRecord, "fields" | "emergency" | "fromNumber">; urgentReason?: string | null; wants?: string | null; booked?: string | null; link: string; live?: boolean }): string {
  const place = streetAndCity(input.call.fields.address);
  const next = input.booked ? `Booked ${gsm7(input.booked)}` : input.wants ? gsm7(input.wants) : null;
  const name = callerFirstName(input.call.fields.callerName);
  const phone = callerPhoneForText(input.call);
  // The number to call, under the details. With no name it already leads the first line; with neither, so does "No caller ID".
  const reach = name && phone ? `${input.booked ? "Caller" : "Call back"}: ${phone}` : name ? NO_CALLER_ID : null;
  const lines = [
    ...(input.urgentReason ? [`URGENT: ${clip(gsm7(input.urgentReason), 40)}`] : []),
    `New call: ${name ?? phone ?? NO_CALLER_ID}`,
    `- ${clip(gsm7(input.call.fields.problemDescription) || "Problem not captured", 40)}`,
    ...(place ? [`- ${place}`] : []),
    ...(next ? [`- ${next}`] : []),
    "",
    ...(reach ? [reach] : []),
    `${input.live ? "Details" : "Transcript"}: ${input.link}`,
  ];
  return `${OWNER_SMS_PREFIX}${lines.join("\n")}`;
}

/** What an owner text says when Otto has no number for the caller. */
export const NO_CALLER_ID = "No caller ID";

/**
 * The caller's number as an owner text shows it: the callback number the caller gave, else the number that called
 * (caller ID). US numbers read "(929) 555-0123", which phones turn into a tap-to-call link; other valid numbers stay
 * as +E.164. Null when neither is a real number (blocked or withheld caller ID): never made up.
 */
export function callerPhoneForText(call: Pick<CallRecord, "fields" | "fromNumber">): string | null {
  const number = [call.fields.callbackNumber, call.fromNumber].find((value) => value && /^\+[1-9]\d{7,14}$/.test(value.trim()))?.trim();
  return number ? displayPhone(number) : null;
}

/** "(929) 555-0123" from "+19295550123"; any other number as given. */
export function displayPhone(e164: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : e164;
}

/**
 * The "your line is live" text. Owners keep their own business number on their cards and trucks and forward missed
 * calls to Otto's number, so the text says which number is Otto's and that customers keep calling theirs:
 *
 *   Otto: Your Otto line for Suncoast Heating is live: (941) 555-0100. Customers keep calling your own number. Forward missed calls to it.
 */
export function lineLiveSms(businessName: string, ottoNumber: string): string {
  const shop = clip(gsm7(businessName), 30);
  return `${OWNER_SMS_PREFIX}Your Otto line${shop ? ` for ${shop}` : ""} is live: ${ottoNumber}. Customers keep calling your own number. Forward missed calls to it.`;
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
 * A text Otto sent the caller (booking confirmation, "we got disconnected") failed for good, so the owner should call:
 *
 *   Otto: Maria didn't get our text. Please call them: (929) 555-0123
 */
export function customerTextFailedSms(call: Pick<CallRecord, "fields" | "fromNumber">): string {
  const name = callerFirstName(call.fields.callerName);
  const phone = callerPhoneForText(call);
  if (name && phone) return `${OWNER_SMS_PREFIX}${name} didn't get our text. Please call them: ${phone}`;
  if (phone) return `${OWNER_SMS_PREFIX}${phone} didn't get our text. Please call them.`;
  return `${OWNER_SMS_PREFIX}${name ?? "A caller"} didn't get our text, and there's no number on the call. Check it in the app.`;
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

/** "Maria Gonzalez" → "Maria" (first name only); nothing → null. */
export function callerFirstName(name: string | null): string | null {
  const first = gsm7(name ?? "").split(/\s+/).filter(Boolean)[0];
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

/**
 * The short link to a call in the owner app, for texts: "/a/" and the call id in 22 characters. It opens nothing by
 * itself: it only redirects to /app/calls/{id}, which still needs the owner signed in (signed out, they sign in and
 * land on the call). Null for an id that isn't a UUID.
 */
export function shortCallLinkToken(callId: string): string | null {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(callId)
    ? Buffer.from(callId.replace(/-/g, ""), "hex").toString("base64url")
    : null;
}

/** The call id a short link names, or null when it is not one. */
export function readShortCallLinkToken(token: string): string | null {
  if (!/^[A-Za-z0-9_-]{22}$/.test(token)) return null;
  const hex = Buffer.from(token, "base64url").toString("hex");
  if (hex.length !== 32) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const LINK_DAYS = 7;

/**
 * A call-back link that works from the text without signing in: the call id plus an expiry, signed with the
 * server key over the shop id too, so it only opens that shop's call and stops working after 7 days.
 */
export function callbackLinkToken(input: { tenantId: string; callId: string; now: Date; key: string }): string {
  const id = Buffer.from(input.callId.replace(/-/g, ""), "hex").toString("base64url");
  const expires = Math.floor(input.now.getTime() / 1_000 + LINK_DAYS * 86_400).toString(36);
  return `${id}.${expires}.${signature(input.key, input.tenantId, input.callId, expires)}`;
}

/** The call id a token names, if it is well formed and not expired. The caller must still check the signature against the call's shop. */
export function readCallbackLinkToken(token: string, now: Date): { callId: string; expires: string; signature: string } | null {
  const match = /^([A-Za-z0-9_-]{22})\.([0-9a-z]{1,10})\.([A-Za-z0-9_-]{22})$/.exec(token);
  if (!match) return null;
  const hex = Buffer.from(match[1]!, "base64url").toString("hex");
  if (hex.length !== 32) return null;
  if (parseInt(match[2]!, 36) * 1_000 < now.getTime()) return null;
  const callId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return { callId, expires: match[2]!, signature: match[3]! };
}

/** True when the token was made for this call in this shop with this server's key. */
export function callbackLinkMatches(parsed: { callId: string; expires: string; signature: string }, tenantId: string, key: string): boolean {
  const expected = Buffer.from(signature(key, tenantId, parsed.callId, parsed.expires));
  const given = Buffer.from(parsed.signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function signature(key: string, tenantId: string, callId: string, expires: string): string {
  return createHmac("sha256", key).update(`callback-link:${tenantId}:${callId}:${expires}`).digest().subarray(0, 16).toString("base64url");
}
