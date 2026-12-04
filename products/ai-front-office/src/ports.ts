import type {
  AvailabilitySlot,
  BookingAttempt,
  BookingRecord,
  BusinessConfig,
  CallbackTask,
  CallRecord,
  CustomerRecord,
  OutboxNotification,
  OwnerAccount,
  OwnerWorkspaceInput,
  PilotSignup,
  ProviderRoute,
  SubscriptionRecord,
  CreatorGrant,
  ToolEvent,
  UsageSummary,
} from "./domain/models.js";
import type { EmergencyFollowup } from "./domain/emergency-backup.js";
import type { ChaseItem } from "./domain/chase.js";

/**
 * The tenant id for Call Otto's own secrets, not any shop's: the setup helper's assistant id and the founder's
 * Google calendars. Shop ids are always "shop_<uuid>" or the configured default, so it can't collide.
 */
export const PLATFORM_TENANT_ID = "platform";

/** Settings > Names and words, "Say it": the owner's own recording of one word, kept per shop (walk 11-26, SET-05). */
export interface WordClip {
  tenantId: string;
  /** The word as the owner typed it. */
  term: string;
  /** audio/webm, audio/mp4 or audio/ogg (what Chrome, iPhone Safari and Firefox record). */
  mimeType: string;
  audio: Buffer;
  /** What speech-to-text heard, or null when it failed (the clip and its check stay). */
  heard: string | null;
  createdAt: string;
}

/** A call that may have a recording at the provider, and where its deletion stands (migration 025). */
export interface CallRecordingTrack {
  callId: string;
  tenantId: string;
  providerCallId: string;
  endedAt: string;
  /** Kept until then (recordings on); null: delete as soon as possible. */
  keepUntil: string | null;
  state: "open" | "done";
  nextCheckAt: string;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Deleting a call's provider audio after the call itself is gone (migration 029). */
export interface RecordingDeletionJob {
  callId: string;
  tenantId: string;
  providerCallId: string;
  endedAt: string;
  giveUpAt: string;
  nextAttemptAt: string;
  attempts: number;
  lastError: string | null;
  outcome: "deleted" | "gave_up" | null;
  doneAt: string | null;
  createdAt: string;
}

/** A short call-back link from an owner text (/c/<code>): opens one call in one shop until it expires. */
export interface CallLink {
  code: string;
  tenantId: string;
  callId: string;
  expiresAt: string;
  createdAt: string;
}

export interface Store {
  ping(): Promise<void>;
  withLock<T>(key: string, task: () => Promise<T>): Promise<T>;
  claimWebhook(eventId: string): Promise<boolean>;
  listTenantIds(): Promise<string[]>;
  getConfig(tenantId: string): Promise<BusinessConfig>;
  saveConfig(config: BusinessConfig): Promise<void>;
  /**
   * When the shop's settings were last written, by anyone (Settings, the forwarding card, billing), as an opaque
   * string that changes on every save. Settings drafts and saves compare it to see that the server moved on.
   */
  getConfigRevision(tenantId: string): Promise<string | null>;
  /** Encrypted per-shop secrets. Tenant PLATFORM_TENANT_ID holds platform-wide ones and needs no shop record. */
  getIntegrationSecret(tenantId: string, provider: string, key: string): Promise<string | null>;
  saveIntegrationSecret(tenantId: string, provider: string, key: string, value: string): Promise<void>;
  deleteIntegrationSecret(tenantId: string, provider: string, key: string): Promise<void>;
  /** The shop whose provisioned Call Otto number (telnyx/inbound_number) is this E.164 number. */
  getTenantIdByInboundNumber(phoneNumber: string): Promise<string | null>;
  /** Fill the number lookup for rows saved before it existed. Idempotent; duplicate numbers stay unindexed. */
  backfillInboundNumberLookups(): Promise<{ updated: number; conflicts: number }>;
  getCallByProviderId(providerCallId: string): Promise<CallRecord | null>;
  isProviderCallDeleted(providerCallId: string): Promise<boolean>;
  getCall(callId: string): Promise<CallRecord | null>;
  saveCall(call: CallRecord): Promise<void>;
  listCalls(tenantId: string, limit: number): Promise<CallRecord[]>;
  /** Every shop's calls still in progress that started at or after `startedAfter`, oldest first, at most `limit`. */
  listInProgressCalls(startedAfter: string, limit: number): Promise<CallRecord[]>;
  /**
   * Every shop's calls that never got an end (no end-of-call payload yet, whatever happened during the call)
   * and started at or after `startedAfter`, oldest first, at most `limit`.
   */
  listUnfinishedCalls(startedAfter: string, limit: number): Promise<CallRecord[]>;
  /** Calls that started in [from, to), oldest first, at most `limit` (callers treat a full page as incomplete). */
  listCallsStartedBetween(tenantId: string, from: string, to: string, limit: number): Promise<CallRecord[]>;
  /** The callback tasks of exactly these calls. */
  listCallbackTasksForCalls(tenantId: string, callIds: string[]): Promise<CallbackTask[]>;
  /** Calls from this number since `since`; with `withoutFlag`, not counting calls that carry it (Otto's own call backs). */
  countCallsFromNumberSince(tenantId: string, phone: string, since: string, withoutFlag?: string): Promise<number>;
  /** Expired calls, skipping any whose deletion failed within the last 24 hours before `now`. */
  listExpiredCalls(tenantId: string, endedBefore: string, limit: number, now: string): Promise<CallRecord[]>;
  markRetentionFailed(callId: string, at: string): Promise<void>;
  /**
   * Every shop's calls that still hold a recording and started before `startedBefore` (the 90-day keep), oldest
   * first, at most `limit`, skipping any whose deletion failed within the last 24 hours before `now`.
   */
  listCallsWithRecordingsStartedBefore(startedBefore: string, limit: number, now: string): Promise<CallRecord[]>;
  /**
   * A call that may have audio at the provider (call_recordings): created once per call, or moved earlier (a shorter
   * keep, a sooner check) when called again. Deleted with the call.
   */
  trackCallRecording(record: CallRecordingTrack): Promise<void>;
  /** Open rows whose next check is due (next_check_at at or before `now`), soonest first, at most `limit`. */
  listDueCallRecordings(now: string, limit: number): Promise<CallRecordingTrack[]>;
  saveCallRecordingTrack(record: CallRecordingTrack): Promise<void>;
  getCallRecordingTrack(callId: string): Promise<CallRecordingTrack | null>;
  /**
   * Every shop's calls that may have been recorded (recording_expected, set when the call started) and have no
   * call_recordings row, started at or after `startedAfter`, oldest first, at most `limit`. Filtered in the query, so
   * a page is never filled by calls that don't qualify.
   */
  listCallsWithoutRecordingTrack(startedAfter: string, limit: number): Promise<CallRecord[]>;
  /** A provider-recording deletion that outlives the call (migration 029). One per call: a repeat changes nothing. */
  enqueueRecordingDeletion(job: RecordingDeletionJob): Promise<void>;
  /** Unfinished deletions whose next attempt is due, soonest first, at most `limit`. */
  listDueRecordingDeletions(now: string, limit: number): Promise<RecordingDeletionJob[]>;
  saveRecordingDeletion(job: RecordingDeletionJob): Promise<void>;
  /** Remove finished deletion jobs (deleted or given up) that finished before `before`. Returns how many. */
  purgeRecordingDeletions(before: string): Promise<number>;
  /** Remove every record for a shop. Provider call IDs are kept as tombstones so late webhooks cannot recreate calls. */
  deleteWorkspace(tenantId: string): Promise<void>;
  deleteCall(tenantId: string, callId: string): Promise<boolean>;
  upsertCustomer(customer: CustomerRecord): Promise<void>;
  /** True when this number already has a customer record in this shop (a past non-spam call). */
  isKnownCustomer(tenantId: string, phone: string): Promise<boolean>;
  getBookingForCall(callId: string): Promise<BookingRecord | null>;
  listBookingsForTenant(tenantId: string): Promise<BookingRecord[]>;
  saveBooking(booking: BookingRecord): Promise<void>;
  getCallbackTaskForCall(callId: string): Promise<CallbackTask | null>;
  listOpenCallbackTasks(tenantId: string, limit: number): Promise<CallbackTask[]>;
  /** Tasks the owner put off ("Later") whose time has come (due_at at or before `now`), oldest first. */
  listDueSnoozedCallbackTasks(tenantId: string, now: string, limit: number): Promise<CallbackTask[]>;
  listCallbackTasks(tenantId: string, limit: number): Promise<CallbackTask[]>;
  saveCallbackTask(task: CallbackTask): Promise<void>;
  addToolEvent(event: ToolEvent): Promise<void>;
  listToolEvents(callId: string): Promise<ToolEvent[]>;
  enqueueNotification(notification: OutboxNotification): Promise<boolean>;
  claimDueNotifications(now: string, limit: number): Promise<OutboxNotification[]>;
  requeueStaleNotifications(staleBefore: string, now: string): Promise<number>;
  saveNotification(notification: OutboxNotification): Promise<void>;
  /** Atomically cancel a queued or retrying notification that is not being sent right now. True when it was cancelled. */
  cancelPendingNotification(idempotencyKey: string): Promise<boolean>;
  getNotificationByProviderReceipt(providerReceipt: string): Promise<OutboxNotification | null>;
  listNotifications(callId: string): Promise<OutboxNotification[]>;
  setSmsOptOut(tenantId: string, phone: string, optedOut: boolean): Promise<void>;
  isSmsOptedOut(tenantId: string, phone: string): Promise<boolean>;
  /**
   * This number's one-time STOP notice for a notification: true when this notification holds it. Only a first send
   * attempt may take a free notice (atomic across replicas); a retry just reads whether it already holds it, so a
   * retry always sends the same text as its first attempt.
   */
  claimSmsStopNotice(phone: string, notificationId: string, now: string, firstAttempt: boolean): Promise<boolean>;
  /** A notification that will never be sent gives its STOP notice back, so the next owner text carries it. */
  releaseSmsStopNotice(notificationId: string): Promise<void>;
  /** Forget a number's STOP notice so the next owner text carries it again (after the number re-subscribes). */
  resetSmsStopNotice(phone: string): Promise<void>;
  /**
   * A texted STOP or START, applied exactly once: in one transaction, the webhook's event id is recorded and every
   * listed shop's opt-out for the number is set (START also clears the number's stop-notice claim). False, with
   * nothing changed, when the event was already applied. A failure changes nothing and records nothing.
   */
  applySmsConsent(input: { eventId: string; phone: string; optedOut: boolean; tenantIds: string[] }): Promise<boolean>;
  savePilotSignup(signup: PilotSignup): Promise<void>;
  listPilotSignups(limit: number): Promise<PilotSignup[]>;
  createOwnerWorkspace(input: OwnerWorkspaceInput): Promise<boolean>;
  createTeamAccount(account: OwnerAccount): Promise<boolean>;
  listTeamAccounts(tenantId: string): Promise<OwnerAccount[]>;
  getOwnerAccountByEmail(email: string): Promise<OwnerAccount | null>;
  getOwnerAccountById(accountId: string): Promise<OwnerAccount | null>;
  getOwnerAccountByTenant(tenantId: string): Promise<OwnerAccount | null>;
  listOwnerAccounts(limit: number): Promise<OwnerAccount[]>;
  updateOwnerAccountStatus(accountId: string, status: OwnerAccount["status"], updatedAt: string): Promise<boolean>;
  /** Store a hashed single-use reset token. */
  createPasswordReset(accountId: string, tokenHash: string, expiresAt: string): Promise<void>;
  /** Atomically mark an unexpired, unused token used; returns its account or null. */
  consumePasswordReset(tokenHash: string, now: string): Promise<string | null>;
  /** Replace the password, revoke every existing session, and void every outstanding reset link. */
  updateOwnerPassword(accountId: string, passwordHash: string, updatedAt: string): Promise<void>;
  revokeOwnerSessions(accountId: string, updatedAt: string): Promise<void>;
  /**
   * Record that the account's email was proved (Google, Microsoft, an email link or a reset link). With
   * replacePasswordHash, also swap the password and revoke every session in the same write.
   */
  markOwnerEmailVerified(accountId: string, verifiedAt: string, replacePasswordHash: string | null): Promise<void>;
  /**
   * Store a hashed single-use email sign-in link. The email may have no account yet (the link then opens sign-up).
   * Also purges spent links and day-old sign-in emails queued for addresses with no shop.
   */
  createSignInLink(tokenHash: string, email: string, expiresAt: string, now: string): Promise<void>;
  /** Atomically mark an unexpired, unused sign-in link used; returns its email or null. */
  consumeSignInLink(tokenHash: string, now: string): Promise<string | null>;
  getUsageSummary(tenantId: string, periodStart: string, periodEnd: string): Promise<UsageSummary>;
  saveProviderRoute(route: ProviderRoute): Promise<void>;
  getProviderRoute(provider: ProviderRoute["provider"], externalId: string): Promise<ProviderRoute | null>;
  getProviderRouteForTenant(provider: ProviderRoute["provider"], tenantId: string): Promise<ProviderRoute | null>;
  saveSubscription(subscription: SubscriptionRecord): Promise<void>;
  getSubscription(tenantId: string): Promise<SubscriptionRecord | null>;
  purgeWebhookEvents(before: string): Promise<number>;
  /** Deletes platform-wide (PLATFORM_TENANT_ID) secrets of these providers last saved before `before`; returns how many. */
  purgePlatformSecrets(providers: readonly string[], before: string): Promise<number>;
  /** Add one to this phone call's count for a voice tool and return the new count. Atomic across replicas. */
  incrementToolCallCount(providerCallId: string, tool: string, now: string): Promise<number>;
  /**
   * Claim a voice-tool write before its side effect. Exactly one caller gets "claimed"; others see the pending
   * claim or the finished result. A pending claim older than `staleBefore` (its owner died) can be taken over.
   */
  claimToolResult(providerCallId: string, idempotencyKey: string, now: string, staleBefore: string): Promise<ToolClaim>;
  /** A claimed write: still pending, or done with its stored result. */
  getToolResult(providerCallId: string, idempotencyKey: string): Promise<{ status: "pending" } | { status: "done"; result: unknown } | null>;
  /** Store the claimed write's result (JSON). Only a pending claim is completed; a finished one keeps its result. */
  completeToolResult(providerCallId: string, idempotencyKey: string, result: unknown, now: string): Promise<void>;
  /** Drop a pending claim whose write did not happen, so a retry may try again. */
  releaseToolResult(providerCallId: string, idempotencyKey: string): Promise<void>;
  /** Drop tool budgets and results last touched before `before`. */
  purgeToolLedger(before: string): Promise<number>;
  /** "Say it" clips, one per shop and word (matched without case). Deleted with the shop. */
  saveWordClip(clip: WordClip): Promise<void>;
  getWordClip(tenantId: string, term: string): Promise<WordClip | null>;
  listWordClips(tenantId: string): Promise<Array<Omit<WordClip, "audio">>>;
  deleteWordClip(tenantId: string, term: string): Promise<boolean>;
  /** Store a new short link. False when the code is already taken (the caller picks another). Deleted with its call. */
  saveCallLink(link: CallLink): Promise<boolean>;
  /** The link with this code, expired or not (the caller checks expiresAt), or null. */
  getCallLink(code: string): Promise<CallLink | null>;
  /** This call's link in this shop that expires last, if it expires after `expiresAfter`; else null. */
  getCallLinkForCall(tenantId: string, callId: string, expiresAfter: string): Promise<CallLink | null>;
  /** Backup for emergencies: start one emergency's follow-up. False when the call already has one. Deleted with its call. */
  insertEmergencyFollowup(followup: EmergencyFollowup): Promise<boolean>;
  saveEmergencyFollowup(followup: EmergencyFollowup): Promise<void>;
  getEmergencyFollowup(callId: string): Promise<EmergencyFollowup | null>;
  /** Every shop's follow-ups whose next step is due (due_at at or before `now`), soonest first, at most `limit`. */
  listDueEmergencyFollowups(now: string, limit: number): Promise<EmergencyFollowup[]>;
  /** This shop's follow-ups for exactly these calls. */
  listEmergencyFollowupsForCalls(tenantId: string, callIds: string[]): Promise<EmergencyFollowup[]>;
  /** This shop's follow-ups nobody has said they've got yet, newest first. */
  listOpenEmergencyFollowups(tenantId: string, limit: number): Promise<EmergencyFollowup[]>;
  /**
   * Free creator access (migration 031). Add or renew a grant by email (normalized): a new row, or the existing one
   * with this plan, end date and note, and no longer removed. A claimed grant keeps its shop.
   */
  upsertCreatorGrant(input: { id: string; email: string; plan: CreatorGrant["plan"]; endsAt: string; note: string; at: string }): Promise<CreatorGrant>;
  listCreatorGrants(limit: number): Promise<CreatorGrant[]>;
  getCreatorGrant(id: string): Promise<CreatorGrant | null>;
  getCreatorGrantByEmail(email: string): Promise<CreatorGrant | null>;
  /**
   * Claim the email's grant for this shop, atomically: only while it is not removed, not past its end, and unclaimed
   * or already this shop's. Returns the claimed grant, or null.
   */
  claimCreatorGrant(email: string, tenantId: string, at: string): Promise<CreatorGrant | null>;
  /** Remove a grant now (idempotent: the first removal time stays). Returns it, or null when there is none. */
  revokeCreatorGrant(id: string, at: string): Promise<CreatorGrant | null>;
  /**
   * The hourly pass's work: claimed grants not yet ended whose end date has passed (or that were removed), by id after
   * `after` (null: from the start), at most `limit`. Paged until it returns fewer.
   */
  listDueCreatorGrants(now: string, after: string | null, limit: number): Promise<CreatorGrant[]>;
  /**
   * Done with this grant's shop, and why (idempotent). "ended" and "removed" stamp it only while it is still due (past
   * its date, or removed), so a grant renewed meanwhile is never marked; "converted_to_paid" stamps it whatever its date.
   */
  markCreatorGrantEnded(id: string, at: string, reason: "ended" | "removed" | "converted_to_paid"): Promise<void>;
  /** Any grant ever claimed by a shop: with the flag off and none, the hourly pass does nothing else. */
  hasClaimedCreatorGrants(): Promise<boolean>;
  /** Chase (migration 028): start one missed call's chase. False when the call already has one. Deleted with its call. */
  insertChase(item: ChaseItem): Promise<boolean>;
  saveChase(item: ChaseItem): Promise<void>;
  getChase(callId: string): Promise<ChaseItem | null>;
  /** The chase whose answered call is this call record, or null. */
  getChaseByChaseCall(chaseCallId: string): Promise<ChaseItem | null>;
  /** Every shop's chases whose next step is due (due_at at or before `now`), soonest first, at most `limit`. */
  /** Due chases, oldest first; with `tenantIds`, only those shops' (the Chase lab list), filtered in the query. */
  listDueChases(now: string, limit: number, tenantIds?: readonly string[]): Promise<ChaseItem[]>;
  /** How many chases of this number this shop started at or after `since` (any status). */
  countChasesForNumberSince(tenantId: string, phone: string, since: string): Promise<number>;
  /**
   * Chases still able to call (status "waiting" or "calling": queued, being dialed or on a call), for one shop and/or
   * one number (any shop): what a STOP, "don't call me" or Chase off must stop.
   */
  listActiveChases(filter: { tenantId?: string; phone?: string }): Promise<ChaseItem[]>;
  /** Chase's do-not-call list (migration 028): durable, never evicted. True when this added the number. */
  addChaseDoNotCall(tenantId: string, phone: string, at: string): Promise<boolean>;
  isChaseDoNotCall(tenantId: string, phone: string): Promise<boolean>;
}

/** How a word is matched to its clip: no case, single spaces. */
export function wordClipKey(term: string): string {
  return term.trim().replace(/\s+/g, " ").toLowerCase().slice(0, 120);
}

export type ToolClaim = { status: "claimed" } | { status: "pending" } | { status: "done"; result: unknown };

/** Lets a voice tool's deadline cancel provider HTTP calls still in flight. */
export interface CallOptions {
  signal?: AbortSignal | undefined;
}

export interface CreateEventOptions extends CallOptions {
  /** Called with the event's provider id just before the insert is sent, so an abort can still record it. */
  onDispatch?: ((providerEventId: string) => void) | undefined;
}

export interface CalendarPort {
  listAvailableSlots(input: {
    tenantId: string;
    windowStart: string;
    windowEnd: string;
    durationMinutes: number;
    timezone: string;
    bookableHours: BusinessConfig["bookableHours"];
    minimumLeadTimeMinutes: number;
    now: string;
    /** The shop's days off: no slot may touch one (whole days in `timezone`). */
    daysOff?: BusinessConfig["daysOff"];
  }, options?: CallOptions): Promise<AvailabilitySlot[]>;
  isFree(input: { tenantId: string; slot: AvailabilitySlot }, options?: CallOptions): Promise<boolean>;
  /** Inserts with an id derived only from attempt.idempotencyKey; a repeat of the same key never makes a second event. */
  createEvent(attempt: BookingAttempt, options?: CreateEventOptions): Promise<{ status: "confirmed" | "unknown"; providerEventId: string | null }>;
  /** The provider event id an earlier createEvent for this idempotency key left behind, or null. */
  findEvent(attempt: BookingAttempt, options?: CallOptions): Promise<string | null>;
  verifyEvent(input: { tenantId: string; providerEventId: string; slot: AvailabilitySlot }, options?: CallOptions): Promise<boolean>;
  deleteEvent(input: { tenantId: string; providerEventId: string }): Promise<void>;
}

export interface NotificationPort {
  send(notification: OutboxNotification): Promise<{ providerReceipt: string }>;
}

/**
 * The sender refused on purpose and must not be retried: texting is not approved by the carriers yet (10DLC),
 * so an owner or caller text is held, never sent. The outbox records it as "held" and moves on.
 */
export class NotificationHeldError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "NotificationHeldError";
  }
}

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };
