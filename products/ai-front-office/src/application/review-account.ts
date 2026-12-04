import { randomInt, randomUUID } from "node:crypto";
import { isCompStatus } from "../domain/billing.js";
import { createDemoConfig } from "../domain/config.js";
import { readFounderToken, signFounderToken } from "../domain/founder-booking.js";
import type { BusinessConfig, CallbackTask, CallRecord, CollectedCallFields, EmergencyDecision, OwnerAccount } from "../domain/models.js";
import type { Clock, Store } from "../ports.js";
import { hashOwnerPassword } from "../security/owner-auth.js";

/**
 * The Google OAuth review account: one complimentary owner account Google's verification team signs in to, to see
 * the consent screen and the calendar connect without a card. Made only through a signed admin link
 * (/admin/review-account?k=..., scripts/review-account-link.ts). Its subscription is "comp": the owner app opens as
 * if paid, but Stripe is never called for it, it never gets a phone line, and nothing is ever sent from it.
 */
export const REVIEW_ACCOUNT_EMAIL = "reviewer@callotto.co";
export const REVIEW_ACCOUNT_NAME = "Google Reviewer";
export const REVIEW_BUSINESS_NAME = "Review Demo Plumbing";
export const REVIEW_LINK_MAX_MS = 24 * 60 * 60_000;
/** What the owner app says when the review account tries anything that needs a real phone line. */
export const REVIEW_NO_LINE = "This is a review account. It has no phone line, so calls can’t be turned on and Call Otto doesn’t call or text from it.";

/** The admin link's proof: HMAC of SESSION_SIGNING_KEY with its own purpose, good for at most 24 hours. */
export function reviewAccountToken(key: string, now: Date, ttlMs = REVIEW_LINK_MAX_MS): string {
  return signFounderToken(key, "review-account", { exp: now.getTime() + Math.min(Math.max(ttlMs, 60_000), REVIEW_LINK_MAX_MS) });
}

export function reviewAccountTokenValid(key: string, token: string | null | undefined, now: Date): boolean {
  const data = readFounderToken(key, "review-account", token, now);
  // A link signed for longer than 24 hours (a bad script, a hand-made token) is refused, not trimmed.
  return data !== null && (data.exp as number) <= now.getTime() + REVIEW_LINK_MAX_MS + 60_000;
}

/** Link previews and crawlers (Slack, iMessage, WhatsApp, Discord, Teams, bots): never allowed to reset the password. */
const LINK_PREVIEW_AGENT = /bot\b|bot\/|crawler|spider|facebookexternalhit|slack|discord|whatsapp|telegram|skypeuripreview|teams|linkedin|embedly|preview|curl|wget/i;

export function isLinkPreview(userAgent: string | undefined): boolean {
  return LINK_PREVIEW_AGENT.test(userAgent ?? "");
}

/** No look-alike characters (0/O, 1/l/I), so it can be read off the page and typed. */
const PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";

/** 24 random characters (about 138 bits), in groups of four: "Kx7q-9mPa-…". */
export function generateReviewPassword(): string {
  const characters = Array.from({ length: 24 }, () => PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)]!).join("");
  return characters.match(/.{4}/g)!.join("-");
}

/** True for the review account's shop (and any other complimentary shop): nothing is ever sent from it. */
export async function isCompTenant(store: Pick<Store, "getSubscription">, tenantId: string): Promise<boolean> {
  return isCompStatus((await store.getSubscription(tenantId))?.status);
}

/** A demo shop: no owner phone, no texts, no emails, paused, with service area and hours already set. */
export function reviewShopConfig(tenantId: string): BusinessConfig {
  return {
    ...createDemoConfig(tenantId),
    paused: true,
    businessName: REVIEW_BUSINESS_NAME,
    greeting: `Thanks for calling ${REVIEW_BUSINESS_NAME}. How can I help?`,
    timezone: "America/New_York",
    serviceAreaTerms: ["Sarasota FL", "34236"],
    serviceCategories: ["plumbing repair", "drain cleaning", "water heater", "other"],
    emergencyKeywords: ["burst pipe", "flooding", "no water"],
    operationMode: "after_hours",
    ownerNotificationRefs: [],
    ownerTransferNumberRef: null,
    requireDiagnosticFeeAcceptance: false,
    supportEmail: null,
    customerSmsEnabled: false,
    ownerWeeklyEmailEnabled: false,
    ownerDailySmsEnabled: false,
    // Off on purpose (a complimentary account): never moved to the on-by-default recap and Sunday email.
    ownerDailySmsSetByOwner: true,
    ownerWeeklyEmailSetByOwner: true,
    ownerRealtimeSmsEnabled: false,
  };
}

export class ReviewAccountError extends Error {}

export interface ReviewAccountResult {
  email: string;
  /** Plain text, shown once on the admin page and never stored or logged. */
  password: string;
  tenantId: string;
  created: boolean;
}

/** Any account with the review email that this link didn't make. Brock removes it first; we never take it over. */
const STRAY_SIGNUP = `${REVIEW_ACCOUNT_EMAIL} already belongs to a regular signup, so it can’t be made the review account. Nothing was changed. Delete that account first (Admin > Owners > Create reset link, sign in as it, Settings > Delete your account), then open this link again.`;

/**
 * Make the review account, or give it a new password. Idempotent: one account, one shop, however often the link is
 * opened. Only the account this link made (complimentary) is ever reused. Any other account with that email (a stray
 * signup, a teammate) is refused and left exactly as it is: it may carry teammates, invites or a Stripe checkout that
 * taking it over would leave behind in the shop Google signs in to.
 */
export async function ensureReviewAccount(store: Store, clock: Clock): Promise<ReviewAccountResult> {
  return store.withLock("review-account", async () => {
    const password = generateReviewPassword();
    const passwordHash = await hashOwnerPassword(password);
    const now = clock.now().toISOString();
    const existing = await store.getOwnerAccountByEmail(REVIEW_ACCOUNT_EMAIL);
    if (existing) {
      if (existing.role === "member") throw new ReviewAccountError(`${REVIEW_ACCOUNT_EMAIL} is a teammate in another shop. Nothing was changed.`);
      if (!await isCompTenant(store, existing.tenantId)) throw new ReviewAccountError(STRAY_SIGNUP);
      await finishSetup(store, existing.tenantId, now);
      await seedSampleCalls(store, existing.tenantId, clock.now());
      // A new password every visit; it signs out every earlier session too.
      await store.updateOwnerPassword(existing.id, passwordHash, now);
      if (!existing.emailVerifiedAt) await store.markOwnerEmailVerified(existing.id, now, null);
      if (existing.status === "suspended") await store.updateOwnerAccountStatus(existing.id, "pending_activation", now);
      return { email: existing.email, password, tenantId: existing.tenantId, created: false };
    }
    const tenantId = `shop_${randomUUID()}`;
    const account: OwnerAccount = {
      id: randomUUID(), tenantId, email: REVIEW_ACCOUNT_EMAIL, displayName: REVIEW_ACCOUNT_NAME, passwordHash,
      // We made it on our own domain: a later Google sign-in with this address keeps the password.
      emailVerifiedAt: now,
      status: "pending_activation", createdAt: now, updatedAt: now,
    };
    if (!await store.createOwnerWorkspace({ account, config: reviewShopConfig(tenantId), ownerPhone: null })) {
      throw new ReviewAccountError("The review account couldn’t be created. Open the link again.");
    }
    await store.saveSubscription({
      tenantId, providerCustomerId: null, providerSubscriptionId: null, status: "comp", currentPeriodEnd: null,
      providerEventCreatedAt: now, createdAt: now, updatedAt: now,
    });
    await finishSetup(store, tenantId, now);
    await seedSampleCalls(store, tenantId, clock.now());
    return { email: account.email, password, tenantId, created: true };
  });
}

/** Setup is done for a demo shop, so the app opens on Calls with the calendar card, not the setup steps. */
async function finishSetup(store: Store, tenantId: string, now: string): Promise<void> {
  for (const key of ["hours_set_at", "completed_at"]) {
    if (!await store.getIntegrationSecret(tenantId, "onboarding", key)) await store.saveIntegrationSecret(tenantId, "onboarding", key, now);
  }
}

interface SampleCall {
  key: string;
  minutesAgo: number;
  minutes: number;
  fields: Partial<CollectedCallFields> & Pick<CollectedCallFields, "callerName" | "problemDescription">;
  emergency: EmergencyDecision;
  outcome: CallRecord["outcome"];
  transcript: string;
  task: Pick<CallbackTask, "reason" | "priority" | "status" | "ownerOutcome" | "completionSource">;
}

const ROUTINE: EmergencyDecision = { emergency: false, severity: "routine", score: 0.06, evidence: [], immediateInstruction: null };

/** App Review's sample shop (the review notes promise "sample calls, one marked Emergency"). Fictional 555-01xx numbers, no recordings. */
const SAMPLE_CALLS: SampleCall[] = [
  {
    key: "emergency", minutesAgo: 12, minutes: 3,
    fields: { callerName: "Dana K.", address: "120 Main Street, Sarasota, FL 34236", serviceCategory: "plumbing repair", problemDescription: "Burst pipe under the kitchen sink, water on the floor", accessNotes: "Water shutoff is in the garage", humanRequested: true },
    emergency: { emergency: true, severity: "life_safety", score: 0.95, evidence: ["burst pipe", "flooding"], immediateInstruction: "Turn off the main water valve if you can reach it safely." },
    outcome: "handoff_queued",
    transcript: "Otto: Thanks for calling Review Demo Plumbing. How can I help?\nCaller: A pipe burst under my kitchen sink and water is all over the floor.\nOtto: I'm sorry. If you can reach it safely, turn off the main water valve. What's the address?\nCaller: 120 Main Street, Sarasota. The shutoff is in the garage.\nOtto: Got it. I'm marking this an emergency, and the owner will call you right back.",
    task: { reason: "Emergency: call back now", priority: "high", status: "open", ownerOutcome: null, completionSource: null },
  },
  {
    key: "urgent", minutesAgo: 95, minutes: 4,
    fields: { callerName: "Chris P.", address: "48 Palm Avenue, Sarasota, FL 34236", serviceCategory: "water heater", problemDescription: "Water heater is leaking from the bottom", equipmentDetails: "40 gallon gas tank, about 12 years old" },
    emergency: { emergency: true, severity: "urgent", score: 0.72, evidence: ["leaking water heater"], immediateInstruction: null },
    outcome: "handoff_queued",
    transcript: "Otto: Thanks for calling Review Demo Plumbing. How can I help?\nCaller: My water heater is leaking from the bottom.\nOtto: Sorry to hear that. How old is it, and is it gas or electric?\nCaller: Gas, maybe twelve years old.\nOtto: Thanks. I've marked this urgent and the owner will call you back soon.",
    task: { reason: "Urgent callback requested", priority: "high", status: "open", ownerOutcome: null, completionSource: null },
  },
  {
    key: "confirm", minutesAgo: 200, minutes: 3,
    fields: { callerName: "Sam T.", address: "7 Orange Avenue, Sarasota, FL 34236", serviceCategory: "drain cleaning", problemDescription: "Slow shower drain in the main bathroom" },
    emergency: ROUTINE, outcome: "pending_confirmation",
    transcript: "Otto: Thanks for calling Review Demo Plumbing. How can I help?\nCaller: My shower drain is really slow.\nOtto: I can help with that. When works for you?\nCaller: Tomorrow morning.\nOtto: I've asked for tomorrow morning. The owner will confirm the time with you.",
    task: { reason: "Confirm the requested time", priority: "normal", status: "open", ownerOutcome: null, completionSource: null },
  },
  {
    key: "quote", minutesAgo: 340, minutes: 2,
    fields: { callerName: "Riley M.", companyName: "Bayfront Rentals", address: "300 Bay Street, Sarasota, FL 34236", serviceCategory: "other", problemDescription: "Wants a quote to repipe a small rental house" },
    emergency: ROUTINE, outcome: "handoff_queued",
    transcript: "Otto: Thanks for calling Review Demo Plumbing. How can I help?\nCaller: I manage a rental and want a quote to repipe it.\nOtto: Happy to pass that on. What's the address?\nCaller: 300 Bay Street.\nOtto: Thanks. The owner will call you back about a quote.",
    task: { reason: "Call back about a quote", priority: "normal", status: "open", ownerOutcome: null, completionSource: null },
  },
  {
    key: "booked", minutesAgo: 1_380, minutes: 4,
    fields: { callerName: "Jordan L.", address: "15 Fruitville Road, Sarasota, FL 34236", serviceCategory: "plumbing repair", problemDescription: "Kitchen faucet drips and needs replacing", explicitSlotConfirmation: true },
    emergency: ROUTINE, outcome: "booked",
    transcript: "Otto: Thanks for calling Review Demo Plumbing. How can I help?\nCaller: My kitchen faucet keeps dripping. I'd like it replaced.\nOtto: I can book that. Does tomorrow at 2 PM work?\nCaller: Yes.\nOtto: You're booked for tomorrow at 2 PM.",
    task: { reason: "Confirm requested appointment", priority: "normal", status: "completed", ownerOutcome: null, completionSource: "verified_booking" },
  },
  {
    key: "handled", minutesAgo: 2_900, minutes: 2,
    fields: { callerName: "Alex W.", address: null, serviceCategory: "other", problemDescription: "Asked if the shop services tankless water heaters" },
    emergency: ROUTINE, outcome: "handoff_queued",
    transcript: "Otto: Thanks for calling Review Demo Plumbing. How can I help?\nCaller: Do you work on tankless water heaters?\nOtto: I'll have the owner call you back to answer that.",
    task: { reason: "Call back", priority: "normal", status: "completed", ownerOutcome: "handled", completionSource: "owner" },
  },
];

/**
 * App Review's sample calls on the review shop. Idempotent: each sample keeps its id (found by its provider call id),
 * and every visit moves the calls to look recent, so a reviewer days later still sees a fresh list. Never billable,
 * no recordings; the shop is complimentary, so nothing about them is ever sent.
 */
export async function seedSampleCalls(store: Store, tenantId: string, at: Date): Promise<void> {
  const stamp = (minutesAgo: number): string => new Date(at.getTime() - minutesAgo * 60_000).toISOString();
  for (const [index, sample] of SAMPLE_CALLS.entries()) {
    const providerCallId = `review-sample-${tenantId}-${sample.key}`;
    const number = `+1941555${String(110 + index).padStart(4, "0")}`;
    const existing = await store.getCallByProviderId(providerCallId);
    if (existing && existing.tenantId !== tenantId) continue;
    const startedAt = stamp(sample.minutesAgo);
    const endedAt = stamp(sample.minutesAgo - sample.minutes);
    const call: CallRecord = {
      id: existing?.id ?? randomUUID(), tenantId, providerCallId, fromNumber: number, fromNumberVerified: true,
      startedAt, endedAt, durationSeconds: sample.minutes * 60,
      fields: {
        companyName: null, callbackNumber: number, address: null, serviceCategory: null, serviceCategoryConfidence: 0.95,
        equipmentDetails: null, accessNotes: null, requestedStart: sample.outcome === "pending_confirmation" || sample.outcome === "booked" ? stamp(sample.minutesAgo - 1_440) : null,
        explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.93,
        ...sample.fields,
      },
      emergency: sample.emergency, outcome: sample.outcome, transcript: sample.transcript, recordingUrl: null,
      consentState: "disclosed", billingDisposition: "not_billable", qualityFlags: [],
      createdAt: existing?.createdAt ?? startedAt, updatedAt: endedAt,
    };
    await store.saveCall(call);
    const task = await store.getCallbackTaskForCall(call.id);
    const done = sample.task.status === "completed";
    await store.saveCallbackTask({
      id: task?.id ?? randomUUID(), tenantId, callId: call.id, ownerRef: "owner-primary", ...sample.task,
      dueAt: stamp(sample.minutesAgo - 10), completedAt: done ? endedAt : null, bookedFor: null,
      createdAt: task?.createdAt ?? endedAt, updatedAt: endedAt,
    });
  }
}
