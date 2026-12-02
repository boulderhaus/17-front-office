import { randomUUID } from "node:crypto";
import { formatBrandedEmailBody, formatEmailBody, parseEmailBody } from "../adapters/resend.js";
import { listPushSubscriptions } from "../adapters/web-push.js";
import { backupCallNotification } from "../adapters/telnyx-backup-call.js";
import {
  BACKUP_ANSWERED_WINDOW_MS, BACKUP_CALL_WINDOW_MS, BACKUP_KEY, BACKUP_LOG_KEY, BACKUP_MAX_ATTEMPTS, BACKUP_RETRY_MS,
  backupAlertSpeech, parseBackupPerson,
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
    private readonly options: { publicBaseUrl: string; emailAvailable?: boolean; pushAvailable?: boolean; log?: (entry: Record<string, unknown>) => void } = { publicBaseUrl: "" },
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
      timeline: [{ at, kind: "alerted" }], createdAt: at, updatedAt: at,
    });
    if (inserted) this.options.log?.({ level: "info", event: "emergency_backup_waiting", tenantId: call.tenantId, callId: call.id, waitMinutes: person.waitMinutes });
    return inserted;
  }

  /** Someone at the shop showed they've got it: nothing more happens (a queued backup call is cancelled). */
  async acknowledge(tenantId: string, callId: string, ack: OwnerAck): Promise<EmergencyFollowup | null> {
    return this.update(tenantId, callId, async (followup, at) => {
      if (followup.status === "handled") return null;
      for (let attempt = 1; attempt <= BACKUP_MAX_ATTEMPTS; attempt += 1) await this.store.cancelPendingNotification(backupCallKey(callId, attempt));
      this.options.log?.({ level: "info", event: "emergency_backup_owner_ack", tenantId, callId, how: ack.how });
      return { ...followup, status: "handled", handledBy: "owner", dueAt: null, timeline: [...followup.timeline, { at, kind: "owner_got_it", how: ack.how, by: ack.by }] };
    });
  }

  /** The owner's alert call failed outright (didn't connect, or rang out): go to the backup now. */
  async ownerCallFailed(tenantId: string, callId: string): Promise<void> {
    await this.update(tenantId, callId, async (followup, at) => {
      if (followup.status !== "waiting" || followup.timeline.some((entry) => entry.kind === "owner_call_failed")) return null;
      return { ...followup, dueAt: at, timeline: [...followup.timeline, { at, kind: "owner_call_failed" }] };
    });
  }

  /** The backup call for this attempt didn't connect (dial refused, busy, no answer): one retry after a minute. */
  async backupCallFailed(tenantId: string, callId: string, attempt: number): Promise<void> {
    await this.update(tenantId, callId, async (followup, at, nowMs) => {
      if (followup.status !== "calling_backup" || followup.backupAttempts !== attempt || followup.backupCall !== "dialing") return null;
      const retry = followup.backupAttempts < BACKUP_MAX_ATTEMPTS;
      return { ...followup, backupCall: "failed", dueAt: new Date(retry ? nowMs + BACKUP_RETRY_MS : nowMs).toISOString(), timeline: [...followup.timeline, { at, kind: "backup_no_answer" }] };
    });
  }

  /** The backup picked up: they have a little while to press 1. */
  async backupAnswered(tenantId: string, callId: string, attempt: number): Promise<void> {
    await this.update(tenantId, callId, async (followup, _at, nowMs) => {
      if (followup.status !== "calling_backup" || followup.backupAttempts !== attempt || followup.backupCall !== "dialing") return null;
      return { ...followup, backupCall: "answered", dueAt: new Date(nowMs + BACKUP_ANSWERED_WINDOW_MS).toISOString() };
    });
  }

  /** The backup picked up but didn't press 1: nobody has it. */
  async backupNoPress(tenantId: string, callId: string, attempt: number): Promise<void> {
    await this.update(tenantId, callId, async (followup, at) => {
      if (followup.status !== "calling_backup" || followup.backupAttempts !== attempt) return null;
      return { ...followup, backupCall: "answered", dueAt: at };
    });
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
      for (let attempt = 1; attempt <= BACKUP_MAX_ATTEMPTS; attempt += 1) await this.store.cancelPendingNotification(backupCallKey(callId, attempt));
      return { ...followup, status: "handled", handledBy: "backup", dueAt: null, timeline: [...followup.timeline, { at, kind: "backup_got_it" }] };
    });
    if (!alreadyHandled) {
      this.options.log?.({ level: "info", event: "emergency_backup_got_it", tenantId, callId });
      await this.tellOwnerBackupHasIt(tenantId, callId, name).catch((error: unknown) => this.options.log?.({ level: "warn", event: "emergency_backup_push_failed", tenantId, callId, error: error instanceof Error ? error.message.slice(0, 200) : "failed" }));
    }
    return { alreadyHandled, ownerFirstName: first };
  }

  /**
   * The backup pressed 9: they are no longer the backup, the owner is told by email, and an emergency still open
   * moves on at once (flagged for the owner, since there is no backup left).
   */
  async backupStopped(tenantId: string, input: { callId: string | null; stamp: string }): Promise<void> {
    const at = this.clock.now().toISOString();
    const removed = await removeBackup(this.store, tenantId, { at, source: "keypad", stamp: input.stamp });
    if (input.callId) {
      await this.update(tenantId, input.callId, async (followup) => {
        if (followup.status === "handled" || followup.timeline.some((entry) => entry.kind === "backup_stopped")) return null;
        return { ...followup, dueAt: at, timeline: [...followup.timeline, { at, kind: "backup_stopped" }] };
      });
    }
    if (!removed) return;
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
    let outcome: "called" | "flagged" | null = null;
    let flaggedFollowup: EmergencyFollowup | null = null;
    await this.update(tenantId, callId, async (followup, at, nowMs) => {
      if (!followup.dueAt || Date.parse(followup.dueAt) > nowMs) return null;
      if (followup.status === "handled" || followup.status === "nobody") return { ...followup, dueAt: null };
      const person = await agreedBackup(this.store, tenantId);
      const stopped = followup.timeline.some((entry) => entry.kind === "backup_stopped");
      const mayCall = person && !stopped && (followup.status === "waiting" || (followup.backupCall === "failed" && followup.backupAttempts < BACKUP_MAX_ATTEMPTS));
      if (mayCall) {
        const call = await this.store.getCall(callId);
        if (call && call.tenantId === tenantId) {
          const attempt = followup.backupAttempts + 1;
          const [config, owner] = await Promise.all([this.store.getConfig(tenantId), this.store.getOwnerAccountByTenant(tenantId)]);
          await this.store.enqueueNotification(backupCallNotification({
            tenantId, callId, kind: "alert", attempt, stamp: person.addedAt, now: at, key: backupCallKey(callId, attempt),
            speech: backupAlertSpeech({ shop: config.businessName, ownerFirstName: ownerFirstName(owner?.displayName), call }),
          }));
          outcome = "called";
          const reason: TimelineEntry["reason"] = attempt > 1 ? "retry" : followup.timeline.some((entry) => entry.kind === "owner_call_failed") ? "failed" : "wait";
          this.options.log?.({ level: "info", event: "emergency_backup_called", tenantId, callId, attempt, reason });
          return {
            ...followup, status: "calling_backup", backupCall: "dialing", backupAttempts: attempt, backupName: person.name, backupStamp: person.addedAt,
            dueAt: new Date(nowMs + BACKUP_CALL_WINDOW_MS).toISOString(), timeline: [...followup.timeline, { at, kind: "backup_called", reason }],
          };
        }
      }
      // Nobody has it: flagged at the top of Calls until someone does. Never closed by itself.
      outcome = "flagged";
      const extra: TimelineEntry[] = followup.status === "waiting" && !stopped ? [{ at, kind: "no_backup" }] : [];
      flaggedFollowup = { ...followup, status: "nobody", dueAt: null, timeline: [...followup.timeline, ...extra, { at, kind: "nobody" }] };
      return flaggedFollowup;
    });
    if (outcome === "flagged" && flaggedFollowup) {
      this.options.log?.({ level: "warn", event: "emergency_backup_nobody", tenantId, callId });
      await this.emailNobody(flaggedFollowup).catch((error: unknown) => this.options.log?.({ level: "error", event: "emergency_backup_email_failed", tenantId, callId, error: error instanceof Error ? error.message.slice(0, 200) : "failed" }));
    }
    return outcome;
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
   * Nobody picked it up: the owner's alert email again, saying so first. One per call. Built from the alert email
   * the owner already got for this call; without one, a short email with the call's details.
   */
  private async emailNobody(followup: EmergencyFollowup): Promise<void> {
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
        formatEmailBody(`Nobody picked this up: ${parsed.subject}`, `${fact}\nOpen the call: ${link}\n\n${parsed.text}`, [], { html, alert: parsed.alert })));
      return;
    }
    const call = await this.store.getCall(followup.callId);
    const who = callerFirstName(call?.fields.callerName ?? null) ?? "A caller";
    const problem = (call?.fields.problemDescription ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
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

  /** The backup has it: a phone notification to the owner (no text: this feature sends none). */
  private async tellOwnerBackupHasIt(tenantId: string, callId: string, name: string): Promise<void> {
    if (!this.options.pushAvailable || (await listPushSubscriptions(this.store, tenantId)).length === 0) return;
    const call = await this.store.getCall(callId);
    const who = callerFirstName(call?.fields.callerName ?? null);
    const problem = (call?.fields.problemDescription ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
    await this.store.enqueueNotification(ownerPushNotification({
      tenantId, callId, keyBase: `backup-got-it:${callId}`, now: this.clock.now().toISOString(),
      message: { title: `${name} has the emergency`.slice(0, 40), body: [who, problem].filter(Boolean).join(" · ") || "Tap to see the call.", url: `/app/calls/${encodeURIComponent(callId)}`, tag: `call-backup:${callId}`, urgent: false },
    }));
  }
}

export function backupCallKey(callId: string, attempt: number): string {
  return `backup-call:${callId}:${attempt}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]!);
}
