import { randomUUID } from "node:crypto";
import type { BusinessConfig, CallbackTask } from "../domain/models.js";
import { snoozeReminderSms } from "../domain/owner-sms.js";
import type { Clock, Store } from "../ports.js";
import { ownerCallLink } from "./call-links.js";

/**
 * "Later" and "In 1 hour" on a call put its callback task off (status snoozed, dueAt). When that time comes the task is
 * back in "Needs reply" (status open, so every page reads it as one to call back), and an owner with instant texts on
 * and text consent on file gets one reminder:
 *
 *   Otto: Reminder: call back Maria about no hot water. https://.../c/xK9pQ2mT1a
 *
 * One text per task and due time (the outbox key), so a replica or a retry never sends two. A task the owner moved on
 * meanwhile (done, or put off again) is left alone.
 */
export class SnoozeReminders {
  constructor(private readonly store: Store, private readonly clock: Clock, private readonly options: { publicBaseUrl: string }) {}

  /** Every shop's due tasks. Returns how many came back and how many reminders were queued. */
  async runOnce(): Promise<{ reopened: number; reminded: number }> {
    const total = { reopened: 0, reminded: 0 };
    for (const tenantId of await this.store.listTenantIds()) {
      const result = await this.runForTenant(tenantId);
      total.reopened += result.reopened;
      total.reminded += result.reminded;
    }
    return total;
  }

  async runForTenant(tenantId: string): Promise<{ reopened: number; reminded: number }> {
    const now = this.clock.now();
    const due = await this.store.listDueSnoozedCallbackTasks(tenantId, now.toISOString(), 100);
    const result = { reopened: 0, reminded: 0 };
    if (due.length === 0) return result;
    const config = await this.store.getConfig(tenantId);
    for (const candidate of due) {
      await this.store.withLock(`callback-task:${candidate.callId}`, async () => {
        const task = await this.store.getCallbackTaskForCall(candidate.callId);
        if (!task || task.id !== candidate.id || task.tenantId !== tenantId || task.status !== "snoozed" || Date.parse(task.dueAt) > now.getTime()) return;
        // The text is queued first (idempotent): a failure after it reopens the task on the next pass, never a second text.
        if (await this.remind(task, config)) result.reminded += 1;
        // Read again: the owner may have acted while the text was queued (their actions take the same lock, see app.ts).
        const latest = await this.store.getCallbackTaskForCall(candidate.callId);
        if (!latest || latest.status !== "snoozed" || latest.dueAt !== task.dueAt || latest.updatedAt !== task.updatedAt) return;
        await this.store.saveCallbackTask({ ...latest, status: "open", ownerOutcome: null, updatedAt: now.toISOString() });
        result.reopened += 1;
      });
    }
    return result;
  }

  /** The reminder text, when the owner takes instant texts and said yes to texts. True when one was queued now. */
  private async remind(task: CallbackTask, config: BusinessConfig): Promise<boolean> {
    if (!config.ownerRealtimeSmsEnabled || config.ownerNotificationRefs.length === 0) return false;
    if (!await this.store.getIntegrationSecret(task.tenantId, "notifications", "owner_sms_consent").catch(() => null)) return false;
    const call = await this.store.getCall(task.callId);
    if (!call || call.tenantId !== task.tenantId || call.billingDisposition === "spam_excluded") return false;
    const now = this.clock.now();
    const link = await ownerCallLink(this.store, { publicBaseUrl: this.options.publicBaseUrl, tenantId: task.tenantId, callId: task.callId, now });
    const body = snoozeReminderSms(call, link);
    let queued = false;
    for (const destinationRef of config.ownerNotificationRefs) {
      queued = await this.store.enqueueNotification({
        id: randomUUID(), tenantId: task.tenantId, callId: task.callId, channel: "sms", destinationRef, body,
        priority: "normal", state: "pending", attempts: 0, nextAttemptAt: now.toISOString(),
        idempotencyKey: `snooze-reminder:${task.id}:${task.dueAt}:sms:${destinationRef}`,
        providerReceipt: null, lastError: null, createdAt: now.toISOString(), sentAt: null,
      }) || queued;
    }
    return queued;
  }
}
