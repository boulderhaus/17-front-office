import type { BusinessConfig, CallRecord } from "./models.js";
import { isUsDialable } from "./area-codes.js";
import { isDayOff, localDate } from "./days-off.js";
import { BLIND_CLOSURE_FLAG, callerSpeech } from "./call-transcript.js";

/**
 * Chase (Dec 2, a paid add-on, off unless CHASE_ENABLED): when a caller didn't get handled (hung up before giving
 * details, a call under about 15 seconds, a dropped call, or the owner tapped "Have Otto call them back"), Otto calls
 * them back for the shop, on the shop's own voice assistant. These are return calls to people who just called the
 * shop, never cold calls.
 *
 * Calls only. The shop's texting campaign (10DLC) is registered for account notifications to the owner who opted in
 * (see the signup opt-in and Terms, "Account text notifications"); a text to a caller is not in it, so the two text
 * options are shown switched off and the server refuses them.
 *
 * Never chased: emergencies (they have their own path), spam, the shop's own numbers, a caller who asked not to be
 * called, a number that texted STOP, and a number already chased in the last CHASE_NUMBER_WINDOW_MS (one number never
 * gets more calls than the attempts setting in that window). Only during the shop's hours and never outside
 * CHASE_QUIET_START..CHASE_QUIET_END in the shop's time zone.
 *
 * The owner picks only how many times Otto tries (1 to 3); Otto picks when (Brock, Dec 2), for the best chance they
 * pick up (see chaseTryTime): about 2 minutes after the missed call (the caller still has the phone in hand: the
 * MIT/InsideSales lead-response study found the odds of reaching someone in the first 5 minutes about 100 times those
 * at 30), then about an hour later (a different part of their day: off the job, out of the car), then the next morning
 * around 9 (a fresh day, the early-morning window that study ranked among the best to reach people). Each one moves
 * into the shop's hours when it falls outside them.
 *
 * Do Not Disturb (Brock, Dec 2): an iPhone lets a second call from the same number within 3 minutes ring through Do
 * Not Disturb ("Allow repeated calls", on by default). DND can't be seen, but a try that reaches voicemail within
 * about 5 seconds of the dial, or is declined at once, is a strong sign: Otto redials once, about 75 seconds later,
 * as part of the same try (never a new one, and never more than one redial per try).
 */

export const CHASE_REACH = ["call", "text_then_call", "text"] as const;
export type ChaseReach = typeof CHASE_REACH[number];
/** The only way Otto may reach a caller today (see above). */
export const CHASE_REACH_ALLOWED: readonly ChaseReach[] = ["call"];
export const CHASE_MODES = ["intake", "book", "notify"] as const;
export type ChaseMode = typeof CHASE_MODES[number];
export type ChaseAttempts = 1 | 2 | 3;
export const CHASE_ATTEMPT_CHOICES: readonly ChaseAttempts[] = [1, 2, 3];

export interface ChaseSettings {
  on: boolean;
  reach: ChaseReach;
  attempts: ChaseAttempts;
  mode: ChaseMode;
}

export const DEFAULT_CHASE_SETTINGS: ChaseSettings = { on: false, reach: "call", attempts: 2, mode: "intake" };

/** Integration secret (provider "chase") holding the shop's Chase settings; absent means off. */
export const CHASE_SETTINGS_KEY = "settings";
/**
 * Integration secret (provider "chase") holding the owner's last billing request ("on" or "off") and an add Stripe
 * hasn't confirmed yet (its idempotency key and price): kept until Stripe confirms the final state, through any "off".
 */
export const CHASE_BILLING_KEY = "billing";

export interface ChaseBillingIntent {
  want: "on" | "off";
  create: { key: string; price: string } | null;
}

export function parseChaseBillingIntent(raw: string | null): ChaseBillingIntent | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<ChaseBillingIntent>;
    const create = value.create && typeof value.create.key === "string" && typeof value.create.price === "string" ? { key: value.create.key, price: value.create.price } : null;
    return value.want === "on" || value.want === "off" ? { want: value.want, create } : null;
  } catch {
    return null;
  }
}

/** A call shorter than this (seconds) didn't get handled. */
export const CHASE_SHORT_CALL_SECONDS = 15;
/** One number is chased at most once (with its attempts) in this window, however often it calls. */
export const CHASE_NUMBER_WINDOW_MS = 7 * 24 * 60 * 60_000;
/**
 * No try is made more than this long after the missed call (a weekend can sit between a Friday evening call and its
 * first open time); a try that can't find open hours in time is dropped.
 */
export const CHASE_MAX_AGE_MS = 72 * 60 * 60_000;
/** The first try: this long after the missed call. */
export const CHASE_FIRST_TRY_MS = 2 * 60_000;
/** The second try: this long after the first. */
export const CHASE_SECOND_TRY_MS = 60 * 60_000;
/** The third try: the next morning at this hour (shop time), or the shop's opening if later. */
export const CHASE_THIRD_TRY_HOUR = 9;
/** Never call before or after these local hours (TCPA-style quiet hours), whatever the shop's hours say. */
export const CHASE_QUIET_START = 8;
export const CHASE_QUIET_END = 21;
/**
 * How long a claimed dial waits for its provider answer to be saved. A try still unconfirmed after this is never
 * dialed again (the provider may have placed it): it ends unknown.
 */
export const CHASE_DIAL_STALE_MS = 30_000;
/** After a dial is placed: how long before a call we heard nothing about is closed (never redialed). */
export const CHASE_CALL_WINDOW_MS = 15 * 60_000;
/** The opening says "a few minutes ago" up to this long after the missed call, else "earlier". */
export const CHASE_RECENT_MS = 30 * 60_000;

/** Kept on the chase call's own record, so its finish knows it is a chase and never chases it again. */
export const CHASE_CALL_FLAG = "chase_call";
/**
 * Picked up: how long machine detection may take before Otto treats it as "not sure" and starts listening. Telnyx's
 * premium detection gives up at total_analysis_time_millis, 3.5 s by default (its result is then "not_sure"), so
 * 3.5 s plus a margin for the webhook. The sweep (every 5 s) checks it too, so it holds across servers and restarts.
 */
export const CHASE_VERDICT_WAIT_MS = 6_000;
/**
 * Otto's assistant claimed and not confirmed started this long after: the call is hung up (never a silent line).
 * The start request's own deadline is 8 s; with the sweep's 5 s cadence a stuck call is hung up within 25 s.
 */
export const CHASE_START_BOUND_MS = 20_000;
/**
 * Otto's assistant start goes out this long before the opening line's estimated end, so the start's own setup
 * overlaps the rest of the line. Measured on the first real call back: 4.15 s from sending the start to its first
 * audio (the request itself took 3.3 s), so a 2.5 s lead leaves about 1.6 s of margin before the greeting could talk
 * over the line, and the estimate below is fit to that same call.
 */
export const CHASE_START_LEAD_MS = 2_500;
/**
 * How long the opening line takes from sending the speak to its last audio: measured 5.47 s for a 76-character line
 * (0.86 s before its first audio, then about 60 ms a character).
 */
export function chaseOpeningMs(line: string): number {
  return 900 + line.length * 60;
}
/** A hang-up that failed is tried again this often by the sweep, at most CHASE_HANGUP_TRIES times in all. */
export const CHASE_HANGUP_RETRY_MS = 10_000;
export const CHASE_HANGUP_TRIES = 5;

export type ChaseReason = "short" | "no_details" | "dropped" | "owner_asked";
export type ChaseStatus = "waiting" | "calling" | "done" | "stopped";
export type ChaseOutcome = "talked" | "no_answer" | "voicemail" | "unknown" | null;
export type ChaseEventKind = "queued" | "deferred" | "dialed" | "dial_failed" | "answered" | "voicemail" | "no_answer" | "dnd_redial" | "talked" | "do_not_call" | "stopped";

/** Voicemail answering, or a decline, this soon after the dial is the Do Not Disturb sign ("about 5 seconds"). */
export const CHASE_DND_FAST_MS = 6_000;
/** The one redial on that sign: this long after it, well inside the iPhone's 3-minute repeated-call window. */
export const CHASE_DND_REDIAL_MS = 75_000;
/** The iPhone's repeated-call window, from the first dial: a redial not placed inside it is dropped (the try failed). */
export const CHASE_DND_WINDOW_MS = 3 * 60_000;
/** How the provider reports a call declined at once (no answer, by the phone or the person). */
export const CHASE_DND_REJECT_CAUSES: readonly string[] = ["call_rejected", "user_busy"];
export type ChaseDndReason = "fast_voicemail" | "rejected";

export interface ChaseEvent {
  at: string;
  kind: ChaseEventKind;
  /** Why it stopped or was deferred, in a few plain words (never a number or anything said). */
  note?: string;
}

/** One missed call's chase: its timers, attempts and how it ended. One per call (the missed call's id). */
export interface ChaseItem {
  callId: string;
  tenantId: string;
  /** E.164 US number to call back. Stored encrypted. */
  phone: string;
  status: ChaseStatus;
  reason: ChaseReason;
  mode: ChaseMode;
  maxAttempts: ChaseAttempts;
  attempts: number;
  dueAt: string | null;
  /** The latest answered chase call's own call record. */
  chaseCallId: string | null;
  outcome: ChaseOutcome;
  /**
   * The dial of the current attempt: claimed before the provider request (never dialed twice), with when the phone
   * end picked up (a person or voicemail), for the Do Not Disturb sign.
   */
  dial: {
    attempt: number; claimedAt: string; callControlId: string | null; claims: number; pickedUpAt?: string | null; generation: number;
    /** Otto's opening line (spoken by the call itself, nothing listening) was sent; and it finished playing. */
    openingAt?: string | null; openingEndedAt?: string | null;
    /** When the opening line is estimated to finish playing (from its length): the early start is timed against it. */
    openingEndsBy?: string | null;
    /** Otto's assistant: claimed (once per dial), and its start confirmed by the provider. */
    assistantAt?: string | null; assistantStartedAt?: string | null;
  } | null;
  /**
   * How many dials this chase has placed (redials included). Each dial's number (its generation) rides in the call's
   * client_state, and only webhooks carrying the current dial's generation move the chase.
   */
  dials: number;
  /** The Do Not Disturb redial of this attempt: pending until it is dialed, dropped after expiresAt. One per try at most. */
  redial: { attempt: number; pending: boolean; reason: ChaseDndReason; expiresAt: string } | null;
  /**
   * Calls that must be hung up and aren't confirmed gone yet (a hang-up that failed, or a server that stopped first):
   * retried by the sweep every CHASE_HANGUP_RETRY_MS, at most CHASE_HANGUP_TRIES times, until the provider confirms
   * (its hang-up answer, or the call's own hang-up webhook). While any is pending the row's due time is the retry's;
   * hangUpResumeAt keeps the due time the chase itself wants, restored once they are all gone.
   */
  hangUps?: Array<{ callControlId: string; attempts: number; why: string }> | null;
  hangUpRetryAt?: string | null;
  hangUpResumeAt?: string | null;
  /** The current attempt was picked up (by a person; voicemail is never counted). */
  answered: boolean;
  timeline: ChaseEvent[];
  createdAt: string;
  updatedAt: string;
}

export function parseChaseSettings(raw: string | null): ChaseSettings {
  if (!raw) return { ...DEFAULT_CHASE_SETTINGS };
  try {
    const value = JSON.parse(raw) as Partial<Record<keyof ChaseSettings, unknown>>;
    return {
      on: value.on === true,
      reach: (CHASE_REACH as readonly unknown[]).includes(value.reach) ? value.reach as ChaseReach : "call",
      attempts: (CHASE_ATTEMPT_CHOICES as readonly unknown[]).includes(value.attempts) ? value.attempts as ChaseAttempts : DEFAULT_CHASE_SETTINGS.attempts,
      mode: (CHASE_MODES as readonly unknown[]).includes(value.mode) ? value.mode as ChaseMode : "intake",
    };
  } catch {
    return { ...DEFAULT_CHASE_SETTINGS };
  }
}

/** The owner's choice from the Settings card, or a plain-English reason it can't be saved. */
export function chaseSettingsFromInput(input: Record<string, unknown>): ChaseSettings | string {
  if (typeof input.on !== "boolean") return "Say on or off.";
  if (!(CHASE_REACH as readonly unknown[]).includes(input.reach)) return "Pick how Otto reaches them.";
  if (!CHASE_REACH_ALLOWED.includes(input.reach as ChaseReach)) return "Texting callers isn’t available yet. Pick “Call them back”.";
  const attempts = Number(input.attempts);
  if (!(CHASE_ATTEMPT_CHOICES as readonly number[]).includes(attempts)) return "Pick 1, 2 or 3 tries.";
  if (!(CHASE_MODES as readonly unknown[]).includes(input.mode)) return "Pick what Otto does on the call.";
  return { on: input.on, reach: input.reach as ChaseReach, attempts: attempts as ChaseAttempts, mode: input.mode as ChaseMode };
}

/** When Otto tries, in the owner's words, for the number of tries they picked (the Settings card). */
export function chaseScheduleLine(attempts: ChaseAttempts): string {
  const dnd = " If it looks like their phone is on Do Not Disturb, Otto tries once more right away.";
  if (attempts === 1) return `Otto tries about 2 minutes after the missed call, within your business hours.${dnd}`;
  if (attempts === 2) return `1st try about 2 minutes after the missed call, 2nd about an hour later, both within your business hours.${dnd}`;
  return `1st try about 2 minutes after the missed call, 2nd about an hour later, 3rd the next morning around 9, all within your business hours.${dnd}`;
}

/** "$30 a month, added to your plan." */
export function chasePriceLine(cents: number): string {
  const dollars = cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100);
  return `$${dollars} a month, added to your plan. Turn it off anytime.`;
}

const DONT_CALL = /\b(?:do not|don['’]?t|dont|never|stop)\s+(?:ever\s+)?(?:call(?:ing)?|contact(?:ing)?|ring(?:ing)?)\s+(?:me|us|this number|here)\b|\b(?:take|remove|delete)\s+(?:me|my number|this number)\s+(?:off|from)\b|\bstop calling\b|\bdo not call list\b/i;

/** The caller asked not to be called again, in their own words (never Otto's). */
export function askedNotToBeCalled(callerWords: string): boolean {
  return DONT_CALL.test(callerWords);
}

/** A US number Otto may call back. */
export function isChaseableNumber(phone: string | null | undefined): phone is string {
  return typeof phone === "string" && /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(phone) && isUsDialable(phone);
}

/**
 * Why this finished call should be chased, or null when it shouldn't. The caller wasn't handled: the call dropped,
 * lasted under CHASE_SHORT_CALL_SECONDS, or ended before they gave the problem; and they didn't leave both their name
 * and the problem. Never a chase call itself, an emergency, spam, a booking, a request for a person (the owner was
 * alerted to call), or a caller who asked not to be called.
 */
export function chaseReason(call: CallRecord): Exclude<ChaseReason, "owner_asked"> | null {
  if (call.qualityFlags.includes(CHASE_CALL_FLAG)) return null;
  if (call.outcome === "in_progress" || call.outcome === "ignored_spam" || call.outcome === "booked" || call.billingDisposition === "spam_excluded") return null;
  if (call.qualityFlags.includes("spam_excluded")) return null;
  if (call.emergency?.emergency === true || call.fields.humanRequested) return null;
  if (!isChaseableNumber(chaseNumber(call))) return null;
  if (askedNotToBeCalled(callerSpeech(call.transcript))) return null;
  const problem = call.fields.problemDescription.trim();
  const name = call.fields.callerName?.trim();
  if (problem && name) return null;
  if (call.qualityFlags.includes(BLIND_CLOSURE_FLAG)) return "dropped";
  if (call.durationSeconds !== null && call.durationSeconds < CHASE_SHORT_CALL_SECONDS) return "short";
  if (!problem) return "no_details";
  return null;
}

/**
 * Why chaseReason said no, in one plain line (the lab log only; never the number or what was said). Same checks, same
 * order.
 */
export function chaseSkipRule(call: CallRecord): string {
  if (call.qualityFlags.includes(CHASE_CALL_FLAG)) return "it was Otto's own call back";
  if (call.outcome === "in_progress") return "the call is still in progress";
  if (call.outcome === "ignored_spam" || call.billingDisposition === "spam_excluded" || call.qualityFlags.includes("spam_excluded")) return "the call was marked spam";
  if (call.outcome === "booked") return "the call booked a job";
  if (call.emergency?.emergency === true) return "an emergency (never chased)";
  if (call.fields.humanRequested) return "the caller asked for a person";
  if (!isChaseableNumber(chaseNumber(call))) return "no US number to call back";
  if (askedNotToBeCalled(callerSpeech(call.transcript))) return "the caller asked not to be called";
  if (call.fields.problemDescription.trim() && call.fields.callerName?.trim()) return "the caller gave a name and a problem (handled)";
  return `not short (${CHASE_SHORT_CALL_SECONDS}s or longer), not dropped, and a problem was given`;
}

/** The number to call back: the number they gave, else the one they called from. */
export function chaseNumber(call: Pick<CallRecord, "fields" | "fromNumber">): string {
  return call.fields.callbackNumber ?? call.fromNumber;
}

function localParts(at: Date, timeZone: string): { weekday: string; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const read = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? "";
  return { weekday: read("weekday"), minute: Number(read("hour")) * 60 + Number(read("minute")) };
}

function toMinute(time: string): number {
  const [hour = "0", minute = "0"] = time.split(":");
  return Number(hour) * 60 + Number(minute);
}

/**
 * True when Otto may call at `at`: inside the shop's hours (its bookable hours: weekdays, Saturday or weekends as set,
 * never a day off) and inside the quiet-hours window, both in the shop's time zone.
 */
export function mayCallAt(config: Pick<BusinessConfig, "timezone" | "bookableHours" | "daysOff">, at: Date): boolean {
  const { weekday, minute } = localParts(at, config.timezone);
  const hours = config.bookableHours;
  if (minute < CHASE_QUIET_START * 60 || minute >= CHASE_QUIET_END * 60) return false;
  if (weekday === "Sun" && !hours.weekends) return false;
  if (weekday === "Sat" && !hours.weekends && !hours.saturday) return false;
  const end = weekday === "Sat" && !hours.weekends && hours.saturdayEnd ? hours.saturdayEnd : hours.weekdayEnd;
  if (minute < toMinute(hours.weekdayStart) || minute >= toMinute(end)) return false;
  return !isDayOff(at, config.timezone, config.daysOff);
}

/**
 * The first moment at or after `from` when Otto may call, within `until`; null when there is none. Checked in
 * five-minute steps (the shop's hours are set in quarter hours, so nothing is skipped).
 */
export function nextCallTime(config: Pick<BusinessConfig, "timezone" | "bookableHours" | "daysOff">, from: Date, until: Date): Date | null {
  if (from.getTime() > until.getTime()) return null;
  if (mayCallAt(config, from)) return from;
  // Not now: the next five-minute mark on, so a deferred call lands on the opening time itself (8:00, not 8:03).
  const step = 5 * 60_000;
  for (let ms = Math.ceil(from.getTime() / step) * step; ms <= until.getTime(); ms += step) {
    if (mayCallAt(config, new Date(ms))) return new Date(ms);
  }
  return null;
}

/** `hour`:00 in `timeZone` on the calendar day after the one `at` falls on there. */
export function morningAfter(at: Date, timeZone: string, hour: number): Date {
  const [year, month, day] = localDate(at, timeZone).split("-").map(Number) as [number, number, number];
  const guess = Date.UTC(year, month - 1, day + 1, hour);
  // The zone's offset at that moment (checked twice, for a daylight-saving change in between).
  const offset = (ms: number): number => {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms));
    const read = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((part) => part.type === type)?.value ?? 0);
    return Date.UTC(read("year"), read("month") - 1, read("day"), read("hour"), read("minute")) - ms;
  };
  const first = guess - offset(guess);
  return new Date(guess - offset(first));
}

/**
 * When try `attempt` may go out, Otto's pick (see the top of this file), moved into the shop's hours: the first about
 * CHASE_FIRST_TRY_MS after the missed call (at once when the owner asked), the second CHASE_SECOND_TRY_MS after the
 * last try, the third the morning after the last try around CHASE_THIRD_TRY_HOUR. Never before `now`, never after
 * `until`; null when no open time fits.
 */
export function chaseTryTime(config: Pick<BusinessConfig, "timezone" | "bookableHours" | "daysOff">, input: { attempt: number; missedAt: string; lastTryAt: string | null; now: Date; until: Date; ownerAsked?: boolean }): Date | null {
  const last = input.lastTryAt ? Date.parse(input.lastTryAt) : Date.parse(input.missedAt);
  const target = input.attempt <= 1
    ? (input.ownerAsked ? input.now.getTime() : Date.parse(input.missedAt) + CHASE_FIRST_TRY_MS)
    : input.attempt === 2 ? last + CHASE_SECOND_TRY_MS
      : morningAfter(new Date(last), config.timezone, CHASE_THIRD_TRY_HOUR).getTime();
  return nextCallTime(config, new Date(Math.max(target, input.now.getTime())), input.until);
}

/** Spoken numbers and odd characters never reach the voice from a shop name. */
function spokenShop(name: string): string {
  return name.replace(/[{}"\n<>]/g, " ").replace(/\s+/g, " ").trim() || "the shop";
}

/**
 * The chase call's first line (Brock's words): "Hi, this is Otto from Suncoast Plumbing, returning your call from a
 * few minutes ago, what can we help with?" Past CHASE_RECENT_MS it says "from earlier". The notify mode says what
 * it's for instead of asking.
 */
/**
 * The opening in two parts: the line the call itself speaks the moment it is picked up (nothing listening, so a
 * voicemail hears it and nothing happens), and what Otto's assistant says when a person is confirmed (the recording
 * notice goes before it when calls are recorded). Together they read as chaseOpening.
 */
export function chaseOpeningParts(input: { shop: string; missedAt: string; now: Date; mode: ChaseMode }): { line: string; followUp: string } {
  const recent = input.now.getTime() - Date.parse(input.missedAt) <= CHASE_RECENT_MS;
  const when = recent ? "a few minutes ago" : "earlier";
  return {
    line: `Hi, this is Otto from ${spokenShop(input.shop)}, returning your call from ${when}.`,
    followUp: input.mode === "notify" ? "Just letting you know we got it." : "What can we help with?",
  };
}

export function chaseOpening(input: { shop: string; missedAt: string; now: Date; mode: ChaseMode }): string {
  const recent = input.now.getTime() - Date.parse(input.missedAt) <= CHASE_RECENT_MS;
  const when = recent ? "a few minutes ago" : "earlier";
  const shop = spokenShop(input.shop);
  return input.mode === "notify"
    ? `Hi, this is Otto from ${shop}, returning your call from ${when}, just letting you know we got it.`
    : `Hi, this is Otto from ${shop}, returning your call from ${when}, what can we help with?`;
}

/** What the owner reads on the call card: one line for where the chase is. Never a number or anything said. */
export function chaseStateLine(item: Pick<ChaseItem, "status" | "outcome" | "attempts" | "maxAttempts" | "dueAt" | "timeline"> & { redial?: ChaseItem["redial"] }): string {
  if (item.status === "waiting" && item.redial?.pending) return "Their phone may be on Do Not Disturb. Otto is trying once more.";
  if (item.status === "waiting") return item.attempts > 0 ? "Otto will try calling them again." : "Otto will call them back.";
  if (item.status === "calling") return "Otto is calling them back now.";
  if (item.status === "stopped") {
    const last = [...item.timeline].reverse().find((entry) => entry.kind === "stopped" || entry.kind === "do_not_call");
    return last?.kind === "do_not_call" ? "They asked not to be called again." : `Otto didn’t call them back${last?.note ? `: ${last.note}.` : "."}`;
  }
  if (item.outcome === "talked") return "Otto called them back and talked with them.";
  if (item.outcome === "voicemail") return "Otto called back and got voicemail. No message was left.";
  if (item.outcome === "no_answer") return item.attempts > 1 ? `Otto called back ${item.attempts} times. No answer.` : "Otto called back. No answer.";
  return "Otto called them back.";
}
