import { randomUUID } from "node:crypto";
import { creatorGrantState, creatorGrantUsable, normalizeCreatorEmail, parseCreatorEmails, type CreatorPlan } from "../domain/creator-access.js";
import type { BusinessConfig, CreatorGrant, OwnerAccount, SubscriptionRecord } from "../domain/models.js";
import { pickPlan, type Plan } from "../domain/plans.js";
import type { Clock, Store } from "../ports.js";

/** Where a grant was applied from (logged; the email never is). */
export type CreatorAccessVia = "signup" | "sign_in" | "email_confirmed" | "admin";

export interface CreatorAccessOptions {
  /** CREATOR_ACCESS_ENABLED. Off: nothing is ever claimed (shops already on creator access still end on time). */
  enabled: boolean;
  plans: Plan[];
  /**
   * The normal billing lapse (app.ts handleBillingLapse): the line goes to voicemail for the grace period or pauses,
   * and the owner gets the same "plan isn't active" text a lapsed paying shop gets. Throws when the line can't be moved.
   */
  lapse: (tenantId: string, status: SubscriptionRecord["status"], eventId: string) => Promise<void>;
  /** The normal billing restore (app.ts handleBillingRestored): a shop paused for billing is turned back on. */
  restore: (tenantId: string, eventId: string) => Promise<void>;
  log: (entry: Record<string, unknown>) => void;
}

/**
 * A shop's subscription a grant may replace: none yet, a sign-up that never paid, a cancelled plan, or creator access
 * already (a renewal). A shop that pays, or owes on a live Stripe subscription (past due, unpaid), keeps it: the grant
 * waits, and the admin list says pending.
 */
const CLAIMABLE: ReadonlySet<SubscriptionRecord["status"]> = new Set(["not_started", "incomplete", "canceled", "creator"]);

/**
 * Free creator access: emails added on the founder admin page, each with a plan and an end date. The first shop whose
 * owner proves that email (Google or Microsoft vouching for it, an email link, or our own email confirmation) claims
 * it, at sign-up or sign-in: the shop is on the plan with no card, no Checkout and no Stripe customer, and works like a
 * paying shop (line, assistant, forwarding, alerts). Plan limits apply; extra calls are never billed. When the grant
 * ends or is removed, the shop gets exactly what a lapsed paying shop gets: the paywall, and the same owner notice.
 */
export class CreatorAccess {
  constructor(private readonly store: Store, private readonly clock: Clock, private readonly options: CreatorAccessOptions) {}

  get enabled(): boolean {
    return this.options.enabled;
  }

  /** An unexpired, unremoved grant waits for this email (or is already this shop's). Reads only; claims nothing. */
  async hasUsableGrant(email: string, tenantId: string | null): Promise<boolean> {
    if (!this.options.enabled) return false;
    return creatorGrantUsable(await this.store.getCreatorGrantByEmail(normalizeCreatorEmail(email)), tenantId, this.clock.now());
  }

  /**
   * Put this account's shop on its grant, when there is one it may use: the owner (never a teammate) of a shop that
   * isn't switched off, whose email is proven. Returns the grant, or null (nothing changed).
   */
  async apply(account: OwnerAccount, via: CreatorAccessVia): Promise<CreatorGrant | null> {
    if (!this.options.enabled || account.role === "member" || account.status === "suspended" || !account.emailVerifiedAt) return null;
    const email = normalizeCreatorEmail(account.email);
    // Most sign-ins have no grant: one read, no lock.
    if (!creatorGrantUsable(await this.store.getCreatorGrantByEmail(email), account.tenantId, this.clock.now())) return null;
    const tenantId = account.tenantId;
    // The billing lock: the Stripe webhook and Checkout take it too, so a payment can't land halfway through.
    return this.store.withLock(`billing:${tenantId}`, async () => {
      const subscription = await this.store.getSubscription(tenantId);
      if (subscription && !CLAIMABLE.has(subscription.status)) return null;
      const at = this.clock.now().toISOString();
      const grant = await this.store.claimCreatorGrant(email, tenantId, at);
      if (!grant) return null;
      const plan = pickPlan(this.options.plans, grant.plan);
      await this.store.withLock(`config:${tenantId}`, async () => {
        const config = await this.store.getConfig(tenantId);
        if (!isOnPlan(config, plan)) await this.store.saveConfig(onPlan(config, plan));
      });
      const renewal = subscription?.status === "creator";
      // A shop that lapsed (paused for billing) is turned back on first, as a payment would: if that fails, nothing
      // else is saved and the next sign-in tries again.
      if (!renewal) await this.options.restore(tenantId, `creator:${grant.id}:${at}`);
      await this.store.saveSubscription({
        tenantId, providerCustomerId: null, providerSubscriptionId: null, status: "creator", currentPeriodEnd: grant.endsAt,
        providerEventCreatedAt: at, createdAt: subscription?.createdAt ?? at, updatedAt: at,
      });
      // A card page opened before the grant is not reused.
      await this.store.deleteIntegrationSecret(tenantId, "stripe", "open_checkout");
      this.options.log({ level: "info", event: renewal ? "creator_access_renewed" : "creator_access_claimed", tenantId, via, plan: plan.id, endsAt: grant.endsAt });
      return grant;
    });
  }

  /**
   * The shop on this grant goes to "plan isn't active", like a lapsed paying shop: a live line moves to the grace
   * voicemail (or pauses) and the owner is texted the plan link; a shop never switched on goes back to the card step.
   * Only a shop still on creator access, whose grant is still over. True when it ended one.
   */
  async end(grant: CreatorGrant): Promise<boolean> {
    const tenantId = grant.claimedTenantId;
    if (!tenantId) return false;
    return this.store.withLock(`billing:${tenantId}`, async () => {
      const subscription = await this.store.getSubscription(tenantId);
      if (subscription?.status !== "creator") return false;
      const now = this.clock.now();
      // Renewed since it was read (re-added on the admin page): nothing ends.
      const current = await this.store.getCreatorGrant(grant.id) ?? grant;
      if (creatorGrantUsable(current, tenantId, now)) return false;
      const account = await this.store.getOwnerAccountByTenant(tenantId);
      const live = account?.status === "active";
      // The line first, as Stripe's lapse does: if it can't be moved, nothing is saved and the next pass retries. The
      // owner's text says "Your plan isn't active" (the lapse wording for a plan that isn't cancelled or unpaid).
      if (live) await this.options.lapse(tenantId, "not_started", `creator-end:${current.id}:${current.revokedAt ?? current.endsAt}`);
      const at = now.toISOString();
      await this.store.saveSubscription({ ...subscription, status: live ? "canceled" : "not_started", providerEventCreatedAt: at, updatedAt: at });
      this.options.log({ level: "info", event: "creator_access_ended", tenantId, why: current.revokedAt ? "removed" : "ended" });
      return true;
    });
  }

  /** Hourly: every claimed grant that ended or was removed puts its shop on the paywall (idempotent). */
  async runOnce(): Promise<{ ended: number; failed: number }> {
    const now = this.clock.now();
    let ended = 0;
    let failed = 0;
    for (const grant of await this.store.listCreatorGrants(5_000)) {
      const state = creatorGrantState(grant, now);
      if (!grant.claimedTenantId || (state !== "ended" && state !== "removed")) continue;
      try {
        if (await this.end(grant)) ended += 1;
      } catch (error) {
        failed += 1;
        this.options.log({ level: "error", event: "creator_access_end_failed", tenantId: grant.claimedTenantId, error: error instanceof Error ? error.message.slice(0, 200) : "failed" });
      }
    }
    return { ended, failed };
  }

  /**
   * Add (or renew) grants from a pasted block of emails. An account that already proved one of these emails gets it
   * now (a renewal moves its end date); everyone else gets it at sign-up or sign-in.
   */
  async add(input: { text: string; plan: CreatorPlan; endsAt: string; note: string }): Promise<{ added: number; applied: number; invalid: number }> {
    const { emails, invalid } = parseCreatorEmails(input.text);
    const at = this.clock.now().toISOString();
    let applied = 0;
    for (const email of emails) {
      await this.store.upsertCreatorGrant({ id: randomUUID(), email, plan: input.plan, endsAt: input.endsAt, note: input.note.trim().slice(0, 200), at });
      const account = await this.store.getOwnerAccountByEmail(email);
      if (!account) continue;
      try {
        if (await this.apply(account, "admin")) applied += 1;
      } catch (error) {
        this.options.log({ level: "error", event: "creator_access_apply_failed", tenantId: account.tenantId, via: "admin", error: error instanceof Error ? error.message.slice(0, 200) : "failed" });
      }
    }
    this.options.log({ level: "info", event: "creator_access_added", added: emails.length, applied, invalid });
    return { added: emails.length, applied, invalid };
  }

  /** Remove a grant: its shop (if any) goes to the paywall now, not at the next hourly pass. */
  async remove(id: string): Promise<CreatorGrant | null> {
    const grant = await this.store.revokeCreatorGrant(id, this.clock.now().toISOString());
    if (!grant) return null;
    this.options.log({ level: "info", event: "creator_access_removed", tenantId: grant.claimedTenantId });
    await this.end(grant);
    return grant;
  }
}

function onPlan(config: BusinessConfig, plan: Plan): BusinessConfig {
  return { ...config, planId: plan.id, flatMonthlyPriceCents: plan.priceCents, includedCalls: plan.includedCalls, overageCentsPerCall: plan.overageCentsPerCall, unlimitedCalls: false };
}

function isOnPlan(config: BusinessConfig, plan: Plan): boolean {
  return config.planId === plan.id && config.flatMonthlyPriceCents === plan.priceCents && config.includedCalls === plan.includedCalls
    && config.overageCentsPerCall === plan.overageCentsPerCall && config.unlimitedCalls !== true;
}
