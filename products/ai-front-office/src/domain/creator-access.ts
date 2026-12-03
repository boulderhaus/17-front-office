import type { CreatorGrant, SubscriptionRecord } from "./models.js";

/** Free creator access (application/creator-access.ts): the plans a grant can be on, Solo by default. */
export const CREATOR_PLANS = ["solo", "team", "fleet"] as const;
export type CreatorPlan = (typeof CREATOR_PLANS)[number];

/** A new grant's default length: 8 weeks from today. */
export const CREATOR_DEFAULT_WEEKS = 8;
/** The most emails one paste adds. */
export const CREATOR_MAX_PASTE = 200;

/** How a grant's email is stored and matched: trimmed and lowercased (the same mailbox, however it was typed). */
export function normalizeCreatorEmail(value: string): string {
  return value.trim().toLowerCase();
}

const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]{2,}$/;

/**
 * The emails in a pasted block: one or many, split on new lines, commas, semicolons or spaces, normalized and
 * de-duplicated. Anything that isn't an email is counted, never echoed back into a log.
 */
export function parseCreatorEmails(text: string): { emails: string[]; invalid: number } {
  const seen = new Set<string>();
  let invalid = 0;
  for (const piece of text.split(/[\s,;]+/)) {
    const email = normalizeCreatorEmail(piece.replace(/^<|>$/g, ""));
    if (!email) continue;
    if (email.length > 254 || !EMAIL.test(email)) {
      invalid += 1;
      continue;
    }
    seen.add(email);
  }
  return { emails: [...seen].slice(0, CREATOR_MAX_PASTE), invalid: invalid + Math.max(0, seen.size - CREATOR_MAX_PASTE) };
}

export function parseCreatorPlan(value: unknown): CreatorPlan {
  return typeof value === "string" && (CREATOR_PLANS as readonly string[]).includes(value) ? value as CreatorPlan : "solo";
}

/** 8 weeks from now, as the admin form's date (YYYY-MM-DD, New York). */
export function defaultCreatorEndDate(now: Date): string {
  return new Date(now.getTime() + CREATOR_DEFAULT_WEEKS * 7 * 24 * 60 * 60_000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

/**
 * The end of the chosen day in New York (the admin picks a date; access runs through it), or why the date can't be
 * used: not a real calendar date (2027-02-31), or not after today.
 */
export function creatorEndsAt(date: string | null | undefined, now: Date): { endsAt: string } | { error: "not_a_date" | "not_after_today" } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date ?? "");
  if (!match) return { error: "not_a_date" };
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  // A real day: the calendar gives back the same year, month and day (February 31st does not).
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return { error: "not_a_date" };
  // Midnight after that day in New York: 05:00Z in winter, 04:00Z in summer. Try both and keep the one that is.
  for (const offset of [5, 4]) {
    const end = new Date(Date.UTC(year, month - 1, day + 1, offset));
    const local = end.toLocaleString("en-US", { timeZone: "America/New_York", hour12: false, hour: "2-digit", minute: "2-digit" });
    if (local === "24:00" || local === "00:00") return end.getTime() > now.getTime() ? { endsAt: end.toISOString() } : { error: "not_after_today" };
  }
  return { error: "not_a_date" };
}

/**
 * Billing history: the shop ever had a Stripe customer or subscription, or was ever paid. Such a shop never gets free
 * creator access (its grant stays pending). Only free creator access of its own (on, or ended) and a bare unpaid
 * sign-up don't count.
 */
export function hasBillingHistory(subscription: SubscriptionRecord | null, firstPaidAt: string | null): boolean {
  if (firstPaidAt) return true;
  if (!subscription) return false;
  if (subscription.providerCustomerId || subscription.providerSubscriptionId) return true;
  return !(subscription.status === "not_started" || subscription.status === "creator" || subscription.status === "creator_ended");
}

export type CreatorGrantState = "pending" | "active" | "ended" | "removed" | "paid";

/** Where a grant stands now: waiting for its email, on a shop, past its end date, removed, or its shop pays now. */
export function creatorGrantState(grant: CreatorGrant, now: Date): CreatorGrantState {
  if (grant.revokedAt) return "removed";
  if (grant.endedReason === "converted_to_paid") return "paid";
  if (Date.parse(grant.endsAt) <= now.getTime()) return "ended";
  return grant.claimedTenantId ? "active" : "pending";
}

/** A grant this shop may use now: not removed, not ended, and unclaimed or already this shop's. */
export function creatorGrantUsable(grant: CreatorGrant | null, tenantId: string | null, now: Date): boolean {
  if (!grant || grant.revokedAt || Date.parse(grant.endsAt) <= now.getTime()) return false;
  return grant.claimedTenantId === null || grant.claimedTenantId === tenantId;
}

/** "Jan 27, 2027": the end date in the shop's timezone, for "Free creator access until ...". */
export function creatorUntil(endsAt: string, timezone = "America/New_York"): string {
  // The grant runs through the chosen day: show that day, not the midnight after it.
  return new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "short", day: "numeric", year: "numeric" }).format(new Date(Date.parse(endsAt) - 1));
}
