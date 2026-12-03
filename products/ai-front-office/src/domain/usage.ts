import type { CallRecord } from "./models.js";
import { fairUseCalls } from "./plans.js";

/**
 * Calls shorter than this (connected seconds) never count against the owner's
 * calls: hang-ups, wrong numbers and robocalls that drop at the greeting.
 * The Postgres usage query takes this value as a parameter, so both stores agree.
 */
export const MIN_BILLABLE_CALL_SECONDS = 15;

export const DEFAULT_USAGE_ALERT_PERCENT = 75;
export const MIN_USAGE_ALERT_PERCENT = 50;
export const MAX_USAGE_ALERT_PERCENT = 95;

/** What the dashboard says, so owners know a robocall or hang-up never costs them. */
export const USAGE_EXCLUSION_NOTE = "Spam and calls under 15 seconds don’t count.";
/** The same line in GSM-7 (a straight apostrophe), for texts: a curly one would make the SMS Unicode. */
export const USAGE_EXCLUSION_NOTE_SMS = "Spam and calls under 15 seconds don't count.";

/** 75% and 90% first (the easy choices), then every 5% step in range, plus any saved odd value. */
export function usageAlertOptions(current: number): number[] {
  const steps: number[] = [];
  for (let percent = MIN_USAGE_ALERT_PERCENT; percent <= MAX_USAGE_ALERT_PERCENT; percent += 5) steps.push(percent);
  const rest = [...steps, ...(isValidUsageAlertPercent(current) ? [current] : [])].filter((value) => value !== 75 && value !== 90);
  return [75, 90, ...[...new Set(rest)].sort((left, right) => left - right)];
}

export type UsageClass = "billable" | "spam" | "short" | "not_billable";

/** How one call is treated for the owner's plan ("billable" = one counted call). Mirrors PostgresStore.getUsageSummary exactly. */
export function usageClass(call: Pick<CallRecord, "billingDisposition" | "outcome" | "durationSeconds">): UsageClass {
  if (call.billingDisposition === "spam_excluded" || call.outcome === "ignored_spam") return "spam";
  if (call.billingDisposition !== "billable") return "not_billable";
  if ((call.durationSeconds ?? 0) < MIN_BILLABLE_CALL_SECONDS) return "short";
  return "billable";
}

/** Minutes a counted call used (every started minute). Internal: our provider cost, never what the owner pays. */
export function billedMinutesFor(call: Pick<CallRecord, "durationSeconds">): number {
  return Math.ceil((call.durationSeconds ?? 0) / 60);
}

/** Counted calls past the plan's included calls: each one is billed at the overage rate. */
export function extraCalls(countedCalls: number, includedCalls: number): number {
  return Math.max(0, countedCalls - includedCalls);
}

/**
 * Extra calls in a closed period when the Unlimited add-on may have been on for part of it. Calls made while it
 * was off count against the plan's included calls as usual; while it was on, nothing extra is charged until the
 * period's total passes fair use (3× included). Never on (callsWithoutUnlimited = countedCalls) is plain extraCalls.
 */
export function extraCallsWithUnlimited(input: { countedCalls: number; callsWithoutUnlimited: number; includedCalls: number }): number {
  const withoutUnlimited = Math.min(input.countedCalls, Math.max(0, input.callsWithoutUnlimited));
  return Math.max(0, withoutUnlimited - input.includedCalls, input.countedCalls - fairUseCalls(input.includedCalls));
}

/**
 * A real customer lead for the guarantee: a counted call (answered, not spam, 15 s or longer) where the
 * AI captured the caller's name and what the problem is, or that produced a booking or a callback task.
 */
export function isQualifyingLead(call: Pick<CallRecord, "billingDisposition" | "outcome" | "durationSeconds" | "fields">, hasBookingOrTask: boolean): boolean {
  if (usageClass(call) !== "billable") return false;
  return hasBookingOrTask || Boolean(call.fields.callerName?.trim() && call.fields.problemDescription.trim());
}

export function isValidUsageAlertPercent(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_USAGE_ALERT_PERCENT && value <= MAX_USAGE_ALERT_PERCENT;
}

/**
 * Which alert (if any) the shop's usage has reached. Once the plan is used up only the
 * 100% alert applies, so a single long call that jumps past both sends one message.
 */
export function dueUsageAlerts(countedCalls: number, includedCalls: number, firstPercent: number): number[] {
  if (includedCalls <= 0) return [];
  if (countedCalls >= includedCalls) return [100];
  if (countedCalls * 100 >= includedCalls * firstPercent) return [firstPercent];
  return [];
}

/**
 * The billing period that most recently ended, for period-end overage billing. Uses the same month
 * arithmetic as currentBillingPeriod, so the period that just closed is exactly the one the meter showed.
 * Null without a known Stripe period end.
 */
export function lastClosedBillingPeriod(now: Date, currentPeriodEnd?: string | null): [string, string] | null {
  const end = currentPeriodEnd ? new Date(currentPeriodEnd) : null;
  if (!end || Number.isNaN(end.getTime())) return null;
  // Stripe hasn't told us about the renewal yet (or the plan ended): the stored period is the one that closed.
  const closedEnd = end.getTime() <= now.getTime() ? end : monthsBefore(end, 1);
  if (closedEnd.getTime() > now.getTime()) return null;
  return [monthsBefore(closedEnd, 1).toISOString(), closedEnd.toISOString()];
}

function monthsBefore(value: Date, months: number): Date {
  const result = new Date(value.getTime());
  result.setUTCMonth(result.getUTCMonth() - months);
  return result;
}

/**
 * The usage meter follows the shop's Stripe billing cycle so included calls
 * reset when the subscription renews. Without a current period (unpaid, or a
 * stale record) it falls back to the UTC calendar month.
 */
export function currentBillingPeriod(now: Date, currentPeriodEnd?: string | null): [string, string] {
  const end = currentPeriodEnd ? new Date(currentPeriodEnd) : null;
  if (end && !Number.isNaN(end.getTime()) && end.getTime() > now.getTime()) {
    const start = new Date(end.getTime());
    start.setUTCMonth(start.getUTCMonth() - 1);
    if (start.getTime() <= now.getTime()) return [start.toISOString(), end.toISOString()];
  }
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const fallbackEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return [start.toISOString(), fallbackEnd.toISOString()];
}
