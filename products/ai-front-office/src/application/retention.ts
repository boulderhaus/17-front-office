import type { Store } from "../ports.js";
import { TOOL_LEDGER_RETENTION_MS } from "../voice/tool-results.js";
import { RECORDING_KEEP_DAYS } from "../domain/recordings.js";
import { APP_SIGN_IN_SWEEP_AGE_MS, APP_SIGN_IN_SWEPT_PROVIDERS } from "../http/app-sign-in.js";

const DAY_MS = 24 * 60 * 60_000;

export interface ExpiredCallDeleter {
  deleteExpired(tenantId: string, endedBefore: string): Promise<{ deleted: number; failed: number }>;
  /** Call recordings past their keep (RECORDING_KEEP_DAYS), every shop. */
  deleteOldRecordings?(startedBefore: string, limit?: number, now?: string): Promise<{ deleted: number; failed: number }>;
  /** Calls that may have audio at the provider (call_recordings): delete and confirm, when due. */
  processRecordingTracks?(now?: Date, limit?: number): Promise<{ done: number; pending: number; failed: number }>;
  /** Provider audio of calls already deleted: deleted again until none is left (recording_deletions). */
  processRecordingDeletions?(now?: Date, limit?: number): Promise<{ deleted: number; pending: number; gaveUp: number }>;
  /** Calls whose registration failed at their start: registered from their own record. */
  recoverRecordingRegistrations?(now?: Date, limit?: number): Promise<number>;
}

type RetentionStore = Pick<Store, "purgeWebhookEvents" | "purgeToolLedger" | "purgePlatformSecrets" | "listTenantIds" | "getConfig" | "getOwnerAccountByTenant" | "getSubscription">;

/**
 * The hourly clean-up. A live shop keeps its calls for good: the owner deletes a call (or the whole account) on
 * request, never a timer. A shop with no owner account (demo, platform) or one cancelled longer ago than its
 * retention window still has its old calls removed on that timer. Internal plumbing always expires: raw provider
 * webhooks after 30 days, the voice-tool ledger after its window, and the app's sign-in leftovers (used Apple nonces,
 * unused one-time codes: app-sign-in.ts) after an hour.
 */
export async function runRetentionCycle(
  store: RetentionStore,
  now: Date,
  deletion: ExpiredCallDeleter | null = null,
  onTenantError: (tenantId: string, error: unknown) => void = () => undefined,
): Promise<{ purgedWebhooks: number; purgedToolLedger: number; purgedCalls: number; purgedRecordings: number; purgedSignIn: number }> {
  let purgedCalls = 0;
  let purgedRecordings = 0;
  // Recordings are kept RECORDING_KEEP_DAYS days in every shop, live or not; the call and its transcript stay.
  if (deletion?.deleteOldRecordings) {
    try {
      purgedRecordings = (await deletion.deleteOldRecordings(new Date(now.getTime() - RECORDING_KEEP_DAYS * DAY_MS).toISOString(), 100, now.toISOString())).deleted;
      if (deletion.recoverRecordingRegistrations) await deletion.recoverRecordingRegistrations(now);
      if (deletion.processRecordingTracks) purgedRecordings += (await deletion.processRecordingTracks(now, 200)).done;
      if (deletion.processRecordingDeletions) purgedRecordings += (await deletion.processRecordingDeletions(now, 200)).deleted;
    } catch (error) {
      onTenantError("recordings", error);
    }
  }
  if (deletion) {
    for (const tenantId of await store.listTenantIds()) {
      try {
        const config = await store.getConfig(tenantId);
        const windowMs = config.dataRetentionDays * DAY_MS;
        const account = await store.getOwnerAccountByTenant(tenantId);
        if (account) {
          const subscription = await store.getSubscription(tenantId);
          const cancelledLongAgo = subscription?.status === "canceled" && now.getTime() - Date.parse(subscription.updatedAt) > windowMs;
          if (!cancelledLongAgo) continue;
        }
        const result = await deletion.deleteExpired(tenantId, new Date(now.getTime() - windowMs).toISOString());
        purgedCalls += result.deleted;
      } catch (error) {
        onTenantError(tenantId, error);
      }
    }
  }
  const purgedWebhooks = await store.purgeWebhookEvents(new Date(now.getTime() - 30 * DAY_MS).toISOString());
  const purgedToolLedger = await store.purgeToolLedger(new Date(now.getTime() - TOOL_LEDGER_RETENTION_MS).toISOString());
  const purgedSignIn = await store.purgePlatformSecrets(APP_SIGN_IN_SWEPT_PROVIDERS, new Date(now.getTime() - APP_SIGN_IN_SWEEP_AGE_MS).toISOString());
  return { purgedWebhooks, purgedToolLedger, purgedCalls, purgedRecordings, purgedSignIn };
}
