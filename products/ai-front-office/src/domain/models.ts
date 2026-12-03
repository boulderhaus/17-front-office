import type { PlanId } from "./plans.js";
import type { CallSteps } from "./call-steps.js";

export type CallOutcome =
  | "in_progress"
  | "booked"
  | "pending_confirmation"
  | "handoff_queued"
  | "ignored_spam"
  | "failed";

export type BookingStatus = "checking" | "confirmed" | "pending" | "conflict" | "unknown";
export type NotificationState =
  | "pending"
  | "sending"
  | "sent"
  | "delivered"
  | "delivery_failed"
  | "delivery_unconfirmed"
  | "retry"
  | "dead"
  /** Never sent and never retried: the channel isn't allowed yet (texts before carrier approval). */
  | "held"
  /** Superseded before sending (e.g. a voicemail fallback once the transcript arrived). */
  | "cancelled";

export interface CollectedCallFields {
  callerName: string | null;
  companyName: string | null;
  callbackNumber: string | null;
  address: string | null;
  serviceCategory: string | null;
  serviceCategoryConfidence: number;
  problemDescription: string;
  equipmentDetails: string | null;
  accessNotes: string | null;
  requestedStart: string | null;
  explicitSlotConfirmation: boolean;
  diagnosticFeeAccepted: boolean;
  humanRequested: boolean;
  confidence: number;
  /** The caller's answers to the shop's own questions ("Ask every caller"), each with the question as it was asked. */
  extraAnswers?: Array<{ question: string; answer: string }>;
  /**
   * The shop's questions, in order, as they were when this call started. Answers arrive by position
   * (extra_answer_1..3) and are paired against this list, so an owner editing questions mid-call never mispairs
   * one. Absent on a call from before the snapshot existed, or for a shop with no questions then.
   */
  askedQuestions?: string[];
  /**
   * One or two short sentences about what the caller wanted, written by a text model when the call ended
   * (domain/call-summary.ts). Absent when none was written (no model, a failure, too slow, or a call from before it).
   */
  summary?: string;
  /**
   * Other times the caller asked for that book_slot refused because a time was already in (UTC ISO, in the order
   * asked). Shown to the owner as "Also asked about ..."; kept apart from the access notes so nothing overwrites it.
   */
  alsoAskedFor?: string[];
}

export interface EmergencyDecision {
  emergency: boolean;
  severity: "routine" | "urgent" | "life_safety";
  score: number;
  evidence: string[];
  immediateInstruction: string | null;
  /** Words the voice may say as they are: the safety direction, or the one tip that fits an urgent hazard. */
  spokenTip?: string | null;
}

export interface CallRecord {
  id: string;
  tenantId: string;
  providerCallId: string;
  fromNumber: string;
  fromNumberVerified: boolean;
  startedAt: string;
  endedAt: string | null;
  durationSeconds: number | null;
  fields: CollectedCallFields;
  emergency: EmergencyDecision | null;
  outcome: CallOutcome;
  transcript: string | null;
  recordingUrl: string | null;
  /**
   * Call recordings: the shop was recording (or a change to it wasn't confirmed yet) when this call started, so the
   * provider may hold audio for it. Set with the call's first write and never cleared (migration 026).
   */
  recordingExpected?: boolean;
  /**
   * What happens to that audio, decided when the call started: "keep_90d" (recordings were on) or "delete_now" (an
   * Off change not yet confirmed by the assistant, so it may still record). Set once, never changed (migration 026).
   */
  recordingRetention?: "keep_90d" | "delete_now";
  consentState: "unknown" | "disclosed" | "declined";
  billingDisposition: "not_billable" | "billable" | "spam_excluded";
  qualityFlags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CustomerRecord {
  id: string;
  tenantId: string;
  phone: string;
  name: string | null;
  address: string | null;
  lastCallId: string;
  createdAt: string;
  updatedAt: string;
}

export interface BookingRecord {
  id: string;
  tenantId: string;
  callId: string;
  requestedStart: string | null;
  requestedEnd: string | null;
  status: BookingStatus;
  providerEventId: string | null;
  writeVerifiedAt: string | null;
  confirmationNotificationId: string | null;
  verificationFailures: string[];
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CallbackTask {
  id: string;
  tenantId: string;
  callId: string;
  ownerRef: string;
  reason: string;
  priority: "normal" | "high";
  status: "open" | "snoozed" | "completed" | "cancelled";
  dueAt: string;
  completedAt: string | null;
  completionSource: "owner" | "verified_booking" | null;
  /**
   * What the owner said happened when they closed or put off the follow-up (Calls "Done", walk 11-30): booked a
   * visit, will call back later, handled with no job, not a fit, or spam. Null for a plain Done (older apps) and
   * for anything the system closed itself.
   */
  ownerOutcome?: OwnerOutcome | null;
  /** With ownerOutcome "booked": the visit time the owner picked, when they picked one. */
  bookedFor?: string | null;
  createdAt: string;
  updatedAt: string;
}

export const OWNER_OUTCOMES = ["booked", "callback_later", "handled", "declined", "spam"] as const;
export type OwnerOutcome = typeof OWNER_OUTCOMES[number];

export interface ToolEvent {
  id: string;
  tenantId: string;
  callId: string;
  tool: string;
  startedAt: string;
  completedAt: string;
  latencyMs: number;
  result: "success" | "failed" | "unknown";
  metadata: Record<string, unknown>;
  redactedError: string | null;
}

export interface OutboxNotification {
  id: string;
  tenantId: string;
  callId: string | null;
  channel: "sms" | "email" | "voice" | "push";
  senderRef?: "default" | "founder";
  destinationRef: string;
  body: string;
  priority: "normal" | "high";
  state: NotificationState;
  attempts: number;
  nextAttemptAt: string;
  idempotencyKey: string;
  providerReceipt: string | null;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface BusinessConfig {
  tenantId: string;
  paused: boolean;
  businessName: string;
  greeting: string;
  timezone: string;
  serviceAreaTerms: string[];
  emergencyKeywords: string[];
  emergencyThreshold: number;
  defaultServiceDurationMinutes: number;
  ownerNotificationRefs: string[];
  ownerTransferNumberRef: string | null;
  warmTransferEnabled?: boolean;
  /** "What Otto does on a call": the steps the owner switched on or off (domain/call-steps.ts). Absent or partial: on. */
  callSteps?: Partial<CallSteps>;
  /** "Ask every caller": up to 3 short questions Otto asks on every call, after the address and before booking. */
  customQuestions?: string[];
  /** "Otto's voice": a key from voice/otto-voices.ts (the lean voice speaks in it). Absent: Tessa. */
  ottoVoice?: string;
  /** True only when billing (not the owner) paused coverage, so payment can restore it. */
  pausedForBilling?: boolean;
  schedulingCalendars?: Array<{ accountId: string; enabled: boolean; hours: BusinessConfig["bookableHours"] }>;
  calendarConnectionRef: string | null;
  /** "direct": Otto books open times on a connected calendar; without one it takes the details and the owner confirms. */
  bookingMode: "confirm" | "direct";
  /**
   * 2 once booking defaults are current. Shops saved before it were all forced to "confirm" (the owner never had
   * the choice), so reading one without it moves it to "direct" once; an owner's later choice then sticks.
   */
  bookingDefaultsVersion?: number;
  operationMode: "after_hours" | "overflow" | "always";
  answerAfterRings: number;
  afterHours: {
    weekdayStart: string;
    weekdayEnd: string;
    weekends: boolean;
    /** With weekends on: Saturday keeps weekday hours instead of being covered all day. */
    workSaturday?: boolean;
    /** When workSaturday: after-hours starts at this time on Saturday instead of weekdayStart. */
    saturdayEnd?: string | undefined;
    holidayDates: string[];
  };
  bookableHours: {
    weekdayStart: string;
    weekdayEnd: string;
    weekends: boolean;
    /** Saturday is bookable even when weekends are off (a Mon–Sat shop). */
    saturday?: boolean;
    /** Saturday closes earlier than weekdays (e.g. "12:00" for Saturday mornings). */
    saturdayEnd?: string | undefined;
  };
  /** Whole days (in `timezone`) when Otto offers and books no visits: holidays, a trade show, a week away. */
  daysOff?: Array<{ start: string; end: string }>;
  minimumLeadTimeMinutes: number;
  priceSnippets: Array<{ label: string; text: string }>;
  approvedKnowledge: Array<{ topic: string; text: string }>;
  pronunciations: Array<{ term: string; spokenAs: string }>;
  serviceCategories: string[];
  requireDiagnosticFeeAcceptance: boolean;
  recordingDisclosure: string;
  /**
   * Call recordings add-on ($20 a month, see domain/recordings.ts): on only after the owner turned it on and the
   * add-on was added to their subscription. Absent or false: no call is recorded.
   */
  callRecordings?: boolean;
  /**
   * The recordings switch changed and the voice assistant hasn't confirmed it yet (its sync failed or is under way).
   * While true the greeting still says "calls are recorded": it fails toward telling the caller, never toward silent
   * recording. Cleared once the assistant took the change; retried on the next save and by a periodic pass.
   */
  callRecordingsSyncPending?: boolean;
  dataRetentionDays: number;
  supportEmail: string | null;
  flatMonthlyPriceCents: number;
  /** The plan the owner picked ("solo" when unset). Old configs may still say "standard"/"plus"; normalizeBusinessConfig maps them. */
  planId?: PlanId;
  /** Answered calls (non-spam, 15 s or longer) included each billing period. */
  includedCalls: number;
  /** Each counted call past includedCalls, billed at period end. */
  overageCentsPerCall: number;
  /**
   * The Unlimited calls add-on (a second Stripe subscription item): no extra-call charges up to 3× includedCalls.
   * Before the first payment it is the owner's pick for checkout; after, it follows what Stripe bills.
   */
  unlimitedCalls?: boolean;
  /** Percent of included calls (50–95) that triggers the first usage alert each billing period; 100% always alerts. */
  usageAlertPercent: number;
  customerSmsEnabled: boolean;
  /** The Sunday week-ahead email: on by default, sent from ownerWeeklyEmailHour (shop time, default 9 AM). */
  ownerWeeklyEmailEnabled: boolean;
  ownerWeeklyEmailHour: number;
  /** The morning recap text: on by default at 9 AM shop time, sent only to numbers the owner consented for. */
  ownerDailySmsEnabled: boolean;
  ownerDailySmsHour: number;
  /** True once the owner (or admin) changed the recap or the Sunday email, so a default-on rollout never overrides it. */
  ownerDailySmsSetByOwner?: boolean;
  ownerWeeklyEmailSetByOwner?: boolean;
  /** Texts on every new lead: on by default (the core product), still sent only to numbers the owner consented for. */
  ownerRealtimeSmsEnabled: boolean;
  /** True once the owner (or admin) changed the lead-texts toggle, so a default-on rollout never overrides their choice. */
  ownerRealtimeSmsSetByOwner?: boolean;
  maxCallsPerCallerPerDay: number;
}

export interface OwnerAccount {
  id: string;
  tenantId: string;
  email: string;
  displayName: string;
  passwordHash: string;
  role?: "owner" | "member";
  status: "pending_activation" | "active" | "suspended";
  /** Incremented to revoke every existing session (password reset, sign out everywhere). */
  sessionVersion?: number;
  /**
   * When the owner proved they control the email (Google, Microsoft, an email link or a reset link). Null for
   * a password sign-up or invite nobody has proved yet: the first proof drops that password.
   */
  emailVerifiedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OwnerWorkspaceInput {
  account: OwnerAccount;
  config: BusinessConfig;
  ownerPhone: string | null;
}

export interface UsageSummary {
  periodStart: string;
  periodEnd: string;
  /** Calls that count against the plan: answered, not spam and connected at least 15 seconds. */
  billableCalls: number;
  excludedSpamCalls: number;
  /** Calls under 15 seconds, which never count. */
  excludedShortCalls: number;
  /** Minutes of the counted calls (every started minute): kept for our provider cost, never shown to owners. */
  billedMinutes: number;
}

export interface ProviderRoute {
  provider: "telnyx";
  externalId: string;
  tenantId: string;
  createdAt: string;
  updatedAt: string;
}

export interface SubscriptionRecord {
  tenantId: string;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  /**
   * Stripe's status, except "comp": a complimentary account we made ourselves (the Google OAuth review account),
   * written only by the signed admin link and never by Stripe or an owner. It opens the owner app as if paid,
   * but is never billed, never gets a phone line and never sends anything (see domain/billing.ts).
   * And "creator": free creator access (application/creator-access.ts), written only when a shop with no billing
   * history claims a grant from the founder admin page by proving its owner's email. It works like a paid plan (line,
   * calls, alerts) with no Stripe customer or subscription, never billed, until currentPeriodEnd (the grant's end) or
   * the grant is removed. Then "creator_ended": the plan isn't active (the paywall), and unlike "canceled" it never
   * starts the cancelled-shop data deletion (application/retention.ts).
   */
  status: "not_started" | "incomplete" | "trialing" | "active" | "past_due" | "canceled" | "unpaid" | "comp" | "creator" | "creator_ended";
  currentPeriodEnd: string | null;
  providerEventCreatedAt: string;
  createdAt: string;
  updatedAt: string;
}

/** Free creator access (migration 031): one pre-approved email, its plan and end date, and the one shop that claimed it. */
export interface CreatorGrant {
  id: string;
  /** Trimmed and lowercased. Never logged. */
  email: string;
  plan: "solo" | "team" | "fleet";
  endsAt: string;
  note: string;
  createdAt: string;
  revokedAt: string | null;
  claimedTenantId: string | null;
  claimedAt: string | null;
  /** When, and why, the grant was done with its shop. Cleared when the grant is added again or claimed again. */
  endedAt: string | null;
  endedReason: "ended" | "removed" | "converted_to_paid" | null;
}

export interface PilotSignup {
  id: string;
  ownerName: string;
  businessName: string;
  email: string;
  phone: string;
  website: string | null;
  trade: "hvac" | "plumbing" | "electrical" | "other";
  serviceArea: string;
  desiredMode: "after_hours" | "overflow" | "always";
  missedCallsPerWeek: number | null;
  calendarProvider: "google" | "none" | "other";
  notes: string | null;
  status: "new" | "contacted" | "approved" | "declined" | "activated";
  source: "website";
  consentedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface CallSummaryInput {
  webhookEventId: string;
  tenantId: string;
  providerCallId: string;
  fromNumber: string;
  startedAt: string;
  endedAt: string;
  durationSeconds: number | null;
  fields: CollectedCallFields;
  transcript: string | null;
  recordingUrl: string | null;
  consentState: CallRecord["consentState"];
  llmEmergencyScore?: number;
  llmEmergencyReason?: string;
  isSpam?: boolean;
  /** save_intake's extra_answer_1..3 as the provider's history shows them, by position; paired with the shop's questions at finalize. */
  extraAnswerSlots?: Array<string | null>;
  /** fields.problemDescription is the caller's opening words from the transcript, not a save: it never replaces a saved problem. */
  problemFromTranscript?: boolean;
}

export interface AvailabilitySlot {
  start: string;
  end: string;
}

export interface BookingAttempt {
  tenantId: string;
  callId: string;
  providerCallId: string;
  slot: AvailabilitySlot;
  callerName: string;
  callbackNumber: string;
  address: string;
  problemDescription: string;
  idempotencyKey: string;
}
