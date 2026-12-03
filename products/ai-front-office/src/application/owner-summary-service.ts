import { randomUUID } from "node:crypto";
import type { BusinessConfig, CallRecord, CallbackTask, OutboxNotification } from "../domain/models.js";
import type { Clock, Store } from "../ports.js";
import { formatBrandedEmailBody } from "../adapters/resend.js";
import { isCompStatus, isPaidStatus } from "../domain/billing.js";
import { dailyRecapSms } from "../domain/owner-sms.js";
import { withOwnerBookings } from "../domain/task-outcome.js";

export class OwnerSummaryService {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly publicBaseUrl: string,
    /** Email can be sent (Resend is set up): the Sunday email is on by default, so it waits until it can go. */
    private readonly options: { emailAvailable?: boolean } = {},
  ) {}

  async runOnce(): Promise<{ smsQueued: number; emailQueued: number }> {
    const result = { smsQueued: 0, emailQueued: 0 };
    for (const tenantId of await this.store.listTenantIds()) {
      const queued = await this.runTenant(tenantId);
      result.smsQueued += queued.smsQueued;
      result.emailQueued += queued.emailQueued;
    }
    return result;
  }

  private async runTenant(tenantId: string): Promise<{ smsQueued: number; emailQueued: number }> {
    const now = this.clock.now();
    const [config, account, subscription, tasks, heardCalls] = await Promise.all([
      this.store.getConfig(tenantId),
      this.store.getOwnerAccountByTenant(tenantId),
      this.store.getSubscription(tenantId),
      this.store.listCallbackTasks(tenantId, 200),
      this.store.listCalls(tenantId, 250),
    ]);
    // A complimentary shop (the Google review account) gets no recap or weekly email.
    if (!account || account.status === "suspended" || isCompStatus(subscription?.status)) return { smsQueued: 0, emailQueued: 0 };
    // Visits the owner booked themselves (Done, then Booked, with a time) count like the ones Otto booked.
    const calls = withOwnerBookings(heardCalls, tasks);
    const local = localParts(now, config.timezone);
    const openTasks = tasks.filter((task) => task.status === "open" || (task.status === "snoozed" && Date.parse(task.dueAt) <= now.getTime()));
    const upcoming = upcomingBookedCalls(calls, now, 7);
    let smsQueued = 0;
    let emailQueued = 0;

    // The daily recap is included in every plan: it goes to live shops that are paying (or have no Stripe
    // subscription at all, e.g. set up by hand), never to an unpaid signup or a lapsed shop.
    const paying = account.status === "active" && (!subscription || isPaidStatus(subscription.status));
    // Never on the day a shop goes live (iPhone walk 12-03: "Your daily recap / Nothing to call back" two minutes
    // after sign-up, because that day's recap hour had already passed). Its first recap is the next day's.
    const firstDay = paying && config.ownerDailySmsEnabled && localParts(new Date(await this.liveSince(tenantId, account.createdAt, subscription?.updatedAt ?? null, now)), config.timezone).date === local.date;
    if (paying && config.ownerDailySmsEnabled && !firstDay && local.hour >= config.ownerDailySmsHour) {
      const body = dailyRecapSms({
        callsToReturn: openTasks.length,
        urgent: openTasks.filter((task) => task.priority === "high").length,
        visitsBooked: upcomingBookedCalls(calls, now, 1).length,
        link: this.dashboardUrl(),
        now,
        timeZone: config.timezone,
      });
      for (const destinationRef of config.ownerNotificationRefs) {
        if (await this.store.enqueueNotification(notification({
          tenantId,
          channel: "sms",
          destinationRef,
          body,
          idempotencyKey: `owner-daily-digest:${tenantId}:${local.date}:${destinationRef}`,
          now,
        }))) smsQueued += 1;
      }
    }

    // On by default since 11-30, so like the recap it goes only to live, paying shops (never an unpaid signup).
    if (paying && this.options.emailAvailable !== false && config.ownerWeeklyEmailEnabled && local.weekday === "Sun" && local.hour >= config.ownerWeeklyEmailHour) {
      const counts = weeklyCounts(openTasks.length, upcoming.length);
      const body = formatBrandedEmailBody(
        "weekly_summary",
        `Your week ahead: ${counts.short}`,
        weeklyEmailBody(config, openTasks, upcoming, this.dashboardUrl(), now),
        { baseUrl: this.publicBaseUrl, shop: config.businessName, preheader: counts.sentence },
      );
      if (await this.store.enqueueNotification(notification({
        tenantId,
        channel: "email",
        destinationRef: `email:${account.email}`,
        body,
        idempotencyKey: `owner-weekly-email:${tenantId}:${local.date}`,
        now,
      }))) emailQueued += 1;
    }
    return { smsQueued, emailQueued };
  }

  /**
   * When this shop first counted as live and paying, kept once per shop. Seen for the first time, it is the later of
   * the account's start and the subscription's last change (the payment that just turned it on), so a shop that was
   * live long before this was recorded keeps its recap, and a shop that just paid waits until tomorrow.
   */
  private async liveSince(tenantId: string, accountCreatedAt: string, subscriptionUpdatedAt: string | null, now: Date): Promise<string> {
    const saved = await this.store.getIntegrationSecret(tenantId, "owner-summary", "live_since");
    if (saved && Number.isFinite(Date.parse(saved))) return saved;
    const starts = [accountCreatedAt, subscriptionUpdatedAt].map((value) => (value ? Date.parse(value) : Number.NaN)).filter((value) => Number.isFinite(value));
    const since = new Date(Math.min(now.getTime(), starts.length ? Math.max(...starts) : now.getTime())).toISOString();
    await this.store.saveIntegrationSecret(tenantId, "owner-summary", "live_since", since);
    return since;
  }

  private dashboardUrl(): string {
    return `${this.publicBaseUrl.replace(/\/$/, "")}/app`;
  }
}

function notification(input: {
  tenantId: string;
  channel: "sms" | "email";
  destinationRef: string;
  body: string;
  idempotencyKey: string;
  now: Date;
}): OutboxNotification {
  const stamp = input.now.toISOString();
  return {
    id: randomUUID(), tenantId: input.tenantId, callId: null, channel: input.channel,
    destinationRef: input.destinationRef, body: input.body, priority: "normal", state: "pending",
    attempts: 0, nextAttemptAt: stamp, idempotencyKey: input.idempotencyKey,
    providerReceipt: null, lastError: null, createdAt: stamp, sentAt: null,
  };
}

function localParts(at: Date, timeZone: string): { date: string; weekday: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const read = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? "";
  return { date: `${read("year")}-${read("month")}-${read("day")}`, weekday: read("weekday"), hour: Number(read("hour")) };
}

function upcomingBookedCalls(calls: CallRecord[], now: Date, days: number): CallRecord[] {
  const end = now.getTime() + days * 24 * 60 * 60_000;
  return calls.filter((call) => {
    const start = call.fields.requestedStart ? Date.parse(call.fields.requestedStart) : Number.NaN;
    return call.outcome === "booked" && start >= now.getTime() && start < end;
  }).sort((left, right) => (left.fields.requestedStart ?? "").localeCompare(right.fields.requestedStart ?? ""));
}

/**
 * The Sunday email's counts: "3 calls to return, 2 visits" for the subject, and a sentence for the preview line.
 * Nothing to do reads "all caught up".
 */
export function weeklyCounts(callsToReturn: number, visits: number): { short: string; sentence: string } {
  const calls = `${callsToReturn} call${callsToReturn === 1 ? "" : "s"} to return`;
  const booked = `${visits} visit${visits === 1 ? "" : "s"}`;
  if (callsToReturn === 0 && visits === 0) return { short: "all caught up", sentence: "No calls to return and no visits booked for the next 7 days." };
  const parts = [callsToReturn ? calls : null, visits ? booked : null].filter(Boolean);
  return {
    short: parts.join(", "),
    sentence: `${callsToReturn ? calls : "No calls to return"} and ${visits ? `${booked} booked` : "no visits booked"} in the next 7 days.`,
  };
}

function weeklyEmailBody(config: BusinessConfig, tasks: CallbackTask[], appointments: CallRecord[], dashboardUrl: string, now: Date): string {
  const format = (value: string): string => new Intl.DateTimeFormat("en-US", {
    timeZone: config.timezone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  }).format(new Date(value));
  const appointmentLines = appointments.slice(0, 12).map((call) => `- ${format(call.fields.requestedStart!)}, ${call.fields.callerName?.trim() || "A caller"}: ${call.fields.problemDescription || "Service visit"}`);
  return [
    `Here's what ${config.businessName} has coming up in the next 7 days.`,
    "",
    `${tasks.length} call${tasks.length === 1 ? "" : "s"} to return`,
    `${appointments.length} visit${appointments.length === 1 ? "" : "s"} booked`,
    ...(appointmentLines.length ? ["", "Visits", ...appointmentLines] : []),
    "",
    `See your week: ${dashboardUrl}`,
    "",
    `Prepared ${new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, dateStyle: "medium" }).format(now)}.`,
  ].join("\n");
}
