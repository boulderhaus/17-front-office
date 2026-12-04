import { AsyncLocalStorage } from "node:async_hooks";
import { slotTouchesDayOff } from "../domain/days-off.js";
import { createHash, randomUUID } from "node:crypto";
import { wordClipKey, type CalendarPort, type CallLink, type CallRecordingTrack, type RecordingDeletionJob, type CallOptions, type CreateEventOptions, type NotificationPort, type Store, type ToolClaim, type WordClip, PLATFORM_TENANT_ID } from "../ports.js";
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
} from "../domain/models.js";
import { normalizeBusinessConfig } from "../domain/config.js";
import type { EmergencyFollowup } from "../domain/emergency-backup.js";
import type { ChaseItem } from "../domain/chase.js";
import { billedMinutesFor, usageClass } from "../domain/usage.js";
import { SIGN_IN_LINK_OUTBOX_TENANT } from "../security/owner-auth.js";

/** Re-entrant per async call chain, like the Postgres store's session-level advisory locks. */
class KeyedMutex {
  readonly #tails = new Map<string, Promise<void>>();
  readonly #held = new AsyncLocalStorage<ReadonlySet<string>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const held = this.#held.getStore() ?? new Set<string>();
    if (held.has(key)) return task();
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.#tails.set(key, tail);
    await previous;
    try {
      return await this.#held.run(new Set([...held, key]), task);
    } finally {
      release();
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    }
  }
}

export class InMemoryStore implements Store {
  readonly calls = new Map<string, CallRecord>();
  readonly bookings = new Map<string, BookingRecord>();
  readonly callbackTasks = new Map<string, CallbackTask>();
  readonly toolEvents = new Map<string, ToolEvent[]>();
  readonly notifications = new Map<string, OutboxNotification>();
  readonly configs = new Map<string, BusinessConfig>();
  /** Bumped on every saveConfig: the stand-in for Postgres updated_at. */
  private readonly configRevisions = new Map<string, number>();
  readonly customers = new Map<string, CustomerRecord>();
  readonly webhookEvents = new Map<string, string>();
  readonly deletedProviderCalls = new Set<string>();
  readonly integrationSecrets = new Map<string, string>();
  /** When each secret was last saved (platform_secrets.updated_at in Postgres), for purgePlatformSecrets. */
  readonly integrationSecretSavedAt = new Map<string, string>();
  readonly smsOptOuts = new Map<string, boolean>();
  readonly smsStopNotices = new Map<string, string>();
  readonly pilotSignups = new Map<string, PilotSignup>();
  readonly ownerAccounts = new Map<string, OwnerAccount>();
  readonly providerRoutes = new Map<string, ProviderRoute>();
  readonly subscriptions = new Map<string, SubscriptionRecord>();
  readonly retentionFailures = new Map<string, string>();
  readonly toolCallCounts = new Map<string, { count: number; updatedAt: string }>();
  readonly toolResults = new Map<string, { result: string | null; claimedAt: string; createdAt: string }>();
  readonly wordClips = new Map<string, WordClip>();
  readonly callLinks = new Map<string, CallLink>();
  readonly emergencyFollowups = new Map<string, EmergencyFollowup>();
  readonly callRecordingTracks = new Map<string, CallRecordingTrack>();
  /** Not removed with the call or the shop: it must outlive them. */
  readonly recordingDeletions = new Map<string, RecordingDeletionJob>();
  readonly chases = new Map<string, ChaseItem>();
  /** Free creator access grants, by id. */
  readonly creatorGrants = new Map<string, CreatorGrant>();
  /** Chase's do-not-call list: "tenantId:phone". Kept when calls are deleted; gone with the shop. */
  readonly chaseDoNotCall = new Set<string>();
  readonly #mutex = new KeyedMutex();

  async ping(): Promise<void> {}

  async withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    return this.#mutex.run(key, task);
  }

  async claimWebhook(eventId: string): Promise<boolean> {
    if (this.webhookEvents.has(eventId)) return false;
    this.webhookEvents.set(eventId, new Date().toISOString());
    return true;
  }

  async listTenantIds(): Promise<string[]> {
    return [...this.configs.keys()].sort();
  }

  async getConfig(tenantId: string): Promise<BusinessConfig> {
    const config = this.configs.get(tenantId);
    if (!config) throw new Error(`No business configuration for tenant ${tenantId}`);
    return structuredClone(normalizeBusinessConfig(config));
  }

  async saveConfig(config: BusinessConfig): Promise<void> {
    this.configs.set(config.tenantId, structuredClone(config));
    this.configRevisions.set(config.tenantId, (this.configRevisions.get(config.tenantId) ?? 0) + 1);
  }

  async getConfigRevision(tenantId: string): Promise<string | null> {
    const revision = this.configRevisions.get(tenantId);
    return revision === undefined ? null : `r${revision}`;
  }

  async getIntegrationSecret(tenantId: string, provider: string, key: string): Promise<string | null> {
    return this.integrationSecrets.get(`${tenantId}:${provider}:${key}`) ?? null;
  }

  async saveIntegrationSecret(tenantId: string, provider: string, key: string, value: string): Promise<void> {
    this.integrationSecrets.set(`${tenantId}:${provider}:${key}`, value);
    this.integrationSecretSavedAt.set(`${tenantId}:${provider}:${key}`, new Date().toISOString());
  }

  async deleteIntegrationSecret(tenantId: string, provider: string, key: string): Promise<void> {
    this.integrationSecrets.delete(`${tenantId}:${provider}:${key}`);
    this.integrationSecretSavedAt.delete(`${tenantId}:${provider}:${key}`);
  }

  async backfillInboundNumberLookups(): Promise<{ updated: number; conflicts: number }> {
    return { updated: 0, conflicts: 0 }; // lookups read the values directly
  }

  async getTenantIdByInboundNumber(phoneNumber: string): Promise<string | null> {
    for (const [key, value] of this.integrationSecrets) {
      if (key.endsWith(":telnyx:inbound_number") && value === phoneNumber) return key.slice(0, -":telnyx:inbound_number".length);
    }
    return null;
  }

  async getCallByProviderId(providerCallId: string): Promise<CallRecord | null> {
    return structuredClone([...this.calls.values()].find((call) => call.providerCallId === providerCallId) ?? null);
  }

  async isProviderCallDeleted(providerCallId: string): Promise<boolean> {
    return this.deletedProviderCalls.has(providerCallId);
  }

  async getCall(callId: string): Promise<CallRecord | null> {
    return structuredClone(this.calls.get(callId) ?? null);
  }

  async saveCall(call: CallRecord): Promise<void> {
    // Like the column: once a call may be recorded, it stays so.
    const before = this.calls.get(call.id);
    const expected = before?.recordingExpected === true || call.recordingExpected === true;
    const retention = before?.recordingRetention ?? call.recordingRetention;
    this.calls.set(call.id, structuredClone({ ...call, ...(expected ? { recordingExpected: true } : {}), ...(retention ? { recordingRetention: retention } : {}) }));
  }

  async listCalls(tenantId: string, limit: number): Promise<CallRecord[]> {
    return [...this.calls.values()]
      .filter((call) => call.tenantId === tenantId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit)
      .map((call) => structuredClone(call));
  }

  async listInProgressCalls(startedAfter: string, limit: number): Promise<CallRecord[]> {
    const after = Date.parse(startedAfter);
    return [...this.calls.values()]
      .filter((call) => call.outcome === "in_progress" && Date.parse(call.startedAt) >= after)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .slice(0, limit)
      .map((call) => structuredClone(call));
  }

  async listUnfinishedCalls(startedAfter: string, limit: number): Promise<CallRecord[]> {
    const after = Date.parse(startedAfter);
    return [...this.calls.values()]
      .filter((call) => call.endedAt === null && Date.parse(call.startedAt) >= after)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .slice(0, limit)
      .map((call) => structuredClone(call));
  }

  async listCallsStartedBetween(tenantId: string, from: string, to: string, limit: number): Promise<CallRecord[]> {
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    return [...this.calls.values()]
      .filter((call) => call.tenantId === tenantId && Date.parse(call.startedAt) >= fromMs && Date.parse(call.startedAt) < toMs)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .slice(0, limit)
      .map((call) => structuredClone(call));
  }

  async listCallbackTasksForCalls(tenantId: string, callIds: string[]): Promise<CallbackTask[]> {
    const wanted = new Set(callIds);
    return structuredClone([...this.callbackTasks.values()].filter((task) => task.tenantId === tenantId && wanted.has(task.callId)));
  }

  async countCallsFromNumberSince(tenantId: string, phone: string, since: string, withoutFlag?: string): Promise<number> {
    return [...this.calls.values()].filter((call) => call.tenantId === tenantId && call.fromNumber === phone && call.startedAt >= since && !(withoutFlag && call.qualityFlags.includes(withoutFlag))).length;
  }

  async listExpiredCalls(tenantId: string, endedBefore: string, limit: number, now: string): Promise<CallRecord[]> {
    const retryAfter = new Date(Date.parse(now) - 24 * 60 * 60_000).toISOString();
    return [...this.calls.values()]
      .filter((call) => call.tenantId === tenantId && call.endedAt !== null && call.endedAt < endedBefore)
      .filter((call) => { const failed = this.retentionFailures.get(call.id); return !failed || failed < retryAfter; })
      .sort((a, b) => (a.endedAt ?? "").localeCompare(b.endedAt ?? ""))
      .slice(0, limit)
      .map((call) => structuredClone(call));
  }

  async trackCallRecording(record: CallRecordingTrack): Promise<void> {
    if (!this.calls.has(record.callId)) throw new Error("call_recordings: no such call");
    const existing = this.callRecordingTracks.get(record.callId);
    if (!existing) { this.callRecordingTracks.set(record.callId, structuredClone(record)); return; }
    // Only ever sooner: a shorter keep (or none) and an earlier check; a done row reopens.
    const keepUntil = existing.keepUntil === null || record.keepUntil === null ? null : (existing.keepUntil < record.keepUntil ? existing.keepUntil : record.keepUntil);
    const nextCheckAt = existing.state === "done" || record.nextCheckAt < existing.nextCheckAt ? record.nextCheckAt : existing.nextCheckAt;
    this.callRecordingTracks.set(record.callId, { ...existing, keepUntil, nextCheckAt, state: "open", updatedAt: record.updatedAt });
  }

  async listDueCallRecordings(now: string, limit: number): Promise<CallRecordingTrack[]> {
    return [...this.callRecordingTracks.values()].filter((row) => row.state === "open" && row.nextCheckAt <= now)
      .sort((a, b) => a.nextCheckAt.localeCompare(b.nextCheckAt)).slice(0, limit).map((row) => structuredClone(row));
  }

  async saveCallRecordingTrack(record: CallRecordingTrack): Promise<void> {
    if (!this.calls.has(record.callId)) { this.callRecordingTracks.delete(record.callId); return; }
    this.callRecordingTracks.set(record.callId, structuredClone(record));
  }

  async enqueueRecordingDeletion(job: RecordingDeletionJob): Promise<void> {
    if (!this.recordingDeletions.has(job.callId)) this.recordingDeletions.set(job.callId, structuredClone(job));
  }

  async listDueRecordingDeletions(now: string, limit: number): Promise<RecordingDeletionJob[]> {
    return [...this.recordingDeletions.values()].filter((job) => job.doneAt === null && job.nextAttemptAt <= now)
      .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt)).slice(0, limit).map((job) => structuredClone(job));
  }

  async purgeRecordingDeletions(before: string): Promise<number> {
    let purged = 0;
    for (const [id, job] of this.recordingDeletions) if (job.doneAt !== null && job.doneAt < before) { this.recordingDeletions.delete(id); purged += 1; }
    return purged;
  }

  async saveRecordingDeletion(job: RecordingDeletionJob): Promise<void> {
    // Like the table's UPDATE: a purged job stays gone.
    if (this.recordingDeletions.has(job.callId)) this.recordingDeletions.set(job.callId, structuredClone(job));
  }

  async listCallsWithoutRecordingTrack(startedAfter: string, limit: number): Promise<CallRecord[]> {
    return [...this.calls.values()].filter((call) => call.recordingExpected === true && call.startedAt >= startedAfter && !this.callRecordingTracks.has(call.id))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt)).slice(0, limit).map((call) => structuredClone(call));
  }

  async getCallRecordingTrack(callId: string): Promise<CallRecordingTrack | null> {
    const row = this.callRecordingTracks.get(callId);
    return row ? structuredClone(row) : null;
  }

  async listCallsWithRecordingsStartedBefore(startedBefore: string, limit: number, now: string): Promise<CallRecord[]> {
    const retryAfter = new Date(Date.parse(now) - 24 * 60 * 60_000).toISOString();
    return [...this.calls.values()]
      .filter((call) => call.recordingUrl !== null && call.startedAt < startedBefore)
      .filter((call) => { const failed = this.retentionFailures.get(call.id); return !failed || failed < retryAfter; })
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .slice(0, limit)
      .map((call) => structuredClone(call));
  }

  async deleteCall(tenantId: string, callId: string): Promise<boolean> {
    const call = this.calls.get(callId);
    if (!call || call.tenantId !== tenantId) return false;
    this.deletedProviderCalls.add(call.providerCallId);
    this.calls.delete(callId);
    for (const [id, booking] of this.bookings) if (booking.callId === callId) this.bookings.delete(id);
    for (const [id, task] of this.callbackTasks) if (task.callId === callId) this.callbackTasks.delete(id);
    this.toolEvents.delete(callId);
    for (const [id, notification] of this.notifications) if (notification.callId === callId) this.notifications.delete(id);
    for (const [key, customer] of this.customers) if (customer.lastCallId === callId) this.customers.delete(key);
    for (const [code, link] of this.callLinks) if (link.callId === callId) this.callLinks.delete(code);
    this.emergencyFollowups.delete(callId);
    this.callRecordingTracks.delete(callId);
    // Like the table: the missed call's chase goes with it; a deleted chase call is only unlinked.
    this.chases.delete(callId);
    for (const [key, item] of this.chases) if (item.chaseCallId === callId) this.chases.set(key, { ...item, chaseCallId: null });
    return true;
  }

  async deleteWorkspace(tenantId: string): Promise<void> {
    for (const call of [...this.calls.values()].filter((item) => item.tenantId === tenantId)) await this.deleteCall(tenantId, call.id);
    for (const [id, notification] of this.notifications) if (notification.tenantId === tenantId) this.notifications.delete(id);
    for (const key of [...this.integrationSecrets.keys()]) if (key.startsWith(`${tenantId}:`)) this.integrationSecrets.delete(key);
    for (const key of [...this.smsOptOuts.keys()]) if (key.startsWith(`${tenantId}:`)) this.smsOptOuts.delete(key);
    for (const key of [...this.chaseDoNotCall]) if (key.startsWith(`${tenantId}:`)) this.chaseDoNotCall.delete(key);
    for (const [key, route] of this.providerRoutes) if (route.tenantId === tenantId) this.providerRoutes.delete(key);
    for (const [id, account] of this.ownerAccounts) if (account.tenantId === tenantId) this.ownerAccounts.delete(id);
    this.subscriptions.delete(tenantId);
    for (const [key, clip] of this.wordClips) if (clip.tenantId === tenantId) this.wordClips.delete(key);
    this.configs.delete(tenantId);
  }

  async saveWordClip(clip: WordClip): Promise<void> {
    this.wordClips.set(`${clip.tenantId}:${wordClipKey(clip.term)}`, { ...clip, audio: Buffer.from(clip.audio) });
  }

  async getWordClip(tenantId: string, term: string): Promise<WordClip | null> {
    const clip = this.wordClips.get(`${tenantId}:${wordClipKey(term)}`);
    return clip ? { ...clip, audio: Buffer.from(clip.audio) } : null;
  }

  async listWordClips(tenantId: string): Promise<Array<Omit<WordClip, "audio">>> {
    return [...this.wordClips.values()].filter((clip) => clip.tenantId === tenantId)
      .map(({ audio: _audio, ...rest }) => rest).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async deleteWordClip(tenantId: string, term: string): Promise<boolean> {
    return this.wordClips.delete(`${tenantId}:${wordClipKey(term)}`);
  }

  async saveCallLink(link: CallLink): Promise<boolean> {
    if (this.callLinks.has(link.code)) return false;
    // Like the table's foreign key: a link only for a call that exists.
    if (!this.calls.has(link.callId)) throw new Error("call_links: no such call");
    this.callLinks.set(link.code, { ...link });
    return true;
  }

  async getCallLink(code: string): Promise<CallLink | null> {
    const link = this.callLinks.get(code);
    return link ? { ...link } : null;
  }

  async getCallLinkForCall(tenantId: string, callId: string, expiresAfter: string): Promise<CallLink | null> {
    const links = [...this.callLinks.values()].filter((link) => link.tenantId === tenantId && link.callId === callId && Date.parse(link.expiresAt) > Date.parse(expiresAfter));
    const last = links.sort((a, b) => Date.parse(b.expiresAt) - Date.parse(a.expiresAt) || a.code.localeCompare(b.code))[0];
    return last ? { ...last } : null;
  }

  async insertEmergencyFollowup(followup: EmergencyFollowup): Promise<boolean> {
    if (this.emergencyFollowups.has(followup.callId)) return false;
    // Like the table's foreign key: only for a call that exists.
    if (!this.calls.has(followup.callId)) throw new Error("emergency_followups: no such call");
    this.emergencyFollowups.set(followup.callId, structuredClone(followup));
    return true;
  }

  async saveEmergencyFollowup(followup: EmergencyFollowup): Promise<void> {
    // Like the table's cascade: a follow-up whose call is gone is gone too.
    if (!this.calls.has(followup.callId)) { this.emergencyFollowups.delete(followup.callId); return; }
    // Like the table: one shop never writes over another's row.
    if (this.calls.get(followup.callId)!.tenantId !== followup.tenantId) return;
    const existing = this.emergencyFollowups.get(followup.callId);
    if (existing && existing.tenantId !== followup.tenantId) return;
    this.emergencyFollowups.set(followup.callId, structuredClone(followup));
  }

  async getEmergencyFollowup(callId: string): Promise<EmergencyFollowup | null> {
    const found = this.emergencyFollowups.get(callId);
    return found ? structuredClone(found) : null;
  }

  async listDueEmergencyFollowups(now: string, limit: number): Promise<EmergencyFollowup[]> {
    return [...this.emergencyFollowups.values()]
      .filter((item) => item.dueAt !== null && Date.parse(item.dueAt) <= Date.parse(now))
      .sort((left, right) => Date.parse(left.dueAt!) - Date.parse(right.dueAt!))
      .slice(0, limit).map((item) => structuredClone(item));
  }

  async listEmergencyFollowupsForCalls(tenantId: string, callIds: string[]): Promise<EmergencyFollowup[]> {
    const wanted = new Set(callIds);
    return [...this.emergencyFollowups.values()].filter((item) => item.tenantId === tenantId && wanted.has(item.callId)).map((item) => structuredClone(item));
  }

  async insertChase(item: ChaseItem): Promise<boolean> {
    if (this.chases.has(item.callId)) return false;
    // Like the table's foreign key: only for a call that exists.
    if (!this.calls.has(item.callId)) throw new Error("chase_queue: no such call");
    this.chases.set(item.callId, structuredClone(item));
    return true;
  }

  async saveChase(item: ChaseItem): Promise<void> {
    // Like the table's cascade and tenant check: gone with its call, and one shop never writes another's row.
    const call = this.calls.get(item.callId);
    if (!call) { this.chases.delete(item.callId); return; }
    if (call.tenantId !== item.tenantId) return;
    const existing = this.chases.get(item.callId);
    if (existing && existing.tenantId !== item.tenantId) return;
    if (item.chaseCallId && [...this.chases.values()].some((other) => other.callId !== item.callId && other.chaseCallId === item.chaseCallId)) throw new Error("chase_queue: chase call already linked");
    this.chases.set(item.callId, structuredClone(item));
  }

  async getChase(callId: string): Promise<ChaseItem | null> {
    const found = this.chases.get(callId);
    return found ? structuredClone(found) : null;
  }

  async getChaseByChaseCall(chaseCallId: string): Promise<ChaseItem | null> {
    const found = [...this.chases.values()].find((item) => item.chaseCallId === chaseCallId);
    return found ? structuredClone(found) : null;
  }

  async listDueChases(now: string, limit: number, tenantIds?: readonly string[]): Promise<ChaseItem[]> {
    return [...this.chases.values()]
      .filter((item) => item.dueAt !== null && Date.parse(item.dueAt) <= Date.parse(now) && (!tenantIds || tenantIds.includes(item.tenantId)))
      .sort((left, right) => Date.parse(left.dueAt!) - Date.parse(right.dueAt!))
      .slice(0, limit).map((item) => structuredClone(item));
  }

  async countChasesForNumberSince(tenantId: string, phone: string, since: string): Promise<number> {
    return [...this.chases.values()].filter((item) => item.tenantId === tenantId && item.phone === phone && Date.parse(item.createdAt) >= Date.parse(since)).length;
  }

  async listActiveChases(filter: { tenantId?: string; phone?: string }): Promise<ChaseItem[]> {
    return [...this.chases.values()]
      .filter((item) => (item.status === "waiting" || item.status === "calling") && (!filter.tenantId || item.tenantId === filter.tenantId) && (!filter.phone || item.phone === filter.phone))
      .map((item) => structuredClone(item));
  }

  async addChaseDoNotCall(tenantId: string, phone: string, _at?: string): Promise<boolean> {
    // Like the table's foreign key: only for a shop that exists.
    if (!this.configs.has(tenantId)) throw new Error("chase_do_not_call: no such shop");
    const key = `${tenantId}:${phone}`;
    if (this.chaseDoNotCall.has(key)) return false;
    this.chaseDoNotCall.add(key);
    return true;
  }

  async isChaseDoNotCall(tenantId: string, phone: string): Promise<boolean> {
    return this.chaseDoNotCall.has(`${tenantId}:${phone}`);
  }

  async listOpenEmergencyFollowups(tenantId: string, limit: number): Promise<EmergencyFollowup[]> {
    return [...this.emergencyFollowups.values()]
      .filter((item) => item.tenantId === tenantId && item.status !== "handled")
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, limit).map((item) => structuredClone(item));
  }

  async markRetentionFailed(callId: string, at: string): Promise<void> {
    if (this.calls.has(callId)) this.retentionFailures.set(callId, at);
  }

  async upsertCustomer(customer: CustomerRecord): Promise<void> {
    const key = `${customer.tenantId}:${customer.phone}`;
    const existing = this.customers.get(key);
    this.customers.set(key, structuredClone(existing ? { ...customer, id: existing.id, createdAt: existing.createdAt } : customer));
  }

  async isKnownCustomer(tenantId: string, phone: string): Promise<boolean> {
    return this.customers.has(`${tenantId}:${phone}`);
  }

  async getBookingForCall(callId: string): Promise<BookingRecord | null> {
    return structuredClone([...this.bookings.values()].find((booking) => booking.callId === callId) ?? null);
  }

  async saveBooking(booking: BookingRecord): Promise<void> {
    this.bookings.set(booking.id, structuredClone(booking));
  }

  async getCallbackTaskForCall(callId: string): Promise<CallbackTask | null> {
    return structuredClone([...this.callbackTasks.values()].find((task) => task.callId === callId) ?? null);
  }

  async listDueSnoozedCallbackTasks(tenantId: string, now: string, limit: number): Promise<CallbackTask[]> {
    return structuredClone([...this.callbackTasks.values()]
      .filter((task) => task.tenantId === tenantId && task.status === "snoozed" && Date.parse(task.dueAt) <= Date.parse(now))
      .sort((left, right) => Date.parse(left.dueAt) - Date.parse(right.dueAt))
      .slice(0, limit));
  }

  async listOpenCallbackTasks(tenantId: string, limit: number): Promise<CallbackTask[]> {
    return structuredClone([...this.callbackTasks.values()]
      .filter((task) => task.tenantId === tenantId && task.status === "open")
      .sort((left, right) => {
        if (left.priority !== right.priority) return left.priority === "high" ? -1 : 1;
        return left.dueAt.localeCompare(right.dueAt);
      })
      .slice(0, limit));
  }

  async listCallbackTasks(tenantId: string, limit: number): Promise<CallbackTask[]> {
    return structuredClone([...this.callbackTasks.values()]
      .filter((task) => task.tenantId === tenantId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, limit));
  }

  async saveCallbackTask(task: CallbackTask): Promise<void> {
    const existing = [...this.callbackTasks.values()].find((item) => item.callId === task.callId);
    this.callbackTasks.set(existing?.id ?? task.id, structuredClone(existing ? { ...task, id: existing.id, createdAt: existing.createdAt } : task));
  }

  async addToolEvent(event: ToolEvent): Promise<void> {
    const events = this.toolEvents.get(event.callId) ?? [];
    events.push(structuredClone(event));
    this.toolEvents.set(event.callId, events);
  }

  async listToolEvents(callId: string): Promise<ToolEvent[]> {
    return structuredClone(this.toolEvents.get(callId) ?? []);
  }

  async enqueueNotification(notification: OutboxNotification): Promise<boolean> {
    if ([...this.notifications.values()].some((item) => item.idempotencyKey === notification.idempotencyKey)) return false;
    this.notifications.set(notification.id, structuredClone(notification));
    return true;
  }

  async cancelPendingNotification(idempotencyKey: string): Promise<boolean> {
    const item = [...this.notifications.values()].find((candidate) => candidate.idempotencyKey === idempotencyKey);
    if (!item || (item.state !== "pending" && item.state !== "retry")) return false;
    item.state = "cancelled";
    return true;
  }

  async claimDueNotifications(now: string, limit: number): Promise<OutboxNotification[]> {
    const candidates = [...this.notifications.values()]
      .filter((item) => (item.state === "pending" || item.state === "retry") && item.nextAttemptAt <= now)
      .sort((left, right) => (left.priority === right.priority ? left.createdAt.localeCompare(right.createdAt) : left.priority === "high" ? -1 : 1))
      .slice(0, limit);
    for (const item of candidates) {
      item.state = "sending";
      item.attempts += 1;
      this.notifications.set(item.id, item);
    }
    return structuredClone(candidates);
  }

  async requeueStaleNotifications(staleBefore: string, now: string): Promise<number> {
    let count = 0;
    for (const [id, notification] of this.notifications) {
      if (notification.state !== "sending" || notification.nextAttemptAt > staleBefore) continue;
      this.notifications.set(id, { ...notification, state: "retry", nextAttemptAt: now, lastError: "Recovered after interrupted delivery" });
      count += 1;
    }
    return count;
  }

  async saveNotification(notification: OutboxNotification): Promise<void> {
    this.notifications.set(notification.id, structuredClone(notification));
  }

  async getNotificationByProviderReceipt(providerReceipt: string): Promise<OutboxNotification | null> {
    return structuredClone([...this.notifications.values()].find((item) => item.providerReceipt === providerReceipt) ?? null);
  }

  async listNotifications(callId: string): Promise<OutboxNotification[]> {
    return [...this.notifications.values()]
      .filter((item) => item.callId === callId)
      .map((item) => structuredClone(item));
  }


  async setSmsOptOut(tenantId: string, phone: string, optedOut: boolean): Promise<void> {
    this.smsOptOuts.set(`${tenantId}:${phone}`, optedOut);
  }

  async isSmsOptedOut(tenantId: string, phone: string): Promise<boolean> {
    return this.smsOptOuts.get(`${tenantId}:${phone}`) === true;
  }

  async claimSmsStopNotice(phone: string, notificationId: string, _now: string, firstAttempt: boolean): Promise<boolean> {
    if (firstAttempt && !this.smsStopNotices.has(phone)) this.smsStopNotices.set(phone, notificationId);
    return this.smsStopNotices.get(phone) === notificationId;
  }

  async releaseSmsStopNotice(notificationId: string): Promise<void> {
    for (const [phone, holder] of this.smsStopNotices) if (holder === notificationId) this.smsStopNotices.delete(phone);
  }

  async resetSmsStopNotice(phone: string): Promise<void> {
    this.smsStopNotices.delete(phone);
  }

  async applySmsConsent(input: { eventId: string; phone: string; optedOut: boolean; tenantIds: string[] }): Promise<boolean> {
    if (this.webhookEvents.has(input.eventId)) return false;
    // Like the transaction: all of it or none of it.
    const optOuts = new Map(this.smsOptOuts);
    const notices = new Map(this.smsStopNotices);
    try {
      for (const tenantId of input.tenantIds) await this.setSmsOptOut(tenantId, input.phone, input.optedOut);
      if (!input.optedOut) await this.resetSmsStopNotice(input.phone);
    } catch (error) {
      this.smsOptOuts.clear();
      for (const [key, value] of optOuts) this.smsOptOuts.set(key, value);
      this.smsStopNotices.clear();
      for (const [key, value] of notices) this.smsStopNotices.set(key, value);
      throw error;
    }
    this.webhookEvents.set(input.eventId, new Date().toISOString());
    return true;
  }

  async savePilotSignup(signup: PilotSignup): Promise<void> {
    const key = signup.email.toLowerCase();
    const existing = this.pilotSignups.get(key);
    this.pilotSignups.set(key, structuredClone(existing
      ? { ...signup, id: existing.id, status: existing.status, createdAt: existing.createdAt }
      : signup));
  }

  async listPilotSignups(limit: number): Promise<PilotSignup[]> {
    return [...this.pilotSignups.values()]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, limit)
      .map((signup) => structuredClone(signup));
  }

  async createOwnerWorkspace(input: OwnerWorkspaceInput): Promise<boolean> {
    const emailKey = input.account.email.trim().toLowerCase();
    if ([...this.ownerAccounts.values()].some((account) => account.email.toLowerCase() === emailKey || account.tenantId === input.account.tenantId)) return false;
    this.configs.set(input.config.tenantId, structuredClone(input.config));
    if (input.ownerPhone) this.integrationSecrets.set(`${input.config.tenantId}:notifications:owner-primary`, input.ownerPhone);
    this.ownerAccounts.set(input.account.id, structuredClone(input.account));
    return true;
  }

  async getOwnerAccountByEmail(email: string): Promise<OwnerAccount | null> {
    const normalized = email.trim().toLowerCase();
    return structuredClone([...this.ownerAccounts.values()].find((account) => account.email.toLowerCase() === normalized) ?? null);
  }

  async createTeamAccount(account: OwnerAccount): Promise<boolean> {
    if (await this.getOwnerAccountByEmail(account.email) || !this.configs.has(account.tenantId)) return false;
    this.ownerAccounts.set(account.id, structuredClone({ ...account, role: "member" }));
    return true;
  }

  async listTeamAccounts(tenantId: string): Promise<OwnerAccount[]> {
    return structuredClone([...this.ownerAccounts.values()].filter((account) => account.tenantId === tenantId));
  }

  async getOwnerAccountById(accountId: string): Promise<OwnerAccount | null> {
    return structuredClone(this.ownerAccounts.get(accountId) ?? null);
  }

  async getOwnerAccountByTenant(tenantId: string): Promise<OwnerAccount | null> {
    return structuredClone([...this.ownerAccounts.values()].find((account) => account.tenantId === tenantId && account.role !== "member") ?? null);
  }

  async listOwnerAccounts(limit: number): Promise<OwnerAccount[]> {
    return [...this.ownerAccounts.values()]
      .filter((account) => account.role !== "member")
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, limit)
      .map((account) => structuredClone(account));
  }

  readonly passwordResets = new Map<string, { accountId: string; expiresAt: string; usedAt: string | null }>();

  async createPasswordReset(accountId: string, tokenHash: string, expiresAt: string): Promise<void> {
    this.passwordResets.set(tokenHash, { accountId, expiresAt, usedAt: null });
  }

  async consumePasswordReset(tokenHash: string, now: string): Promise<string | null> {
    const reset = this.passwordResets.get(tokenHash);
    if (!reset || reset.usedAt || reset.expiresAt <= now) return null;
    reset.usedAt = now;
    return reset.accountId;
  }

  async updateOwnerPassword(accountId: string, passwordHash: string, updatedAt: string): Promise<void> {
    const account = this.ownerAccounts.get(accountId);
    if (account) this.ownerAccounts.set(accountId, { ...account, passwordHash, sessionVersion: (account.sessionVersion ?? 0) + 1, updatedAt });
    for (const [hash, reset] of this.passwordResets) if (reset.accountId === accountId) this.passwordResets.delete(hash);
  }

  async listBookingsForTenant(tenantId: string): Promise<BookingRecord[]> {
    return [...this.bookings.values()].filter((booking) => booking.tenantId === tenantId).map((booking) => structuredClone(booking));
  }

  readonly signInLinks = new Map<string, { email: string; expiresAt: string; usedAt: string | null }>();

  async createSignInLink(tokenHash: string, email: string, expiresAt: string, now: string): Promise<void> {
    for (const [hash, link] of this.signInLinks) if (link.expiresAt < now) this.signInLinks.delete(hash);
    const dayAgo = new Date(Date.parse(now) - 24 * 60 * 60_000).toISOString();
    for (const [id, item] of this.notifications) if (item.tenantId === SIGN_IN_LINK_OUTBOX_TENANT && item.createdAt < dayAgo) this.notifications.delete(id);
    this.signInLinks.set(tokenHash, { email: email.trim().toLowerCase(), expiresAt, usedAt: null });
  }

  async consumeSignInLink(tokenHash: string, now: string): Promise<string | null> {
    const link = this.signInLinks.get(tokenHash);
    if (!link || link.usedAt || link.expiresAt <= now) return null;
    link.usedAt = now;
    return link.email;
  }

  async markOwnerEmailVerified(accountId: string, verifiedAt: string, replacePasswordHash: string | null): Promise<void> {
    const account = this.ownerAccounts.get(accountId);
    if (!account) return;
    this.ownerAccounts.set(accountId, {
      ...account, emailVerifiedAt: verifiedAt, updatedAt: verifiedAt,
      ...(replacePasswordHash === null ? {} : { passwordHash: replacePasswordHash, sessionVersion: (account.sessionVersion ?? 0) + 1 }),
    });
  }

  async revokeOwnerSessions(accountId: string, updatedAt: string): Promise<void> {
    const account = this.ownerAccounts.get(accountId);
    if (account) this.ownerAccounts.set(accountId, { ...account, sessionVersion: (account.sessionVersion ?? 0) + 1, updatedAt });
  }

  async updateOwnerAccountStatus(accountId: string, status: OwnerAccount["status"], updatedAt: string): Promise<boolean> {
    const account = this.ownerAccounts.get(accountId);
    if (!account) return false;
    this.ownerAccounts.set(accountId, { ...account, status, updatedAt });
    return true;
  }

  async getUsageSummary(tenantId: string, periodStart: string, periodEnd: string): Promise<UsageSummary> {
    const calls = [...this.calls.values()].filter((call) => call.tenantId === tenantId && call.startedAt >= periodStart && call.startedAt < periodEnd);
    const billable = calls.filter((call) => usageClass(call) === "billable");
    return {
      periodStart,
      periodEnd,
      billableCalls: billable.length,
      excludedSpamCalls: calls.filter((call) => usageClass(call) === "spam").length,
      excludedShortCalls: calls.filter((call) => usageClass(call) === "short").length,
      billedMinutes: billable.reduce((total, call) => total + billedMinutesFor(call), 0),
    };
  }

  async saveProviderRoute(route: ProviderRoute): Promise<void> {
    this.providerRoutes.set(`${route.provider}:${route.externalId}`, structuredClone(route));
  }

  async getProviderRoute(provider: ProviderRoute["provider"], externalId: string): Promise<ProviderRoute | null> {
    return structuredClone(this.providerRoutes.get(`${provider}:${externalId}`) ?? null);
  }

  async getProviderRouteForTenant(provider: ProviderRoute["provider"], tenantId: string): Promise<ProviderRoute | null> {
    return structuredClone([...this.providerRoutes.values()].find((route) => route.provider === provider && route.tenantId === tenantId) ?? null);
  }

  async upsertCreatorGrant(input: { id: string; email: string; plan: CreatorGrant["plan"]; endsAt: string; note: string; at: string }): Promise<CreatorGrant> {
    const existing = [...this.creatorGrants.values()].find((grant) => grant.email === input.email);
    const grant: CreatorGrant = existing
      ? { ...existing, plan: input.plan, endsAt: input.endsAt, note: input.note, revokedAt: null, endedAt: null, endedReason: null }
      : { id: input.id, email: input.email, plan: input.plan, endsAt: input.endsAt, note: input.note, createdAt: input.at, revokedAt: null, claimedTenantId: null, claimedAt: null, endedAt: null, endedReason: null };
    this.creatorGrants.set(grant.id, grant);
    return structuredClone(grant);
  }

  async listCreatorGrants(limit: number): Promise<CreatorGrant[]> {
    return [...this.creatorGrants.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit).map((grant) => structuredClone(grant));
  }

  async getCreatorGrant(id: string): Promise<CreatorGrant | null> {
    const grant = this.creatorGrants.get(id);
    return grant ? structuredClone(grant) : null;
  }

  async getCreatorGrantByEmail(email: string): Promise<CreatorGrant | null> {
    const grant = [...this.creatorGrants.values()].find((item) => item.email === email);
    return grant ? structuredClone(grant) : null;
  }

  async claimCreatorGrant(email: string, tenantId: string, at: string): Promise<CreatorGrant | null> {
    const grant = [...this.creatorGrants.values()].find((item) => item.email === email);
    if (!grant || grant.revokedAt || grant.endsAt <= at || (grant.claimedTenantId !== null && grant.claimedTenantId !== tenantId)) return null;
    const claimed = { ...grant, claimedTenantId: tenantId, claimedAt: grant.claimedAt ?? at, endedAt: null, endedReason: null };
    this.creatorGrants.set(grant.id, claimed);
    return structuredClone(claimed);
  }

  async listDueCreatorGrants(now: string, after: string | null, limit: number): Promise<CreatorGrant[]> {
    return [...this.creatorGrants.values()]
      .filter((grant) => grant.claimedTenantId !== null && grant.endedAt === null && (grant.revokedAt !== null || Date.parse(grant.endsAt) <= Date.parse(now)) && (after === null || grant.id > after))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, limit)
      .map((grant) => structuredClone(grant));
  }

  async hasClaimedCreatorGrants(): Promise<boolean> {
    return [...this.creatorGrants.values()].some((grant) => grant.claimedTenantId !== null);
  }

  async markCreatorGrantEnded(id: string, at: string, reason: "ended" | "removed" | "converted_to_paid"): Promise<void> {
    const grant = this.creatorGrants.get(id);
    if (!grant || grant.endedAt !== null) return;
    if (reason !== "converted_to_paid" && grant.revokedAt === null && Date.parse(grant.endsAt) > Date.parse(at)) return;
    this.creatorGrants.set(id, { ...grant, endedAt: at, endedReason: reason });
  }

  async revokeCreatorGrant(id: string, at: string): Promise<CreatorGrant | null> {
    const grant = this.creatorGrants.get(id);
    if (!grant) return null;
    const revoked = { ...grant, revokedAt: grant.revokedAt ?? at };
    this.creatorGrants.set(id, revoked);
    return structuredClone(revoked);
  }

  async saveSubscription(subscription: SubscriptionRecord): Promise<void> {
    const existing = this.subscriptions.get(subscription.tenantId);
    if (existing && existing.providerEventCreatedAt > subscription.providerEventCreatedAt) return;
    this.subscriptions.set(subscription.tenantId, structuredClone(subscription));
  }

  async getSubscription(tenantId: string): Promise<SubscriptionRecord | null> {
    return structuredClone(this.subscriptions.get(tenantId) ?? null);
  }

  async purgePlatformSecrets(providers: readonly string[], before: string): Promise<number> {
    let purged = 0;
    for (const provider of providers) {
      const prefix = `${PLATFORM_TENANT_ID}:${provider}:`;
      for (const id of [...this.integrationSecrets.keys()]) {
        if (!id.startsWith(prefix) || (this.integrationSecretSavedAt.get(id) ?? "") >= before) continue;
        this.integrationSecrets.delete(id);
        this.integrationSecretSavedAt.delete(id);
        purged += 1;
      }
    }
    return purged;
  }

  async purgeWebhookEvents(before: string): Promise<number> {
    let purged = 0;
    for (const [eventId, receivedAt] of this.webhookEvents) {
      if (receivedAt >= before) continue;
      this.webhookEvents.delete(eventId);
      purged += 1;
    }
    return purged;
  }

  async incrementToolCallCount(providerCallId: string, tool: string, now: string): Promise<number> {
    const key = `${providerCallId}\u0000${tool}`;
    const count = (this.toolCallCounts.get(key)?.count ?? 0) + 1;
    this.toolCallCounts.set(key, { count, updatedAt: now });
    return count;
  }

  async claimToolResult(providerCallId: string, idempotencyKey: string, now: string, staleBefore: string): Promise<ToolClaim> {
    const key = `${providerCallId}\u0000${idempotencyKey}`;
    const existing = this.toolResults.get(key);
    if (!existing) {
      this.toolResults.set(key, { result: null, claimedAt: now, createdAt: now });
      return { status: "claimed" };
    }
    if (existing.result === null && Date.parse(existing.claimedAt) < Date.parse(staleBefore)) {
      existing.claimedAt = now;
      return { status: "claimed" };
    }
    return existing.result === null ? { status: "pending" } : { status: "done", result: JSON.parse(existing.result) as unknown };
  }

  async getToolResult(providerCallId: string, idempotencyKey: string): Promise<{ status: "pending" } | { status: "done"; result: unknown } | null> {
    const existing = this.toolResults.get(`${providerCallId}\u0000${idempotencyKey}`);
    if (!existing) return null;
    return existing.result === null ? { status: "pending" } : { status: "done", result: JSON.parse(existing.result) as unknown };
  }

  async completeToolResult(providerCallId: string, idempotencyKey: string, result: unknown, _now: string): Promise<void> {
    const existing = this.toolResults.get(`${providerCallId}\u0000${idempotencyKey}`);
    // Serialized like the jsonb column, so both stores hand back the same value.
    if (existing && existing.result === null) existing.result = JSON.stringify(result ?? null);
  }

  async releaseToolResult(providerCallId: string, idempotencyKey: string): Promise<void> {
    const key = `${providerCallId}\u0000${idempotencyKey}`;
    if (this.toolResults.get(key)?.result === null) this.toolResults.delete(key);
  }

  async purgeToolLedger(before: string): Promise<number> {
    let purged = 0;
    for (const [key, entry] of this.toolCallCounts) {
      if (Date.parse(entry.updatedAt) >= Date.parse(before)) continue;
      this.toolCallCounts.delete(key);
      purged += 1;
    }
    for (const [key, entry] of this.toolResults) {
      if (Date.parse(entry.createdAt) >= Date.parse(before)) continue;
      this.toolResults.delete(key);
      purged += 1;
    }
    return purged;
  }
}

export class InMemoryCalendar implements CalendarPort {
  readonly events: Array<{ slot: AvailabilitySlot; eventId: string; idempotencyKey?: string }> = [];
  failAvailability = false;
  failCreate: "none" | "known" | "unknown" = "none";
  failVerify = false;

  async listAvailableSlots(input: {
    windowStart: string;
    windowEnd: string;
    durationMinutes: number;
    timezone: string;
    bookableHours: BusinessConfig["bookableHours"];
    minimumLeadTimeMinutes: number;
    now: string;
    daysOff?: BusinessConfig["daysOff"];
  }, options?: CallOptions): Promise<AvailabilitySlot[]> {
    options?.signal?.throwIfAborted();
    if (this.failAvailability) throw new Error("Calendar unavailable");
    const earliest = Date.parse(input.now) + input.minimumLeadTimeMinutes * 60_000;
    const start = new Date(Math.max(Date.parse(input.windowStart), earliest));
    const end = new Date(start.getTime() + input.durationMinutes * 60_000);
    if (end.toISOString() > input.windowEnd) return [];
    const slot = { start: start.toISOString(), end: end.toISOString() };
    const available = isWithinBookableHours(slot.start, input.timezone, input.bookableHours)
      && !slotTouchesDayOff(start, end, input.timezone, input.daysOff)
      && await this.isFree({ tenantId: "demo", slot });
    return available ? [slot] : [];
  }

  async isFree(input: { tenantId: string; slot: AvailabilitySlot }, options?: CallOptions): Promise<boolean> {
    options?.signal?.throwIfAborted();
    if (this.failAvailability) throw new Error("Calendar unavailable");
    const start = Date.parse(input.slot.start);
    const end = Date.parse(input.slot.end);
    return !this.events.some((event) => start < Date.parse(event.slot.end) && end > Date.parse(event.slot.start));
  }

  async createEvent(attempt: BookingAttempt, options?: CreateEventOptions): Promise<{ status: "confirmed" | "unknown"; providerEventId: string | null }> {
    options?.signal?.throwIfAborted();
    if (this.failCreate === "known") throw new Error("Calendar rejected event");
    if (this.failCreate === "unknown") return { status: "unknown", providerEventId: null };
    // Like Google's 409 on a client-chosen id: the same idempotency key is the same event.
    const eventId = `demo-${createHash("sha256").update(attempt.idempotencyKey).digest("hex").slice(0, 32)}`;
    if (this.events.some((event) => event.eventId === eventId)) return { status: "confirmed", providerEventId: eventId };
    if (!(await this.isFree({ tenantId: attempt.tenantId, slot: attempt.slot }))) throw new Error("Calendar conflict");
    options?.onDispatch?.(eventId);
    this.events.push({ slot: structuredClone(attempt.slot), eventId, idempotencyKey: attempt.idempotencyKey });
    return { status: "confirmed", providerEventId: eventId };
  }

  async findEvent(attempt: BookingAttempt, options?: CallOptions): Promise<string | null> {
    options?.signal?.throwIfAborted();
    return this.events.find((event) => event.idempotencyKey === attempt.idempotencyKey)?.eventId ?? null;
  }

  async verifyEvent(input: { providerEventId: string; slot: AvailabilitySlot }, options?: CallOptions): Promise<boolean> {
    options?.signal?.throwIfAborted();
    if (this.failVerify) return false;
    return this.events.some((event) => event.eventId === input.providerEventId && event.slot.start === input.slot.start && event.slot.end === input.slot.end);
  }

  async deleteEvent(input: { tenantId: string; providerEventId: string }): Promise<void> {
    const index = this.events.findIndex((event) => event.eventId === input.providerEventId);
    if (index >= 0) this.events.splice(index, 1);
  }
}

function isWithinBookableHours(start: string, timeZone: string, hours: BusinessConfig["bookableHours"]): boolean {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(start));
  const read = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? "";
  const weekday = read("weekday");
  if (weekday === "Sun" && !hours.weekends) return false;
  if (weekday === "Sat" && !hours.weekends && !hours.saturday) return false;
  const minute = Number(read("hour")) * 60 + Number(read("minute"));
  const toMinute = (value: string): number => {
    const [h = "0", m = "0"] = value.split(":");
    return Number(h) * 60 + Number(m);
  };
  const end = weekday === "Sat" && !hours.weekends && hours.saturdayEnd ? hours.saturdayEnd : hours.weekdayEnd;
  return minute >= toMinute(hours.weekdayStart) && minute < toMinute(end);
}

export class CapturingNotificationSender implements NotificationPort {
  readonly sent: OutboxNotification[] = [];
  fail = false;

  async send(notification: OutboxNotification): Promise<{ providerReceipt: string }> {
    if (this.fail) throw new Error("SMS provider timeout");
    this.sent.push(structuredClone(notification));
    return { providerReceipt: `demo-message-${this.sent.length}` };
  }
}
