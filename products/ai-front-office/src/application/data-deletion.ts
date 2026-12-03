import type { Store } from "../ports.js";
import { RECORDING_RECHECK_MS, RECORDING_SETTLE_MS } from "../domain/recordings.js";
import type { CallRecord } from "../domain/models.js";

/** How long a deleted call's provider audio keeps being looked for (late recordings): two days. */
export const RECORDING_DELETION_WINDOW_MS = 48 * 60 * 60_000;
/** A finished deletion job is removed this long after it finished. */
export const RECORDING_DELETION_KEEP_MS = 7 * 24 * 60 * 60_000;
import { registerPotentialRecording } from "./call-recovery.js";

/** How far back the hourly pass looks for calls whose registration failed at the start. */
export const RECORDING_REGISTRATION_LOOKBACK_MS = 3 * 24 * 60 * 60_000;

export interface RecordingDeletionPort {
  deleteForCall(providerCallId: string): Promise<void>;
  /** The call's recording's download link, or null when the provider has none (used to confirm a deletion). */
  getDownloadUrl?(providerCallId: string): Promise<string | null>;
}

/**
 * Deletes call evidence we hold. Appointments already written to the owner's
 * calendar are real work and are never removed here.
 */
export class DataDeletionService {
  constructor(
    private readonly store: Store,
    private readonly recordings: RecordingDeletionPort | null,
    private readonly clock: { now(): Date } = { now: () => new Date() },
    /** beforeCallDeleted: runs for every call deleted here, from any route, before it goes (Chase: stop its call back). */
    private readonly options: { beforeCallDeleted?: (tenantId: string, callId: string) => Promise<void> } = {},
  ) {}

  /** Whether the provider may hold audio for this call (a link, recorded when it happened, or a tracking row). */
  private async mayHaveAudio(call: CallRecord): Promise<boolean> {
    return Boolean(call.recordingUrl) || call.recordingExpected === true || (await this.store.getCallRecordingTrack(call.id))?.state === "open";
  }

  /**
   * Before a call's rows go: a deletion job that outlives them (recording_deletions), so audio Telnyx finishes after
   * the call is deleted is still deleted. Retried by processRecordingDeletions until none is left or the window ends.
   */
  private async enqueueDeletion(call: CallRecord): Promise<void> {
    const now = this.clock.now();
    await this.store.enqueueRecordingDeletion({
      callId: call.id, tenantId: call.tenantId, providerCallId: call.providerCallId, endedAt: call.endedAt ?? call.startedAt,
      giveUpAt: new Date(now.getTime() + RECORDING_DELETION_WINDOW_MS).toISOString(), nextAttemptAt: new Date(now.getTime() + RECORDING_RECHECK_MS).toISOString(),
      attempts: 0, lastError: null, outcome: null, doneAt: null, createdAt: now.toISOString(),
    });
  }

  /**
   * The deletion jobs that are due: delete at the provider again, and finish once none is left at least an hour after
   * both the call and the job (a recording can land late), or give up when the window ends.
   */
  async processRecordingDeletions(now = this.clock.now(), limit = 200): Promise<{ deleted: number; pending: number; gaveUp: number }> {
    const result = { deleted: 0, pending: 0, gaveUp: 0 };
    if (!this.recordings) return result;
    const at = now.toISOString();
    for (const job of await this.store.listDueRecordingDeletions(at, limit)) {
      let left: string | null = "unknown";
      let error: string | null = null;
      try {
        await this.recordings.deleteForCall(job.providerCallId);
        left = this.recordings.getDownloadUrl ? await this.recordings.getDownloadUrl(job.providerCallId) : null;
      } catch (failure) {
        error = (failure instanceof Error ? failure.message : "failed").slice(0, 200);
      }
      const settled = now.getTime() - Math.max(Date.parse(job.endedAt), Date.parse(job.createdAt)) >= RECORDING_SETTLE_MS;
      if (!error && !left && settled) {
        await this.store.saveRecordingDeletion({ ...job, attempts: job.attempts + 1, lastError: null, outcome: "deleted", doneAt: at });
        result.deleted += 1;
      } else if (now.getTime() >= Date.parse(job.giveUpAt)) {
        await this.store.saveRecordingDeletion({ ...job, attempts: job.attempts + 1, lastError: error ?? (left ? "recording still there" : null), outcome: "gave_up", doneAt: at });
        result.gaveUp += 1;
      } else {
        await this.store.saveRecordingDeletion({ ...job, attempts: job.attempts + 1, lastError: error ?? (left ? "recording still there" : null), nextAttemptAt: new Date(now.getTime() + (settled ? RECORDING_SETTLE_MS : RECORDING_RECHECK_MS)).toISOString() });
        result.pending += 1;
      }
    }
    // A finished job (its tenant, provider ids, any error) is kept a week for support, then removed.
    await this.store.purgeRecordingDeletions(new Date(now.getTime() - RECORDING_DELETION_KEEP_MS).toISOString());
    return result;
  }

  async deleteCall(tenantId: string, callId: string): Promise<boolean> {
    const call = await this.store.getCall(callId);
    if (!call || call.tenantId !== tenantId) return false;
    await this.options.beforeCallDeleted?.(tenantId, callId);
    // A link, or a call that may have audio without one (call_recordings): the provider's copy goes first.
    // A link, a call that may have audio without one (call_recordings), or one recorded when it happened
    // (recording_expected): the provider's copy goes first, by the call's id.
    if (await this.mayHaveAudio(call)) {
      if (!this.recordings) throw new Error("Recording deletion is not configured");
      await this.enqueueDeletion(call);
      await this.recordings.deleteForCall(call.providerCallId);
    }
    return this.store.deleteCall(tenantId, callId);
  }

  /**
   * Delete a whole shop. Provider recordings go first: if any cannot be deleted,
   * nothing local is removed so the owner can retry. Calendar appointments stay.
   */
  async deleteWorkspace(tenantId: string): Promise<void> {
    await this.deleteRecordings(tenantId);
    await this.store.deleteWorkspace(tenantId);
  }

  /** Every provider recording for the shop. Safe to repeat: recordings already gone aren't found again. */
  async deleteRecordings(tenantId: string): Promise<void> {
    const calls = await this.store.listCalls(tenantId, 100_000);
    for (const call of calls) {
      if (!await this.mayHaveAudio(call)) continue;
      if (!this.recordings) throw new Error("Recording deletion is not configured");
      await this.enqueueDeletion(call);
      await this.recordings.deleteForCall(call.providerCallId);
    }
  }

  /**
   * Call recordings are kept RECORDING_KEEP_DAYS days: older ones are deleted at the provider and the call keeps its
   * transcript, with no recording link. A failure backs off for 24 hours so one stuck call never blocks the rest.
   */
  async deleteOldRecordings(startedBefore: string, limit = 100, now = new Date().toISOString()): Promise<{ deleted: number; failed: number }> {
    if (!this.recordings) return { deleted: 0, failed: 0 };
    const calls = await this.store.listCallsWithRecordingsStartedBefore(startedBefore, limit, now);
    let deleted = 0;
    let failed = 0;
    for (const call of calls) {
      try {
        await this.recordings.deleteForCall(call.providerCallId);
        await this.store.saveCall({ ...call, recordingUrl: null, updatedAt: now });
        deleted += 1;
      } catch {
        failed += 1;
        await this.store.markRetentionFailed(call.id, now);
      }
    }
    return { deleted, failed };
  }

  /**
   * Every call that may have audio at the provider (call_recordings) whose check is due: a kept recording past its
   * keep is deleted; one due for deletion is deleted again. Done only once the provider confirms none is left, and
   * only an hour or more after the call (a recording can land late). A failure waits longer each time, up to a day.
   */
  /**
   * A call whose registration failed at its start (the Telnyx assistant records regardless) is registered from the
   * call's own record: every recent call marked recording_expected with no call_recordings row, so its audio is kept
   * for 90 days and then deleted like any other.
   */
  async recoverRecordingRegistrations(now = new Date(), limit = 500): Promise<number> {
    let registered = 0;
    // Only calls that were recorded when they happened (recording_expected), whatever the switch says today: one
    // recorded before the owner turned recordings off is still kept 90 days and then deleted like any other.
    for (const call of await this.store.listCallsWithoutRecordingTrack(new Date(now.getTime() - RECORDING_REGISTRATION_LOOKBACK_MS).toISOString(), limit)) {
      // The retention decided when the call started: kept 90 days, or (an Off change still pending) deleted now.
      const keep = call.recordingRetention !== "delete_now";
      if (await registerPotentialRecording(this.store, call, { callRecordings: keep, callRecordingsSyncPending: !keep }, now)) registered += 1;
    }
    return registered;
  }

  async processRecordingTracks(now = new Date(), limit = 100): Promise<{ done: number; pending: number; failed: number }> {
    const result = { done: 0, pending: 0, failed: 0 };
    if (!this.recordings) return result;
    const at = now.toISOString();
    for (const row of await this.store.listDueCallRecordings(at, limit)) {
      if (row.keepUntil && Date.parse(row.keepUntil) > now.getTime()) {
        await this.store.saveCallRecordingTrack({ ...row, nextCheckAt: row.keepUntil, updatedAt: at });
        continue;
      }
      try {
        await this.recordings.deleteForCall(row.providerCallId);
        const left = this.recordings.getDownloadUrl ? await this.recordings.getDownloadUrl(row.providerCallId) : null;
        const settled = now.getTime() - Date.parse(row.endedAt) >= RECORDING_SETTLE_MS;
        if (!left && settled) {
          await this.store.saveCallRecordingTrack({ ...row, state: "done", lastError: null, updatedAt: at });
          const call = await this.store.getCall(row.callId);
          if (call?.recordingUrl) await this.store.saveCall({ ...call, recordingUrl: null, updatedAt: at });
          result.done += 1;
        } else {
          await this.store.saveCallRecordingTrack({ ...row, nextCheckAt: new Date(now.getTime() + (settled ? RECORDING_SETTLE_MS : RECORDING_RECHECK_MS)).toISOString(), lastError: left ? "recording still there" : null, updatedAt: at });
          result.pending += 1;
        }
      } catch (error) {
        const attempts = row.attempts + 1;
        const wait = Math.min(24 * 60 * 60_000, RECORDING_RECHECK_MS * 2 ** Math.min(attempts, 8));
        await this.store.saveCallRecordingTrack({ ...row, attempts, lastError: (error instanceof Error ? error.message : "failed").slice(0, 200), nextCheckAt: new Date(now.getTime() + wait).toISOString(), updatedAt: at });
        result.failed += 1;
      }
    }
    return result;
  }

  async deleteExpired(tenantId: string, endedBefore: string, limit = 100, now = new Date().toISOString()): Promise<{ deleted: number; failed: number }> {
    const calls = await this.store.listExpiredCalls(tenantId, endedBefore, limit, now);
    let deleted = 0;
    let failed = 0;
    for (const call of calls) {
      try {
        if (await this.deleteCall(tenantId, call.id)) deleted += 1;
      } catch {
        failed += 1;
        // Back off for 24 hours so one stuck call cannot block newer deletions.
        await this.store.markRetentionFailed(call.id, now);
      }
    }
    return { deleted, failed };
  }
}
