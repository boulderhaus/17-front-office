import { randomUUID } from "node:crypto";
import { formatBrandedEmailBody } from "../adapters/resend.js";
import type { BusinessConfig, OutboxNotification, UsageSummary } from "../domain/models.js";
import { fairUseCalls } from "../domain/plans.js";
import { isCompStatus, isCreatorStatus } from "../domain/billing.js";
import { currentBillingPeriod, dueUsageAlerts, USAGE_EXCLUSION_NOTE, USAGE_EXCLUSION_NOTE_SMS } from "../domain/usage.js";
import type { Clock, Store } from "../ports.js";

/**
 * Tells the owner when this billing period’s answered calls cross their alert threshold and again at 100%.
 * Runs when a call finalizes (the only time usage changes). The outbox's unique idempotency key
 * `usage-alert:<tenant>:<periodStart>:<percent>` makes it safe across webhook replays, restarts and replicas.
 */
export class UsageAlertService {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly publicBaseUrl: string,
    private readonly ownerEmailAvailable: boolean,
    private readonly log: (entry: Record<string, unknown>) => void = () => undefined,
  ) {}

  async check(tenantId: string): Promise<number> {
    const [config, subscription, account] = await Promise.all([
      this.store.getConfig(tenantId),
      this.store.getSubscription(tenantId),
      this.store.getOwnerAccountByTenant(tenantId),
    ]);
    // Suspended, or complimentary (the Google review account): no usage alerts.
    if (account?.status === "suspended" || isCompStatus(subscription?.status)) return 0;
    const now = this.clock.now();
    const [periodStart, periodEnd] = currentBillingPeriod(now, subscription?.currentPeriodEnd);
    const usage = await this.store.getUsageSummary(tenantId, periodStart, periodEnd);
    if (isCreatorStatus(subscription?.status)) {
      // Free creator access: Otto keeps answering past the plan's calls and nothing is ever billed, so there's no
      // alert about extra calls to send. Each call past the plan is noted for us instead.
      if (usage.billableCalls > config.includedCalls) this.log({ level: "info", event: "creator_access_over_included", tenantId, counted: usage.billableCalls, included: config.includedCalls });
      return 0;
    }
    const due = dueUsageAlerts(usage.billableCalls, callAllowance(config), config.usageAlertPercent);
    if (due.length === 0) return 0;

    // One message per threshold, to one place: the owner's alert phone, or their sign-in email.
    const smsRef = config.ownerNotificationRefs[0] ?? null;
    const email = !smsRef && this.ownerEmailAvailable && account?.email ? account.email : null;
    if (!smsRef && !email) return 0;

    let queued = 0;
    for (const percent of due) {
      const text = usageAlertText(config, usage, percent, this.publicBaseUrl);
      const stamp = now.toISOString();
      const notification: OutboxNotification = {
        id: randomUUID(), tenantId, callId: null,
        channel: smsRef ? "sms" : "email",
        destinationRef: smsRef ?? `email:${email}`,
        body: smsRef ? text.sms : formatBrandedEmailBody("usage_alert", text.subject, text.emailText, { baseUrl: this.publicBaseUrl, shop: config.businessName, preheader: text.preheader }),
        priority: "normal", state: "pending", attempts: 0, nextAttemptAt: stamp,
        idempotencyKey: `usage-alert:${tenantId}:${periodStart}:${percent}`,
        providerReceipt: null, lastError: null, createdAt: stamp, sentAt: null,
      };
      if (await this.store.enqueueNotification(notification)) queued += 1;
    }
    return queued;
  }
}

/**
 * Plain words for a busy owner: where the month stands first, the price of an extra call, then the one link, straight
 * to the plan. Dollars, never "¢": ¢ is outside GSM-7 and would make the SMS Unicode. Two segments with the STOP line.
 *
 *   Otto: You've used 45 of your 60 calls this month
 *   Extra calls are $0.75 each.
 *
 *   See your plan: https://callotto.co/app/settings/plan
 */
export function usageAlertText(config: Pick<BusinessConfig, "includedCalls" | "overageCentsPerCall" | "unlimitedCalls">, usage: Pick<UsageSummary, "billableCalls">, percent: number, baseUrl = "https://callotto.co"): { subject: string; sms: string; preheader: string; emailText: string } {
  const included = callAllowance(config);
  const rate = `$${(config.overageCentsPerCall / 100).toFixed(2)}`;
  // With the add-on (Busy season boost) the limit that matters is 3x the plan's calls; past it, calls are billed again.
  // Walk 12: plain "calls" either way, never "fair-use calls".
  const all = percent >= 100 || usage.billableCalls >= included;
  const headline = all ? `You've used all ${included} of your calls this month` : `You've used ${usage.billableCalls} of your ${included} calls this month`;
  const price = config.unlimitedCalls ? `Past that, calls are ${rate} each.` : `Extra calls are ${rate} each.`;
  const plan = `${trimSlash(baseUrl)}/app/settings/plan`;
  return {
    subject: headline,
    // Two GSM-7 segments with the STOP line (the count line added Dec 2; straight apostrophe, see USAGE_EXCLUSION_NOTE_SMS).
    sms: `Otto: ${headline}\n${price} ${USAGE_EXCLUSION_NOTE_SMS}\n\nSee your plan: ${plan}`,
    preheader: `${price} Change plans anytime.`,
    emailText: `${headline}. ${price} ${USAGE_EXCLUSION_NOTE}\n\nSee your plan: ${plan}`,
  };
}

function trimSlash(url: string): string {
  return url.endsWith("/") ? trimSlash(url.slice(0, -1)) : url;
}

/** Calls a period can use before anything extra is billed: the plan's calls, or fair use with Unlimited. */
export function callAllowance(config: Pick<BusinessConfig, "includedCalls" | "unlimitedCalls">): number {
  return config.unlimitedCalls ? fairUseCalls(config.includedCalls) : config.includedCalls;
}
