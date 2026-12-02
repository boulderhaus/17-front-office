import { randomUUID } from "node:crypto";
import { formatBrandedEmailBody, formatEmailBody, parseEmailBody } from "../adapters/resend.js";
import { pushDeviceCount } from "../adapters/native-push.js";
import { backupCallNotification, type BackupDialGuard } from "../adapters/telnyx-backup-call.js";
import {
  BACKUP_ANSWERED_WINDOW_MS, BACKUP_CALL_WINDOW_MS, BACKUP_KEY, BACKUP_LOG_KEY, BACKUP_MAX_ATTEMPTS, BACKUP_RETRY_MS, DIAL_CHECK_MS, DIAL_STALE_MS,
  backupAlertSpeech, parseBackupPerson, plainCallText,
  type BackupPerson, type EmergencyFollowup, type TimelineEntry,
} from "../domain/emergency-backup.js";
import { ownerFirstName } from "../domain/founder-booking.js";
import type { CallRecord, OutboxNotification } from "../domain/models.js";
import { callerFirstName } from "../domain/owner-sms.js";
import type { Clock, Store } from "../ports.js";
import { ownerPushNotification } from "./owner-alerts.js";

/* ------------------------------------------------------------------ The backup person (Settings) */

export async function readBackup(store: Store, tenantId: string): Promise<BackupPerson | null> {
  return parseBackupPerson(await store.getIntegrationSecret(tenantId, "notifications", BACKUP_KEY));
}

/** A backup who agreed: the only kind Otto ever calls about an emergency. */
export async function agreedBackup(store: Store, tenantId: string): Promise<BackupPerson | null> {
  const person = await readBackup(store, tenantId);
  return person?.agreedAt ? person : null;
}

/** Append-only proof of every backup and how it ended. A log that can't be read is never rewritten. */
async function appendBackupLog(store: Store, tenantId: string, entry: Record<string, unknown>): Promise<void> {
  const raw = await store.getIntegrationSecret(tenantId, "notifications", BACKUP_LOG_KEY);
  const parsed = raw ? JSON.parse(raw) as unknown : [];
  if (!Array.isArray(parsed)) throw new Error("Backup log is unreadable");
  await store.saveIntegrationSecret(tenantId, "notifications", BACKUP_LOG_KEY, JSON.stringify([...parsed, entry]));
}

/**
 * Save the backup. The same mobile keeps its agreement (a fixed name or a new wait needs no new yes); a new mobile
 * starts over and needs a confirmation call. Returns the saved person and whether a confirmation call is needed.
 */
export async function saveBackup(store: Store, tenantId: string, input: { name: string; phone: string; waitMinutes: number; at: string }): Promise<{ person: BackupPerson; confirm: boolean }> {
  return store.withLock(`emergency-backup:${tenantId}`, async () => {
    const previous = await readBackup(store, tenantId);
    const same = previous?.phone === input.phone;
    const person: BackupPerson = same
      ? { ...previous!, name: input.name, waitMinutes: input.waitMinutes }
      : { name: input.name, phone: input.phone, waitMinutes: input.waitMinutes, addedAt: input.at, agreedAt: null, agreedHow: null };
    if (previous && !same) await appendBackupLog(store, tenantId, { backup: previous, removedAt: input.at, removeSource: "replaced" });
    await store.saveIntegrationSecret(tenantId, "notifications", BACKUP_KEY, JSON.stringify(person));
    return { person, confirm: !person.agreedAt };
  });
}

/**
 * Remove the backup (the owner in Settings, or the backup pressing 9). `stamp`: only the backup saved at that time,
 * so a late keypad webhook never removes a newer one. True when one was removed.
 */
export async function removeBackup(store: Store, tenantId: string, input: { at: string; source: "owner" | "keypad"; stamp?: string }): Promise<BackupPerson | null> {
  return store.withLock(`emergency-backup:${tenantId}`, async () => {
    const person = await readBackup(store, tenantId);
    if (!person || (input.stamp && person.addedAt !== input.stamp)) return null;
    await appendBackupLog(store, tenantId, { backup: person, removedAt: input.at, removeSource: input.source });
    await store.deleteIntegrationSecret(tenantId, "notifications", BACKUP_KEY);
    return person;
  });
}

/** The backup pressed 1 on the confirmation call for this exact saved backup. Idempotent. */
export async function recordBackupAgreement(store: Store, tenantId: string, input: { stamp: string; at: string; callControlId: string | null }): Promise<boolean> {
  return store.withLock(`emergency-backup:${tenantId}`, async () => {
    const person = await readBackup(store, tenantId);
    if (!person || person.addedAt !== input.stamp) return false;
    if (person.agreedAt) return true;
    await store.saveIntegrationSecret(tenantId, "notifications", BACKUP_KEY, JSON.stringify({ ...person, agreedAt: input.at, agreedHow: { method: "keypad", callControlId: input.callControlId } }));
    return true;
  });
}

/* ------------------------------------------------------------------ One emergency's follow-up */

export type OwnerAck = { how: NonNullable<TimelineEntry["how"]>; by: string | null };

const OWNER_EMAIL_KEYS = ["human-handoff:", "call-summary:", "recovery-summary:"];

export class EmergencyBackup {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly options: { publicBaseUrl: string; emailAvailable?: boolean; pushAvailable?: boolean; nativePush?: { ios: boolean; android: boolean }; log?: (entry: Record<string, unknown>) => void } = { publicBaseUrl: "" },
  ) {}

  /**
   * An emergency's owner alert just went out: when the shop has a backup who agreed, start waiting. Idempotent (one
   * follow-up per call), and nothing at all for a shop without an agreed backup.
   */
  async start(call: CallRecord): Promise<boolean> {
    if (call.emergency?.emergency !== true || call.billingDisposition === "spam_excluded") return false;
    const person = await agreedBackup(this.store, call.tenantId);
    if (!person) return false;
    const now = this.clock.now();
    const at = now.toISOString();
    const inserted = await this.store.insertEmergencyFollowup({
      callId: call.id, tenantId: call.tenantId, status: "waiting",
      dueAt: new Date(now.getTime() + person.waitMinutes * 60_000).toISOString(),
      waitMinutes: person.waitMinutes, backupName: person.name, backupStamp: person.addedAt,
      backupAttempts: 0, backupCall: "none", handledBy: null,
      timeline: [{ at, kind: "alerted" }], dial: null, ownerCallAnswered: false, nobodyEmailed: false, createdAt: at, updatedAt: at,
    });
    if (inserted) this.options.log?.({ level: "info", event: "emergency_backup_waiting", tenantId: call.tenantId, callId: call.id, waitMinutes: person.waitMinutes });
    return inserted;
  }

  /** Someone at the shop showed they've got it: nothing more happens (a queued backup call is cancelled). */
  async acknowledge(tenantId: string, callId: string, ack: OwnerAck): Promise<EmergencyFollowup | null> {
    return this.update(tenantId, callId, async (followup, at) => {
      if (followup.status === "handled") return null;
      await this.cancelQueuedCalls(callId);
      this.options.log?.({ level: "info", event: "emergency_backup_owner_ack", tenantId, callId, how: ack.how });
      return { ...followup, status: "handled", handledBy: "owner", dueAt: null, timeline: [...followup.timeline, { at, kind: "owner_got_it", how: ack.how, by: ack.by }] };
    });
  }

  /** The owner picked up Otto's alert call. Not an acknowledgement (it may be voicemail), and never a failure. */
  async ownerCallAnswered(tenantId: string, callId: string): Promise<void> {
    await this.update(tenantId, callId, async (followup) => (followup.ownerCallAnswered ? null : { ...followup, ownerCallAnswered: true }));
  }

  /**
   * The owner's alert call hung up. Only a call nobody picked up (rang out, busy, rejected) is a failure; a call the
   * owner answered (recorded, or a normal hang-up) leaves the wait running.
   */
  async ownerCallHungUp(tenantId: string, callId: string, cause: string | null): Promise<void> {
    const followup = await this.store.getEmergencyFollowup(callId);
    if (!followup || followup.tenantId !== tenantId || followup.ownerCallAnswered || cause === "normal_clearing") return;
    await this.ownerCallFailed(tenantId, callId);
  }

  /** The owner's alert call failed outright (didn't connect, or rang out): go to the backup now. */
  async ownerCallFailed(tenantId: string, callId: string): Promise<void> {
    await this.update(tenantId, callId, async (followup, at) => {
      if (followup.status !== "waiting" || followup.ownerCallAnswered || followup.timeline.some((entry) => entry.kind === "owner_call_failed")) return null;
      return { ...followup, dueAt: at, timeline: [...followup.timeline, { at, kind: "owner_call_failed" }] };
    });
  }

  /**
   * Place the backup's emergency call for this attempt, or don't. Under the follow-up's lock (the one acknowledging
   * takes) and the backup's lock (the one removing or replacing them takes), right before the provider request:
   * the emergency must still be waiting on this attempt, and the backup must be the same person and still agreed.
   * The claim is saved before the request, so a crash in between is retried once (DIAL_STALE_MS), never twice.
   */
  async placeAlertCall(input: { tenantId: string; callId: string; attempt: number; stamp: string }, dial: (phone: string) => Promise<DialOutcome>): Promise<PlaceResult> {
    const { tenantId, callId, attempt } = input;
    return this.store.withLock(`emergency-followup:${callId}`, async () => {
      const followup = await this.store.getEmergencyFollowup(callId);
      if (!followup || followup.tenantId !== tenantId) return { status: "skipped", reason: "No follow-up for this call" };
      if (followup.status !== "calling_backup" || followup.backupAttempts !== attempt || followup.backupCall !== "dialing") return { status: "skipped", reason: "Emergency handled or moved on; backup call skipped" };
      const nowMs = this.clock.now().getTime();
      const prior = followup.dial?.attempt === attempt ? followup.dial : null;
      if (prior?.callControlId) return { status: "skipped", reason: "Backup call already dialed" };
      if (prior && prior.claims >= 2) return { status: "skipped", reason: "Backup call already tried twice" };
      if (prior && nowMs - Date.parse(prior.claimedAt) < DIAL_STALE_MS) return { status: "skipped", reason: "Backup call claimed moments ago" };
      return this.store.withLock(`emergency-backup:${tenantId}`, async () => {
        const person = await readBackup(this.store, tenantId);
        if (!person || person.addedAt !== input.stamp || !person.agreedAt) {
          await this.save(this.withoutBackupCall(followup, attempt));
          this.options.log?.({ level: "info", event: "emergency_backup_skipped", tenantId, callId, reason: person ? "changed" : "removed" });
          return { status: "skipped", reason: "Backup removed or changed; call skipped" };
        }
        const claimedAt = new Date(nowMs).toISOString();
        const claimed: EmergencyFollowup = { ...followup, dial: { attempt, claimedAt, callControlId: null, claims: (prior?.claims ?? 0) + 1 }, dueAt: new Date(nowMs + DIAL_CHECK_MS).toISOString() };
        await this.save(claimed);
        const outcome = await dial(person.phone).catch((error: unknown): DialOutcome => ({ kind: "unknown", reason: error instanceof Error ? error.message.slice(0, 120) : "request failed" }));
        const after = this.clock.now();
        if (outcome.kind === "refused") {
          // Refused outright (no call exists): the same as a call that didn't connect, one retry a minute later.
          await this.save(this.failedCall(claimed, after.toISOString(), after.getTime(), "backup_call_failed"));
          return { status: "failed", reason: outcome.reason };
        }
        // Placed, or unknown (a timeout may still have rung them): never placed again; webhooks move it on.
        await this.save({ ...claimed, dial: { ...claimed.dial!, callControlId: outcome.kind === "placed" ? outcome.callControlId : claimed.dial!.callControlId ?? "unknown" }, dueAt: new Date(after.getTime() + BACKUP_CALL_WINDOW_MS).toISOString() });
        return outcome.kind === "placed" ? { status: "placed", callControlId: outcome.callControlId } : { status: "failed", reason: outcome.reason };
      });
    });
  }

  /** A provider webhook for this attempt's call: the call exists, so a stale claim is never dialed again. */
  async backupCallSeen(tenantId: string, callId: string, attempt: number, callControlId: string): Promise<void> {
    await this.update(tenantId, callId, async (followup) => {
      if (followup.dial?.attempt !== attempt || (followup.dial.callControlId && followup.dial.callControlId !== "unknown")) return null;
      // The call exists: give it the full window to ring and be answered.
      const window = this.clock.now().getTime() + BACKUP_CALL_WINDOW_MS;
      return { ...followup, dial: { ...followup.dial, callControlId }, dueAt: new Date(Math.max(window, followup.dueAt ? Date.parse(followup.dueAt) : 0)).toISOString() };
    });
  }

  /** The backup call for this attempt didn't connect (busy, no answer, refused): one retry after a minute. */
  async backupCallFailed(tenantId: string, callId: string, attempt: number): Promise<void> {
    await this.update(tenantId, callId, async (followup, at, nowMs) => {
      if (followup.status !== "calling_backup" || followup.backupAttempts !== attempt || followup.backupCall !== "dialing") return null;
      return this.failedCall(followup, at, nowMs, "backup_no_answer");
    });
  }

  /** The backup picked up: they have a little while to press 1. */
  async backupAnswered(tenantId: string, callId: string, attempt: number, callControlId?: string): Promise<void> {
    await this.update(tenantId, callId, async (followup, _at, nowMs) => {
      if (followup.status !== "calling_backup" || followup.backupAttempts !== attempt || followup.backupCall !== "dialing") return null;
      const dial = followup.dial?.attempt === attempt && callControlId ? { ...followup.dial, callControlId } : followup.dial;
      return { ...followup, backupCall: "answered", dial, dueAt: new Date(nowMs + BACKUP_ANSWERED_WINDOW_MS).toISOString() };
    });
  }

  /** The backup picked up but didn't press 1: nobody has it, now (no retry for an answered call). */
  async backupNoPress(tenantId: string, callId: string, attempt: number): Promise<void> {
    const moved = await this.update(tenantId, callId, async (followup, at) => {
      if (followup.status !== "calling_backup" || followup.backupAttempts !== attempt) return null;
      return { ...followup, backupCall: "answered", dueAt: at };
    });
    if (moved?.status === "calling_backup" && moved.dueAt) await this.step(tenantId, callId);
  }

  /**
   * The backup call hung up. Read from the follow-up, never from the call's client_state: answered and then hung up
   * without a key is nobody (at once); never answered is a call that didn't connect (one retry).
   */
  async backupHungUp(tenantId: string, callId: string, attempt: number): Promise<void> {
    const followup = await this.store.getEmergencyFollowup(callId);
    if (!followup || followup.tenantId !== tenantId || followup.status !== "calling_backup" || followup.backupAttempts !== attempt) return;
    if (followup.backupCall === "answered") return this.backupNoPress(tenantId, callId, attempt);
    if (followup.backupCall === "dialing") return this.backupCallFailed(tenantId, callId, attempt);
  }

  /** The backup pressed 1. Returns whether the owner had it already, and the owner's first name for the reply. */
  async backupGotIt(tenantId: string, callId: string): Promise<{ alreadyHandled: boolean; ownerFirstName: string | null }> {
    const owner = await this.store.getOwnerAccountByTenant(tenantId);
    const first = ownerFirstName(owner?.displayName);
    let alreadyHandled = true;
    let name = "Your backup";
    await this.update(tenantId, callId, async (followup, at) => {
      if (followup.status === "handled") return null;
      alreadyHandled = false;
      name = followup.backupName;
      await this.cancelQueuedCalls(callId);
      return { ...followup, status: "handled", handledBy: "backup", dueAt: null, timeline: [...followup.timeline, { at, kind: "backup_got_it" }] };
    });
    if (!alreadyHandled) {
      this.options.log?.({ level: "info", event: "emergency_backup_got_it", tenantId, callId });
      await this.tellOwnerBackupHasIt(tenantId, callId, name).catch((error: unknown) => this.options.log?.({ level: "warn", event: "emergency_backup_push_failed", tenantId, callId, error: error instanceof Error ? error.message.slice(0, 200) : "failed" }));
    }
    return { alreadyHandled, ownerFirstName: first };
  }

  /**
   * The backup pressed 9: they are no longer the backup and the owner is told by email. Only when they are still the
   * shop's backup (the stamp): a replaced backup's late "stop" touches nothing of the current backup or the
   * emergency. When it does stop them, an open emergency moves on at once (to the owner, with no backup left).
   */
  async backupStopped(tenantId: string, input: { callId: string | null; stamp: string }): Promise<void> {
    const at = this.clock.now().toISOString();
    const removed = await removeBackup(this.store, tenantId, { at, source: "keypad", stamp: input.stamp });
    if (!removed) return;
    if (input.callId) {
      await this.update(tenantId, input.callId, async (followup) => {
        if (followup.status === "handled" || followup.status === "nobody" || followup.backupStamp !== input.stamp) return null;
        return { ...followup, backupCall: "answered", dueAt: at, timeline: [...followup.timeline, { at, kind: "backup_stopped" }] };
      });
    }
    this.options.log?.({ level: "info", event: "emergency_backup_stopped", tenantId });
    await this.emailOwner(tenantId, null, `backup-stopped:${tenantId}:${removed.addedAt}`, `${removed.name} is no longer your backup`,
      `${removed.name} asked Otto to stop calling them about emergencies, so Otto won't use them as your backup anymore.\n\nAdd a backup again in Settings, under Alerts: ${this.base()}/app/settings/alerts`);
  }

  /** Every shop's follow-ups whose next step is due. Locked per call, so every replica may run it. */
  async runOnce(limit = 50): Promise<{ calledBackup: number; flagged: number }> {
    const result = { calledBackup: 0, flagged: 0 };
    const due = await this.store.listDueEmergencyFollowups(this.clock.now().toISOString(), limit);
    for (const candidate of due) {
      try {
        const step = await this.step(candidate.tenantId, candidate.callId);
        if (step === "called") result.calledBackup += 1;
        if (step === "flagged") result.flagged += 1;
      } catch (error) {
        this.options.log?.({ level: "error", event: "emergency_backup_step_failed", tenantId: candidate.tenantId, callId: candidate.callId, error: error instanceof Error ? error.message.slice(0, 300) : "failed" });
      }
    }
    return result;
  }

  private async step(tenantId: string, callId: string): Promise<"called" | "flagged" | null> {
    const state: { outcome: "called" | "flagged" | null } = { outcome: null };
    const saved = await this.update(tenantId, callId, async (followup, at, nowMs) => {
      if (!followup.dueAt || Date.parse(followup.dueAt) > nowMs) return null;
      if (followup.status === "handled") return { ...followup, dueAt: null };
      // Flagged, its email not yet queued: done after this (below), retried until it is.
      if (followup.status === "nobody") return null;
      const call = await this.store.getCall(callId);
      // The call record is gone (deleted): close quietly, never an email about a call that no longer exists.
      if (!call || call.tenantId !== tenantId) return { ...followup, status: "handled", handledBy: null, dueAt: null };
      // A claimed dial that never reached the provider (no call id, no webhook): one more try of the same attempt.
      const dial = followup.dial;
      if (followup.status === "calling_backup" && followup.backupCall === "dialing" && dial?.attempt === followup.backupAttempts && !dial.callControlId
        && dial.claims < 2 && nowMs - Date.parse(dial.claimedAt) >= DIAL_STALE_MS) {
        await this.enqueueBackupCall(followup, call, followup.backupAttempts, followup.backupStamp, at, `${backupCallKey(callId, followup.backupAttempts, followup.backupStamp)}:again`);
        this.options.log?.({ level: "warn", event: "emergency_backup_redial", tenantId, callId, attempt: followup.backupAttempts });
        state.outcome = "called";
        return { ...followup, dueAt: new Date(nowMs + BACKUP_CALL_WINDOW_MS).toISOString() };
      }
      const person = await agreedBackup(this.store, tenantId);
      const mayCall = person && (followup.status === "waiting" || (followup.backupCall === "failed" && followup.backupAttempts < BACKUP_MAX_ATTEMPTS));
      if (mayCall) {
        const attempt = followup.backupAttempts + 1;
        await this.enqueueBackupCall(followup, call, attempt, person.addedAt, at, backupCallKey(callId, attempt, person.addedAt));
        state.outcome = "called";
        const reason: TimelineEntry["reason"] = attempt > 1 ? "retry" : followup.timeline.some((entry) => entry.kind === "owner_call_failed") ? "failed" : "wait";
        this.options.log?.({ level: "info", event: "emergency_backup_called", tenantId, callId, attempt, reason });
        return {
          ...followup, status: "calling_backup", backupCall: "dialing", backupAttempts: attempt, backupName: person.name, backupStamp: person.addedAt, dial: null,
          dueAt: new Date(nowMs + BACKUP_CALL_WINDOW_MS).toISOString(), timeline: [...followup.timeline, { at, kind: "backup_called", reason }],
        };
      }
      // Nobody has it: flagged at the top of Calls until someone does. Never closed by itself. The row stays due
      // until the owner's email is queued.
      state.outcome = "flagged";
      const stopped = followup.timeline.some((entry) => entry.kind === "backup_stopped");
      const extra: TimelineEntry[] = followup.status === "waiting" && !stopped ? [{ at, kind: "no_backup" }] : [];
      this.options.log?.({ level: "warn", event: "emergency_backup_nobody", tenantId, callId });
      return { ...followup, status: "nobody", dueAt: at, nobodyEmailed: false, timeline: [...followup.timeline, ...extra, { at, kind: "nobody" }] };
    });
    if (saved?.status === "nobody" && saved.dueAt && !saved.nobodyEmailed) await this.finishNobody(tenantId, callId);
    return state.outcome;
  }

  /** Queue the "Nobody picked this up" email (idempotent by key), then take the row off the sweep. */
  private async finishNobody(tenantId: string, callId: string): Promise<void> {
    await this.update(tenantId, callId, async (followup, _at, nowMs) => {
      if (followup.status !== "nobody" || followup.nobodyEmailed) return followup.status === "nobody" && followup.dueAt ? { ...followup, dueAt: null } : null;
      try {
        await this.emailNobody(followup);
      } catch (error) {
        this.options.log?.({ level: "error", event: "emergency_backup_email_failed", tenantId, callId, error: error instanceof Error ? error.message.slice(0, 200) : "failed" });
        // Stays due: the next sweep tries again in a minute.
        return { ...followup, dueAt: new Date(nowMs + 60_000).toISOString() };
      }
      return { ...followup, nobodyEmailed: true, dueAt: null };
    });
  }

  private async enqueueBackupCall(followup: EmergencyFollowup, call: CallRecord, attempt: number, stamp: string, at: string, key: string): Promise<void> {
    const [config, owner] = await Promise.all([this.store.getConfig(followup.tenantId), this.store.getOwnerAccountByTenant(followup.tenantId)]);
    await this.store.enqueueNotification(backupCallNotification({
      tenantId: followup.tenantId, callId: followup.callId, kind: "alert", attempt, stamp, now: at, key,
      speech: backupAlertSpeech({ shop: config.businessName, ownerFirstName: ownerFirstName(owner?.displayName), call }),
    }));
  }

  /** A queued backup call that hasn't gone out yet is cancelled (one that is dialing is stopped by placeAlertCall's check). */
  private async cancelQueuedCalls(callId: string): Promise<void> {
    for (const item of await this.store.listNotifications(callId)) {
      if (item.idempotencyKey.startsWith(`backup-call:${callId}:`)) await this.store.cancelPendingNotification(item.idempotencyKey);
    }
  }

  /** A call that didn't connect: one retry a minute later, else straight on to the owner. */
  private failedCall(followup: EmergencyFollowup, at: string, nowMs: number, kind: "backup_no_answer" | "backup_call_failed"): EmergencyFollowup {
    const retry = followup.backupAttempts < BACKUP_MAX_ATTEMPTS;
    return { ...followup, backupCall: "failed", dueAt: new Date(retry ? nowMs + BACKUP_RETRY_MS : nowMs).toISOString(), timeline: [...followup.timeline, { at, kind }] };
  }

  /**
   * The backup it was going to call is gone or changed: no "no answer", no retry. Back to waiting, as if it hadn't
   * been called, until the wait ends; then the current agreed backup (if any) or the owner-only path (flag + email).
   */
  private withoutBackupCall(followup: EmergencyFollowup, attempt: number): EmergencyFollowup {
    const nowMs = this.clock.now().getTime();
    const waitEnds = Date.parse(followup.createdAt) + followup.waitMinutes * 60_000;
    const timeline = [...followup.timeline];
    const last = timeline[timeline.length - 1];
    if (last?.kind === "backup_called") timeline.pop();
    return { ...followup, status: "waiting", backupCall: "none", backupAttempts: attempt - 1, dial: null, timeline, dueAt: new Date(Math.max(nowMs, waitEnds)).toISOString() };
  }

  private async save(followup: EmergencyFollowup): Promise<void> {
    await this.store.saveEmergencyFollowup({ ...followup, updatedAt: this.clock.now().toISOString() });
  }

  /** Read, change and save one follow-up under its lock. `change` returns null for "nothing to do". */
  private async update(tenantId: string, callId: string, change: (followup: EmergencyFollowup, at: string, nowMs: number) => Promise<EmergencyFollowup | null>): Promise<EmergencyFollowup | null> {
    return this.store.withLock(`emergency-followup:${callId}`, async () => {
      const followup = await this.store.getEmergencyFollowup(callId);
      if (!followup || followup.tenantId !== tenantId) return null;
      const now = this.clock.now();
      const next = await change(followup, now.toISOString(), now.getTime());
      if (!next) return followup;
      const saved = { ...next, updatedAt: now.toISOString() };
      await this.store.saveEmergencyFollowup(saved);
      return saved;
    });
  }

  private base(): string {
    return this.options.publicBaseUrl.replace(/\/$/, "");
  }

  /**
   * Nobody picked it up: the owner's alert email again, saying so first. One per call (keyed). Built from the alert
   * email the owner already got for this call; without one, a short email with the call's details.
   */
  private async emailNobody(followup: EmergencyFollowup): Promise<void> {
    const call = await this.store.getCall(followup.callId);
    if (!call || call.tenantId !== followup.tenantId) return;
    const triedBackup = followup.backupAttempts > 0;
    const fact = `Nobody has picked up this emergency yet. Otto alerted you${triedBackup ? ` and called ${followup.backupName}` : ""}, and nobody said they had it.`;
    const link = `${this.base()}/app/calls/${encodeURIComponent(followup.callId)}`;
    const earlier = (await this.store.listNotifications(followup.callId))
      .filter((item) => item.channel === "email" && item.tenantId === followup.tenantId && OWNER_EMAIL_KEYS.some((prefix) => item.idempotencyKey.startsWith(prefix)))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    if (earlier) {
      const parsed = parseEmailBody(earlier.body);
      const banner = `<div style="margin:0 0 16px;padding:12px 14px;border-radius:8px;background:#fef2f2;color:#991b1b;font:600 15px/1.45 sans-serif">${escapeHtml(fact)} <a href="${escapeHtml(link)}" style="color:#991b1b">Open the call</a></div>`;
      const html = parsed.html ? (/<body[^>]*>/i.test(parsed.html) ? parsed.html.replace(/<body[^>]*>/i, (tag) => `${tag}${banner}`) : `${banner}${parsed.html}`) : undefined;
      await this.store.enqueueNotification(this.ownerEmail(followup.tenantId, followup.callId, earlier.destinationRef, `emergency-nobody:${followup.callId}:email`,
        formatEmailBody(`Nobody picked this up: ${plainCallText(parsed.subject, 120)}`, `${fact}\nOpen the call: ${link}\n\n${parsed.text}`, [], { html, alert: parsed.alert })));
      return;
    }
    const who = plainCallText(callerFirstName(call.fields.callerName), 30) || "A caller";
    const problem = plainCallText(call.fields.problemDescription, 120);
    await this.emailOwner(followup.tenantId, followup.callId, `emergency-nobody:${followup.callId}`, `Nobody picked this up: emergency from ${who}`,
      `${fact}\n\n${problem ? `${who}: ${problem}\n\n` : ""}Open the call: ${link}`);
  }

  private async emailOwner(tenantId: string, callId: string | null, keyBase: string, subject: string, text: string): Promise<void> {
    if (!this.options.emailAvailable) return;
    const account = await this.store.getOwnerAccountByTenant(tenantId);
    if (!account?.email) return;
    const config = await this.store.getConfig(tenantId);
    await this.store.enqueueNotification(this.ownerEmail(tenantId, callId, `email:${account.email}`, `${keyBase}:email`,
      formatBrandedEmailBody("owner_notice", subject, text, { baseUrl: this.base(), shop: config.businessName })));
  }

  private ownerEmail(tenantId: string, callId: string | null, destinationRef: string, idempotencyKey: string, body: string): OutboxNotification {
    const now = this.clock.now().toISOString();
    return {
      id: randomUUID(), tenantId, callId, channel: "email", destinationRef, body, priority: "high", state: "pending", attempts: 0,
      nextAttemptAt: now, idempotencyKey, providerReceipt: null, lastError: null, createdAt: now, sentAt: null,
    };
  }

  /** The backup has it: a phone notification to the owner (no text: this feature sends none). Never a phone number. */
  private async tellOwnerBackupHasIt(tenantId: string, callId: string, name: string): Promise<void> {
    const reach = { web: this.options.pushAvailable === true, ios: this.options.nativePush?.ios === true, android: this.options.nativePush?.android === true };
    if (await pushDeviceCount(this.store, tenantId, reach, this.clock.now()) === 0) return;
    const call = await this.store.getCall(callId);
    const who = plainCallText(callerFirstName(call?.fields.callerName ?? null), 30);
    const problem = plainCallText(call?.fields.problemDescription, 80);
    await this.store.enqueueNotification(ownerPushNotification({
      tenantId, callId, keyBase: `backup-got-it:${callId}`, now: this.clock.now().toISOString(),
      message: { title: `${name} has the emergency`.slice(0, 40), body: [who, problem].filter(Boolean).join(" · ") || "Tap to see the call.", url: `/app/calls/${encodeURIComponent(callId)}`, tag: `call-backup:${callId}`, urgent: false },
    }));
  }
}

/** What the provider said to a dial: placed (with its call id), refused outright (no call exists), or unknown (timed out). */
export type DialOutcome = { kind: "placed"; callControlId: string } | { kind: "refused"; reason: string } | { kind: "unknown"; reason: string };
export type PlaceResult = { status: "placed"; callControlId: string } | { status: "skipped"; reason: string } | { status: "failed"; reason: string };

/** One key per emergency, attempt and backup (a replaced backup's call never blocks the new one's). */
export function backupCallKey(callId: string, attempt: number, stamp: string): string {
  return `backup-call:${callId}:${attempt}:${stamp}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]!);
}

/**
 * The confirmation call: under the backup's lock, right before the request. Only to the same, not-yet-agreed backup,
 * once per request (a lost one is "Call again" in Settings).
 */
export async function placeBackupConfirmCall(store: Store, input: { tenantId: string; stamp: string; key: string }, dial: (phone: string) => Promise<DialOutcome>): Promise<PlaceResult> {
  return store.withLock(`emergency-backup:${input.tenantId}`, async () => {
    const person = await readBackup(store, input.tenantId);
    if (!person || person.addedAt !== input.stamp) return { status: "skipped", reason: "Backup removed or changed; call skipped" };
    if (person.agreedAt) return { status: "skipped", reason: "Backup already agreed" };
    if (!await store.claimWebhook(`backup-call-dial:${input.key}`)) return { status: "skipped", reason: "Backup call already dialed once" };
    const outcome = await dial(person.phone).catch((error: unknown): DialOutcome => ({ kind: "unknown", reason: error instanceof Error ? error.message.slice(0, 120) : "request failed" }));
    return outcome.kind === "placed" ? { status: "placed", callControlId: outcome.callControlId } : { status: "failed", reason: outcome.reason };
  });
}

/** What the backup call sender asks before every dial (see TelnyxBackupCallSender). */
export function backupDialGuard(store: Store, backup: EmergencyBackup): BackupDialGuard {
  return {
    alert: (input, dial) => backup.placeAlertCall(input, dial),
    confirm: (input, dial) => placeBackupConfirmCall(store, input, dial),
  };
}
