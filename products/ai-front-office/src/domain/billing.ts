import type { OwnerAccount, SubscriptionRecord } from "./models.js";
import { money, offerWords } from "./plans.js";

/**
 * A free trial started with a card on file is paid access: the line may run. So is free creator access (a grant from
 * the founder admin page, claimed by the shop's proven owner email): a plan with no Stripe behind it, ended by the
 * hourly creator-access pass, never by Stripe.
 */
export function isPaidStatus(status: SubscriptionRecord["status"] | null | undefined): boolean {
  return status === "active" || status === "trialing" || status === "creator";
}

/** What a paid add-on (call recordings, Chase) says to a shop on free creator access, word for word (web too). */
export const CREATOR_ADDON_NOTE = "Not included with creator access.";

/** Free creator access: on a plan, never billed, no Stripe customer or subscription, no card to add or manage. */
export function isCreatorStatus(status: SubscriptionRecord["status"] | null | undefined): boolean {
  return status === "creator";
}

/** A complimentary account (the Google OAuth review account): no Stripe, no line, nothing sent. */
export function isCompStatus(status: SubscriptionRecord["status"] | null | undefined): boolean {
  return status === "comp";
}

/**
 * The owner app treats the shop as on a plan: no card step, no checkout. Paid, or complimentary. Anything that
 * spends money or reaches the phone network (a number, customer calls, activation) still asks isPaidStatus.
 */
export function hasPlanAccess(status: SubscriptionRecord["status"] | null | undefined): boolean {
  return isPaidStatus(status) || isCompStatus(status);
}

/**
 * A brand-new signup that has not paid: the only owner who is sent to the card step instead of the dashboard.
 * Everyone else gets in: a paying or trialing shop, a complimentary one, a live shop set up by hand (no
 * subscription row), and a lapsed one (past due, unpaid, canceled), who must see "Paused for billing" and their calls.
 */
export function isUnpaidSignup(accountStatus: OwnerAccount["status"] | null | undefined, status: SubscriptionRecord["status"] | null | undefined): boolean {
  // Free creator access that ended before the line was ever switched on: the same card step as any new sign-up.
  return accountStatus === "pending_activation" && (status === null || status === undefined || status === "not_started" || status === "incomplete" || status === "creator_ended");
}

/**
 * May send email or texts to other people, or spend our money, as this shop: on a plan (paid, trialing or
 * complimentary), or a live shop set up by hand with no subscription row. Never a signup that has not paid, and
 * never a lapsed shop.
 */
export function maySendAsShop(accountStatus: OwnerAccount["status"] | null | undefined, status: SubscriptionRecord["status"] | null | undefined): boolean {
  return hasPlanAccess(status) || (accountStatus === "active" && (status === null || status === undefined));
}

/** When a card added now is first charged: now plus the trial, or now with no trial. */
export function firstChargeDate(now: Date, trialDays: number): Date {
  return new Date(now.getTime() + Math.max(0, trialDays) * 24 * 60 * 60_000);
}

/**
 * Plain words for what the card is charged and when, under the button and on Stripe's page.
 * Hard paywall: "Today: $24.99. Then $49.99/month. Cancel anytime."
 */
export function chargeSentence(input: { now: Date; trialDays: number; priceCents: number; firstMonthCents?: number; timezone?: string }): string {
  const price = money(input.priceCents);
  const firstCents = input.firstMonthCents ?? input.priceCents;
  const first = money(firstCents);
  if (input.trialDays <= 0) {
    // "Today: $24.99 (limited-time half off). Then $49.99/month. Cancel anytime."
    const offer = firstCents < input.priceCents ? ` (limited-time ${offerWords(input.priceCents, firstCents)})` : "";
    return `Today: ${first}${offer}. Then ${price}/month. Cancel anytime.`;
  }
  const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: input.timezone ?? "America/New_York" }).format(firstChargeDate(input.now, input.trialDays));
  return `Free for ${input.trialDays} days. Your card is first charged ${price} on ${date}, then every month. Cancel before then and you pay nothing.`;
}
