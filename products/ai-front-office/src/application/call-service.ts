import { createHash, randomUUID } from "node:crypto";
import type {
  AvailabilitySlot,
  BookingRecord,
  BusinessConfig,
  CallbackTask,
  CallRecord,
  CallSummaryInput,
  CollectedCallFields,
  EmergencyDecision,
  OutboxNotification,
  ToolEvent,
} from "../domain/models.js";
import { evaluateServiceArea, isInServiceArea, slotWithinBookableHours } from "../domain/config.js";
import { slotTouchesDayOff } from "../domain/days-off.js";
import { triageEmergency } from "../domain/triage.js";
import { BLIND_CLOSURE_FLAG, callerSpeech } from "../domain/call-transcript.js";
import { isPipelineCall, PIPELINE_CALL_FLAG, PIPELINE_FALLBACK_FLAG } from "../domain/pipeline-call.js";
import { claimOnce } from "./claim-once.js";
import { askedQuestions, callSteps, feeGate, mergeExtraAnswers, normalizeCustomQuestions, pairExtraAnswers } from "../domain/call-steps.js";
import { buildCallPlan, EMERGENCY_GOODBYE_LINE, expectsForLine, nextStepFromFacts, type PlanExpects, type PlanStep } from "../domain/call-plan.js";
import { WRAP_UP_AFTER_SECONDS } from "../voice/system-prompt.js";
import { callRecordingOn } from "../domain/recordings.js";
import { pipelineGoals, type PipelineGoals } from "../voice/pipeline-goal.js";
import type { CalendarPort, Clock, Store } from "../ports.js";
import { BookingCoordinator } from "./booking-coordinator.js";
import { redactError, withRetry, withTimeout } from "./retry.js";
import { UsageAlertService } from "./usage-alerts.js";
import { OWNER_ALERT_RANK, ownerAlertKind, ownerCallNews, ownerCallSms, ownerCallUpdateSms, shortWhen, type OwnerAlertKind } from "../domain/owner-sms.js";
import { ownerCallLink } from "./call-links.js";
import { hasOwnerCallConsent } from "../domain/owner-call-consent.js";
import { ownerCallEmailNotification, ownerCallPushMessage, ownerPushNotification, urgentCallSpeech, urgentOwnerCallNotification } from "./owner-alerts.js";
import { anyPush, pushDeviceCount, type PushReach } from "../adapters/native-push.js";
import { EmergencyBackup } from "./emergency-backup.js";
import { CHASE_CALL_FLAG, CHASE_VERDICT_PENDING_FLAG, CHASE_VOICEMAIL_FLAG, isQuietChaseCall } from "../domain/chase.js";
import { emailAlertWords } from "../adapters/resend.js";
import { callSummaryFacts, callSummaryMessages, cleanCallSummary, hasSomethingToSummarize, type CallSummarizer } from "../domain/call-summary.js";

/** Sticky quality flag: a spam mark was refused or undone, so this call always counts and reaches the owner. */
const SPAM_REFUSED = "spam_refused";

// The blind-closure flag and the caller's words live in the domain (the owner's email reads them too).
export { BLIND_CLOSURE_FLAG, callerSpeech };
/** The end-of-call callback never arrived, so the record was built from the provider's own conversation history. */
export const PROVIDER_HISTORY_FLAG = "finalized_from_provider_history";
/**
 * Kept on a call that was closed blind and later repaired: the owner already got the dropped-call alert and the
 * caller the disconnect text, so a callback that lands after the repair still only repairs the record.
 */
export const REPAIRED_BLIND_FLAG = "closed_blind_then_repaired";
/** A slot offered at the edge of the notice period stays bookable for the rest of the call (calls end by 7 minutes). */
const OFFER_GRACE_MINUTES = 10;
/** Per try; see checkAvailability. */
export const AVAILABILITY_TRY_TIMEOUT_MS = 1_700;
/** No calendar connected, or it failed: take the details, never a time. */
export const CALENDAR_UNAVAILABLE_MESSAGE = "No calendar time can be offered. Never suggest a time. Ask what day and time suits them, put it in save_intake access_notes (\"Prefers: ...\"), and say the owner will confirm it.";
export const NO_SLOTS_MESSAGE = "Nothing open then. If you have not yet, call check_availability once more with a window from the next day to a week out, and offer those. If still none, never suggest a time: ask what day and time suits them, put it in save_intake access_notes (\"Prefers: ...\"), and say the owner will confirm it.";

/** check_availability or book_slot for a shop that switched "Offer open times" off ("What Otto does on a call"). */
/** book_slot once the call is closing (its goodbye seen, or the call over): nothing is booked. */
export const CALL_CLOSING_MESSAGE = "Not booked, call is closing. Book nothing now: a corrected detail goes in save_intake. Say goodbye and hang up.";
/** The times book_slot refused on a call (already in, or closing): finalization never books them. */
const refusedKey = (providerCallId: string): string => `refused-slots:${providerCallId}`;

export const TIMES_OFF_MESSAGE = "This shop does not book over the phone. Never offer, suggest or confirm a time. Put when they'd like it in save_intake access_notes (\"Prefers: ...\") and say the owner will call back to set it up.";
/** Why a picked time waits for the owner when the fee question is on and "Give your prices" is off. */
const FEE_NOT_READ_REASON = "The service-call fee was not read on the call (prices are off); confirm the time and the fee with the caller";
/** The calendar event's place for a shop that takes no address: left empty, never a made-up one. */
const NO_ADDRESS_PLACE = "";

type BookSlotResult = { status: "confirmed" | "pending" | "conflict" | "unknown"; message: string };

/** A claimed write whose owner has been quiet this long is presumed dead and may be taken over. */
const TOOL_CLAIM_STALE_MS = 30_000;

/** The same voice-tool write is in progress elsewhere; the HTTP layer answers a plain-English refusal. */
export class ToolWriteInProgressError extends Error {
  constructor() {
    super("The same tool write is already in progress");
  }
}

/**
 * Owner alerts sent while a call is live: "human-handoff:<call id>:<kind>:<channel...>", one kind per alert
 * (OwnerAlertKind). The call path reads them by this prefix (LIVE_ALERT_KEYS).
 */
const LIVE_ALERT_PREFIX = "human-handoff";

/**
 * One owner copy of a call text (a text, a push or an email): its words, whether it follows an earlier alert, and the
 * call-back link in it (the email's See the call button).
 */
type OwnerCopy = { body: string; update: boolean; link: string } | null;

/** The most pressing alert already sent for a call; "routine" when none was. Keys from before kinds count as "owner". */
function liveAlertKind(alerts: ReadonlyArray<Pick<OutboxNotification, "idempotencyKey">>): OwnerAlertKind {
  let strongest: OwnerAlertKind = "routine";
  for (const alert of alerts) {
    const kind = alert.idempotencyKey.split(":")[2] ?? "";
    const sent: OwnerAlertKind = kind === "emergency" || kind === "urgent" ? kind : "owner";
    if (OWNER_ALERT_RANK[sent] > OWNER_ALERT_RANK[strongest]) strongest = sent;
  }
  return strongest;
}

function appendFlag(flags: string[], flag: string): string[] {
  return flags.includes(flag) ? flags : [...flags, flag];
}

/** Undo a spam mark (emergency or human request surfaced) and make the refusal sticky. */
function withoutSpamMark(call: CallRecord): CallRecord {
  if (call.billingDisposition !== "spam_excluded" && call.outcome !== "ignored_spam") return call;
  return {
    ...call,
    billingDisposition: "not_billable",
    outcome: call.outcome === "ignored_spam" ? "in_progress" : call.outcome,
    qualityFlags: appendFlag(call.qualityFlags.filter((flag) => flag !== "spam_excluded"), SPAM_REFUSED),
  };
}

const EMPTY_FIELDS: CollectedCallFields = {
  callerName: null,
  companyName: null,
  callbackNumber: null,
  address: null,
  serviceCategory: null,
  serviceCategoryConfidence: 0,
  problemDescription: "",
  equipmentDetails: null,
  accessNotes: null,
  requestedStart: null,
  explicitSlotConfirmation: false,
  diagnosticFeeAccepted: false,
  humanRequested: false,
  confidence: 0,
};

/** The voice gave the safety instruction: what the owner's alert says (alertPhrase reads "gas, smoke or fire"). */
export const VOICE_SAFETY_DECISION: EmergencyDecision = {
  emergency: true,
  severity: "life_safety",
  score: 1,
  evidence: ["possible gas, smoke or fire"],
  immediateInstruction: "Leave the building and call 911 or the gas utility from outside. Do not attempt a repair.",
};

/** check_availability after the address was found outside the area (or with no area set): no times, the owner confirms. */
export const OUTSIDE_AREA_TIMES_MESSAGE = "The address is not confirmed inside the service area. Do not offer or take a time: say the owner will confirm the area and call them back.";

/** save_intake's answer when the server's own triage finds an emergency (the owner alert is already queued). */
export const INTAKE_EMERGENCY_INSTRUCTION = "This is an emergency and the owner has been alerted. Stop booking. Tell the caller the owner will call back as soon as possible; never promise a time.";

/**
 * May the call still be pushed toward open times? Never in an emergency, after the caller asked for a person, once a
 * booking exists, for a shop that offers no times, after times were already checked, or after the availability tool
 * was refused or failed on this call (pushing it again would only hit the per-call limit).
 */
export function bookingMayContinue(input: { steps: { offerTimes: boolean }; emergency: boolean; humanRequested: boolean; booked: boolean; toolEvents: ReadonlyArray<Pick<ToolEvent, "tool" | "result" | "metadata">> }): boolean {
  if (input.emergency || input.humanRequested || input.booked || !input.steps.offerTimes) return false;
  return !input.toolEvents.some((event) => event.tool === "calendar.availability" || (event.tool === "tool.failed" && event.metadata?.tool === "check_availability"));
}

/** save_intake's next_step lines: the tool to call now, in the same turn (never a promise to check later). */
export const NEXT_STEP_CHECK_AREA = "Everything the caller must give is saved. Call check_service_area with the address now, in this same turn.";
export const NEXT_STEP_CHECK_TIMES = "Everything the caller must give is saved. Call check_availability now, in this same turn, then offer the times it returns. Never tell the caller you will check: check first, then speak.";

/**
 * The question a tool result names next (save_intake, triage_call, check_service_area, an approved answer, a failed
 * tool), from the server's own record: the next step of the shop's plan, from the same tracker the speech-to-speech
 * conductor steers by (domain/call-plan.ts nextStepFromFacts), so the two never name different questions. Undefined
 * when the next step is a lookup or the recap, or nothing is left to ask.
 */
export function nextQuestionLine(step: PlanStep | null): string | undefined {
  return step?.kind === "ask" && step.question ? `Ask the caller next, in these words: "${step.question}"` : undefined;
}

/** The first plan step this intake still misses, by `missing` (save_intake's names), or null. */
export function firstMissingAsk(config: Pick<BusinessConfig, "callSteps" | "customQuestions">, questions: readonly string[], missing: readonly string[]): PlanStep | null {
  const byStep: Record<string, string> = { name: "caller_name", callback: "callback_number", address: "service_address", question_1: "extra_answer_1", question_2: "extra_answer_2", question_3: "extra_answer_3" };
  return buildCallPlan(config, "normal", questions).find((step) => step.kind === "ask" && byStep[step.id] !== undefined && missing.includes(byStep[step.id]!)) ?? null;
}

/**
 * Walk 12 lab call (Dec 1): the caller said "one zero zero Main Street" and the voice's backend saved "1100 Main
 * Street". The server's own capture of the caller's words (call-conductor, intake-extract spokenHouseNumber) is the
 * truth for the house number: a later backend save of the same street with another number keeps the heard one.
 * Module-level, so the conductor's CallService and the tool route's share it (one process); live calls only.
 */
const HEARD_ADDRESS = new Map<string, string>();
const HEARD_ADDRESS_MAX = 500;

/** A call that ended without its real end (closed blind, or taken over by the pipeline fallback): a later report repairs it. */
function isRepairable(call: Pick<CallRecord, "qualityFlags">): boolean {
  return call.qualityFlags.includes(BLIND_CLOSURE_FLAG) || call.qualityFlags.includes(PIPELINE_FALLBACK_FLAG);
}

/** "100 Main Street, Lakeview Springs" and "1100 Main St Lakeview Springs": same street, other house number. */
export function sameStreetOtherNumber(heard: string, incoming: string): boolean {
  const split = (address: string) => {
    const match = address.trim().match(/^(\d+[a-z]?)\s+(.+)$/i);
    if (!match) return null;
    const rest = match[2]!.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\bstreet\b/g, "st").replace(/\bavenue\b/g, "ave")
      .replace(/\broad\b/g, "rd").replace(/\bdrive\b/g, "dr").replace(/\blane\b/g, "ln").replace(/\bboulevard\b/g, "blvd").replace(/\s+/g, " ").trim();
    return { number: match[1]!.toLowerCase(), rest };
  };
  const a = split(heard);
  const b = split(incoming);
  return Boolean(a && b && a.rest === b.rest && a.number !== b.number);
}

export class CallService {
  readonly #booking: BookingCoordinator;
  readonly #usageAlerts: UsageAlertService;
  readonly #ownerEmailAvailable: boolean;
  readonly #push: PushReach;
  readonly #urgentCallAvailable: boolean;
  readonly #speechToSpeech: (tenantId: string) => boolean;
  readonly #summarize: CallSummarizer | null;
  readonly #summaryTimeoutMs: number;
  readonly #afterCall: ((call: CallRecord, how: "finished" | "repaired") => Promise<void>) | null;

  constructor(
    private readonly store: Store,
    private readonly calendar: CalendarPort,
    private readonly clock: Clock,
    private readonly publicBaseUrl: string,
    /** ownerEmailAvailable: email delivery is configured, so owners without text alerts can be emailed. */
    /** pushAvailable: web push (VAPID) is configured, so phones with call alerts on get every lead. */
    /** nativePush: the Call Otto app can be reached on iPhone (APNs) and/or Android (FCM); PUSH_ENABLED, off by default. */
    /** urgentCallAvailable: urgent and life-safety calls ring the owner's mobile with a spoken summary. */
    /**
     * speechToSpeech: the shop's calls run on the speech-to-speech voice, whose tool answers follow the conductor's
     * plan (a callback number counts only once the caller confirmed one; every answer names the plan's next question).
     * The standard voice's tool answers stay exactly as they were.
     */
    /**
     * summarizeCall: writes the call's short summary when it ends (domain/call-summary.ts), given summaryTimeoutMs
     * (4 s) to answer. Without one, or when it fails or is late, the owner's text and email show the saved problem.
     */
    /**
     * afterCall: runs once a call is finished and its owner alerts are queued ("finished"), or its record repaired from
     * the provider ("repaired") (Chase, off unless CHASE_ENABLED: it may queue a call back, or keep a "don't call me").
     * Never in the way of the call itself: a failure is swallowed. Absent: nothing runs.
     */
    options: { ownerEmailAvailable?: boolean; pushAvailable?: boolean; nativePush?: { ios: boolean; android: boolean }; urgentCallAvailable?: boolean; speechToSpeech?: (tenantId: string) => boolean; summarizeCall?: CallSummarizer | null; summaryTimeoutMs?: number; afterCall?: ((call: CallRecord, how: "finished" | "repaired") => Promise<void>) | undefined; log?: ((entry: Record<string, unknown>) => void) | undefined } = {},
  ) {
    this.#afterCall = options.afterCall ?? null;
    this.#speechToSpeech = options.speechToSpeech ?? (() => false);
    this.#summarize = options.summarizeCall ?? null;
    this.#summaryTimeoutMs = options.summaryTimeoutMs ?? 4_000;
    this.#ownerEmailAvailable = options.ownerEmailAvailable === true;
    this.#push = { web: options.pushAvailable === true, ios: options.nativePush?.ios === true, android: options.nativePush?.android === true };
    this.#urgentCallAvailable = options.urgentCallAvailable === true;
    this.#booking = new BookingCoordinator(store, calendar, clock);
    this.#usageAlerts = new UsageAlertService(store, clock, publicBaseUrl, options.ownerEmailAvailable === true, options.log);
  }

  /**
   * This call's tool answers follow the call plan: its shop is on the speech-to-speech voice, or the call came in
   * through the custom voice pipeline (PIPELINE_CALL_FLAG), whose answers work the same way.
   */
  #followsPlan(call: Pick<CallRecord, "tenantId" | "qualityFlags">): boolean {
    return this.#speechToSpeech(call.tenantId) || isPipelineCall(call);
  }

  async recordStarted(input: {
    eventId: string;
    tenantId: string;
    providerCallId: string;
    fromNumber: string;
    fromNumberVerified?: boolean;
    startedAt: string;
    /** "disclosed" only when the server itself supplied the greeting that contains the recording notice. */
    consentState?: CallRecord["consentState"];
    /** Answered by the custom voice pipeline: the new record carries PIPELINE_CALL_FLAG. */
    pipeline?: boolean;
    /** Otto's call back to a missed caller (Chase): the new record carries CHASE_CALL_FLAG. */
    chase?: boolean;
    /** A call back started before machine detection's verdict: the record also carries CHASE_VERDICT_PENDING_FLAG. */
    chaseVerdictPending?: boolean;
  }): Promise<CallRecord> {
    const claimed = await this.store.claimWebhook(input.eventId);
    if (!claimed) {
      const duplicate = await this.store.getCallByProviderId(input.providerCallId);
      if (!duplicate) throw new Error("Duplicate start webhook refers to a deleted or unknown call");
      return duplicate;
    }
    return this.store.withLock(`call:${input.providerCallId}`, async () => {
      if (await this.store.isProviderCallDeleted(input.providerCallId)) throw new Error("Provider call was deleted and cannot be recreated");
      const existing = await this.store.getCallByProviderId(input.providerCallId);
      if (existing && existing.tenantId !== input.tenantId) throw new Error("Provider call belongs to a different tenant");
      return existing ?? this.createCall(input.tenantId, input.providerCallId, input.fromNumber, input.startedAt, input.fromNumberVerified === true, input.consentState ?? "unknown", input.pipeline === true, input.chase === true, input.chaseVerdictPending === true);
    });
  }

  /**
   * Idempotent on call + payload: a late or repeated identical save returns the first result and writes
   * nothing. `signal` is the voice tool deadline; nothing is written once it fires.
   */
  async saveIntake(input: {
    tenantId: string;
    providerCallId: string;
    fromNumber: string;
    fields: Partial<CollectedCallFields>;
    /** save_intake's extra_answer_1..3, by position: paired here with the questions this call started with. */
    extraAnswerSlots?: ReadonlyArray<string | null | undefined> | undefined;
    recordingDisclosureDeclined?: boolean;
    signal?: AbortSignal | undefined;
    /** Saved by the server from the caller's own words (call-conductor), not by the voice's backend. */
    heard?: boolean;
  }): Promise<{ status: "saved"; missing: string[]; wrap_up: boolean; emergency?: true; instruction?: string; next_step?: string; next_question?: string }> {
    input.signal?.throwIfAborted();
    await this.ensureCall(input.tenantId, input.providerCallId, input.fromNumber, this.clock.now().toISOString());
    const key = toolResultKey("save_intake", input.providerCallId, { fields: input.fields, declined: input.recordingDisclosureDeclined ?? null, ...(input.extraAnswerSlots ? { extraAnswerSlots: input.extraAnswerSlots.map((slot) => slot ?? null) } : {}) });
    return this.store.withLock(`call:${input.providerCallId}`, async () => {
      const prior = await this.claimToolWrite<{ status: "saved"; missing: string[]; emergency?: true; instruction?: string; next_step?: string; next_question?: string }>(input.providerCallId, key, input.signal);
      if (prior) {
        const call = await this.store.getCallByProviderId(input.providerCallId);
        // A retry of the same save gets the same answer, next step included.
        return { ...prior.result, wrap_up: call ? this.wrapUpFor(call) : false };
      }
      let result: { status: "saved"; missing: string[]; wrap_up: boolean; emergency?: true; instruction?: string; next_step?: string; next_question?: string };
      try {
        result = await this.saveIntakeClaimed(input);
      } catch (error) {
        await this.store.releaseToolResult(input.providerCallId, key).catch(() => undefined);
        throw error;
      }
      // A retry after a lost answer replays the emergency fields too: the caller must still hear the safety words.
      await this.store.completeToolResult(input.providerCallId, key, { status: result.status, missing: result.missing, ...(result.emergency ? { emergency: result.emergency, instruction: result.instruction } : {}), ...(result.next_step ? { next_step: result.next_step } : {}), ...(result.next_question ? { next_question: result.next_question } : {}) }, this.clock.now().toISOString());
      return result;
    });
  }

  /**
   * Claim a voice-tool write before its side effect. Returns null when this caller won and must write (then
   * complete or release the claim), or the finished result of the write that already happened. A write still
   * in progress elsewhere gets a short wait, then ToolWriteInProgressError (a plain-English refusal).
   */
  private async claimToolWrite<T>(providerCallId: string, key: string, signal?: AbortSignal): Promise<{ result: T } | null> {
    const now = this.clock.now();
    const claim = await this.store.claimToolResult(providerCallId, key, now.toISOString(), new Date(now.getTime() - TOOL_CLAIM_STALE_MS).toISOString());
    if (claim.status === "claimed") return null;
    if (claim.status === "done") return { result: claim.result as T };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      signal?.throwIfAborted();
      const current = await this.store.getToolResult(providerCallId, key);
      if (current?.status === "done") return { result: current.result as T };
    }
    throw new ToolWriteInProgressError();
  }

  /**
   * The assistant decided this is a vendor, solicitor, recruiter, robocall or wrong number.
   * Marked calls are spam_excluded (never billed or counted, no owner alerts). Every guard must pass
   * first; otherwise the call is flagged spam_refused for good (so a hangup in the same turn still
   * counts and reaches the owner) and the assistant is told to keep helping. The tool's own
   * from_number is never trusted: only the caller ID Telnyx gave us at initialization.
   */
  async markSpam(input: {
    tenantId: string;
    providerCallId: string;
    /** Ignored: caller ID comes only from the provider-recorded call. */
    fromNumber: string;
    category: string;
    callerQuote: string;
  }): Promise<{ status: "marked" | "continue"; instruction: string }> {
    const keepGoing = { status: "continue" as const, instruction: "This caller may be a customer. Do not hang up; continue the normal intake." };
    return this.store.withLock(`call:${input.providerCallId}`, async () => {
      const started = this.clock.now();
      const existing = await this.store.getCallByProviderId(input.providerCallId);
      // No provider-recorded call (or another shop's): never mark, never create one from a tool call.
      if (!existing || existing.tenantId !== input.tenantId) return keepGoing;
      const config = await this.store.getConfig(input.tenantId);
      const { fields } = existing;
      const safetyText = [fields.problemDescription, fields.serviceCategory, fields.callerName, fields.callbackNumber, input.callerQuote].filter(Boolean).join("\n");
      const reason = existing.qualityFlags.includes(SPAM_REFUSED) ? "previously_refused"
        : existing.emergency?.emergency || triageEmergency(safetyText, config).emergency ? "emergency"
          : fields.humanRequested ? "human_requested"
            : fields.problemDescription.trim() || fields.serviceCategory?.trim() || fields.callerName?.trim() || fields.callbackNumber?.trim() || fields.address?.trim() ? "lead_details_captured"
              : !isAllowedCustomerNumber(existing.fromNumber) ? "caller_id_unknown"
                : await this.store.getBookingForCall(existing.id) ? "booking_exists"
                  : await this.store.isKnownCustomer(input.tenantId, existing.fromNumber) ? "existing_customer"
                    : null;
      if (reason) {
        const refused: CallRecord = { ...existing, qualityFlags: appendFlag(existing.qualityFlags, SPAM_REFUSED), updatedAt: this.clock.now().toISOString() };
        await this.store.saveCall(refused);
        await this.audit(refused, "call.mark_spam", started, "failed", { category: input.category, refused: reason }, null);
        return keepGoing;
      }
      const call: CallRecord = { ...existing, outcome: "ignored_spam", billingDisposition: "spam_excluded", qualityFlags: appendFlag(existing.qualityFlags, "spam_excluded"), updatedAt: this.clock.now().toISOString() };
      await this.store.saveCall(call);
      await this.audit(call, "call.mark_spam", started, "success", { category: input.category }, null);
      return { status: "marked", instruction: "Say the fixed service-calls-only goodbye and invoke hangup in the same turn." };
    });
  }

  /** A price or policy question the assistant looked up: a checkpoint on the call's path, nothing more. */
  async recordAnswerLookup(input: { tenantId: string; providerCallId: string; kind: "price" | "answer"; approved: boolean }): Promise<void> {
    const call = await this.store.getCallByProviderId(input.providerCallId).catch(() => null);
    if (!call || call.tenantId !== input.tenantId) return;
    await this.checkpoint(call, "answer.lookup", this.clock.now(), { kind: input.kind, approved: input.approved });
  }

  /** True once the call passes the soft five-minute limit, unless an emergency or human handoff is under way. */
  async wrapUp(providerCallId: string): Promise<boolean> {
    const call = await this.store.getCallByProviderId(providerCallId);
    return call ? this.wrapUpFor(call) : false;
  }

  private wrapUpFor(call: CallRecord): boolean {
    if (call.emergency?.emergency || call.fields.humanRequested) return false;
    return this.clock.now().getTime() - Date.parse(call.startedAt) >= WRAP_UP_AFTER_SECONDS * 1000;
  }

  private async saveIntakeClaimed(input: Parameters<CallService["saveIntake"]>[0]): Promise<{ status: "saved"; missing: string[]; wrap_up: boolean; emergency?: true; instruction?: string; next_step?: string; next_question?: string }> {
    const existing = await this.store.getCallByProviderId(input.providerCallId);
    if (!existing || existing.tenantId !== input.tenantId) throw new Error("Call no longer exists in this shop");
    const config = await this.store.getConfig(input.tenantId);
    const incoming = completePartialFields(input.fields);
    incoming.callbackNumber = normalizeCustomerNumber(incoming.callbackNumber);
    if (incoming.address?.trim()) {
      const heard = HEARD_ADDRESS.get(input.providerCallId);
      if (input.heard) {
        if (HEARD_ADDRESS.size >= HEARD_ADDRESS_MAX) HEARD_ADDRESS.delete(HEARD_ADDRESS.keys().next().value!);
        HEARD_ADDRESS.set(input.providerCallId, incoming.address);
      } else if (heard && sameStreetOtherNumber(heard, incoming.address)) {
        incoming.address = heard;
      }
    }
    // The shop's own questions: answers by position, paired with the list this call started with (never the list
    // as the owner has since edited it).
    const asked = askedQuestions(existing.fields, config);
    const slotAnswers = input.extraAnswerSlots ? pairExtraAnswers(asked, input.extraAnswerSlots) : [];
    if (slotAnswers.length > 0) incoming.extraAnswers = mergeExtraAnswers(incoming.extraAnswers, slotAnswers);
    const fields = mergeCollectedFields(existing.fields, incoming);
    const emergency = mergeEmergencyDecision(existing.emergency, triageEmergency(`${existing.fields.problemDescription}\n${fields.problemDescription}`, config));
    const updated: CallRecord = {
      ...existing,
      fromNumber: existing.fromNumber === "unknown" && isAllowedCustomerNumber(input.fromNumber) ? input.fromNumber : existing.fromNumber,
      fields,
      emergency,
      // The model may report an objection; it cannot assert that consent was given.
      consentState: input.recordingDisclosureDeclined ? "declined" : existing.consentState,
      updatedAt: this.clock.now().toISOString(),
    };
    // An emergency or a request for a person means this was never spam.
    const call = emergency.emergency || fields.humanRequested ? withoutSpamMark(updated) : updated;
    input.signal?.throwIfAborted();
    await this.store.saveCall(call);
    if (emergency.emergency) await this.queueHumanHandoffClaimed({ tenantId: input.tenantId, providerCallId: input.providerCallId, fromNumber: call.fromNumber, problemDescription: fields.problemDescription, urgent: emergency });
    // The deterministic triage above runs on every intake, whether or not the model called triage_call first (a
    // speech-to-speech line skips it now and then). The first time it sees a problem, that is this call's triage step.
    const toolEvents = await this.store.listToolEvents(call.id).catch(() => []);
    if (fields.problemDescription.trim() && !toolEvents.some((event) => event.tool === "call.triage")) {
      await this.checkpoint(call, "call.triage", this.clock.now(), { severity: emergency.severity, emergency: emergency.emergency, source: "intake" });
    }
    // Which checkpoints this intake covers, after any alert. Booleans only: the values live on the call record. On the
    // speech-to-speech voice the callback number counts once the caller confirmed one (a "yes, this number" saves the
    // caller ID), never because the call came with a caller ID: its plan asks for it right after the name. The
    // standard voice's prompt takes the caller ID as the number, as it always has.
    const speechToSpeech = this.#followsPlan(call);
    const callback = speechToSpeech ? fields.callbackNumber ?? "" : fields.callbackNumber ?? call.fromNumber;
    await this.checkpoint(call, "call.intake", this.clock.now(), {
      problem: fields.problemDescription.trim().length > 0,
      name: Boolean(fields.callerName?.trim()),
      callback: /^\+[1-9]\d{7,14}$/.test(callback),
      address: Boolean(fields.address?.trim()),
    });
    // "What Otto does on a call": a shop that takes no address is never told one is missing on a routine call (in an
    // emergency it is, so the owner's alert says where to go), and the shop's own questions ("Ask every caller")
    // count as missing until answered (never in an emergency).
    const steps = callSteps(config);
    const answered = new Set((fields.extraAnswers ?? []).map((item) => item.question));
    const missing = [
      !fields.callerName?.trim() ? "caller_name" : null,
      !/^\+[1-9]\d{7,14}$/.test(callback) ? "callback_number" : null,
      (steps.askAddress || emergency.emergency) && !fields.address?.trim() ? "service_address" : null,
      !fields.problemDescription.trim() ? "problem_description" : null,
      !fields.serviceCategory?.trim() ? "service_category" : null,
      ...(emergency.emergency ? [] : asked.map((question, index) => (answered.has(question) ? null : `extra_answer_${index + 1}`))),
    ].filter((value): value is string => value !== null);
    // The next tool, said outright. A speech-to-speech line told a caller "let me check our times" and then never
    // checked (the backend's turn had ended); the answer to this save now names the step that comes next.
    const addressChanged = Boolean(existing.fields.address?.trim()) && (fields.address ?? "").trim().toLowerCase() !== (existing.fields.address ?? "").trim().toLowerCase();
    // Otto's call back (Chase) has no service-area or availability tool: its intake answer never sends it to one.
    const nextStep = call.qualityFlags.includes(CHASE_CALL_FLAG) ? null
      : this.nextStepAfterIntake({ steps, missing, emergency: emergency.emergency, humanRequested: fields.humanRequested === true, toolEvents, booked: Boolean(await this.store.getBookingForCall(call.id)), addressChanged });
    // Something the caller must still give: the question for it, in the owner's own words (on the speech-to-speech
    // voice, the plan's next question, the one the conductor names too).
    const nextQuestion = nextStep ? undefined : speechToSpeech
      ? await this.planNextQuestion(call, config, toolEvents)
      : !emergency.emergency ? nextQuestionLine(firstMissingAsk(config, asked, fields.humanRequested ? missing.filter((item) => item === "caller_name" || item === "callback_number") : missing)) : undefined;
    // The model has no clock; the soft five-minute limit rides on tool results.
    return {
      status: "saved",
      missing,
      ...(nextStep ? { next_step: nextStep } : {}),
      ...(nextQuestion ? { next_question: nextQuestion } : {}),
      wrap_up: this.wrapUpFor((await this.store.getCallByProviderId(input.providerCallId)) ?? call),
      // An emergency the server found on its own: the model is told, so what it says matches what the owner got.
      ...(emergency.emergency ? { emergency: true as const, instruction: `${emergency.immediateInstruction ? `${emergency.immediateInstruction} ` : ""}${INTAKE_EMERGENCY_INSTRUCTION}` } : {}),
    };
  }

  /**
   * The plan's next question for this call as its record stands (nextQuestionLine of nextStepFromFacts). Only for a
   * speech-to-speech shop's call (see nextQuestionForCall).
   */
  async planNextQuestion(call: CallRecord, config: BusinessConfig, toolEvents?: ReadonlyArray<Pick<ToolEvent, "tool" | "result" | "metadata">>): Promise<string | undefined> {
    const step = await this.planNextStep(call, config, toolEvents);
    const emergency = call.emergency?.emergency === true;
    // Walk 12 lab call (Dec 1): an emergency with its name, number and place taken got no next step from triage_call,
    // and the voice went back to its normal script ("Do you have pets?"). Name the goodbye instead.
    if (!step && emergency) return `Everything for the emergency is taken. Say next, word for word: "${EMERGENCY_GOODBYE_LINE}"`;
    return nextQuestionLine(step);
  }

  /** The plan's next step for this call as its record stands (what planNextQuestion words). */
  async planNextStep(call: CallRecord, config: BusinessConfig, toolEvents?: ReadonlyArray<Pick<ToolEvent, "tool" | "result" | "metadata">>): Promise<PlanStep | null> {
    const events = toolEvents ?? await this.store.listToolEvents(call.id).catch(() => []);
    const booked = Boolean(await this.store.getBookingForCall(call.id).catch(() => null));
    return nextStepFromFacts(config, askedQuestions(call.fields, config), {
      fields: call.fields, toolEvents: events, emergency: call.emergency?.emergency === true, lifeSafety: call.emergency?.severity === "life_safety", booked,
    });
  }

  /** What a pipeline call's next_question waits for: the plan step that line quotes (expectsForLine). */
  async expectsForLine(providerCallId: string, line: string): Promise<PlanExpects> {
    const call = await this.store.getCallByProviderId(providerCallId).catch(() => null);
    if (!call) return "free";
    const config = await this.store.getConfig(call.tenantId);
    return expectsForLine(line, config, askedQuestions(call.fields, config));
  }

  /**
   * A pipeline call's goals as its record stands (voice/pipeline-goal.ts): what is still missing, why, what is known.
   * Undefined for an unknown call or one that is not a pipeline call (the Telnyx assistant's answers never carry it).
   */
  async pipelineGoalsForCall(providerCallId: string, owner: string | null): Promise<PipelineGoals | undefined> {
    const call = await this.store.getCallByProviderId(providerCallId).catch(() => null);
    if (!call || !isPipelineCall(call)) return undefined;
    const config = await this.store.getConfig(call.tenantId);
    const [toolEvents, booking] = await Promise.all([
      this.store.listToolEvents(call.id).catch(() => []),
      this.store.getBookingForCall(call.id).catch(() => null),
    ]);
    return pipelineGoals({ config, call, questions: askedQuestions(call.fields, config), toolEvents, booking, owner });
  }

  /**
   * Finalizes a call whose end was reported by the custom voice pipeline. Idempotent without a webhook claim: under
   * the call's lock it runs only while the call has no end, so a retry after a failure part-way finishes the job, and
   * a repeat after success changes nothing, and one after a blind closure repairs the record. Null when the call is
   * unknown or already ended.
   */
  async finalizeReported(input: CallSummaryInput): Promise<CallRecord | null> {
    const before = await this.store.getCallByProviderId(input.providerCallId);
    if (!before || before.tenantId !== input.tenantId) return null;
    // Closed blind, or taken over by the fallback, before this report came: the record is only repaired from it
    // (nobody is alerted or texted twice, and no second follow-up is made).
    if (before.endedAt !== null) return isRepairable(before) ? this.finalizeFromProviderHistory(input, { mode: "repair" }) : null;
    // Two reports at once pay for one summary: the second waits for the first's (or goes without it).
    const summary = await claimOnce(this.store, this.clock, {
      providerCallId: input.providerCallId, key: "pipeline:summary", staleMs: 30_000, waitMs: this.#summaryTimeoutMs + 1_000,
      run: () => this.callSummary(input), fallback: async () => null,
    });
    const call = await this.store.withLock(`call:${input.providerCallId}`, async () => {
      const current = await this.store.getCallByProviderId(input.providerCallId);
      if (!current || current.tenantId !== input.tenantId || current.endedAt !== null) return null;
      return this.finalizeClaimed(input, null, true, summary);
    });
    if (call) {
      await this.#usageAlerts.check(call.tenantId);
      await this.runAfterCall(call, "finished");
    }
    return call;
  }

  /**
   * The pipeline's stream dropped and the TeXML fallback took the call: a live pipeline call is closed now with no
   * follow-up of its own (the fallback's record holds it) and PIPELINE_FALLBACK_FLAG, so its later end report only
   * repairs the record. "has_follow_up" when the call already ended with its own callback task (the fallback then makes
   * none), "closed" when this closed it, "none" when there is no such call.
   */
  async takeOverForFallback(tenantId: string, providerCallId: string): Promise<"closed" | "has_follow_up" | "ended" | "none"> {
    return this.store.withLock(`call:${providerCallId}`, async () => {
      const current = await this.store.getCallByProviderId(providerCallId);
      if (!current || current.tenantId !== tenantId || !isPipelineCall(current)) return "none";
      if (current.endedAt !== null || current.outcome !== "in_progress") {
        if (current.qualityFlags.includes(PIPELINE_FALLBACK_FLAG)) return "closed";
        return await this.store.getCallbackTaskForCall(current.id) ? "has_follow_up" : "ended";
      }
      const now = this.clock.now().toISOString();
      await this.store.saveCall({ ...current, endedAt: now, outcome: "handoff_queued", qualityFlags: [...new Set([...current.qualityFlags, PIPELINE_FALLBACK_FLAG])], updatedAt: now });
      return "closed";
    });
  }

  /**
   * The plan's next question for a live speech-to-speech call by its provider id, for a tool's answer; undefined when
   * the call is unknown or on the standard voice (whose tool answers carry no plan question).
   */
  async nextQuestionForCall(providerCallId: string): Promise<string | undefined> {
    const call = await this.store.getCallByProviderId(providerCallId).catch(() => null);
    if (!call || !this.#followsPlan(call)) return undefined;
    return this.planNextQuestion(call, await this.store.getConfig(call.tenantId));
  }

  /** What save_intake's answer tells the model to do next, or null when the call should just carry on. */
  private nextStepAfterIntake(input: { steps: ReturnType<typeof callSteps>; missing: string[]; emergency: boolean; humanRequested: boolean; toolEvents: ToolEvent[]; booked: boolean; addressChanged: boolean }): string | null {
    if (!bookingMayContinue(input)) return null;
    // The category never holds up a booking; everything else the caller must give does.
    if (input.missing.some((item) => item !== "service_category")) return null;
    const ran = (tool: string) => input.toolEvents.filter((event) => event.tool === tool && event.result === "success");
    if (input.steps.askAddress && input.steps.checkServiceArea) {
      const coverage = ran("coverage.check");
      // A corrected address was never checked: the earlier result was for another place.
      if (coverage.length === 0 || input.addressChanged) return NEXT_STEP_CHECK_AREA;
      if (coverage[coverage.length - 1]!.metadata?.status !== "covered") return null;
    }
    return NEXT_STEP_CHECK_TIMES;
  }

  async checkAvailability(input: {
    tenantId: string;
    providerCallId: string;
    windowStart: string;
    windowEnd: string;
    signal?: AbortSignal | undefined;
  }): Promise<{ slots: AvailabilitySlot[]; status: "available" | "pending" | "invalid_window"; message: string; spokenSummary: string | null; timezone: string }> {
    const signal = input.signal;
    signal?.throwIfAborted();
    const config = await this.store.getConfig(input.tenantId);
    const call = await this.ensureCall(input.tenantId, input.providerCallId, "unknown", this.clock.now().toISOString());
    if (!callSteps(config).offerTimes) return { slots: [], status: "pending", message: TIMES_OFF_MESSAGE, spokenSummary: null, timezone: config.timezone };
    if (call.emergency?.emergency) return { slots: [], status: "pending", message: "Emergency escalation is active. Do not offer appointments; the owner has been alerted.", spokenSummary: null, timezone: config.timezone };
    // Checked and not covered: no times (walk 12: "outside our service area", then three times offered).
    if (await this.outsideCheckedArea(call, config)) return { slots: [], status: "pending", message: OUTSIDE_AREA_TIMES_MESSAGE, spokenSummary: null, timezone: config.timezone };
    // The model has no clock: its window starts at the time the call began, which is in the past a minute into the
    // call. A window that began earlier today and is still open starts now instead of being refused (a real call
    // burned its two availability checks on a start two minutes old, then could not offer a time at all).
    // One clock reading for both: a start clamped to "now" must not be a millisecond in the past when validated.
    const windowNow = this.clock.now();
    const windowStart = startNoEarlierThanNow(input.windowStart, input.windowEnd, windowNow);
    const windowError = validateAvailabilityWindow(windowStart, input.windowEnd, windowNow);
    if (windowError) {
      return {
        slots: [],
        status: "invalid_window",
        message: `${windowError} Recalculate the window from the authoritative current date and call check_availability again. Do not offer a time yet.`,
        spokenSummary: null,
        timezone: config.timezone,
      };
    }
    const started = this.clock.now();
    try {
      const slots = await withRetry(
        () => this.calendar.listAvailableSlots({
          tenantId: input.tenantId,
          windowStart,
          windowEnd: input.windowEnd,
          durationMinutes: config.defaultServiceDurationMinutes,
          timezone: config.timezone,
          bookableHours: config.bookableHours,
          minimumLeadTimeMinutes: config.minimumLeadTimeMinutes,
          now: this.clock.now().toISOString(),
          daysOff: config.daysOff,
        }, { signal }).then((found) => found.filter((slot) => !slotTouchesDayOff(new Date(slot.start), new Date(slot.end), config.timezone, config.daysOff))),
        // Both tries plus the backoff (2 x 1.7 s + 0.1 s) end before the 4 s tool deadline, so a slow calendar
        // still gets the take-a-message answer below instead of the deadline's wrap-up result.
        { attempts: 2, baseDelayMs: 50, maxDelayMs: 100, timeoutMs: AVAILABILITY_TRY_TIMEOUT_MS, shouldRetry: () => !signal?.aborted },
      );
      // Slots offered after the deadline were never heard by the caller: book_slot must not accept them.
      signal?.throwIfAborted();
      const spokenSummary = slots.length > 0 ? formatSpokenSlots(slots, config.timezone, this.clock.now()) : null;
      await this.audit(call, "calendar.availability", started, "success", { count: slots.length, offeredStarts: slots.map((slot) => slot.start) }, null);
      return slots.length > 0
        ? { slots, status: "available", message: "Read spokenSummary exactly once, then ask the caller to choose one of these exact slots.", spokenSummary, timezone: config.timezone }
        : { slots: [], status: "pending", message: NO_SLOTS_MESSAGE, spokenSummary: null, timezone: config.timezone };
    } catch (error) {
      signal?.throwIfAborted();
      await this.audit(call, "calendar.availability", started, "failed", {}, redactError(error));
      return { slots: [], status: "pending", message: CALENDAR_UNAVAILABLE_MESSAGE, spokenSummary: null, timezone: config.timezone };
    }
  }

  /** The shop checks its area and the latest check of this call's address said it is outside, or no area is set. */
  private async outsideCheckedArea(call: CallRecord, config: BusinessConfig): Promise<boolean> {
    const steps = callSteps(config);
    if (!steps.askAddress || !steps.checkServiceArea) return false;
    const checks = (await this.store.listToolEvents(call.id).catch(() => [])).filter((event) => event.tool === "coverage.check" && event.result === "success");
    const status = checks.at(-1)?.metadata?.status;
    return status === "outside" || status === "unconfigured";
  }

  async checkServiceArea(input: {
    tenantId: string;
    providerCallId: string;
    address: string;
  }): Promise<{ status: "covered" | "outside" | "unconfigured" | "incomplete"; message: string; next_question?: string }> {
    const config = await this.store.getConfig(input.tenantId);
    const call = await this.ensureCall(input.tenantId, input.providerCallId, "unknown", this.clock.now().toISOString());
    const started = this.clock.now();
    const result = evaluateServiceArea(input.address, config);
    const pushTimes = result.status === "covered" && Boolean(call.fields.callerName?.trim()) && bookingMayContinue({
      steps: callSteps(config), emergency: call.emergency?.emergency === true, humanRequested: call.fields.humanRequested === true,
      booked: Boolean(await this.store.getBookingForCall(call.id)), toolEvents: await this.store.listToolEvents(call.id).catch(() => []),
    });
    await this.audit(call, "coverage.check", started, "success", { status: result.status, matched: Boolean(result.matchedTerm) }, null);
    const speechToSpeech = this.#followsPlan(call);
    // Speech-to-speech: what comes next is the plan's next step (the shop's own questions before any time, "Ask every
    // caller"). The standard voice: a covered address names the first of the shop's questions still unanswered
    // instead of pushing open times past it.
    const nextQuestion = speechToSpeech && result.status !== "incomplete" ? await this.planNextQuestion(call, config) : undefined;
    const answered = new Set((call.fields.extraAnswers ?? []).map((item) => item.question));
    const ownQuestion = speechToSpeech
      ? undefined
      : call.emergency?.emergency || call.fields.humanRequested ? undefined : askedQuestions(call.fields, config).find((question) => !answered.has(question));
    const planOwn = nextQuestion !== undefined && askedQuestions(call.fields, config).some((question) => nextQuestion.includes(`"${question}"`));
    const next = nextQuestion
      ? ` Next, ${nextQuestion.replace(/^Ask the caller next, in these words:/, "ask the caller in these words:")}${planOwn ? " Ask the shop's questions before any time." : ""}`
      : ownQuestion ? ` Next, ask the caller in these words: "${ownQuestion}" Ask the shop's questions before any time.` : null;
    const message = result.status === "covered"
      ? `The address is inside the owner-configured service area. Continue intake.${next ?? (pushTimes ? " Once the name and callback number are saved, call check_availability in the same turn; never say you will check without calling it." : "")}`
      : result.status === "unconfigured"
        ? "The owner has not configured a service area. Do not promise service or book; queue owner confirmation."
        : result.status === "incomplete"
          ? "The address is incomplete. Ask the caller what city it is in, then check the service area again."
          : "The address is not inside the owner-configured service area. Do not promise service or book; queue owner confirmation.";
    return { status: result.status, message, ...(nextQuestion ? { next_question: nextQuestion } : {}) };
  }

  async triageCall(input: {
    tenantId: string;
    providerCallId: string;
    fromNumber: string;
    callerName?: string;
    problemDescription: string;
    llmScore?: number;
    llmReason?: string;
    /** The caller asked for it to be urgent (triage_call's urgent_requested). */
    urgentRequested?: boolean;
    /** The voice model's own severity and reason (lean voice and lab triage_call). */
    severity?: "routine" | "urgent" | "emergency";
    severityReason?: string;
  }): Promise<{ severity: "routine" | "urgent" | "life_safety"; emergency: boolean; instruction: string; spoken_tip: string | null; next_question?: string }> {
    const started = this.clock.now();
    const config = await this.store.getConfig(input.tenantId);
    const decision = triageEmergency(input.problemDescription, config, input.llmScore, input.llmReason, { urgentRequested: input.urgentRequested === true, ...(input.severity ? { severity: input.severity } : {}), ...(input.severityReason ? { severityReason: input.severityReason } : {}) });
    if (decision.emergency) {
      await this.queueHumanHandoff({
        tenantId: input.tenantId,
        providerCallId: input.providerCallId,
        fromNumber: input.fromNumber,
        ...(input.callerName === undefined ? {} : { callerName: input.callerName }),
        problemDescription: input.problemDescription,
        urgent: decision,
      });
    }
    const triaged = await this.store.getCallByProviderId(input.providerCallId).catch(() => null);
    if (triaged?.tenantId === input.tenantId) await this.checkpoint(triaged, "call.triage", started, { severity: decision.severity, emergency: decision.emergency });
    // The question that comes next, so the voice never ends its turn on "Got it." (Nov 30 walk call). On the
    // speech-to-speech voice it is the plan's (in an emergency: the name, number and where they are, after the safety
    // words in the instruction); the standard voice gets the name on a routine call, as it always has.
    const known = triaged?.tenantId === input.tenantId ? triaged : null;
    const nextQuestion = !known ? undefined : this.#followsPlan(known)
      ? await this.planNextQuestion({
        ...known,
        fields: { ...known.fields, callerName: known.fields.callerName?.trim() ? known.fields.callerName : input.callerName?.trim() || null },
        emergency: decision.emergency ? mergeEmergencyDecision(known.emergency, decision) : known.emergency,
      }, config)
      : decision.emergency ? undefined : nextQuestionLine(firstMissingAsk(config, askedQuestions(known.fields, config), [
        ...(known.fields.callerName?.trim() || input.callerName?.trim() ? [] : ["caller_name"]),
      ]));
    return {
      severity: decision.severity,
      emergency: decision.emergency,
      instruction: decision.immediateInstruction
        ?? (decision.emergency ? "Stop booking and transfer or queue the owner now." : "Continue the normal intake flow."),
      // The only words here the voice may say to the caller as they are (null when there is nothing to say).
      spoken_tip: decision.spokenTip ?? null,
      ...(nextQuestion ? { next_question: nextQuestion } : {}),
    };
  }

  /**
   * The voice gave the safety instruction (leave the building, call 911 or the gas utility) on words the triage did not
   * catch: the call becomes life-safety and the owner gets the emergency alert, as if triage had found it. Idempotent:
   * the alert goes once per call (see queueHumanHandoffClaimed). `problem` fills an empty problem only.
   */
  async raiseSafetyAlert(input: { tenantId: string; providerCallId: string; fromNumber: string; problem?: string | null }): Promise<{ emergency: true; severity: "life_safety" }> {
    const started = this.clock.now();
    const existing = await this.store.getCallByProviderId(input.providerCallId).catch(() => null);
    const problem = input.problem?.trim() && !existing?.fields.problemDescription.trim() ? input.problem.trim() : undefined;
    await this.queueHumanHandoff({
      tenantId: input.tenantId,
      providerCallId: input.providerCallId,
      fromNumber: input.fromNumber,
      ...(problem ? { problemDescription: problem } : {}),
      urgent: VOICE_SAFETY_DECISION,
      reason: "emergency",
    });
    const call = await this.store.getCallByProviderId(input.providerCallId).catch(() => null);
    if (call?.tenantId === input.tenantId) await this.checkpoint(call, "call.triage", started, { severity: "life_safety", emergency: true, source: "voice_safety" });
    return { emergency: true, severity: "life_safety" };
  }

  async bookConfirmedSlot(input: {
    tenantId: string;
    providerCallId: string;
    slotStart: string;
    callerName: string;
    callbackNumber: string;
    /** Absent only for a shop that takes no address ("What Otto does on a call"). */
    address?: string | undefined;
    serviceCategory: string;
    problemDescription: string;
    explicitConfirmation: boolean;
    diagnosticFeeAccepted: boolean;
    /** The voice tool deadline: nothing is written once it fires, except the truth about a calendar write already sent. */
    signal?: AbortSignal | undefined;
  }): Promise<{ status: "confirmed" | "pending" | "conflict" | "unknown"; message: string }> {
    input.signal?.throwIfAborted();
    await this.ensureCall(input.tenantId, input.providerCallId, input.callbackNumber, this.clock.now().toISOString());
    return this.store.withLock(`call:${input.providerCallId}`, () => this.bookConfirmedSlotClaimed(input));
  }

  /**
   * Idempotent on call + slot once a booking is attempted (calendar write or owner-confirmation queue). The write
   * is claimed in the ledger before its side effect, so only one worker performs it; a late or repeated
   * book_slot for the same slot returns the first result and writes nothing, so it can never double-book.
   * Validation refusals are not stored, so the caller can still confirm and try again.
   */
  private async bookConfirmedSlotClaimed(input: Parameters<CallService["bookConfirmedSlot"]>[0]): Promise<BookSlotResult> {
    const key = toolResultKey("book_slot", input.providerCallId, Number.isFinite(Date.parse(input.slotStart)) ? new Date(input.slotStart).toISOString() : input.slotStart);
    const finished = await this.store.getToolResult(input.providerCallId, key);
    if (finished?.status === "done") return finished.result as BookSlotResult;
    const config = await this.store.getConfig(input.tenantId);
    let call = await this.store.getCallByProviderId(input.providerCallId);
    if (!call || call.tenantId !== input.tenantId) throw new Error("Call no longer exists in this shop");
    const steps = callSteps(config);
    // The shop switched booking off: nothing is saved as a requested time and nothing reaches the calendar.
    if (!steps.offerTimes) return { status: "pending", message: TIMES_OFF_MESSAGE };
    const address = input.address?.trim() ? input.address : null;
    // Already booked on this call (the model asking again, maybe for another time): one short, final line.
    const booked = await this.store.getBookingForCall(call.id);
    if (booked?.status === "confirmed" && booked.requestedStart) {
      // Another time asked for after the booking (even after the call ended) still reaches the owner's call page.
      if (Date.parse(booked.requestedStart) !== Date.parse(input.slotStart)) await this.refuseSlot(call, input.slotStart, config);
      return { status: "confirmed", message: `Already booked for ${formatLocalDateTime(booked.requestedStart, config.timezone)}. Do not book again.` };
    }
    // The call is over (it ended): a late book_slot books nothing, whatever the model does. Checked under the call lock
    // with the write below, so nothing slips in between.
    if (call.endedAt) {
      await this.refuseSlot(call, input.slotStart, config);
      return { status: "pending", message: CALL_CLOSING_MESSAGE };
    }
    // Once per call: a time already put in (waiting for the owner, or being checked) keeps its place; a different
    // time books nothing new. There is no on-call change: the owner sorts out any change on the callback.
    if (booked && booked.status !== "conflict" && booked.requestedStart && Date.parse(booked.requestedStart) !== Date.parse(input.slotStart)) {
      await this.refuseSlot(call, input.slotStart, config);
      return { status: "pending", message: `That time is already in: ${formatLocalDateTime(booked.requestedStart, config.timezone)}. Do not book again; the owner will sort out any change when they call.` };
    }
    input.signal?.throwIfAborted();
    call = {
      ...call,
      fields: {
        ...call.fields,
        callerName: input.callerName,
        callbackNumber: isAllowedCustomerNumber(input.callbackNumber) ? input.callbackNumber : call.fields.callbackNumber,
        address: address ?? call.fields.address,
        serviceCategory: input.serviceCategory,
        serviceCategoryConfidence: 1,
        problemDescription: input.problemDescription,
        requestedStart: call.fields.requestedStart,
        explicitSlotConfirmation: false,
        diagnosticFeeAccepted: input.diagnosticFeeAccepted,
      },
      updatedAt: this.clock.now().toISOString(),
    };
    await this.store.saveCall(call);
    const emergency = mergeEmergencyDecision(call.emergency, triageEmergency(input.problemDescription, config));
    if (call.fields.humanRequested || emergency.emergency) {
      if (emergency.emergency) {
        await this.queueHumanHandoffClaimed({
          tenantId: input.tenantId,
          providerCallId: input.providerCallId,
          fromNumber: input.callbackNumber,
          callerName: input.callerName,
          problemDescription: input.problemDescription,
          urgent: emergency,
        });
      }
      return { status: "pending", message: emergency.emergency ? "This is an emergency. Do not book it; follow the safety instruction and transfer or queue the owner now." : "A human callback was requested. Do not book automatically." };
    }
    if (!input.explicitConfirmation) return { status: "pending", message: "Do not book until the caller explicitly confirms the offered slot." };
    if (!isAllowedCustomerNumber(input.callbackNumber)) return { status: "pending", message: "The callback number is not confirmed. Queue owner follow-up instead of booking." };
    if (!isConfiguredServiceCategory(input.serviceCategory, config)) return { status: "pending", message: "The requested service is not an owner-approved category. Queue owner confirmation." };
    if (steps.askAddress && !address) return { status: "pending", message: "The service address is missing. Ask for it, then book again." };
    if (steps.checkServiceArea && !isInServiceArea(address, config)) return { status: "pending", message: "The address may be outside the service area. Queue owner confirmation." };
    const slotStart = Date.parse(input.slotStart);
    if (!Number.isFinite(slotStart) || slotStart < this.clock.now().getTime()) {
      return { status: "pending", message: "That time is invalid or in the past. Do not save or promise it; check current availability again." };
    }
    // Belt and braces on top of "offered on this call": the slot must still be inside the shop's hours and,
    // allowing for the few minutes the call has run since the offer, its notice period.
    const slotEnd = new Date(slotStart + config.defaultServiceDurationMinutes * 60_000);
    const noticeFloor = this.clock.now().getTime() + (config.minimumLeadTimeMinutes - OFFER_GRACE_MINUTES) * 60_000;
    // Team shops offer each teammate's own hours, so any enabled teammate's hours count.
    const hoursToCheck = [config.bookableHours, ...(config.schedulingCalendars ?? []).filter((member) => member.enabled).map((member) => member.hours)];
    // A day off is closed for everyone, like a time outside the hours.
    if (!hoursToCheck.some((hours) => slotWithinBookableHours(new Date(slotStart), slotEnd, config.timezone, hours)) || slotStart < noticeFloor
      || slotTouchesDayOff(new Date(slotStart), slotEnd, config.timezone, config.daysOff)) {
      return { status: "pending", message: "That time is outside the shop's hours or notice. Do not promise it; offer a returned slot or take a message." };
    }
    const availabilityEvents = (await this.store.listToolEvents(call.id))
      .filter((event) => event.tool === "calendar.availability" && event.result === "success")
      .sort((left, right) => Date.parse(right.completedAt) - Date.parse(left.completedAt));
    const offeredStarts = Array.isArray(availabilityEvents[0]?.metadata.offeredStarts)
      ? availabilityEvents[0]!.metadata.offeredStarts.filter((value): value is string => typeof value === "string")
      : [];
    const wasOffered = offeredStarts.some((offered) => Date.parse(offered) === slotStart);
    if (!wasOffered) {
      return { status: "pending", message: "That time was not in the latest verified availability result. Check availability again and offer only returned slots." };
    }
    call = {
      ...call,
      fields: { ...call.fields, requestedStart: input.slotStart, explicitSlotConfirmation: input.explicitConfirmation },
      updatedAt: this.clock.now().toISOString(),
    };
    input.signal?.throwIfAborted();
    await this.store.saveCall(call);
    // The owner's fee question is never skipped. With "Give your prices" off Otto can't read the fee, so nothing is
    // booked on the call: the time waits for the owner's OK, as it does for a shop with no fee saved.
    const gate = feeGate(config);
    if (gate === "owner") {
      await this.queuePendingBooking(call, input.slotStart, config, FEE_NOT_READ_REASON);
      return { status: "pending", message: "The requested time is saved for the owner to confirm. Do not say it is booked and never state a fee: say the owner will confirm the time." };
    }
    const feeRequired = gate === "ask";
    if (feeRequired && config.priceSnippets.length === 0) {
      await this.queuePendingBooking(call, input.slotStart, config, "No owner-approved diagnostic fee is configured");
      return { status: "pending", message: "No owner-approved diagnostic fee is configured. Queue owner confirmation instead of booking." };
    }
    if (feeRequired && !input.diagnosticFeeAccepted) {
      await this.queuePendingBooking(call, input.slotStart, config, "Diagnostic fee was not explicitly accepted");
      return { status: "pending", message: "Do not book until the caller explicitly accepts the owner-approved diagnostic fee." };
    }
    // Only the claim winner performs the write below; everyone else gets its result.
    const prior = await this.claimToolWrite<BookSlotResult>(input.providerCallId, key, input.signal);
    if (prior) return prior.result;
    const complete = async (result: BookSlotResult) => {
      await this.store.completeToolResult(input.providerCallId, key, result, this.clock.now().toISOString());
      return result;
    };
    let booking: BookingRecord;
    try {
      if (config.bookingMode === "confirm") {
        await this.queuePendingBooking(call, input.slotStart, config, "Owner confirmation mode is active");
        await this.ensureCallbackTask(call, config, "Confirm requested appointment", false);
        return await complete({ status: "pending", message: "The requested time is saved for owner confirmation. Do not say it is booked." });
      }
      booking = await this.#booking.book({
        tenantId: input.tenantId,
        callId: call.id,
        providerCallId: input.providerCallId,
        requestedStart: input.slotStart,
        durationMinutes: config.defaultServiceDurationMinutes,
        callerName: input.callerName,
        callbackNumber: input.callbackNumber,
        address: address ?? NO_ADDRESS_PLACE,
        problemDescription: input.problemDescription,
      }, { signal: input.signal });
    } catch (error) {
      // Nothing was written (an abort after dispatch returns an "unknown" booking instead of throwing).
      await this.store.releaseToolResult(input.providerCallId, key).catch(() => undefined);
      throw error;
    }
    const message = booking.status === "confirmed"
      ? `The appointment is confirmed for ${formatLocalDateTime(booking.requestedStart!, config.timezone)}.`
      : booking.status === "conflict"
        ? "That time is no longer available. Do not promise it; offer another slot or queue owner follow-up."
        : "The calendar result could not be confirmed. Tell the caller the owner will follow up.";
    const result: BookSlotResult = { status: booking.status === "checking" ? "pending" : booking.status, message };
    if (booking.status === "pending" || booking.status === "checking") {
      // Nothing reached the calendar, so a retry may try again.
      await this.store.releaseToolResult(input.providerCallId, key).catch(() => undefined);
    } else {
      // A calendar write was attempted: record the outcome even past the deadline, so a write that landed late
      // is reported truthfully next time and never repeated.
      await complete(result);
    }
    if (booking.status === "confirmed" && booking.writeVerifiedAt) {
      await this.completeCallbackTask(call.id, "verified_booking");
    }
    return result;
  }

  /**
   * book_slot refused a time (already in, or the call is over): the time is remembered so finalization never books
   * it, and the owner still hears it. With nothing in yet it stays the call's wanted time ("Wants ..." in the text,
   * "Asked for" on the call page); next to a time already in it goes in fields.alsoAskedFor ("Also asked about ...").
   * A time saved after the owner's text went out sends no second text: the call page and card show it.
   */
  private async refuseSlot(call: CallRecord, slotStart: string, config: BusinessConfig): Promise<void> {
    const ms = Date.parse(slotStart);
    if (!Number.isFinite(ms)) return;
    const iso = new Date(ms).toISOString();
    const refused = await this.refusedSlots(call.tenantId, call.providerCallId);
    if (!refused.includes(iso)) await this.store.saveIntegrationSecret(call.tenantId, "voice", refusedKey(call.providerCallId), JSON.stringify([...refused, iso]));
    const booked = await this.store.getBookingForCall(call.id);
    const fields = { ...call.fields };
    if (!booked && !fields.requestedStart) {
      fields.requestedStart = iso;
    } else if ((!fields.requestedStart || Date.parse(fields.requestedStart) !== ms) && !(fields.alsoAskedFor ?? []).includes(iso)) {
      fields.alsoAskedFor = [...(fields.alsoAskedFor ?? []), iso];
    }
    await this.store.saveCall({ ...call, fields, updatedAt: this.clock.now().toISOString() });
  }

  private async refusedSlots(tenantId: string, providerCallId: string): Promise<string[]> {
    try {
      const parsed = JSON.parse(await this.store.getIntegrationSecret(tenantId, "voice", refusedKey(providerCallId)) ?? "[]") as unknown;
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch {
      return [];
    }
  }

  async queueHumanHandoff(input: {
    tenantId: string;
    providerCallId: string;
    fromNumber: string;
    callerName?: string;
    problemDescription?: string;
    urgent?: EmergencyDecision;
    /** Why request_human was called; only labels the call-path checkpoint. */
    reason?: "explicit_request" | "emergency";
    /** The caller's own words asking for the owner: the alert quotes them while there's no problem yet. */
    callerQuote?: string;
  }): Promise<{ status: "handoff_queued"; transferAvailable: boolean; message: string }> {
    await this.ensureCall(input.tenantId, input.providerCallId, input.fromNumber, this.clock.now().toISOString());
    return this.store.withLock(`call:${input.providerCallId}`, () => this.queueHumanHandoffClaimed(input));
  }

  private async queueHumanHandoffClaimed(input: Parameters<CallService["queueHumanHandoff"]>[0]): Promise<{ status: "handoff_queued"; transferAvailable: boolean; message: string }> {
    const config = await this.store.getConfig(input.tenantId);
    const existing = await this.store.getCallByProviderId(input.providerCallId);
    if (!existing || existing.tenantId !== input.tenantId) throw new Error("Call no longer exists in this shop");
    const now = this.clock.now().toISOString();
    const call: CallRecord = {
      // A person or an emergency was requested: never leave the call excluded as spam.
      ...withoutSpamMark(existing),
      fromNumber: existing.fromNumber === "unknown" && isAllowedCustomerNumber(input.fromNumber) ? input.fromNumber : existing.fromNumber,
      fields: {
        ...existing.fields,
        callerName: input.callerName ?? existing.fields.callerName,
        // Speech-to-speech: only a number the caller confirmed. The caller ID stays on the call (fromNumber), which every
        // alert, text and page falls back to, and the plan still asks for the callback number after the name, in an
        // emergency too. The standard voice takes the caller ID as the number, as it always has.
        callbackNumber: isAllowedCustomerNumber(existing.fields.callbackNumber ?? "")
          ? existing.fields.callbackNumber
          : !this.#followsPlan(existing) && isAllowedCustomerNumber(input.fromNumber) ? input.fromNumber : null,
        problemDescription: input.problemDescription ?? existing.fields.problemDescription,
        humanRequested: true,
      },
      emergency: input.urgent ? mergeEmergencyDecision(existing.emergency, input.urgent) : existing.emergency,
      outcome: "handoff_queued",
      updatedAt: now,
    };
    await this.store.saveCall(call);
    await this.ensureCallbackTask(call, config, input.urgent ? `Urgent ${input.urgent.severity} call` : "Caller requested a human", true);
    // One alert per call, sent at once: a later one only when it is more pressing (the caller asked for the owner,
    // then said they smell gas). The owner never gets the same alert twice: each copy has its own key, so a retry after
    // a failure part-way through queues only the copies still missing.
    const kind = ownerAlertKind(call);
    const keyBase = `${LIVE_ALERT_PREFIX}:${call.id}:${kind}`;
    const alerts = await this.liveAlerts(call.id);
    const queued = new Set(alerts.map((alert) => alert.idempotencyKey));
    // The text copies go last, so when every one is queued the alert is complete.
    const complete = config.ownerNotificationRefs.length > 0 && config.ownerNotificationRefs.every((ref) => queued.has(`${keyBase}:sms:${ref}`));
    if (OWNER_ALERT_RANK[kind] >= OWNER_ALERT_RANK[liveAlertKind(alerts)] && !complete) {
      const link = await this.ownerCallLink(call);
      const handoffBody = ownerCallSms({
        call,
        callerQuote: input.callerQuote ?? null,
        wants: this.wantsLine(call.fields.requestedStart, config.timezone),
        link,
      });
      await this.enqueueOwnerCopies(call, config, call.fields.requestedStart, async () => ({ body: handoffBody, update: false, link }), true, keyBase, true);
      for (const destinationRef of config.ownerNotificationRefs) {
        await this.store.enqueueNotification({
          id: randomUUID(),
          tenantId: call.tenantId,
          callId: call.id,
          channel: "sms",
          destinationRef,
          body: handoffBody,
          priority: "high",
          state: "pending",
          attempts: 0,
          nextAttemptAt: now,
          idempotencyKey: `${keyBase}:sms:${destinationRef}`,
          providerReceipt: null,
          lastError: null,
          createdAt: now,
          sentAt: null,
        });
      }
    }
    await this.checkpoint(call, "call.handoff", this.clock.now(), { reason: input.reason ?? (input.urgent ? "emergency" : "explicit_request") });
    // Provider-native transfer is intentionally disabled until the server can
    // authorize the exact destination and call-control action itself.
    const transferAvailable = false;
    return {
      status: "handoff_queued",
      transferAvailable,
      message: "An immediate owner alert was queued. Tell the caller the owner will call back; do not promise an exact time.",
    };
  }

  async finalize(input: CallSummaryInput): Promise<CallRecord> {
    const claimed = await this.store.claimWebhook(input.webhookEventId);
    if (!claimed) {
      const duplicate = await this.store.getCallByProviderId(input.providerCallId);
      if (!duplicate) throw new Error("Duplicate final webhook refers to a deleted or unknown call");
      return duplicate;
    }
    // The summary is written before the call's lock is taken: a slow model never holds up anything else on the call.
    const summary = await this.callSummary(input);
    const call = await this.store.withLock(`call:${input.providerCallId}`, () => this.finalizeClaimed(input, null, true, summary));
    // Usage only changes when a call finalizes, so this is where the minutes alert is checked.
    // A missed check (crash between the two) is caught by the next finalized call.
    await this.#usageAlerts.check(call.tenantId);
    await this.runAfterCall(call, "finished");
    return call;
  }

  /**
   * The end-of-call callback never arrived, so finish the call from the provider's conversation history through
   * the same path the callback takes. Needs no webhook claim: under the call's lock it runs only while the call
   * still needs it, so a callback that landed first (or a second replica) makes this a no-op.
   * - "recover": the call never got an end. Everything happens as if the callback had arrived.
   * - "repair": the call was already closed blind (BLIND_CLOSURE_FLAG). Only the stored record is repaired:
   *   no owner alert, no text to the caller, no calendar write.
   * Returns null when there was nothing to do.
   */
  async finalizeFromProviderHistory(input: CallSummaryInput, options: { mode: "recover" | "repair" }): Promise<CallRecord | null> {
    // A recovered call alerts the owner, so it gets a summary; a repair alerts no one and writes none.
    const summary = options.mode === "recover" ? await this.callSummary(input) : null;
    const call = await this.store.withLock(`call:${input.providerCallId}`, async () => {
      const current = await this.store.getCallByProviderId(input.providerCallId);
      if (!current || current.tenantId !== input.tenantId) return null;
      const needsIt = options.mode === "recover" ? current.endedAt === null : isRepairable(current);
      // A backfill repairs days-old records: it never alerts anyone, not even about an emergency it uncovers.
      return needsIt ? this.finalizeClaimed(input, PROVIDER_HISTORY_FLAG, options.mode === "recover", summary) : null;
    });
    // A repair tells the owner nothing new; the next finalized call checks usage.
    if (call && options.mode === "recover") {
      await this.#usageAlerts.check(call.tenantId);
      await this.runAfterCall(call, "finished");
    }
    // A repaired record may now show "don't call me" in the caller's words: kept, and no call back is started.
    if (call && options.mode === "repair") await this.runAfterCall(call, "repaired");
    return call;
  }

  /**
   * The provider says this call is over, though its final payload has not arrived. One call-path checkpoint, so
   * the owner's screen stops showing the call as live while the record is still being fetched.
   */
  async noteProviderCallEnded(providerCallId: string): Promise<void> {
    await this.store.withLock(`call:${providerCallId}`, async () => {
      const call = await this.store.getCallByProviderId(providerCallId);
      if (!call || call.endedAt !== null) return;
      if ((await this.store.listToolEvents(call.id)).some((event) => event.tool === "call.end")) return;
      await this.checkpoint(call, "call.end", this.clock.now(), {});
    });
  }

  /**
   * The call's summary for the owner's text and email (domain/call-summary.ts), from the call as it ends: null when
   * there is no summarizer, the call says nothing to sum up, it is spam, or the model fails or takes too long.
   */
  private async callSummary(input: CallSummaryInput): Promise<string | null> {
    const summarize = this.#summarize;
    if (!summarize) return null;
    const controller = new AbortController();
    try {
      const existing = await this.store.getCallByProviderId(input.providerCallId);
      if (existing && (existing.tenantId !== input.tenantId || existing.endedAt)) return null;
      // A call back whose content has no effect (verdict pending, or a machine): nothing is summarized.
      if (existing && isQuietChaseCall(existing)) return null;
      const config = await this.store.getConfig(input.tenantId);
      const saved = existing?.fields ?? EMPTY_FIELDS;
      // As finalizeClaimed merges them: the transcript's opening words never replace a problem saved during the call.
      const fields = mergeCollectedFields(saved, { ...input.fields, problemDescription: input.problemFromTranscript && saved.problemDescription.trim() ? "" : input.fields.problemDescription });
      const transcript = input.transcript?.trim() ? input.transcript : existing?.transcript ?? null;
      const emergency = mergeEmergencyDecision(existing?.emergency ?? null,
        triageEmergency([fields.problemDescription, callerSpeech(transcript)].filter(Boolean).join("\n"), config, input.llmEmergencyScore, input.llmEmergencyReason));
      // Spam exactly as finalizeClaimed decides it: no owner alert goes out, so no summary is written.
      const spamExcluded = !emergency.emergency && !fields.humanRequested && !existing?.qualityFlags.includes(SPAM_REFUSED)
        && (existing?.billingDisposition === "spam_excluded" || (input.isSpam === true && callSteps(config).screenSalesCalls));
      if (spamExcluded) return null;
      const facts = callSummaryFacts({ config, fields, transcript, emergency, wants: this.wantsLine(fields.requestedStart, config.timezone) });
      if (!hasSomethingToSummarize(facts)) return null;
      const timer = setTimeout(() => controller.abort(), this.#summaryTimeoutMs);
      try {
        return cleanCallSummary(await withTimeout(summarize({ tenantId: input.tenantId, messages: callSummaryMessages(facts), signal: controller.signal }), this.#summaryTimeoutMs));
      } finally {
        clearTimeout(timer);
      }
    } catch {
      controller.abort();
      return null;
    }
  }

  private async finalizeClaimed(input: CallSummaryInput, provenance: string | null = null, alertNewEmergency = true, summary: string | null = null): Promise<CallRecord> {
    if (await this.store.isProviderCallDeleted(input.providerCallId)) throw new Error("Provider call was deleted and cannot be recreated");
    const existing = await this.store.getCallByProviderId(input.providerCallId);
    if (existing && existing.tenantId !== input.tenantId) throw new Error("Provider call belongs to a different tenant");
    // Otto's call back that reached a machine, or ended before the verdict: closed with nothing from its content.
    if (existing && isQuietChaseCall(existing)) return this.closeQuietChaseCall(existing, input.endedAt ?? null, input.durationSeconds ?? null);
    const config = await this.store.getConfig(input.tenantId);
    // Already closed blind: the owner was alerted and the caller texted then. This pass only repairs the record.
    // Taken over by the pipeline fallback: the same, and the fallback's record holds the one follow-up.
    const takenOver = existing?.qualityFlags.includes(PIPELINE_FALLBACK_FLAG) === true;
    const repair = takenOver || existing?.qualityFlags.some((flag) => flag === BLIND_CLOSURE_FLAG || flag === REPAIRED_BLIND_FLAG) === true;
    // Where the record came from survives a later pass: a late real callback keeps the proof recovery ran.
    const provenanceFlags = [...new Set([
      ...(provenance ? [provenance] : []),
      ...(existing?.qualityFlags.includes(PROVIDER_HISTORY_FLAG) ? [PROVIDER_HISTORY_FLAG] : []),
      ...(repair && !takenOver ? [REPAIRED_BLIND_FLAG] : []),
      // A pipeline call stays one after it ends.
      ...(isPipelineCall(existing) ? [PIPELINE_CALL_FLAG] : []),
      // So does Otto's call back (Chase): never chased itself, never a plan call.
      ...(existing?.qualityFlags.includes(CHASE_CALL_FLAG) ? [CHASE_CALL_FLAG] : []),
      // A call back that reached voicemail (machine detection, after Otto started): no task, no owner alert.
      ...(existing?.qualityFlags.includes(CHASE_VOICEMAIL_FLAG) ? [CHASE_VOICEMAIL_FLAG] : []),
      ...(takenOver ? [PIPELINE_FALLBACK_FLAG] : []),
    ])];
    let call = existing ?? await this.createCall(input.tenantId, input.providerCallId, input.fromNumber, input.startedAt, false);
    // Until the callback task and owner alerts are queued, the stored call keeps its old end and flags: a pass that
    // fails part-way leaves the call unfinished, so recovery (or a backfill) runs it again. Every step is idempotent.
    const priorEndedAt = call.endedAt;
    const priorFlags = call.qualityFlags;
    const saveUnfinished = (record: CallRecord): Promise<void> => this.store.saveCall({ ...record, endedAt: priorEndedAt, qualityFlags: priorFlags });
    // A callback number the model wrote its own way ("941-555-0110", "same number") must never replace the number
    // that called: keep it only when it is a real number, in the one form every screen and text can use.
    const steps = callSteps(config);
    // The shop's own questions: answers the provider's history shows (by position, against the list this call
    // started with) fill in only the questions no mid-call save answered. A saved answer is never replaced.
    const savedAnswers = new Set((call.fields.extraAnswers ?? []).map((item) => item.question));
    const slotAnswers = input.extraAnswerSlots
      ? pairExtraAnswers(askedQuestions(call.fields, config), input.extraAnswerSlots).filter((item) => !savedAnswers.has(item.question))
      : [];
    const fields = mergeCollectedFields(call.fields, {
      ...input.fields,
      // The caller's opening words from the transcript fill an empty problem only: a problem saved during the call (the
      // server's capture, a save_intake) is never replaced by them.
      problemDescription: input.problemFromTranscript && call.fields.problemDescription.trim() ? "" : input.fields.problemDescription,
      callbackNumber: normalizeCustomerNumber(input.fields.callbackNumber),
      ...(slotAnswers.length > 0 || input.fields.extraAnswers ? { extraAnswers: mergeExtraAnswers(slotAnswers, input.fields.extraAnswers) } : {}),
    });
    if (summary) fields.summary = summary;
    // Triage what the caller said, never the assistant's own screening questions.
    const rawSafetyText = [fields.problemDescription, callerSpeech(input.transcript ?? call.transcript)].filter(Boolean).join("\n");
    const emergency = mergeEmergencyDecision(
      call.emergency,
      triageEmergency(rawSafetyText, config, input.llmEmergencyScore, input.llmEmergencyReason),
    );
    // An emergency, a request for a person, or a refused spam mark is never dropped as spam, whatever the classifier said.
    const spamExcluded = !emergency.emergency
      && !fields.humanRequested
      && !call.qualityFlags.includes(SPAM_REFUSED)
      // A shop that switched "End sales calls" off hears about every caller: only a mark made while it was on counts.
      && (call.billingDisposition === "spam_excluded" || (input.isSpam === true && steps.screenSalesCalls));
    call = {
      ...call,
      fromNumber: call.fromNumber === "unknown" && isAllowedCustomerNumber(input.fromNumber) ? input.fromNumber : call.fromNumber,
      startedAt: earlierIso(call.startedAt, input.startedAt),
      // A blind closure stamped the time it gave up, not the time the call ended.
      endedAt: call.endedAt && !repair ? laterIso(call.endedAt, input.endedAt) : input.endedAt,
      durationSeconds: Math.max(call.durationSeconds ?? 0, input.durationSeconds ?? 0) || null,
      fields,
      emergency,
      transcript: input.transcript?.trim() ? input.transcript : call.transcript,
      recordingUrl: input.recordingUrl ?? call.recordingUrl,
      consentState: input.consentState === "unknown" ? call.consentState : input.consentState,
      // Otto's call back (Chase) is never one of the plan's calls.
      billingDisposition: spamExcluded ? "spam_excluded" : call.qualityFlags.includes(CHASE_CALL_FLAG) ? "not_billable" : "billable",
      qualityFlags: [],
      updatedAt: this.clock.now().toISOString(),
    };
    if (spamExcluded) {
      call = { ...call, outcome: "ignored_spam", qualityFlags: ["spam_excluded", ...provenanceFlags], updatedAt: this.clock.now().toISOString() };
      await this.store.saveCall(call);
      return call;
    }
    await saveUnfinished(call);
    const customerPhone = call.fields.callbackNumber ?? call.fromNumber;
    if (isAllowedCustomerNumber(customerPhone)) {
      await this.store.upsertCustomer({
        id: randomUUID(),
        tenantId: call.tenantId,
        phone: customerPhone,
        name: call.fields.callerName,
        address: call.fields.address,
        lastCallId: call.id,
        createdAt: call.createdAt,
        updatedAt: call.updatedAt,
      });
    }

    let booking = await this.store.getBookingForCall(call.id);
    // A time book_slot refused (already in, or after the call ended) is never booked here: only accepted ones are.
    const refused = call.fields.requestedStart && (await this.refusedSlots(call.tenantId, call.providerCallId)).some((iso) => Date.parse(iso) === Date.parse(call.fields.requestedStart!));
    const latestOffered = call.fields.requestedStart
      ? await this.wasLatestOffered(call.id, call.fields.requestedStart)
      : false;
    const requestedMs = Date.parse(call.fields.requestedStart ?? "");
    const onDayOff = Number.isFinite(requestedMs)
      && slotTouchesDayOff(new Date(requestedMs), new Date(requestedMs + config.defaultServiceDurationMinutes * 60_000), config.timezone, config.daysOff);
    const gate = feeGate(config);
    const canAttemptDirectBooking = config.bookingMode === "direct"
      && steps.offerTimes
      && !emergency.emergency
      && !call.fields.humanRequested
      && Boolean(call.fields.requestedStart)
      && Date.parse(call.fields.requestedStart ?? "") >= this.clock.now().getTime()
      // Set as a day off after the offer (mid-call): the owner confirms instead.
      && !onDayOff
      && latestOffered
      && call.fields.explicitSlotConfirmation
      // The fee question on with prices off ("owner"): never booked from here either; the owner confirms.
      && (gate === "none" || (gate === "ask" && config.priceSnippets.length > 0 && call.fields.diagnosticFeeAccepted))
      && Boolean(call.fields.callerName?.trim())
      && isAllowedCustomerNumber(call.fields.callbackNumber ?? call.fromNumber)
      && (!steps.askAddress || Boolean(call.fields.address?.trim()))
      && (!steps.checkServiceArea || isInServiceArea(call.fields.address, config))
      && isConfiguredServiceCategory(call.fields.serviceCategory, config)
      && Boolean(call.fields.problemDescription.trim());
    if (!booking && canAttemptDirectBooking && !repair && !refused) {
      booking = await this.#booking.book({
        tenantId: input.tenantId,
        callId: call.id,
        providerCallId: input.providerCallId,
        requestedStart: call.fields.requestedStart!,
        durationMinutes: config.defaultServiceDurationMinutes,
        callerName: call.fields.callerName ?? "Caller",
        callbackNumber: call.fields.callbackNumber ?? call.fromNumber,
        address: call.fields.address ?? (steps.askAddress ? "Address not confirmed" : NO_ADDRESS_PLACE),
        problemDescription: call.fields.problemDescription,
      });
    } else if (!booking && steps.offerTimes && call.fields.requestedStart && call.fields.explicitSlotConfirmation && !emergency.emergency) {
      booking = await this.queuePendingBooking(call, call.fields.requestedStart, config,
        config.bookingMode === "confirm" ? "Owner confirmation mode is active"
          // A repair never writes to the calendar: the owner confirms the time the caller asked for.
          : repair && canAttemptDirectBooking ? "Recovered after the call; confirm the time with the caller"
            : onDayOff ? "That day is set as a day off; confirm a time with the caller"
            : gate === "owner" ? FEE_NOT_READ_REASON
            : "Booking requirements were incomplete");
    }

    let confirmationQueued = false;
    // Otto's call back (Chase) never texts the caller: the shop's texting campaign covers owner notifications only.
    const callerTexts = config.customerSmsEnabled && !provenanceFlags.includes(CHASE_CALL_FLAG);
    if (booking?.status === "confirmed" && callerTexts) {
      // A repair never texts the caller: it only counts a confirmation that already went out.
      const confirmation = repair
        ? (await this.store.listNotifications(call.id)).find((item) => item.idempotencyKey === `customer-confirmation:${call.id}`)?.id ?? null
        : await this.enqueueCustomerConfirmation(call, booking, config);
      confirmationQueued = confirmation !== null;
      if (confirmation && booking.confirmationNotificationId !== confirmation) {
        booking = { ...booking, confirmationNotificationId: confirmation, updatedAt: this.clock.now().toISOString() };
        await this.store.saveBooking(booking);
      }
    }
    const qualityFlags = call.fields.humanRequested || emergency.emergency
      ? this.handoffQualityFlags(call, config)
      : this.bookingQualityFlags(call, booking, callerTexts === config.customerSmsEnabled ? config : { ...config, customerSmsEnabled: false }, confirmationQueued);
    if (booking) {
      booking = { ...booking, verificationFailures: qualityFlags, updatedAt: this.clock.now().toISOString() };
      await this.store.saveBooking(booking);
    }
    const outcome = call.fields.humanRequested || emergency.emergency
      ? "handoff_queued"
      : booking?.status === "confirmed" && qualityFlags.length === 0
        ? "booked"
        : "pending_confirmation";
    // Where the record came from is kept on the call only: it is not a gap the owner has to resolve.
    call = { ...call, outcome, qualityFlags: [...qualityFlags, ...provenanceFlags], updatedAt: this.clock.now().toISOString() };
    await saveUnfinished(call);
    const chaseVoicemail = provenanceFlags.includes(CHASE_VOICEMAIL_FLAG);
    if (takenOver || chaseVoicemail) {
      // No follow-up here: the fallback's record has it (or it was Otto's call back reaching voicemail).
    } else if (outcome !== "booked") {
      await this.ensureCallbackTask(
        call,
        config,
        emergency.emergency ? `Urgent ${emergency.severity} call` : qualityFlags.length > 0 ? `Resolve: ${qualityFlags.join(", ")}` : "Confirm requested service",
        emergency.emergency || call.fields.humanRequested,
      );
    } else {
      await this.completeCallbackTask(call.id, "verified_booking");
    }
    if (!repair && !chaseVoicemail) await this.enqueueOwnerNotifications(call, booking?.requestedStart ?? call.fields.requestedStart, config);
    // The blind closure only sent "call dropped". An emergency the transcript now shows still reaches the owner once.
    else if (alertNewEmergency && emergency.emergency && existing?.emergency?.emergency !== true) {
      await this.enqueueOwnerNotifications(call, booking?.requestedStart ?? call.fields.requestedStart, config, "repair-emergency");
    }
    await this.store.saveCall(call);
    return call;
  }

  /**
   * The last resort, for a call the provider has nothing on: 35 minutes with no end-of-call payload and no
   * conversation history to rebuild it from (see CallRecovery, which runs first and keeps the transcript).
   */
  async recoverStaleCalls(tenantId: string, staleAfterMs = 35 * 60_000, lastChance?: (call: CallRecord) => Promise<boolean>): Promise<number> {
    const config = await this.store.getConfig(tenantId);
    const cutoff = this.clock.now().getTime() - staleAfterMs;
    const candidates = (await this.store.listCalls(tenantId, 200))
      .filter((call) => call.outcome === "in_progress" && Date.parse(call.updatedAt) <= cutoff);
    let recovered = 0;
    for (const candidate of candidates) {
      // One more look at the provider's history first: a call it still has is finished properly, never closed blind.
      // Not for a pipeline call: Telnyx keeps no assistant conversation for it.
      if (lastChance && !isPipelineCall(candidate) && await lastChance(candidate).catch(() => false)) continue;
      const closed = await this.store.withLock(`call:${candidate.providerCallId}`, async (): Promise<CallRecord | null> => {
        const current = await this.store.getCall(candidate.id);
        if (!current || current.outcome !== "in_progress") return null;
        const emergency = triageEmergency(current.fields.problemDescription, config);
        const now = this.clock.now().toISOString();
        const call: CallRecord = {
          ...current,
          endedAt: now,
          emergency,
          outcome: "handoff_queued",
          billingDisposition: "not_billable",
          qualityFlags: [BLIND_CLOSURE_FLAG, ...(isPipelineCall(current) ? [PIPELINE_CALL_FLAG] : []), ...(current.qualityFlags.includes(CHASE_CALL_FLAG) ? [CHASE_CALL_FLAG] : []), ...(current.qualityFlags.includes(CHASE_VOICEMAIL_FLAG) ? [CHASE_VOICEMAIL_FLAG] : [])],
          updatedAt: now,
        };
        // Otto's call back that reached a machine, or never got its verdict: closed with nothing from its content.
        if (isQuietChaseCall(current)) {
          recovered += 1;
          return this.closeQuietChaseCall(current, now, null);
        }
        await this.store.saveCall(call);
        await this.ensureCallbackTask(call, config, "Provider call ended without a final payload", emergency.emergency);
        const callerNumber = call.fields.callbackNumber ?? call.fromNumber;
        // Otto's call back (Chase) never texts the caller.
        if (config.customerSmsEnabled && !current.qualityFlags.includes(CHASE_CALL_FLAG) && isAllowedCustomerNumber(callerNumber)) {
          await this.store.enqueueNotification({
            id: randomUUID(), tenantId: call.tenantId, callId: call.id, channel: "sms", destinationRef: `tel:${callerNumber}`,
            body: `${config.businessName}: We may have been disconnected. Your request was saved and the owner will follow up. Reply STOP to opt out.`,
            priority: "normal", state: "pending", attempts: 0, nextAttemptAt: now,
            idempotencyKey: `missed-call-text:${call.id}`, providerReceipt: null, lastError: null, createdAt: now, sentAt: null,
          });
        }
        await this.enqueueOwnerNotifications(call, call.fields.requestedStart, config, "recovery-summary");
        recovered += 1;
        return call;
      });
      // A dropped call may be called back (Chase).
      if (closed) await this.runAfterCall(closed, "finished");
    }
    return recovered;
  }

  /** The afterCall hook (Chase), never in the way of the call: a failure is swallowed. */
  private async runAfterCall(call: CallRecord, how: "finished" | "repaired"): Promise<void> {
    if (!this.#afterCall) return;
    await this.#afterCall(call, how).catch(() => undefined);
  }

  private async queuePendingBooking(call: CallRecord, requestedStart: string, config: BusinessConfig, reason: string): Promise<BookingRecord> {
    const existing = await this.store.getBookingForCall(call.id);
    if (existing?.status === "confirmed" || existing?.status === "unknown") return existing;
    const start = new Date(requestedStart);
    const end = Number.isNaN(start.getTime()) ? null : new Date(start.getTime() + config.defaultServiceDurationMinutes * 60_000).toISOString();
    const now = this.clock.now().toISOString();
    const booking: BookingRecord = {
      id: existing?.id ?? randomUUID(), tenantId: call.tenantId, callId: call.id,
      requestedStart, requestedEnd: end, status: "pending", providerEventId: null,
      writeVerifiedAt: null, confirmationNotificationId: null,
      verificationFailures: ["system_write_not_verified"], failureReason: reason,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    await this.store.saveBooking(booking);
    return booking;
  }

  private bookingQualityFlags(call: CallRecord, booking: BookingRecord | null, config: BusinessConfig, confirmationQueued: boolean): string[] {
    const flags: string[] = [];
    if (!call.transcript?.trim()) flags.push("transcript_missing");
    if (!call.recordingUrl && callRecordingOn(config)) flags.push("recording_missing");
    if (!call.fields.callerName?.trim()) flags.push("caller_name_missing");
    if (!isAllowedCustomerNumber(call.fields.callbackNumber ?? call.fromNumber)) flags.push("callback_number_invalid");
    // "What Otto does on a call": a step the shop switched off is never a gap in the call.
    const steps = callSteps(config);
    if (steps.askAddress && !call.fields.address?.trim()) flags.push("service_address_missing");
    if (!call.fields.problemDescription.trim()) flags.push("problem_description_missing");
    if (!call.fields.serviceCategory?.trim()) flags.push("service_category_missing");
    // Also while Otto gives no prices and so can't read the fee: the caller never said yes to it, so the owner asks.
    if (steps.offerTimes && feeGate(config) !== "none" && !call.fields.diagnosticFeeAccepted) flags.push("diagnostic_fee_not_accepted");
    // Out of the area (or no area set): the owner confirms coverage first, so no time was taken.
    if (steps.askAddress && steps.checkServiceArea && call.fields.address?.trim() && !isInServiceArea(call.fields.address, config)) flags.push("outside_service_area");
    // Only once a time was taken: a calendar write that was not read back, or a time waiting on the owner. A call with
    // no time taken (the caller didn't pick one, or was out of the area) never wrote anything (walk 12 flagged one).
    if (steps.offerTimes && booking && (booking.status !== "confirmed" || !booking.writeVerifiedAt)) flags.push("system_write_not_verified");
    if (steps.offerTimes && booking?.status === "confirmed" && config.customerSmsEnabled && !confirmationQueued) flags.push("customer_confirmation_not_queued");
    return [...new Set(flags)];
  }

  private handoffQualityFlags(call: CallRecord, config: BusinessConfig): string[] {
    const flags: string[] = [];
    if (!call.transcript?.trim()) flags.push("transcript_missing");
    if (!call.recordingUrl && callRecordingOn(config)) flags.push("recording_missing");
    if (!isAllowedCustomerNumber(call.fields.callbackNumber ?? call.fromNumber)) flags.push("callback_number_invalid");
    if (!call.fields.problemDescription.trim()) flags.push("problem_description_missing");
    // Walk 12 round 2: urgent and emergency alerts carry the out-of-area line too, so the owner knows before calling.
    const steps = callSteps(config);
    if (steps.askAddress && steps.checkServiceArea && call.fields.address?.trim() && !isInServiceArea(call.fields.address, config)) flags.push("outside_service_area");
    return flags;
  }

  private async enqueueCustomerConfirmation(call: CallRecord, booking: BookingRecord, config: BusinessConfig): Promise<string | null> {
    const number = call.fields.callbackNumber ?? call.fromNumber;
    if (!isAllowedCustomerNumber(number) || !booking.requestedStart || booking.status !== "confirmed") return null;
    const existing = (await this.store.listNotifications(call.id)).find((item) => item.idempotencyKey === `customer-confirmation:${call.id}`);
    if (existing) return existing.id;
    const now = this.clock.now().toISOString();
    const id = randomUUID();
    const queued = await this.store.enqueueNotification({
      id, tenantId: call.tenantId, callId: call.id, channel: "sms", destinationRef: `tel:${number}`,
      body: `${config.businessName}: Your service visit is confirmed for ${formatLocalDateTime(booking.requestedStart, config.timezone)}. Reply to this message or call the business if anything changes. Reply STOP to opt out.`,
      priority: "normal", state: "pending", attempts: 0, nextAttemptAt: now,
      idempotencyKey: `customer-confirmation:${call.id}`, providerReceipt: null, lastError: null, createdAt: now, sentAt: null,
    });
    return queued ? id : null;
  }

  private async ensureCallbackTask(call: CallRecord, config: BusinessConfig, reason: string, highPriority: boolean): Promise<CallbackTask | null> {
    const ownerRef = config.ownerNotificationRefs[0] ?? "shop-owner";
    const existing = await this.store.getCallbackTaskForCall(call.id);
    if (existing?.status === "completed") return existing;
    const now = this.clock.now();
    const proposedDue = new Date(now.getTime() + (highPriority ? 5 : 30) * 60_000).toISOString();
    const dueAt = existing && Date.parse(existing.dueAt) < Date.parse(proposedDue) ? existing.dueAt : proposedDue;
    const status = existing?.status === "snoozed" && !highPriority && Date.parse(existing.dueAt) > now.getTime() ? "snoozed" : "open";
    const task: CallbackTask = {
      id: existing?.id ?? randomUUID(), tenantId: call.tenantId, callId: call.id, ownerRef,
      reason, priority: highPriority || existing?.priority === "high" ? "high" : "normal",
      status,
      dueAt,
      completedAt: null, completionSource: null,
      // The owner's "Call back later" stays only while the follow-up stays put off.
      ownerOutcome: status === "snoozed" ? existing?.ownerOutcome ?? null : null, bookedFor: null,
      createdAt: existing?.createdAt ?? now.toISOString(), updatedAt: now.toISOString(),
    };
    await this.store.saveCallbackTask(task);
    return task;
  }

  private async completeCallbackTask(callId: string, source: "verified_booking"): Promise<void> {
    const existing = await this.store.getCallbackTaskForCall(callId);
    if (!existing || existing.status === "completed" || existing.status === "cancelled") return;
    const now = this.clock.now().toISOString();
    await this.store.saveCallbackTask({
      ...existing,
      status: "completed",
      completedAt: now,
      completionSource: source,
      // A verified booking speaks for itself: no owner choice is left on it.
      ownerOutcome: null,
      bookedFor: null,
      updatedAt: now,
    });
  }

  private async enqueueOwnerNotifications(
    call: CallRecord,
    proposedTime: string | null,
    config: BusinessConfig,
    keyPrefix = "call-summary",
  ): Promise<void> {
    if (call.billingDisposition === "spam_excluded") return;
    const safetyAlert = call.emergency?.emergency === true
      || call.outcome === "handoff_queued"
      || call.outcome === "failed"
      || keyPrefix === "recovery-summary";
    const now = this.clock.now().toISOString();
    const when = proposedTime ?? call.fields.requestedStart;
    // A verified booking reads "Booked - Maria, tomorrow 10am"; anything else says what the caller wants.
    const booked = call.outcome === "booked" && when && !Number.isNaN(Date.parse(when)) ? shortWhen(when, this.clock.now(), config.timezone) : null;
    const wants = this.wantsLine(when, config.timezone);
    // One call, one text: a phone, inbox or device that got the call's strongest alert during the call gets only
    // what's new at its end, or nothing; one that didn't (its copy failed, it got only an earlier, milder alert, or it
    // was added since) gets the full text. A call that turned out more pressing than its alert (the transcript shows a
    // gas smell) gets the full text everywhere.
    const alerts = await this.liveAlerts(call.id);
    const toldKind = liveAlertKind(alerts);
    const escalated = OWNER_ALERT_RANK[ownerAlertKind(call)] > OWNER_ALERT_RANK[toldKind];
    // An email's words are the ones it has always carried (see emailAlertWords), not its HTML or its longer text.
    const told = alerts.map((alert) => alert.channel === "email" ? emailAlertWords(alert.body) : alert.body).join("\n");
    const news = alerts.length > 0 && !escalated ? ownerCallNews({ call, booked, wants, told }) : null;
    let link: Promise<string> | null = null;
    const toldOn = (keySuffix: string) => alerts.some((alert) => alert.idempotencyKey === `${LIVE_ALERT_PREFIX}:${call.id}:${toldKind}${keySuffix}`
      // An alert queued before its key named its kind (before 11-30) reads as the ask for the owner (see liveAlertKind).
      || (toldKind === "owner" && alert.idempotencyKey === `${LIVE_ALERT_PREFIX}:${call.id}${keySuffix}`));
    const copyFor = async (keySuffix: string): Promise<OwnerCopy> => {
      if (escalated || !toldOn(keySuffix)) {
        const url = await (link ??= this.ownerCallLink(call));
        return { body: ownerCallSms({ call, booked, wants, alsoAsked: this.alsoAskedLine(call.fields, config.timezone), link: url }), update: false, link: url };
      }
      if (!news) return null;
      const url = await (link ??= this.ownerCallLink(call));
      return { body: ownerCallUpdateSms({ call, news, toldKind, link: url }), update: true, link: url };
    };
    // An emergency's follow-up (where it is, say) is as pressing as its alert.
    const high = call.emergency?.emergency === true;
    // Phones with call alerts on hear about every lead; email and texts follow the instant-alerts switch for routine ones.
    const routineAllowed = safetyAlert || config.ownerRealtimeSmsEnabled;
    await this.enqueueOwnerCopies(call, config, when, copyFor, high, `${keyPrefix}:${call.id}`, routineAllowed);
    if (!routineAllowed) return;
    for (const destinationRef of config.ownerNotificationRefs) {
      const copy = await copyFor(`:sms:${destinationRef}`);
      if (!copy) continue;
      const body = copy.body;
      const notification: OutboxNotification = {
        id: randomUUID(),
        tenantId: call.tenantId,
        callId: call.id,
        channel: "sms",
        destinationRef,
        body,
        priority: high ? "high" : "normal",
        state: "pending",
        attempts: 0,
        nextAttemptAt: now,
        idempotencyKey: `${keyPrefix}:${call.id}:sms:${destinationRef}`,
        providerReceipt: null,
        lastError: null,
        createdAt: now,
        sentAt: null,
      };
      await this.store.enqueueNotification(notification);
    }
  }

  /**
   * The owner text's words, by email too: texts can't reach an owner before carrier approval (or one who never
   * opted in), so email is how every lead still reaches them. Only for owner-app shops with email configured.
   */
  private async enqueueOwnerCopies(call: CallRecord, config: BusinessConfig, when: string | null, copyFor: (keySuffix: string) => Promise<OwnerCopy>, high: boolean, keyBase: string, emailAllowed: boolean): Promise<void> {
    const now = this.clock.now().toISOString();
    // Backup for emergencies: a shop with an agreed backup starts waiting for the owner (nothing for other shops).
    // Never in the way of the owner's own alerts below. First, so the owner's alert call already knows it can offer "press 1".
    if (call.emergency?.emergency === true) await new EmergencyBackup(this.store, this.clock).start(call).catch(() => false);
    // Urgent or life-safety: ring the owner's mobile too, once per call (the handoff alert and the summary share it).
    if (this.#urgentCallAvailable && call.emergency?.emergency === true
      && await this.store.getOwnerAccountByTenant(call.tenantId)
      // TCPA: automated calls only with the owner's recorded consent for this mobile (signup or Settings; 9 stops it).
      && await hasOwnerCallConsent(this.store, call.tenantId, await this.store.getIntegrationSecret(call.tenantId, "notifications", "owner-primary"))) {
      const config = await this.store.getConfig(call.tenantId);
      const speech = urgentCallSpeech(call, this.wantsLine(call.fields.requestedStart, config.timezone));
      await this.store.enqueueNotification(urgentOwnerCallNotification({ tenantId: call.tenantId, callId: call.id, speech, now }));
    }
    const push = anyPush(this.#push) && await pushDeviceCount(this.store, call.tenantId, this.#push, this.clock.now()) > 0 ? await copyFor(":push") : null;
    if (push) {
      // A follow-up sits beside the urgent alert on the lock screen instead of replacing it.
      // A life-safety call says so on the phone app's lock screen ("Emergency call - call now"), with no caller details.
      const message = ownerCallPushMessage(push.body, call.id, high, push.update ? `call-update:${call.id}` : undefined, call.emergency?.severity === "life_safety");
      await this.store.enqueueNotification(ownerPushNotification({ tenantId: call.tenantId, callId: call.id, message, keyBase, now }));
    }
    if (!this.#ownerEmailAvailable || !emailAllowed) return;
    const account = await this.store.getOwnerAccountByTenant(call.tenantId);
    const email = account?.email ? await copyFor(":email") : null;
    if (!account?.email || !email) return;
    const baseUrl = this.publicBaseUrl.replace(/\/$/, "");
    await this.store.enqueueNotification(ownerCallEmailNotification({
      tenantId: call.tenantId, callId: call.id, email: account.email, smsBody: email.body,
      settingsUrl: `${baseUrl}/app/settings`, high, keyBase, now,
      call, shop: config.businessName, timeZone: config.timezone, baseUrl, link: email.link, update: email.update, when,
    }));
  }

  /** The link in an owner text about this call: the short call-back page (see ownerCallLink). */
  private ownerCallLink(call: Pick<CallRecord, "id" | "tenantId">): Promise<string> {
    return ownerCallLink(this.store, { publicBaseUrl: this.publicBaseUrl, tenantId: call.tenantId, callId: call.id, now: this.clock.now() });
  }

  /** The alerts already sent for this call while it was live (text, email and push; not the spoken call). */
  private async liveAlerts(callId: string): Promise<OutboxNotification[]> {
    return (await this.store.listNotifications(callId)).filter((item) => item.channel !== "voice" && item.idempotencyKey.startsWith(`${LIVE_ALERT_PREFIX}:${callId}:`));
  }

  /** "Wants someone today", or the time the caller asked for: "Wants Tue, Nov 24, 9:00 AM". */
  /** "Also asked about Mon 10am": the first other time book_slot refused on the call (refuseSlot), else null. */
  private alsoAskedLine(fields: CollectedCallFields, timeZone: string): string | null {
    const first = (fields.alsoAskedFor ?? []).find((iso) => Number.isFinite(Date.parse(iso)));
    return first ? `Also asked about ${shortWhen(first, this.clock.now(), timeZone)}` : null;
  }

  private wantsLine(requested: string | null, timeZone: string): string | null {
    if (!requested || Number.isNaN(Date.parse(requested))) return null;
    const day = (value: Date) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
    if (day(new Date(requested)) === day(this.clock.now())) return "Wants someone today";
    return `Wants ${shortWhen(requested, this.clock.now(), timeZone)}`;
  }

  /**
   * The end of a call back whose content has no effect (a machine, or no verdict before it ended): the record is
   * closed with its times only. Nothing from what was said: no fields, transcript, triage, task, booking, alert or
   * text. Called under the call's lock.
   */
  private async closeQuietChaseCall(current: CallRecord, endedAt: string | null, durationSeconds: number | null): Promise<CallRecord> {
    const now = this.clock.now().toISOString();
    const flags = [...new Set([...current.qualityFlags.filter((flag) => flag !== CHASE_VERDICT_PENDING_FLAG), CHASE_VOICEMAIL_FLAG])];
    const closed: CallRecord = { ...current, endedAt: current.endedAt ?? endedAt ?? now, durationSeconds: current.durationSeconds ?? durationSeconds, outcome: "pending_confirmation", billingDisposition: "not_billable", qualityFlags: flags, updatedAt: now };
    await this.store.saveCall(closed);
    return closed;
  }

  private async ensureCall(tenantId: string, providerCallId: string, fromNumber: string, startedAt: string): Promise<CallRecord> {
    return this.store.withLock(`call:${providerCallId}`, async () => {
      if (await this.store.isProviderCallDeleted(providerCallId)) throw new Error("Provider call was deleted and cannot be recreated");
      const existing = await this.store.getCallByProviderId(providerCallId);
      if (existing && existing.tenantId !== tenantId) throw new Error("Provider call belongs to a different tenant");
      return existing ?? this.createCall(tenantId, providerCallId, fromNumber, startedAt, false);
    });
  }

  private async createCall(tenantId: string, providerCallId: string, fromNumber: string, startedAt: string, fromNumberVerified: boolean, consentState: CallRecord["consentState"] = "unknown", pipeline = false, chase = false, chasePending = false): Promise<CallRecord> {
    const now = this.clock.now().toISOString();
    // "Ask every caller": the questions as they are now stay with the call, so its answers (sent by position) are
    // paired with the questions that were asked even if the owner edits the list before the call is finished. A
    // config that can't be read keeps no list, and the call falls back to the shop's list when an answer arrives.
    const config = await this.store.getConfig(tenantId).catch(() => null);
    const asked = normalizeCustomQuestions(config?.customQuestions);
    const call: CallRecord = {
      id: randomUUID(),
      tenantId,
      providerCallId,
      fromNumber,
      fromNumberVerified,
      startedAt,
      endedAt: null,
      durationSeconds: null,
      fields: { ...structuredClone(EMPTY_FIELDS), ...(asked.length > 0 ? { askedQuestions: asked } : {}) },
      emergency: null,
      outcome: "in_progress",
      transcript: null,
      recordingUrl: null,
      // Call recordings: whether this call may be recorded, in the same write that creates it (recovery reads it).
      ...(config && (config.callRecordings === true || config.callRecordingsSyncPending === true)
        ? { recordingExpected: true, recordingRetention: config.callRecordings === true ? "keep_90d" as const : "delete_now" as const }
        : {}),
      consentState,
      billingDisposition: "not_billable",
      // Chase: the call back's flag is in its very first write, so no retry or recovery ever sees it unflagged.
      qualityFlags: [...(pipeline ? [PIPELINE_CALL_FLAG] : []), ...(chase ? [CHASE_CALL_FLAG] : []), ...(chase && chasePending ? [CHASE_VERDICT_PENDING_FLAG] : [])],
      createdAt: now,
      updatedAt: now,
    };
    await this.store.saveCall(call);
    // Marks the call as one with a recorded path (older calls have none to show).
    await this.checkpoint(call, "call.start", this.clock.now(), {});
    return call;
  }

  /** A call-path checkpoint. Display only: a failed write must never block a tool reply or an owner alert. */
  private async checkpoint(call: CallRecord, tool: string, started: Date, metadata: Record<string, unknown>): Promise<void> {
    await this.audit(call, tool, started, "success", metadata, null).catch(() => undefined);
  }

  private async audit(
    call: CallRecord,
    tool: string,
    started: Date,
    result: "success" | "failed" | "unknown",
    metadata: Record<string, unknown>,
    error: string | null,
  ): Promise<void> {
    const completed = this.clock.now();
    await this.store.addToolEvent({
      id: randomUUID(),
      tenantId: call.tenantId,
      callId: call.id,
      tool,
      startedAt: started.toISOString(),
      completedAt: completed.toISOString(),
      latencyMs: Math.max(0, completed.getTime() - started.getTime()),
      result,
      metadata,
      redactedError: error,
    });
  }

  private async wasLatestOffered(callId: string, requestedStart: string): Promise<boolean> {
    const latest = (await this.store.listToolEvents(callId))
      .filter((event) => event.tool === "calendar.availability" && event.result === "success")
      .sort((left, right) => Date.parse(right.completedAt) - Date.parse(left.completedAt))[0];
    const offered = Array.isArray(latest?.metadata.offeredStarts)
      ? latest.metadata.offeredStarts.filter((value): value is string => typeof value === "string")
      : [];
    return offered.some((value) => Date.parse(value) === Date.parse(requestedStart));
  }
}

function isConfiguredServiceCategory(value: string | null, config: BusinessConfig): boolean {
  if (!value?.trim()) return false;
  const normalized = value.trim().toLowerCase();
  return config.serviceCategories.some((category) => category.trim().toLowerCase() === normalized);
}

function mergeCollectedFields(existing: CollectedCallFields, incoming: CollectedCallFields): CollectedCallFields {
  const text = (next: string | null, previous: string | null): string | null => next?.trim() ? next : previous;
  return {
    callerName: text(incoming.callerName, existing.callerName),
    companyName: text(incoming.companyName, existing.companyName),
    callbackNumber: text(incoming.callbackNumber, existing.callbackNumber),
    address: text(incoming.address, existing.address),
    serviceCategory: text(incoming.serviceCategory, existing.serviceCategory),
    serviceCategoryConfidence: Math.max(existing.serviceCategoryConfidence, incoming.serviceCategoryConfidence),
    problemDescription: incoming.problemDescription.trim() || existing.problemDescription,
    equipmentDetails: text(incoming.equipmentDetails, existing.equipmentDetails),
    accessNotes: text(incoming.accessNotes, existing.accessNotes),
    requestedStart: text(incoming.requestedStart, existing.requestedStart),
    explicitSlotConfirmation: existing.explicitSlotConfirmation || incoming.explicitSlotConfirmation,
    diagnosticFeeAccepted: existing.diagnosticFeeAccepted || incoming.diagnosticFeeAccepted,
    humanRequested: existing.humanRequested || incoming.humanRequested,
    confidence: Math.max(existing.confidence, incoming.confidence),
    // Only once a caller answered one of the shop's own questions; a call without any keeps no such field.
    ...(existing.extraAnswers?.length || incoming.extraAnswers?.length ? { extraAnswers: mergeExtraAnswers(existing.extraAnswers, incoming.extraAnswers) } : {}),
    // The questions the call started with never change once kept.
    ...(existing.askedQuestions ? { askedQuestions: existing.askedQuestions } : {}),
    // Written once, as the call ends (CallService.callSummary); a later pass keeps it.
    ...(existing.summary ? { summary: existing.summary } : {}),
    // Refused alternate times (refuseSlot): only ever added to.
    ...(existing.alsoAskedFor?.length || incoming.alsoAskedFor?.length ? { alsoAskedFor: [...new Set([...(existing.alsoAskedFor ?? []), ...(incoming.alsoAskedFor ?? [])])] } : {}),
  };
}

function completePartialFields(fields: Partial<CollectedCallFields>): CollectedCallFields {
  return {
    callerName: fields.callerName ?? null,
    companyName: fields.companyName ?? null,
    callbackNumber: fields.callbackNumber ?? null,
    address: fields.address ?? null,
    serviceCategory: fields.serviceCategory ?? null,
    serviceCategoryConfidence: fields.serviceCategoryConfidence ?? 0,
    problemDescription: fields.problemDescription ?? "",
    equipmentDetails: fields.equipmentDetails ?? null,
    accessNotes: fields.accessNotes ?? null,
    requestedStart: fields.requestedStart ?? null,
    explicitSlotConfirmation: fields.explicitSlotConfirmation ?? false,
    diagnosticFeeAccepted: fields.diagnosticFeeAccepted ?? false,
    humanRequested: fields.humanRequested ?? false,
    confidence: fields.confidence ?? 0,
    ...(fields.extraAnswers?.length ? { extraAnswers: fields.extraAnswers } : {}),
  };
}

function earlierIso(left: string, right: string): string {
  return Date.parse(left) <= Date.parse(right) ? left : right;
}

function laterIso(left: string, right: string): string {
  return Date.parse(left) >= Date.parse(right) ? left : right;
}

function mergeEmergencyDecision(existing: EmergencyDecision | null, incoming: EmergencyDecision): EmergencyDecision {
  if (!existing) return incoming;
  const rank = { routine: 0, urgent: 1, life_safety: 2 } as const;
  const strongest = rank[incoming.severity] >= rank[existing.severity] ? incoming : existing;
  return {
    ...strongest,
    emergency: existing.emergency || incoming.emergency,
    score: Math.max(existing.score, incoming.score),
    evidence: [...new Set([...existing.evidence, ...incoming.evidence])],
    immediateInstruction: incoming.immediateInstruction ?? existing.immediateInstruction,
  };
}

/** A window whose start has just passed but whose end is still ahead starts now. Anything else is left for validation. */
export function startNoEarlierThanNow(windowStart: string, windowEnd: string, now: Date): string {
  const start = Date.parse(windowStart);
  const end = Date.parse(windowEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return windowStart;
  // One second of slack so "now" is never itself in the past by the time it is validated.
  return start < now.getTime() && end > now.getTime() + 60_000 ? new Date(now.getTime()).toISOString() : windowStart;
}

function validateAvailabilityWindow(windowStart: string, windowEnd: string, now: Date): string | null {
  const start = Date.parse(windowStart);
  const end = Date.parse(windowEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return "The availability window is invalid.";
  if (start < now.getTime()) return "The availability window starts in the past.";
  if (end - start > 14 * 24 * 60 * 60_000) return "The availability window is longer than 14 days.";
  if (start > now.getTime() + 90 * 24 * 60 * 60_000) return "The availability window starts more than 90 days from now.";
  return null;
}

function isAllowedCustomerNumber(value: string): boolean {
  const match = /^\+1([2-9]\d{2})([2-9]\d{6})$/.exec(value.trim());
  return Boolean(match && match[1] !== "900");
}

/** A US callback number as +1XXXXXXXXXX however it was written ("941-555-0110", "1 (941) 555-0110"); anything else is null. */
function normalizeCustomerNumber(value: string | null): string | null {
  if (!value?.trim()) return null;
  if (isAllowedCustomerNumber(value)) return value.trim();
  // Words around the digits ("call after 5 at...") make it a note, not a number.
  if (/[a-z]/i.test(value)) return null;
  const digits = value.replace(/\D/g, "");
  const candidate = `+1${digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits}`;
  return isAllowedCustomerNumber(candidate) ? candidate : null;
}

function formatLocalDateTime(value: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(value));
}

function formatSpokenSlots(slots: AvailabilitySlot[], timeZone: string, now: Date): string {
  const dateKey = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const date = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", month: "long", day: "numeric" });
  const time = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
  const groups = new Map<string, { label: string; times: string[]; zone: string }>();
  const today = dateKey.format(now);
  for (const slot of slots) {
    const value = new Date(slot.start);
    const key = dateKey.format(value);
    const zone = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" })
      .formatToParts(value)
      .find((part) => part.type === "timeZoneName")?.value ?? timeZone;
    const group = groups.get(key) ?? { label: key === today ? `Today, ${date.format(value)}` : date.format(value), times: [], zone };
    group.times.push(time.format(value));
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group) => `${group.label}: ${new Intl.ListFormat("en-US", { style: "long", type: "disjunction" }).format(group.times)} ${group.zone}`)
    .join("; ");
}

/** Idempotency key for a voice-tool write: tool + provider call + a hash of what makes the write unique. */
export function toolResultKey(tool: string, providerCallId: string, payload: unknown): string {
  return `${tool}:${providerCallId}:${createHash("sha256").update(canonicalJson(payload)).digest("hex")}`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
