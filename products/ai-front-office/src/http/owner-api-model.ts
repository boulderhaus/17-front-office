import type { CallPath } from "../domain/call-path.js";
import { ownerTaskReason } from "../domain/task-reason.js";
import { forwardingInstructions } from "../adapters/telnyx-provisioning.js";
import { CARRIER_CHOICES, everyCallProven, forwardingChoice, forwardingPlan, mayForwardAll, NOT_FORWARDING_AFTER_MS, passSuperseded, ringFirstSeconds, type CarrierInfo, type ForwardingChoice, type ForwardingMode, type ForwardingPlan, type TestedFor } from "../domain/forwarding.js";
import { hasPlanAccess, isCreatorStatus, isUnpaidSignup } from "../domain/billing.js";
import { describeHours } from "../domain/hours.js";
import { evaluateServiceArea } from "../domain/config.js";
import { formatDaysOff, localDate, upcomingDaysOff, type DayOff } from "../domain/days-off.js";
import { fairUseCalls, type PlanId, type PriceQuote } from "../domain/plans.js";
import { extraCalls } from "../domain/usage.js";
import { COMPANY } from "../admin/footer.js";
import { CALL_STEP_KEYS, callSteps, normalizeCallSteps, normalizeCustomQuestions, type CallStepKey } from "../domain/call-steps.js";
import { isOttoVoice } from "../voice/otto-voices.js";
import type { GuaranteeStatus } from "../application/billing-jobs.js";
import type { BookingRecord, BusinessConfig, CallbackTask, CallRecord, OutboxNotification, OwnerAccount, SubscriptionRecord, UsageSummary } from "../domain/models.js";
import { ownerTextDraft, type OwnerTextDraft } from "../domain/owner-text-draft.js";

/** What the owner app may see about a call. No tenant ids, provider ids or internal flags. */
export interface ApiCall {
  id: string;
  /** "Text": the owner's own reply, drafted on the server (domain/owner-text-draft.ts); null when there's no number to text. */
  textDraft?: OwnerTextDraft | null;
  startedAt: string;
  endedAt: string | null;
  durationSeconds: number | null;
  outcome: CallRecord["outcome"];
  phone: string | null;
  fields: {
    callerName: string | null;
    problemDescription: string;
    address: string | null;
    serviceCategory: string | null;
    equipmentDetails: string | null;
    accessNotes: string | null;
    requestedStart: string | null;
    /** The caller's answers to the shop's own questions ("Ask every caller"); empty when there are none. */
    extraAnswers: Array<{ question: string; answer: string }>;
    /** What the caller wanted in a sentence or two, written when the call ended; null when none was written. */
    summary: string | null;
    /** Other times the caller asked for that weren't booked (a time was already in): "Also asked about". */
    alsoAskedFor: string[];
  };
  emergency: { emergency: boolean; severity: "routine" | "urgent" | "life_safety"; immediateInstruction: string | null } | null;
  transcript: string | null;
  /**
   * Otto found the address outside the shop's service area, and it still is (the area may have grown since): the
   * Calls card and the Jobs board say "Outside your area". Never true for a shop with no area set.
   */
  outsideArea: boolean;
}

export interface ApiTask {
  callId: string;
  reason: string;
  priority: CallbackTask["priority"];
  status: CallbackTask["status"];
  dueAt: string;
  completedAt: string | null;
  completionSource: CallbackTask["completionSource"];
  /** What the owner said happened (Booked, Call back later, Handled, Not a fit, Spam); null for a plain Done. */
  ownerOutcome: NonNullable<CallbackTask["ownerOutcome"]> | null;
  /** The visit time the owner picked with Booked. */
  bookedFor: string | null;
  updatedAt: string;
}

export interface ApiDashboard {
  /** The shop's Call Otto number and the carrier codes that forward the owner's business line to it. */
  line: {
    number: string | null;
    mode: BusinessConfig["operationMode"];
    forwarding: Array<{ carrier: string; on: string; off: string }>;
    /** The owner's own business number and how to forward it. */
    business: {
      number: string | null; carrier: CarrierInfo | null; plan: ForwardingPlan | null; choices: typeof CARRIER_CHOICES; suggested: string | null;
      /**
       * Today's choice or code (every call, ring first, ring time) differs from what the last passed test was set up
       * for (or may be set up for: every call was picked when they left it, untested): dial plan.on once to apply it,
       * after clearFirst (the code that turns every call off) when leaving every call for ring first. leavingEveryCall without a code: an
       * office line turns off "forward all calls" in the website first. Stays until a test passes for the new choice.
       */
      update: { clearFirst: string | null; leavingEveryCall: boolean } | null;
      /** Forwarding works, and the last passed test was for every call (and no later test disproved it). */
      everyCallOn: boolean;
      /**
       * A later test found the last pass no longer holds (see passSuperseded): today's setup is untested, so no screen
       * shows "Forwarding works" or "Answering every call" from that old pass.
       */
      superseded: boolean;
      /** Our own timed test proved every call on: leaving it for ring first clears it first (see everyCallProven). */
      everyCallProven: boolean;
      /** Forwarding works, and the last passed test was for today's choice and code, so its ring time is what they get. */
      codeApplied: boolean;
      /**
       * Every call is picked, or the last passed test was for every call: calls to the business number may all go to
       * Otto. Otto never dials that number then, and pausing would leave those calls nowhere to go.
       */
      mayForwardAll: boolean;
      /** How long "Ring my phone first" would ring for this carrier (GSM timer, Verizon ~30 s), or null when unknown. */
      ringFirstSeconds: number | null;
      /** The last test that proved today's choice: when, and for ring first how long the phone rang first. */
      lastTest: { mode: ForwardingChoice; at: string; rangSeconds: number | null; timed: boolean } | null;
    };
    /** When a call last proved forwarding works. */
    confirmedAt: string | null;
    check: {
      status: ForwardingCheckStatus;
      method: "auto" | "manual" | null;
      startedAt: string | null;
      /** Seconds from dialing until something picked our test call up (a phone, a screener, a voicemail). */
      answeredAfterSec: number | null;
      /**
       * A person picked up our test (a human voice) and hung up on it: someone answered. A human-sounding pickup
       * that stayed on the line until we hung up is the phone's own answering (Live Voicemail, walk 11-30).
       */
      personHungUp: boolean;
      /** The number our test call comes from, so the owner knows which call to let ring. */
      callerId: string | null;
      /** We tried to call the business phone and couldn't, so this test waits for a call from another phone. */
      autoFailed: boolean;
      /** We placed no test call because the shop used today's allowance of them: the owner calls from another phone. */
      capped: boolean;
      /** What the owner was set up for when this test started: a result for another choice or code is stale. */
      choice: ForwardingChoice | null;
      code: string | null;
      /** Our check call reached Otto this many seconds after we placed it (timed tests only). */
      forwardedAfterSec: number | null;
    };
    helpRequestedAt: string | null;
    /** "Set it up with me" reaches our team by email (SUPPORT_EMAIL): only then may the app promise a reply. */
    helpTeam: boolean;
    /** Where an owner writes when "Set it up with me" reached no one: the company email published in the footer. */
    helpEmail: string;
    /** Otto's AI setup helper's last call to the owner: where, when, picked up, ended (null while it's still up), how. */
    helpCall: { to: string; startedAt: string; answeredAt: string | null; endedAt: string | null; outcome: "done" | "missed" | "voicemail" | "looped" | "failed" | null; booked: boolean } | null;
    /** "Book a time": the signed /book-setup link for this shop, when booking is set up. */
    helpBookUrl: string | null;
    /** Brock's follow-up email in the last 24 hours, and whether it has a booking link (no calendar connected: it asks for a reply). */
    founderEmail: { sentAt: string; link: boolean } | null;
  };
  csrf: string;
  now: string;
  preview: boolean;
  viewer: { role: "owner" | "member"; status: OwnerAccount["status"] };
  shop: {
    businessName: string;
    timezone: string;
    paused: boolean;
    pausedForBilling: boolean;
    /** The owner said yes to text alerts (consent on file) and texts go to their mobile. */
    alertsOn: boolean;
    /** Texts can be sent at all (carrier approval is recorded). Until then every text switch waits. */
    textsLive: boolean;
    /** False when the shop switched "Ask for the address" off: a call with no address is then complete. */
    asksAddress: boolean;
    rulesSaved: boolean;
    greeting: string;
    hours: string;
    /** When the shop opens on a weekday ("08:00", shop time): Later's "Remind me tomorrow" brings a call back then. */
    opensAt: string;
    /** When booking hours end on a weekday ("17:00", shop time): the phone's Day view opens on the shop's hours. */
    closesAt: string;
    /** Upcoming days off (whole days in the shop's time zone, both ends included). */
    daysOff: DayOff[];
    flatMonthlyPriceCents: number;
    includedCalls: number;
    overageCentsPerCall: number;
  };
  googleConnected: boolean;
  /** Google sign-in is configured on this server, so Today can offer the optional calendar card. */
  googleAvailable: boolean;
  paid: boolean;
  checkoutConfigured: boolean;
  /** A brand-new signup that has not paid: the app sends only this owner to the card step. */
  needsCard: boolean;
  /** Card status in plain terms: a trial counts as paid; trialEndsAt is when the first charge happens. */
  billing: { status: SubscriptionRecord["status"] | "none"; trialEndsAt: string | null; creatorUntil: string | null; chargeNote: string | null; planId: PlanId; plans: ApiPlan[]; unlimited: boolean };
  /** The lead guarantee for this shop: watching the first 30 days, eligible for the refund (days 30–37), refunded, or closed. */
  guarantee: GuaranteeStatus;
  /** The new-owner flow: sign up → card → forward calls → hours → done. */
  onboarding: { hoursSet: boolean; completed: boolean };
  /**
   * This billing period in answered calls: countedCalls (answered, not spam, 15 s or longer) against the
   * plan's includedCalls, and the extra calls so far (billed after the period ends). Minutes stay internal.
   */
  usage: { countedCalls: number; includedCalls: number; extraCalls: number; extraCents: number; overageCentsPerCall: number; excludedSpamCalls: number; excludedShortCalls: number; periodEnd: string; unlimited: boolean; fairUseCalls: number | null };
  calls: ApiCall[];
  tasks: ApiTask[];
}

/** A plan on the card step: cheapest first, picked by default. chargeNote is the line under the button. */
export interface ApiPlan {
  id: PlanId; label: string; priceCents: number; firstMonthCents: number; includedCalls: number; overageCentsPerCall: number; blurb: string; who: string; chargeNote: string;
  /** What adding a card today costs on this plan (priceQuote): the one price summary reads this. */
  quote: PriceQuote;
  /** The Unlimited add-on on this plan (totals include the plan), or null where it isn't offered. */
  unlimited: { addOnCents: number; priceCents: number; firstMonthCents: number; fairUseCalls: number; chargeNote: string; quote: PriceQuote } | null;
}

/**
 * The call's recording, for the owner app: "available" (recordingUrl plays it), "none" (nothing was recorded or it is
 * not ready yet), "transcript_only" (the shop records no audio: its recording notice is on), "declined" (the caller
 * said no), "unavailable" (the lookup failed; try again later). Only "available" shows a player.
 */
export type ApiRecordingState = "available" | "none" | "transcript_only" | "declined" | "unavailable";

export interface ApiCallDetail {
  call: ApiCall;
  /** The player's source, only when recordingState is "available". */
  recordingUrl: string | null;
  recordingState: ApiRecordingState;
  booking: { status: BookingRecord["status"]; requestedStart: string | null } | null;
  task: ApiTask | null;
  alerts: Array<{ priority: OutboxNotification["priority"]; state: OutboxNotification["state"] }>;
  canDelete: boolean;
  /** Otto's path through the call; null for calls from before paths were recorded, and in the demo. */
  path: CallPath | null;
  /** "Text them": the reply the owner sends from their own phone; null when there's no number to text (domain/owner-text-draft.ts). */
  textDraft?: OwnerTextDraft | null;
}

/**
 * `config`: the shop's settings now, to say whether the address is still outside its service area. Without it, the
 * flag Otto stored on the call decides.
 */
export function apiCall(call: CallRecord, config?: BusinessConfig): ApiCall {
  // The number the caller gave, else the number that called: a callback number that isn't a number never hides it.
  const phone = [call.fields.callbackNumber, call.fromNumber].find((value) => value && /^\+[1-9]\d{7,14}$/.test(value)) ?? null;
  return {
    id: call.id,
    startedAt: call.startedAt,
    endedAt: call.endedAt,
    durationSeconds: call.durationSeconds,
    outcome: call.outcome,
    phone,
    fields: {
      callerName: call.fields.callerName,
      problemDescription: call.fields.problemDescription,
      address: call.fields.address,
      serviceCategory: call.fields.serviceCategory,
      equipmentDetails: call.fields.equipmentDetails,
      accessNotes: call.fields.accessNotes,
      requestedStart: call.fields.requestedStart,
      extraAnswers: (call.fields.extraAnswers ?? []).map(({ question, answer }) => ({ question, answer })),
      summary: call.fields.summary ?? null,
      alsoAskedFor: call.fields.alsoAskedFor ?? [],
    },
    emergency: call.emergency ? { emergency: call.emergency.emergency, severity: call.emergency.severity, immediateInstruction: call.emergency.immediateInstruction } : null,
    transcript: call.transcript,
    // Otto flagged it at the end of the call (outside_service_area, which also covers a shop with no area set): only
    // an address the shop's area really leaves out is "outside your area".
    outsideArea: call.qualityFlags.includes("outside_service_area")
      && (config ? evaluateServiceArea(call.fields.address, config).status === "outside" : true),
  };
}

export function apiTask(task: CallbackTask): ApiTask {
  return {
    callId: task.callId,
    reason: ownerTaskReason(task.reason),
    priority: task.priority,
    status: task.status,
    dueAt: task.dueAt,
    completedAt: task.completedAt,
    completionSource: task.completionSource,
    ownerOutcome: task.ownerOutcome ?? null,
    bookedFor: task.bookedFor ?? null,
    updatedAt: task.updatedAt,
  };
}

export function apiDashboard(input: {
  account: Pick<OwnerAccount, "role" | "status">;
  config: BusinessConfig;
  calls: CallRecord[];
  tasks: CallbackTask[];
  usage: UsageSummary;
  googleConnected: boolean;
  subscription: SubscriptionRecord | null;
  csrf: string;
  checkoutConfigured: boolean;
  now: string;
  preview: boolean;
  lineNumber?: string | null | undefined;
  forwarding?: ForwardingState | undefined;
  /** The owner's mobile from signup: the first guess at the number customers call. */
  ownerMobile?: string | null | undefined;
  googleAvailable?: boolean | undefined;
  chargeNote?: string | null | undefined;
  plans?: ApiPlan[] | undefined;
  guarantee?: GuaranteeStatus | undefined;
  onboarding?: { hoursSet: boolean; completed: boolean } | undefined;
  checkCallerId?: string | null | undefined;
  /** Consent to owner texts is on file (owner_sms_consent). Without it, texts are off whatever the config says (the SMS sender holds them too). */
  smsConsent?: boolean | undefined;
  textsLive?: boolean | undefined;
  helpTeam?: boolean | undefined;
  helpBookUrl?: string | null | undefined;
}): ApiDashboard {
  const c = input.config;
  const lineNumber = input.lineNumber ?? null;
  return {
    line: { ...lineModel(lineNumber, c, input.forwarding, input.now, input.account.role === "member" ? null : input.ownerMobile ?? null, input.checkCallerId ?? null), helpTeam: input.helpTeam === true, helpEmail: COMPANY.email, helpBookUrl: input.account.role === "member" ? null : input.helpBookUrl ?? null },
    csrf: input.csrf,
    now: input.now,
    preview: input.preview,
    viewer: { role: input.account.role === "member" ? "member" : "owner", status: input.account.status },
    shop: {
      businessName: c.businessName,
      timezone: c.timezone,
      paused: c.paused,
      pausedForBilling: c.pausedForBilling === true,
      alertsOn: textsOn(c, input.smsConsent === true),
      textsLive: input.textsLive === true,
      asksAddress: callSteps(c).askAddress,
      rulesSaved: (c.serviceAreaTerms.length > 0 || !callSteps(c).checkServiceArea) && c.greeting.trim().length > 0,
      greeting: c.greeting,
      hours: describeHours(c.bookableHours),
      opensAt: c.bookableHours.weekdayStart,
      closesAt: c.bookableHours.weekdayEnd,
      daysOff: upcomingDaysOff(c.daysOff, localDate(new Date(input.now), c.timezone)),
      flatMonthlyPriceCents: c.flatMonthlyPriceCents,
      includedCalls: c.includedCalls,
      overageCentsPerCall: c.overageCentsPerCall,
    },
    googleConnected: input.googleConnected,
    googleAvailable: input.googleAvailable ?? false,
    // Paid or complimentary (the review account): the app shows no card step either way.
    paid: hasPlanAccess(input.subscription?.status),
    checkoutConfigured: input.checkoutConfigured,
    // Only a brand-new signup that has not paid is sent to the card step. A lapsed shop (past due, canceled) and a
    // shop set up by hand reach the dashboard, where "Paused for billing" tells a lapsed owner what to do.
    needsCard: input.checkoutConfigured && input.account.role !== "member" && isUnpaidSignup(input.account.status, input.subscription?.status),
    billing: {
      status: input.subscription?.status ?? "none",
      trialEndsAt: input.subscription?.status === "trialing" ? input.subscription.currentPeriodEnd : null,
      // Free creator access: when it ends ("Free creator access until ..."). Null for everyone else.
      creatorUntil: isCreatorStatus(input.subscription?.status) && input.subscription?.currentPeriodEnd ? input.subscription.currentPeriodEnd : null,
      chargeNote: input.chargeNote ?? null,
      planId: c.planId ?? "solo",
      plans: input.plans ?? [],
      unlimited: c.unlimitedCalls === true,
    },
    onboarding: input.onboarding ?? { hoursSet: false, completed: false },
    guarantee: input.guarantee ?? { state: "none", leads: 0, complete: true, windowEndsAt: null, claimUntil: null, refund: null },
    usage: {
      countedCalls: input.usage.billableCalls,
      includedCalls: c.includedCalls,
      // With Unlimited, nothing is extra until fair use (3× the plan's calls). Free creator access: never billed, so no
      // extra calls to show (Otto keeps answering past the plan's calls).
      extraCalls: isCreatorStatus(input.subscription?.status) ? 0 : extraCalls(input.usage.billableCalls, c.unlimitedCalls ? fairUseCalls(c.includedCalls) : c.includedCalls),
      extraCents: isCreatorStatus(input.subscription?.status) ? 0 : extraCalls(input.usage.billableCalls, c.unlimitedCalls ? fairUseCalls(c.includedCalls) : c.includedCalls) * c.overageCentsPerCall,
      overageCentsPerCall: c.overageCentsPerCall,
      excludedSpamCalls: input.usage.excludedSpamCalls,
      excludedShortCalls: input.usage.excludedShortCalls,
      periodEnd: input.usage.periodEnd,
      unlimited: c.unlimitedCalls === true,
      fairUseCalls: c.unlimitedCalls ? fairUseCalls(c.includedCalls) : null,
    },
    // Each call's "Text" draft, written here so the list, the call page and the phone app all say the same words.
    calls: input.calls.map((call) => {
      const api = apiCall(call, c);
      const task = input.tasks.find((item) => item.callId === call.id) ?? null;
      return { ...api, textDraft: ownerTextDraft({ shop: c.businessName, timeZone: c.timezone, now: new Date(input.now), phone: api.phone, call, task }) };
    }),
    tasks: input.tasks.map(apiTask),
  };
}

/**
 * passed: the test call reached Call Otto. phone_answers: the business phone answered it itself (iOS call
 * screening or Live Voicemail, Pixel Call Screen, or a person, watch or car), so carrier forwarding never got a
 * chance. you_answered: a person picked it up (most likely the owner). voicemail: a voicemail answered it.
 * declined: it was declined but nothing forwarded it. not_reached: it rang out and never reached us.
 * forwards_all: ring first was picked, but our call reached Otto with no ring: every call is still forwarded.
 * rings_first: every call was picked, but our call rang the phone first: the every-call code isn't on yet.
 */
export type ForwardingCheckStatus = "idle" | "calling" | "passed" | "phone_answers" | "you_answered" | "voicemail" | "declined" | "not_reached" | "forwards_all" | "rings_first";

/** The stored check, as the check endpoint and the check call's webhooks write it. */
export interface ForwardingCheckRecord {
  startedAt: string;
  method: "auto" | "manual";
  callControlId?: string | null;
  answeredAt?: string | null;
  endedAt?: string | null;
  hangupCause?: string | null;
  /** Who ended our test leg, as Telnyx reports it: "callee" is the business phone's side hanging up. */
  hangupSource?: string | null;
  /** When Telnyx heard the phone's own screener (iOS Call Screening or Live Voicemail) answer. */
  screenedAt?: string | null;
  /** Premium AMD's verdict on whatever answered: human_residence, human_business, machine, silence, not_sure... */
  amdResult?: string | null;
  /** The code on screen when the owner started this test. */
  code?: string | null;
  /** What the owner picked when they started this test: a pass records it as what they're set up for. */
  choice?: ForwardingChoice | null;
  /** Our call to the business phone couldn't be placed, so the owner calls from another phone instead. */
  autoFailed?: boolean | null;
  /** Past the daily cap on our test calls: no call was placed, and the card names the daily limit. */
  capped?: boolean | null;
  /** This test ended in voicemail and was counted as a ring-first miss: one test moves the codes on only once. */
  missCounted?: boolean;
  /** Our own check call reached Otto this many ms after it was placed. */
  forwardedAfterMs?: number | null;
  /** Ring first was picked and that was too fast to have rung: every call is still forwarded. */
  atOnce?: boolean | null;
  /** Every call was picked and our call rang the phone first: the every-call code isn't on. */
  rangFirst?: boolean | null;
}

/** This shop's forwarding plan: its carrier (family and name) and how many ring-first tests in a row missed. */
export function shopForwardingPlan(carrier: CarrierInfo, lineNumber: string, mode: ForwardingMode, answerAfterRings: number | null | undefined, misses?: number | null): ForwardingPlan {
  return forwardingPlan(carrier.family, lineNumber, mode, answerAfterRings, { carrierName: carrier.name, misses: misses ?? 0 });
}

export interface ForwardingState {
  businessNumber: string | null;
  carrier: CarrierInfo | null;
  confirmedAt: string | null;
  check: { startedAt: string; method: "auto" | "manual"; answeredAt?: string | null; endedAt?: string | null; hangupCause?: string | null; hangupSource?: string | null; screenedAt?: string | null; amdResult?: string | null; code?: string | null; choice?: ForwardingChoice | null; autoFailed?: boolean | null; capped?: boolean | null; forwardedAfterMs?: number | null; atOnce?: boolean | null; rangFirst?: boolean | null } | null;
  helpRequestedAt: string | null;
  helpCall?: { to: string; startedAt: string; answeredAt: string | null; endedAt: string | null; outcome: "done" | "missed" | "voicemail" | "looped" | "failed" | null; booked: boolean } | null;
  /** What the owner was set up for when a test last passed (see TestedFor). */
  testedFor?: TestedFor | null;
  /** Timed ring-first tests in a row that found the phone never rang (see ringFirstTry). */
  ringFirstMisses?: number;
  founderEmail?: { sentAt: string; link: boolean } | null;
}

/**
 * How long a check waits for the forwarded call before saying it didn't reach us: our call rings up to 60 s, and a
 * test from another phone needs time to find that phone and dial (ring first adds up to 30 s of ringing). The server
 * accepts the forwarded call for this long too, so the card never says "didn't reach Otto" while a pass can still land.
 */
export const FORWARDING_CHECK_WINDOW_MS = 100_000;

/** A saved mobile, enough to recognise it: "(941) •••-0177". Never the whole number. */
/**
 * The shop's alert mobile as its own settings show it: in full to the owner (it is their number; walk 11-30:
 * "(941) •••-0177" on their own settings), masked for a teammate.
 */
export function ownerMobileShown(e164: string, full: boolean): string {
  if (!full) return maskedPhone(e164);
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : e164;
}

export function maskedPhone(e164: string): string {
  const us = /^\+1(\d{3})\d{3}(\d{4})$/.exec(e164);
  if (us) return `(${us[1]}) •••-${us[2]}`;
  return `•••${e164.slice(-4)}`;
}

/** Owner texts are on only with consent on file and a mobile to send to: the one rule the banner, switches and copy share. */
export function textsOn(config: Pick<BusinessConfig, "ownerNotificationRefs">, consent: boolean): boolean {
  return consent && config.ownerNotificationRefs.length > 0;
}
/** Picked up sooner than this: the phone itself (a person, a screener). Later: a voicemail. */
const PHONE_PICKUP_MS = 12_000;

export function forwardingCheckStatus(check: ForwardingState["check"], confirmedAt: string | null, now: string): ForwardingCheckStatus {
  if (!check) return "idle";
  // Ring first, and our call reached Otto with no ring: forwarding works, but not the way they picked.
  if (check.atOnce) return "forwards_all";
  // Every call, and our call rang the phone first: calls reach Otto, but not the way they picked.
  if (check.rangFirst) return "rings_first";
  if (confirmedAt && confirmedAt >= check.startedAt) return "passed";
  // The phone's own screener answered: say so right away, while our short explanation plays and we hang up.
  if (check.method === "auto" && check.screenedAt) return "phone_answers";
  const elapsed = Date.parse(now) - Date.parse(check.startedAt);
  // Our own call, nothing picked it up and nothing reached Otto after the longest ring-first wait: not forwarding.
  const gaveUp = check.method === "auto" && !check.answeredAt && elapsed >= NOT_FORWARDING_AFTER_MS;
  const finished = Boolean(check.endedAt) || gaveUp || elapsed >= FORWARDING_CHECK_WINDOW_MS;
  if (!finished) return "calling";
  if (check.method !== "auto") return "not_reached";
  if (check.answeredAt) {
    // No screening heard: a machine is a voicemail greeting (carrier voicemail, or Live Voicemail we couldn't tell
    // apart); a person is someone picking up, most likely the owner. Without a verdict, a fast pick-up is the phone.
    if (check.amdResult === "machine") return "voicemail";
    if (check.amdResult?.startsWith("human")) return "you_answered";
    return Date.parse(check.answeredAt) - Date.parse(check.startedAt) < PHONE_PICKUP_MS ? "phone_answers" : "voicemail";
  }
  if (check.hangupCause === "user_busy" || check.hangupCause === "call_rejected") return "declined";
  return "not_reached";
}

/**
 * The last pass as it counts today: null once a later test disproved it (passSuperseded). The owner app, the phone
 * page, the setup helper and "Call me now" all read this one record.
 */
export function currentTestedFor(state: Pick<ForwardingState, "testedFor" | "check" | "confirmedAt"> | undefined, now: string): TestedFor | null {
  const testedFor = state?.testedFor ?? null;
  const check = state?.check ?? null;
  if (!testedFor || !check) return testedFor;
  const status = forwardingCheckStatus(check, state?.confirmedAt ?? null, now);
  return passSuperseded(testedFor, { startedAt: check.startedAt, choice: check.choice ?? null, status }) ? null : testedFor;
}

/**
 * forwardingUpdate as it counts today: a change still waits on its code after a later test disproved the last pass,
 * but there's nothing to clear first then (that test reached the phone, so every call isn't on).
 */
export function forwardingUpdateNow(plan: ForwardingPlan | null, mode: ForwardingMode, state: Pick<ForwardingState, "testedFor" | "check" | "confirmedAt"> | undefined, now: string): { clearFirst: string | null; leavingEveryCall: boolean } | null {
  const update = forwardingUpdate(plan, mode, state?.testedFor ?? null);
  if (!update || !update.leavingEveryCall || currentTestedFor(state, now)) return update;
  return { clearFirst: null, leavingEveryCall: false };
}

function lineModel(lineNumber: string | null, config: Pick<BusinessConfig, "operationMode" | "answerAfterRings">, state: ForwardingState | undefined, now: string, ownerMobile: string | null, checkCallerId: string | null): Omit<ApiDashboard["line"], "helpTeam" | "helpEmail" | "helpBookUrl"> {
  const mode = config.operationMode;
  const check = state?.check ?? null;
  const confirmedAt = state?.confirmedAt ?? null;
  const status = forwardingCheckStatus(check, confirmedAt, now);
  const answeredAfterSec = check?.answeredAt ? Math.max(0, Math.round((Date.parse(check.answeredAt) - Date.parse(check.startedAt)) / 1_000)) : null;
  const plan = lineNumber && state?.carrier ? shopForwardingPlan(state.carrier, lineNumber, mode, config.answerAfterRings, state.ringFirstMisses) : null;
  // A later test that disproved the last pass leaves nothing proven: no green, no "every call", nothing to clear first.
  const testedFor = currentTestedFor(state, now);
  const superseded = Boolean(state?.testedFor) && !testedFor;
  const update = forwardingUpdateNow(plan, mode, state, now);
  return {
    number: lineNumber,
    mode,
    forwarding: lineNumber ? forwardingInstructions(lineNumber, mode) : [],
    business: {
      number: state?.businessNumber ?? null,
      carrier: state?.carrier ?? null,
      plan,
      choices: CARRIER_CHOICES,
      suggested: state?.businessNumber ? null : ownerMobile,
      update,
      everyCallOn: Boolean(confirmedAt) && testedFor?.mode === "every-call",
      superseded,
      everyCallProven: Boolean(confirmedAt) && everyCallProven(testedFor),
      codeApplied: Boolean(confirmedAt && plan && testedFor) && !update,
      // Kept on the raw record: Otto keeps off a number that may forward every call until a pass says otherwise.
      mayForwardAll: mayForwardAll({ mode, testedFor: state?.testedFor ?? null }),
      ringFirstSeconds: state?.carrier ? ringFirstSeconds(state.carrier.family, config.answerAfterRings) : null,
      lastTest: confirmedAt && plan && testedFor && !update && !superseded && testedFor.at ? { mode: testedFor.mode, at: testedFor.at, rangSeconds: testedFor.mode === "ring-first" ? testedFor.rangSeconds ?? null : null, timed: testedFor.timed === true } : null,
    },
    confirmedAt,
    check: { status, method: check?.method ?? null, startedAt: check?.startedAt ?? null, answeredAfterSec, personHungUp: status === "you_answered" && check?.hangupSource === "callee", callerId: checkCallerId, autoFailed: check?.autoFailed === true, capped: check?.capped === true, choice: check?.choice ?? null, code: check?.code ?? null, forwardedAfterSec: typeof check?.forwardedAfterMs === "number" ? Math.max(0, Math.round(check.forwardedAfterMs / 1_000)) : null },
    helpRequestedAt: state?.helpRequestedAt ?? null,
    helpCall: state?.helpCall ?? null,
    founderEmail: state?.founderEmail ?? null,
  };
}

/**
 * Today's choice or code differs from what the last passed test was set up for (or what the phone may be set up
 * for, see rememberLegacyTestedFor): dial the new code once (office lines: change it in the phone company's website).
 * Leaving every call for ring first turns forward-all off first, since it wins over every conditional code: the
 * every-call off code (clearFirst), or for office lines "forward all calls" in the website (leavingEveryCall, no code). Never
 * inferred from test timing.
 */
export function forwardingUpdate(plan: ForwardingPlan | null, mode: ForwardingMode, testedFor: TestedFor | null): { clearFirst: string | null; leavingEveryCall: boolean } | null {
  if (!plan || !testedFor || plan.family === "unknown") return null;
  const choice = forwardingChoice(mode);
  if (testedFor.mode === choice && testedFor.code === plan.on) return null;
  const leavingEveryCall = testedFor.mode === "every-call" && choice === "ring-first";
  // The code that turns every call off, the one the screen shows (forwardingClear): ring first's own clear code
  // (T-Mobile's ##004#) leaves forward-all on.
  return { clearFirst: leavingEveryCall ? plan.everyCallOff ?? plan.off : null, leavingEveryCall };
}

/** The owner settings form as plain values; the client posts the same names back. */
export function apiSettings(config: BusinessConfig, now: Date = new Date()): Record<string, string | boolean> {
  return {
    serviceState: config.paused ? "paused" : "active",
    operationMode: config.operationMode,
    answerAfterRings: String(config.answerAfterRings),
    weekends: config.afterHours.weekends,
    weekdayStart: config.afterHours.weekdayStart,
    weekdayEnd: config.afterHours.weekdayEnd,
    holidayDates: config.afterHours.holidayDates.join(", "),
    businessName: config.businessName,
    timezone: config.timezone,
    greeting: config.greeting,
    recordingNotice: config.recordingDisclosure.trim().length > 0,
    serviceAreaTerms: config.serviceAreaTerms.join(", "),
    serviceCategories: config.serviceCategories.join(", "),
    bookableWeekdayStart: config.bookableHours.weekdayStart,
    bookableWeekdayEnd: config.bookableHours.weekdayEnd,
    defaultServiceDurationMinutes: String(config.defaultServiceDurationMinutes),
    minimumLeadTimeMinutes: String(config.minimumLeadTimeMinutes),
    bookableWeekends: config.bookableHours.weekends,
    // Upcoming only: a day that has passed drops off the list on its own.
    daysOff: formatDaysOff(upcomingDaysOff(config.daysOff, localDate(now, config.timezone))),
    bookingMode: config.bookingMode,
    requireDiagnosticFeeAcceptance: config.requireDiagnosticFeeAcceptance,
    priceSnippets: config.priceSnippets.map((item) => `${item.label}: ${item.text}`).join("\n"),
    approvedKnowledge: config.approvedKnowledge.map((item) => `${item.topic}: ${item.text}`).join("\n"),
    ownerPhone: "",
    ownerDailySmsEnabled: config.ownerDailySmsEnabled,
    ownerDailySmsHour: String(config.ownerDailySmsHour),
    ownerRealtimeSmsEnabled: config.ownerRealtimeSmsEnabled,
    ownerWeeklyEmailEnabled: config.ownerWeeklyEmailEnabled,
    ownerWeeklyEmailHour: String(config.ownerWeeklyEmailHour),
    usageAlertPercent: String(config.usageAlertPercent),
    emergencyKeywords: config.emergencyKeywords.join(", "),
    emergencyThreshold: String(config.emergencyThreshold),
    pronunciations: config.pronunciations.map((item) => `${item.term}: ${item.spokenAs}`).join("\n"),
    supportEmail: config.supportEmail ?? "",
    flatMonthlyPrice: String(Math.round(config.flatMonthlyPriceCents / 100)),
    // "What Otto does on a call": the switches as saved (the app greys out the service-area check while the address is off).
    ...Object.fromEntries(CALL_STEP_KEYS.map((key) => [CALL_STEP_FIELDS[key], normalizeCallSteps(config.callSteps)[key]])),
    warmTransferEnabled: config.warmTransferEnabled === true,
    customQuestions: normalizeCustomQuestions(config.customQuestions).join("\n"),
    // "Otto's voice": the owner's pick, or "" when they never picked (the app shows the default, Tessa, as picked).
    ottoVoice: isOttoVoice(config.ottoVoice) ? config.ottoVoice : "",
  };
}

/** The settings API's name for each "What Otto does on a call" switch (a boolean, both ways). */
export const CALL_STEP_FIELDS: Readonly<Record<CallStepKey, string>> = {
  screenSalesCalls: "stepScreenSalesCalls",
  askAddress: "stepAskAddress",
  checkServiceArea: "stepCheckServiceArea",
  offerTimes: "stepOfferTimes",
  quotePrices: "stepQuotePrices",
  answerQuestions: "stepAnswerQuestions",
};
/** Switches whose "off" must be said out loud: left out, the saved choice stays (an app tab from before the card). */
const ON_OFF_FIELDS = new Set([...Object.values(CALL_STEP_FIELDS), "warmTransferEnabled"]);

// Not here on purpose: repeat-caller limits and call retention are fixed by Call Otto, not owner settings.
const SETTINGS_FIELDS = new Set([
  "serviceState", "operationMode", "answerAfterRings", "weekends", "weekdayStart", "weekdayEnd", "holidayDates", "businessName", "timezone", "greeting", "recordingNotice", "serviceAreaTerms", "serviceCategories", "bookableWeekdayStart", "bookableWeekdayEnd", "defaultServiceDurationMinutes", "minimumLeadTimeMinutes", "bookableWeekends", "daysOff", "bookingMode", "requireDiagnosticFeeAcceptance", "priceSnippets", "approvedKnowledge", "ownerPhone", "ownerDailySmsEnabled", "ownerDailySmsHour", "ownerRealtimeSmsEnabled", "ownerWeeklyEmailEnabled", "ownerWeeklyEmailHour", "usageAlertPercent", "emergencyKeywords", "emergencyThreshold", "pronunciations", "supportEmail", "flatMonthlyPrice",
  ...ON_OFF_FIELDS, "customQuestions", "ottoVoice",
]);

/**
 * How calls reach Otto (walk 12: a Settings save of Days off flipped "Ring my phone first" back to "Otto answers every
 * call"). The general Settings save changes these only when the request says it changed them (in changedFrom); a
 * page that loaded before the forwarding card changed them, or a draft restored after a reload, can't put an old
 * value back.
 */
export const ROUTING_FIELDS: ReadonlySet<string> = new Set(["operationMode", "answerAfterRings"]);

/** A Settings save: the fields the owner changed, what each was when the page loaded, and the version it loaded. */
export interface SettingsUpdate {
  fields: Record<string, unknown>;
  changedFrom: Record<string, string | boolean>;
  version: string | null;
}

/** The PUT body: changed fields at the top level, plus changedFrom and version. Throws on anything malformed. */
export function settingsUpdate(body: unknown): SettingsUpdate {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Settings must be an object");
  const { changedFrom, version, ...fields } = body as Record<string, unknown>;
  if (changedFrom !== undefined && changedFrom !== null && (typeof changedFrom !== "object" || Array.isArray(changedFrom)
    || Object.values(changedFrom).some((value) => typeof value !== "string" && typeof value !== "boolean"))) throw new Error("Invalid changedFrom");
  if (version !== undefined && version !== null && typeof version !== "string") throw new Error("Invalid version");
  // Each field is checked the way a full form is (types, on/off switches), before anything is read or written.
  settingsForm(fields);
  return { fields, changedFrom: (changedFrom ?? {}) as Record<string, string | boolean>, version: typeof version === "string" ? version : null };
}

/**
 * The whole form to save: the shop's settings as saved right now, with only the fields this request sent on top. A
 * field the request leaves out keeps its saved value (a partial update), and a routing field it sends without naming
 * it in changedFrom is left as saved (an old page sending every field).
 */
export function mergedSettingsForm(saved: Record<string, string | boolean>, update: SettingsUpdate): URLSearchParams {
  const merged: Record<string, unknown> = { ...saved };
  for (const [key, value] of Object.entries(update.fields)) {
    if (ROUTING_FIELDS.has(key) && !Object.hasOwn(update.changedFrom, key)) continue;
    merged[key] = value;
  }
  return settingsForm(merged);
}

/**
 * Turn the JSON settings body into the exact form the HTML page posts: true checkboxes become "on",
 * false ones are left out, unknown keys are dropped (owners never send free-text recording notices).
 */
export function settingsForm(body: unknown): URLSearchParams {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Settings must be an object");
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (!SETTINGS_FIELDS.has(key)) continue;
    if (ON_OFF_FIELDS.has(key)) {
      if (typeof value !== "boolean") throw new Error(`Invalid value for ${key}`);
      form.set(key, value ? "on" : "off");
      continue;
    }
    if (value === true) form.set(key, "on");
    else if (value === false || value === null || value === undefined) continue;
    else if (typeof value === "string" || typeof value === "number") form.set(key, String(value));
    else throw new Error(`Invalid value for ${key}`);
  }
  return form;
}

/**
 * One alert we sent the owner about a call, for the bell (walk 12: the bell said "No alerts yet" while the call page
 * listed the text we sent). Built from the same outbox the call page reads: the text, push, email and phone call
 * copies of one alert are one row. kind: "call" (a new call), "urgent" (an emergency or an urgent call back),
 * "reminder" (a call back the owner put off came due). Texts to callers are not alerts to the owner.
 */
export interface ApiSentAlert {
  callId: string;
  kind: "call" | "urgent" | "reminder";
  at: string;
  call: { phone: string | null; outcome: string; fields: { callerName: string | null; problemDescription: string } };
}

/** The owner alerts: what each idempotency key starts with (see call-service, snooze-reminders, owner-alerts). */
const OWNER_ALERT_KEYS: ReadonlyArray<[string, ApiSentAlert["kind"] | null]> = [
  ["human-handoff:", null], ["call-summary:", null], ["recovery-summary:", null],
  ["urgent-owner-call:", "urgent"], ["snooze-reminder:", "reminder"],
];

/** Newest first, one row per call and kind (the copies, and a summary after an urgent alert, are the same news). */
export function sentAlerts(calls: CallRecord[], notifications: OutboxNotification[], limit = 30): ApiSentAlert[] {
  const byCall = new Map(calls.map((call) => [call.id, call]));
  const rows = new Map<string, ApiSentAlert>();
  for (const item of notifications) {
    const call = item.callId ? byCall.get(item.callId) : undefined;
    // Never sent and never will be (texts before approval, or replaced by a newer copy): not an alert the owner got.
    if (!call || item.tenantId !== call.tenantId || item.state === "cancelled" || item.state === "held") continue;
    const match = OWNER_ALERT_KEYS.find(([prefix]) => item.idempotencyKey.startsWith(prefix));
    if (!match) continue;
    const kind = match[1] ?? (item.priority === "high" ? "urgent" : "call");
    // A new call and its urgent alert are one row: urgent when either was.
    const slot = kind === "reminder" ? "reminder" : "call";
    const key = `${call.id}:${slot}`;
    const at = item.sentAt ?? item.createdAt;
    const known = rows.get(key);
    const merged: ApiSentAlert["kind"] = known?.kind === "urgent" || kind === "urgent" ? "urgent" : kind;
    if (known && known.at >= at) { known.kind = merged; continue; }
    rows.set(key, {
      callId: call.id, kind: merged, at,
      call: { phone: apiCall(call).phone, outcome: call.outcome, fields: { callerName: call.fields.callerName, problemDescription: call.fields.problemDescription } },
    });
  }
  return [...rows.values()].sort((left, right) => right.at.localeCompare(left.at)).slice(0, limit);
}
