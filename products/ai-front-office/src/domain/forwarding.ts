/**
 * Call forwarding for owners who keep their business number. The owner gives us one number;
 * we look up the carrier and show exactly one code to dial, one code to undo it, and nothing else.
 */

import type { RingFirstRetry } from "./forwarding-steps.js";

/** How a phone company turns forwarding on. "office" = landline/VoIP set up in a web portal. */
export type CarrierFamily = "verizon" | "gsm" | "office" | "unknown";
export type ForwardingMode = "overflow" | "after_hours" | "always";

export interface CarrierInfo {
  /** Carrier name as the lookup reported it, for display only. */
  name: string | null;
  /** Lookup line type: "mobile", "fixed line", "voip", ... */
  lineType: string | null;
  family: CarrierFamily;
  /** True when the owner picked the carrier instead of the lookup. */
  chosen: boolean;
}

export interface ForwardingPlan {
  family: CarrierFamily;
  /** What the owner dials to turn forwarding on, or null for office lines (portal setup). */
  on: string | null;
  /** What the owner dials to turn it off, or null for office lines. */
  off: string | null;
  /**
   * The code that turns every call off (GSM ##002#, Verizon *73), whatever today's choice. Dialed first when the owner
   * leaves an every call (forwardingClear): before any ring-first test once a test proved it on
   * (forwardingSteps.clearFirst), or after a ring-first test found every call still forwarded. Forward-all beats any
   * ring-first code, and ring first's own clear code (T-Mobile's ##004#) is for missed-call rules. Unset for office
   * lines.
   */
  everyCallOff?: string | null;
  /** Android-safe tel: link for everyCallOff. */
  everyCallOffDialLink?: string | null;
  /** Android-safe tel: link for the on code. Never rendered on iPhones: iOS blocks forwarding links. */
  dialLink: string | null;
  offDialLink: string | null;
  /** True when every call goes to Call Otto and the owner's phone never rings for this number. */
  forwardsAll: boolean;
  /** About how long the owner's phone rings before Call Otto answers: the GSM timer, Verizon's fixed ~30 s, else null. */
  ringSeconds: number | null;
  /** Plain-English line under the code. */
  what: string;
  /** Short tips shown under the code. */
  tips: string[];
  /** What the owner sees or hears once the code goes through, so they know it took. */
  confirm: string | null;
  /** GSM only: T-Mobile family (per-leg codes), AT&T family, or a GSM carrier we can't place (null elsewhere). */
  network?: GsmNetwork | null;
  /**
   * Ring first on GSM, after timed tests found the phone never rang (see ringFirstTry): what comes next once the
   * latest test says so. null: nothing failed yet. Only acted on while the latest test says the phone never rang.
   */
  retry?: RingFirstRetry | null;
  /**
   * Ring first on **61 (the fallback, no answer only): optional codes that also send declined calls and no-signal
   * calls to Otto, dialed one at a time and only after a timed test proved ring first. Empty elsewhere.
   */
  extras?: string[];
  /** A Google Fi line (isGoogleFi): sent to the owner app so nothing there matches the carrier's name again. */
  googleFi?: boolean;
  /** This line has no ring first at all (Google Fi): `what` says so, and no screen may replace it with steps. */
  ringFirstUnsupported?: boolean;
  /** GSM: the off code for each rule on its own (##21# every call; ##61# ##62# ##67# ring first). */
  offEach?: string[];
}

/** Which GSM network a carrier is on. Both take **004; only a T-Mobile-family line falls back to **61 after voicemail. */
export type GsmNetwork = "tmobile" | "att" | "gsm";
/**
 * After a ring-first test where the phone never rang: "clear" the old forwarding (then the code again), "clear_again"
 * with the all-forwarding code, try the other code "instead", or stop dialing codes and offer "help".
 */
export type { RingFirstRetry };

/** GSM carriers ring this long before forwarding unless the owner picks another time: about 7–12 s to pick up. */
export const DEFAULT_RING_SECONDS = 10;
/** New shops' "Ring my phone first" setting: 2 rings ≈ 10 seconds (see ringSeconds). */
export const DEFAULT_ANSWER_AFTER_RINGS = 2;
/** Verizon (and Visible) ring about this long before *71 forwards, and nobody can change it. */
export const VERIZON_RING_SECONDS = 30;

/**
 * "Ring my phone first" in seconds for the GSM no-answer timer: a North American ring is about 6 s
 * (2 on, 4 off), rounded to the nearest 5 and kept to the 5–30 s carriers accept.
 */
export function ringSeconds(answerAfterRings: number | null | undefined): number {
  if (typeof answerAfterRings !== "number" || !Number.isFinite(answerAfterRings) || answerAfterRings <= 0) return DEFAULT_RING_SECONDS;
  return Math.min(30, Math.max(5, Math.round((answerAfterRings * 6) / 5) * 5));
}

/** How long "Ring my phone first" rings before Call Otto answers, for this carrier: GSM's timer, Verizon's fixed ~30 s, else null. */
export function ringFirstSeconds(family: CarrierFamily, answerAfterRings?: number | null): number | null {
  if (family === "verizon") return VERIZON_RING_SECONDS;
  if (family === "gsm") return ringSeconds(answerAfterRings);
  return null;
}

/** The "Ring my phone first" choices, labelled with what the owner actually gets. Values are rings (half steps allowed). */
export const RING_CHOICES: ReadonlyArray<{ rings: number; seconds: number; label: string }> = [
  { rings: 2, seconds: 10, label: "About 10 seconds (2 rings)" },
  { rings: 2.5, seconds: 15, label: "15 seconds (2–3 rings)" },
  { rings: 3, seconds: 20, label: "About 20 seconds (3 rings)" },
  { rings: 4, seconds: 25, label: "About 25 seconds (4 rings)" },
  { rings: 5, seconds: 30, label: "30 seconds (5 rings)" },
];

/** The choices plus a saved value from before them (6–12 rings all mean the 30-second most), so a select never drops it. */
export function ringChoicesWith(current: number): Array<{ rings: number; seconds: number; label: string }> {
  if (!Number.isFinite(current) || RING_CHOICES.some((choice) => choice.rings === current)) return [...RING_CHOICES];
  const seconds = ringSeconds(current);
  const label = seconds === 30 ? "30 seconds (the longest carriers allow)" : `About ${seconds} seconds`;
  return [...RING_CHOICES, { rings: current, seconds, label }].sort((left, right) => left.rings - right.rings);
}

/** A code that sends every call to Call Otto (GSM **21, Verizon *72), so the owner's phone never rings. */
export function isForwardAllCode(code: string | null | undefined): boolean {
  return typeof code === "string" && /^(\*\*21\*|\*72)/.test(code);
}

/** "Otto answers every call" (forward-all) or "Ring my phone first" (missed calls only, or after hours). */
export type ForwardingChoice = "every-call" | "ring-first";

export function forwardingChoice(mode: ForwardingMode): ForwardingChoice {
  return mode === "always" ? "every-call" : "ring-first";
}

/**
 * What the owner was set up for when a test last passed: their choice and the code on screen then. Also written,
 * as every call, when the owner leaves every call before any test proved it (they may have dialed forward-all).
 * A ring-first test is also timed (ringFirstVerdict): a call that reached Otto with no ring means every call is
 * still forwarded. The owner is told never to answer or decline the test, so a fast arrival is never a Decline.
 */
export interface TestedFor {
  mode: ForwardingChoice;
  code: string | null;
  at: string;
  /** Ring first, tested by our own call: about how long the owner's phone rang before Otto answered. */
  rangSeconds?: number | null;
  /** Proven by our own timed call (every call: it reached Otto with no ring). A test from another phone isn't. */
  timed?: boolean;
  /**
   * Written without a test: the owner left every call after the app saw its code opened, so forward-all may be on.
   * Enough to keep warm transfers off the number and to show the clear step; never enough to hold a call to the owner.
   */
  assumed?: boolean;
}

/**
 * Our own timed test proved every call on (it reached Otto with no ring), whether a code or the iPhone's switch set
 * it. Leaving it for ring first clears it first where forwardingSteps says so. A choice that was only picked, a test
 * from another phone, or an older pass for ring first proves nothing about forward-all.
 */
export function everyCallProven(testedFor: TestedFor | null | undefined): boolean {
  return testedFor?.mode === "every-call" && testedFor.timed === true;
}

/**
 * Ring-first test, timed by our own check call: from the moment Telnyx accepted our call to the moment the forwarded
 * call reached Otto (Telnyx's own event timestamp, so a slow or retried webhook never stretches it).
 * Forward-all (or a phone that turns the call away at once) gets there in about 2-4 s with no ring. The shortest
 * ring-first choice is 10 s of ringing on top of call setup, so a ring-first that works takes about 12 s.
 * Under this many ms the phone never rang: every call is still being forwarded.
 */
export const RING_FIRST_AT_ONCE_MS = 8_000;
/** About how long call setup takes before the owner's phone starts ringing; left out of "it rang about N seconds". */
export const CALL_SETUP_MS = 2_000;
/**
 * Every call picked, but our call took this long to reach Otto: the phone rang first (the ring-first code, or no
 * every-call code dialed yet). Above forward-all's slowest arrival, at the shortest ring-first timer.
 */
export const EVERY_CALL_RANG_MS = 12_000;
/** Nothing reached Otto this long after our test call went out (Verizon's ~30 s ring included): it isn't forwarding. */
export const NOT_FORWARDING_AFTER_MS = 45_000;
/** A setup-helper call this old with no recorded end is over (a lost hangup webhook never blocks timing for good). */
export const SETUP_CALL_STALE_MS = 15 * 60_000;

export type RingFirstVerdict = "at_once" | "rang";

/** What a ring-first test's timing proves: forwarded at once (forward-all still on) or rang first. */
export function ringFirstVerdict(afterMs: number): RingFirstVerdict {
  return Number.isFinite(afterMs) && afterMs >= RING_FIRST_AT_ONCE_MS ? "rang" : "at_once";
}

/** What an every-call test's timing proves: reached Otto at once, or the phone rang first (every call isn't on). */
export function everyCallVerdict(afterMs: number): RingFirstVerdict {
  return Number.isFinite(afterMs) && afterMs >= EVERY_CALL_RANG_MS ? "rang" : "at_once";
}

/** About how long the phone rang, in whole seconds, for "it rang about N seconds" (call setup left out). */
export function rangSeconds(afterMs: number): number {
  return Math.max(1, Math.round((afterMs - CALL_SETUP_MS) / 1_000));
}

export function parseTestedFor(value: string | null | undefined): TestedFor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<TestedFor> | null;
    if (!parsed || (parsed.mode !== "every-call" && parsed.mode !== "ring-first")) return null;
    return { mode: parsed.mode, code: typeof parsed.code === "string" ? parsed.code : null, at: typeof parsed.at === "string" ? parsed.at : "", rangSeconds: typeof parsed.rangSeconds === "number" && Number.isFinite(parsed.rangSeconds) ? parsed.rangSeconds : null, ...(parsed.timed === true ? { timed: true } : {}), ...(parsed.assumed === true ? { assumed: true } : {}) };
  } catch {
    return null;
  }
}

/**
 * True when the business number may send every call to Call Otto: "every call" is picked (dialed or not), or the
 * last passed test was (or the owner left it untested) for every call, until a test passes for ring first. Otto never dials it then (setup helper,
 * urgent owner calls, warm transfers): it would only be Otto calling Otto. Office lines follow the same rule.
 */
export function mayForwardAll(input: { mode: ForwardingMode; testedFor?: TestedFor | null }): boolean {
  return input.mode === "always" || input.testedFor?.mode === "every-call";
}

/** A finished forwarding test, as the evidence below reads it: when it started, what it was for, what it found. */
export interface LatestTest {
  startedAt: string;
  choice: ForwardingChoice | null;
  /** The check status ("passed", "forwards_all", "phone_answers", ...); "idle" and "calling" are no result. */
  status: string;
}

/** A test that finished with a result (not running, not cleared). */
function finished(test: LatestTest | null | undefined): test is LatestTest {
  return Boolean(test) && test!.status !== "idle" && test!.status !== "calling";
}

/**
 * A later test found the last passed test no longer holds (walk 11-30: "Forwarding works / Tested 8:40 PM: Otto
 * answers every call" stayed green after ring-first tests rang the phone). Every call is disproved by any later
 * result but "forwards_all" (the phone never rang); ring first by any later result but "rings_first". The one source
 * for the card, the menu's line status and setup.
 */
export function passSuperseded(testedFor: TestedFor | null | undefined, latest: LatestTest | null | undefined): boolean {
  if (!testedFor || !finished(latest) || latest.status === "passed") return false;
  if (testedFor.at && latest.startedAt <= testedFor.at) return false;
  return testedFor.mode === "every-call" ? latest.status !== "forwards_all" : latest.status !== "rings_first";
}

/** What the owner app says the owner dialed on this visit since the last test: a clear or ring-first code, or every call. */
export type DialedHint = "away" | "every-call" | null;

/**
 * "Call me now" and the urgent owner call are held only when a real test says every call to the business number goes
 * to Otto (our call would only reach Otto): a passed every-call test that no later test disproved, or the latest
 * test reaching Otto with no ring. Never the choice the owner picked, and never a code the app saw copied or opened
 * (iPhone walk 12-03: every call was picked and its code copied, iOS blocked the pasted code, the test failed, and
 * Call me now still refused with "Otto answers every call on your mobile"). A clear or ring-first code the app saw
 * dialed since ("away") places the call. If our call does come back to the Otto line anyway, the loop check on the
 * inbound side ends it and the screen says so.
 */
export function everyCallLikelyOn(input: { mode?: ForwardingMode; testedFor?: TestedFor | null; latest?: LatestTest | null; dialed?: DialedHint }): boolean {
  if (input.dialed === "away") return false;
  const latest = input.latest;
  // The newest finished test after the last pass decides: only one that reached Otto with no ring says every call is on.
  if (finished(latest) && latest.status !== "passed" && (!input.testedFor?.at || latest.startedAt > input.testedFor.at)) {
    return latest.status === "forwards_all";
  }
  return input.testedFor?.mode === "every-call" && input.testedFor.assumed !== true;
}

/** True when ringing `phone` could land back on this shop's Call Otto line (see mayForwardAll). */
export function forwardsBackToOtto(input: { mode: ForwardingMode; businessNumber: string | null; phone: string | null; testedFor?: TestedFor | null }): boolean {
  if (!input.businessNumber || input.phone !== input.businessNumber) return false;
  return mayForwardAll(input);
}

/** Families an owner can pick when the lookup is unsure, in the words they'd use. */
export const CARRIER_CHOICES: Array<{ family: Exclude<CarrierFamily, "unknown">; network?: "att" | "tmobile" | "fi"; label: string }> = [
  // 2026-12-03: Verizon / AT&T / T-Mobile / Other, with the resellers named under the network they run on.
  { family: "verizon", label: "Verizon (also Visible, Total Wireless, Straight Talk, US Mobile Warp, Xfinity Mobile, Spectrum Mobile)" },
  { family: "gsm", network: "att", label: "AT&T (also Cricket, US Mobile Dark Star)" },
  { family: "gsm", network: "tmobile", label: "T-Mobile (also Metro, Mint, US Mobile Light Speed)" },
  // Fi's forwarding lives in the Google Fi app, so it is its own pick, never the T-Mobile codes.
  { family: "office", network: "fi", label: "Google Fi" },
  { family: "gsm", label: "Another cell company" },
  { family: "office", label: "An office or landline phone (Comcast Business, Spectrum Business, RingCentral…)" },
];

// T-Mobile family, including the legacy names carrier lookups still return for T-Mobile numbers (Aerial
// Communications, Omnipoint, VoiceStream, Powertel, SunCom, Sprint, Nextel) and the resellers on its network.
const TMOBILE = /t-?mobile|metro ?pcs|metro by|\bmetro\b|\bmint\b|ultra mobile|\bultra\b|aerial comm|omnipoint|voicestream|voice stream|powertel|suncom|sprint|nextel|assurance wireless/i;
const ATT = /at&t|at ?& ?t|\batt\b|new cingular|cingular|cricket|consumer cellular|aio wireless|h2o|red pocket/i;

/** T-Mobile family, AT&T family, or another GSM carrier, from the carrier name the lookup stored. */
export function gsmNetwork(name: string | null | undefined): GsmNetwork {
  const carrier = name ?? "";
  if (TMOBILE.test(carrier)) return "tmobile";
  if (ATT.test(carrier)) return "att";
  return "gsm";
}

/** What ring first shows for this network after `misses` timed tests in a row found the phone never rang. */
export interface RingFirstTry {
  /** "combined": **004 (no answer, busy and no signal in one code). "no_answer": **61 (no answer only). */
  code: "combined" | "no_answer";
  /** The other way to write the number in the code: without the leading 1 (or, on AT&T, with it). */
  alt?: boolean;
  /** The code that clears forwarding at this point (also the off code for ring first). */
  clear: string;
  retry: RingFirstRetry | null;
}

/**
 * The ring-first sequence, the same on every GSM network (walk 11-30: on a T-Mobile iPhone with Do Not Disturb on,
 * **61 alone sent a silenced call to voicemail, never to Otto). Never loops: each miss moves one step on, and the
 * last step is help, not another code.
 * - First: **004, one code for no answer (after the ring time), busy (Decline, Do Not Disturb, a silenced unknown
 *   caller once Live Voicemail is off) and no signal. It is the 3GPP "all conditional" registration both T-Mobile and
 *   AT&T networks take.
 * - Missed (our test reached Otto with no ring): clear with ##002#, then **004 again.
 * - Missed again, or on a T-Mobile-family line where **004 never took (our test went to voicemail: it can fail
 *   silently there while the iPhone still says Succeeded): "Try this code instead", **61 (no answer only, the one
 *   code every T-Mobile line takes). After a pass, **67 and **62 add busy and no signal one at a time (extras).
 * - Missed again: help.
 * `clear` is ring first's own off code: ##002# clears every rule, forward-all included, so nothing is left on.
 */
export function ringFirstTry(_network: GsmNetwork, misses: number): RingFirstTry {
  const count = Number.isFinite(misses) && misses > 0 ? Math.floor(misses) : 0;
  // 2026-12-03 (iOS 27 research): **004 is published by no carrier as a setter, so ring first is the three
  // published codes, typed one at a time: **61 (no answer), **62 (unreachable), **67 (busy). The sequence:
  // the code, missed -> clear with ##002# and the code again, missed again -> the same code with the number written
  // the other way (without the leading 1; on AT&T without the ring time too), missed again -> help.
  if (count === 0) return { code: "no_answer", clear: "##002#", retry: null };
  if (count === 1) return { code: "no_answer", clear: "##002#", retry: "clear" };
  if (count === 2) return { code: "no_answer", alt: true, clear: "##002#", retry: "instead" };
  return { code: "no_answer", alt: true, clear: "##002#", retry: "help" };
}

/** Misses that move a line straight to "Try this code instead" (**61), see ringFirstTry. */
export const RING_FIRST_INSTEAD_MISSES = 2;

/**
 * Misses kept once a ring-first test passes (or the owner changes how calls work): back to the start, except that a
 * line that only worked with **61 keeps it (its next miss goes to help, not back to the code that already failed).
 */
export function ringFirstMissesKept(_network: GsmNetwork, misses: number): number {
  return Number.isFinite(misses) && misses >= RING_FIRST_INSTEAD_MISSES ? RING_FIRST_INSTEAD_MISSES : 0;
}

/**
 * A ring-first test that ended in the owner's voicemail is a miss: the code never took (the forward would have fired
 * at the ring time, long before voicemail). It counts like a test that never rang, so the sequence moves one step
 * on each time (ringFirstTry): first clear and retry, then the other form, then help. Never a skip ahead.
 */
export function voicemailMiss(input: { choice: ForwardingChoice | null | undefined; status: string }): boolean {
  return input.choice === "ring-first" && input.status === "voicemail";
}

/** Misses saved, read back: a whole number, 0 when unset or unreadable. */
export function parseRingFirstMisses(value: string | null | undefined): number {
  const count = Number(value ?? 0);
  return Number.isFinite(count) && count > 0 ? Math.min(9, Math.floor(count)) : 0;
}

const VERIZON = /verizon|cellco|xfinity|comcast.*mobile|spectrum mobile|charter.*mobile|visible|straight ?talk.*verizon|total wireless/i;
const GSM = /at&t|at ?& ?t|\batt\b|new cingular|cingular|cricket|t-?mobile|metro ?pcs|metro by|mint|sprint|consumer cellular|ultra mobile|tracfone|h2o|red pocket|boost|dish wireless|aerial comm|omnipoint|voicestream|voice stream|powertel|suncom|nextel|assurance wireless|aio wireless/i;
/**
 * Google Fi sets forwarding in its own app or on fi.google.com, never by a code or the iPhone's switch
 * (support.google.com/fi/answer/6201380, checked 2026-12-03). It is placed with the lines whose forwarding lives in
 * the phone company's app or website, with its own steps.
 */
const GOOGLE_FI = /google fi|project fi|\bgoogle\b.*\bfi\b/i;
export function isGoogleFi(name: string | null | undefined): boolean {
  return GOOGLE_FI.test(name ?? "");
}

const US_MOBILE = /us mobile/i;
export function carrierFamily(name: string | null | undefined, lineType: string | null | undefined): CarrierFamily {
  const carrier = name ?? "";
  const type = (lineType ?? "").toLowerCase();
  const mobile = type.includes("mobile");
  if (type === "fixed line" || type === "voip") return "office";
  if (isGoogleFi(carrier)) return "office";
  if (VERIZON.test(carrier)) return "verizon";
  // US Mobile runs on more than one network (Warp is Verizon, GSM is T-Mobile): never guess, the owner picks.
  if (US_MOBILE.test(carrier)) return "unknown";
  if (GSM.test(carrier)) return "gsm";
  if (mobile) return "unknown";
  return carrier ? "office" : "unknown";
}

/**
 * `carrierName`: what the lookup stored (tells the T-Mobile family from the AT&T family). `misses`: timed ring-first
 * tests in a row that found the phone never rang (see ringFirstTry).
 */
export function forwardingPlan(family: CarrierFamily, frontOfficeNumber: string, mode: ForwardingMode, answerAfterRings?: number | null, options: { carrierName?: string | null; misses?: number | null } = {}): ForwardingPlan {
  const digits = frontOfficeNumber.replace(/^\+1/, "").replace(/\D/g, "");
  const always = mode === "always";
  const everyCall = "Every call goes to Call Otto. Your phone won’t ring for this number.";
  if (family === "verizon") {
    const on = `${always ? "*72" : "*71"}${digits}`;
    return {
      family, on, off: "*73", everyCallOff: "*73", everyCallOffDialLink: telLink("*73"), dialLink: telLink(on), offDialLink: telLink("*73"), forwardsAll: always,
      ringSeconds: always ? null : VERIZON_RING_SECONDS,
      what: always ? everyCall : "Your phone rings about 3 to 6 times first (Verizon sets that). Calls you miss or decline go to Call Otto.",
      tips: [],
      confirm: "You’ll hear a tone.",
    };
  }
  if (family === "gsm") {
    // Ring first is three typed codes, one at a time: **61 no answer, **62 unreachable (off, no signal), **67 busy
    // (Decline, on a call). The first form is T-Mobile's published one, with the leading 1 and the owner's ring time
    // (**61*1N**10#), on every cell network: it is what AT&T lines have been dialing here, and it keeps the ring
    // time the owner picked. The other form (ringFirstTry's "instead") drops the 1, and on AT&T the timer too
    // (**61*N#). AT&T publishes no codes, so which of the two a line takes is found by the test. ##002# clears it all.
    const seconds = ringFirstSeconds("gsm", answerAfterRings)!;
    const network = gsmNetwork(options.carrierName);
    const step = ringFirstTry(network, options.misses ?? 0);
    const att = network === "att";
    const one = step.alt === true ? "" : "1";
    const timed = !(att && step.alt === true);
    const on = always ? `**21*1${digits}#` : `**61*${one}${digits}${timed ? `**${seconds}` : ""}#`;
    const everyCallOff = "##002#";
    const off = always ? everyCallOff : step.clear;
    return {
      family, on, off, everyCallOff, everyCallOffDialLink: telLink(everyCallOff), dialLink: telLink(on), offDialLink: telLink(off), forwardsAll: always,
      ringSeconds: always ? null : seconds,
      what: always ? everyCall : network === "tmobile" ? `Your phone rings about ${seconds} seconds first. Calls you miss go to Call Otto.` : "Your phone rings a few times first. Calls you miss go to Call Otto.",
      tips: [],
      confirm: "You’ll see “Setting Registration Succeeded.”",
      network,
      retry: always ? null : step.retry,
      // The other two ring-first codes, typed after the first, one at a time: unreachable, then busy.
      extras: always ? [] : [`**62*${one}${digits}#`, `**67*${one}${digits}#`],
      // One rule at a time, for an owner who wants to turn off only part of it. ##002# above turns off everything.
      offEach: always ? ["##21#"] : ["##61#", "##62#", "##67#"],
    };
  }
  if (family === "office" && isGoogleFi(options.carrierName)) {
    // Fi's page offers Don't forward, Ring all numbers (both ring at once) and Always forward. Nothing rings the
    // phone first and forwards a missed call, so ring first says so plainly.
    return {
      family, on: null, off: null, dialLink: null, offDialLink: null, forwardsAll: always, ringSeconds: null,
      what: always
        ? `Google Fi sets this in its own app, not with a code. Open the Google Fi app or fi.google.com: Home, Phone settings, Call forwarding. Choose Always forward, add ${pretty(frontOfficeNumber)} and save. Fi asks to verify that number with a code: tap Call me now below and we help you with it.`
        : "Google Fi can’t ring your phone first and then send a missed call on. Its only choices are Always forward and Ring all numbers. Pick Otto answers every call above.",
      tips: [],
      confirm: null,
      googleFi: true,
      ...(always ? {} : { ringFirstUnsupported: true }),
    };
  }
  if (family === "office") {
    return {
      family, on: null, off: null, dialLink: null, offDialLink: null, forwardsAll: always, ringSeconds: null,
      what: always
        ? `In your phone company’s website or app, forward all calls to ${pretty(frontOfficeNumber)}.`
        : `In your phone company’s website or app, forward calls you don’t answer to ${pretty(frontOfficeNumber)}.`,
      tips: [],
      confirm: null,
    };
  }
  return {
    family, on: null, off: null, dialLink: null, offDialLink: null, forwardsAll: always, ringSeconds: null,
    what: "Which phone company do you pay for this number?",
    tips: [], confirm: null,
  };
}

/** The code that stops forwarding on the business phone, when the carrier is known to take one. */
export function forwardingStopCode(family: CarrierFamily | null): string | null {
  return family === "verizon" ? "*73" : family === "gsm" ? "##002#" : null;
}

/** The one line we text an owner who stops paying, so callers never hit a dead number. */
export function forwardingOffInstruction(family: CarrierFamily | null, carrierName?: string | null): string {
  // Google Fi turns forwarding off only in its own app: no code works, so none is offered.
  if (family === "office" && isGoogleFi(carrierName)) return "To stop forwarding, turn off call forwarding in the Google Fi app (Home, Phone settings, Call forwarding).";
  if (family === "verizon") return "To stop forwarding, dial *73 on your business phone and press Call.";
  if (family === "gsm") return "To stop forwarding, dial ##002# on your business phone and press Call.";
  return "To stop forwarding, turn off call forwarding for your business number (dial *73 on Verizon, ##002# on AT&T or T-Mobile, or use your phone company’s website).";
}

/** Android dials * and # only when they are percent-encoded. */
function telLink(code: string): string {
  return `tel:${code.replace(/\*/g, "%2A").replace(/#/g, "%23")}`;
}

function pretty(phone: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : phone;
}
