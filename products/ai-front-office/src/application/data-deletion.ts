import type { Store } from "../ports.js";
import { RECORDING_RECHECK_MS, RECORDING_SETTLE_MS } from "../domain/recordings.js";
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
  ) {}

  async deleteCall(tenantId: string, callId: string): Promise<boolean> {
    const call = await this.store.getCall(callId);
    if (!call || call.tenantId !== tenantId) return false;
    // A link, or a call that may have audio without one (call_recordings): the provider's copy goes first.
    // A link, a call that may have audio without one (call_recordings), or one recorded when it happened
    // (recording_expected): the provider's copy goes first, by the call's id.
    if (call.recordingUrl || call.recordingExpected === true || (await this.store.getCallRecordingTrack(call.id))?.state === "open") {
      if (!this.recordings) throw new Error("Recording deletion is not configured");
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
      if (!call.recordingUrl && call.recordingExpected !== true && (await this.store.getCallRecordingTrack(call.id))?.state !== "open") continue;
      if (!this.recordings) throw new Error("Recording deletion is not configured");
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
