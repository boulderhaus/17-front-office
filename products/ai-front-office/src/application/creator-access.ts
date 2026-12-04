import { randomUUID } from "node:crypto";
import { creatorGrantUsable, hasBillingHistory, normalizeCreatorEmail, parseCreatorEmails, type CreatorPlan } from "../domain/creator-access.js";
import type { BusinessConfig, CreatorGrant, OwnerAccount, SubscriptionRecord } from "../domain/models.js";
import { pickPlan, type Plan } from "../domain/plans.js";
import type { Clock, Store } from "../ports.js";
import { firstPaidAt } from "./billing-jobs.js";

/**
 * The moment that proves the owner controls the email, right now (never a stored flag, never a password):
 * Google or Microsoft vouching for it at sign-in, an emailed sign-in link being used, or our confirmation link opened
 * signed in. "sign_up" is the same proof carried into the shop screen of a sign-up (Google, Microsoft or the link).
 */
export type CreatorProof = { method: "google" | "microsoft" | "apple" | "email_link" | "confirmation"; at: "sign_up" | "sign_in" };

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
  /**
   * Expire the shop's open Stripe Checkout page, if any, then forget it. "complete": it was already paid (so this shop
   * now has billing history). Throws when Stripe can't be reached (nothing is claimed; the next proof tries again).
   */
  expireCheckout: (tenantId: string) => Promise<"none" | "expired" | "complete">;
  log: (entry: Record<string, unknown>) => void;
}

/** Stripe's event-ordering stamp for a shop that never had a Stripe event: any real Stripe event is newer. */
const NO_STRIPE_EVENT = "1970-01-01T00:00:00.000Z";
const DUE_PAGE = 200;

/**
 * Free creator access: emails added on the founder admin page, each with a plan and an end date. A shop with no billing
 * history (never a Stripe customer or subscription, never paid) claims its owner's grant at the moment the owner
 * proves that email: Google or Microsoft vouching for it, an emailed sign-in link, or our confirmation link. The shop is
 * on the plan with no card, no Checkout and no Stripe customer, and works like a paying shop (line, assistant,
 * forwarding, alerts). Plan limits apply; extra calls are never billed; paid add-ons aren't included. When the grant
 * ends or is removed, the shop gets the paywall and the same owner notice a lapsed paying shop gets, as
 * "creator_ended", which never starts the cancelled-shop data deletion.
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

  /** This shop can't get creator access: it has billing history. */
  async billingHistory(tenantId: string): Promise<boolean> {
    return hasBillingHistory(await this.store.getSubscription(tenantId), await firstPaidAt(this.store, tenantId));
  }

  /**
   * At a proof of the owner's email (see CreatorProof; callers call this only then): put the shop on its grant, when
   * there is one it may use and the shop has no billing history. The owner only (never a teammate), of a shop that
   * isn't switched off. Returns the grant, or null (nothing changed).
   */
  async apply(account: OwnerAccount, proof: CreatorProof): Promise<CreatorGrant | null> {
    if (!this.options.enabled || account.role === "member" || account.status === "suspended") return null;
    const email = normalizeCreatorEmail(account.email);
    // Most sign-ins have no grant: one read, no lock.
    if (!creatorGrantUsable(await this.store.getCreatorGrantByEmail(email), account.tenantId, this.clock.now())) return null;
    const tenantId = account.tenantId;
    const via = `${proof.at}:${proof.method}`;
    // The billing lock: the Stripe webhook and Checkout take it too, so a payment can't land halfway through.
    return this.store.withLock(`billing:${tenantId}`, async () => {
      const subscription = await this.store.getSubscription(tenantId);
      if (hasBillingHistory(subscription, await firstPaidAt(this.store, tenantId))) {
        this.options.log({ level: "info", event: "creator_access_billing_history", tenantId, via });
        return null;
      }
      // A card page opened before the grant can't stay payable: expired at Stripe first. Paid already: not free.
      if (await this.options.expireCheckout(tenantId) === "complete") {
        this.options.log({ level: "info", event: "creator_access_checkout_already_paid", tenantId, via });
        return null;
      }
      // Checked again once Stripe has answered: a payment recorded meanwhile (its webhook takes this same lock) shows.
      const current = await this.store.getSubscription(tenantId);
      if (hasBillingHistory(current, await firstPaidAt(this.store, tenantId))) {
        this.options.log({ level: "info", event: "creator_access_billing_history", tenantId, via });
        return null;
      }
      const at = this.clock.now().toISOString();
      const grant = await this.store.claimCreatorGrant(email, tenantId, at);
      if (!grant) return null;
      const plan = pickPlan(this.options.plans, grant.plan);
      await this.store.withLock(`config:${tenantId}`, async () => {
        const config = await this.store.getConfig(tenantId);
        if (!isOnPlan(config, plan)) await this.store.saveConfig(onPlan(config, plan));
      });
      const renewal = current?.status === "creator";
      // A shop whose creator access ended (paused for billing) is turned back on first, as a payment would: if that
      // fails, nothing else is saved and the next proof tries again.
      if (!renewal) await this.options.restore(tenantId, `creator:${grant.id}:${at}`);
      // Stripe's event-ordering stamp is left as it was (none: the epoch), so any real Stripe event still applies.
      await this.store.saveSubscription({
        tenantId, providerCustomerId: null, providerSubscriptionId: null, status: "creator", currentPeriodEnd: grant.endsAt,
        providerEventCreatedAt: current?.providerEventCreatedAt ?? NO_STRIPE_EVENT, createdAt: current?.createdAt ?? at, updatedAt: at,
      });
      this.options.log({ level: "info", event: renewal ? "creator_access_renewed" : "creator_access_claimed", tenantId, via, plan: plan.id, endsAt: grant.endsAt });
      return grant;
    });
  }

  /**
   * The shop on this grant goes to "plan isn't active" (creator_ended), like a lapsed paying shop: a live line moves to
   * the grace voicemail (or pauses) and the owner is texted the plan link; a shop never switched on goes back to the
   * card step. Only a shop still on creator access whose grant is still over; the grant is then marked ended. True when
   * it ended one.
   */
  async end(grant: CreatorGrant): Promise<boolean> {
    const tenantId = grant.claimedTenantId;
    if (!tenantId) return false;
    return this.store.withLock(`billing:${tenantId}`, async () => {
      const now = this.clock.now();
      // Renewed since it was read (added again on the admin page): nothing ends.
      const current = await this.store.getCreatorGrant(grant.id) ?? grant;
      if (creatorGrantUsable(current, tenantId, now)) return false;
      const subscription = await this.store.getSubscription(tenantId);
      const at = now.toISOString();
      const reason = current.revokedAt ? "removed" : "ended";
      if (subscription?.status !== "creator") {
        // Paying now, or already ended: nothing to end, and the pass is done with it.
        await this.store.markCreatorGrantEnded(current.id, at, reason);
        return false;
      }
      const account = await this.store.getOwnerAccountByTenant(tenantId);
      // The line first, as Stripe's lapse does: if it can't be moved, nothing is saved and the next pass retries. The
      // owner's text says "Your plan isn't active".
      if (account?.status === "active") await this.options.lapse(tenantId, "creator_ended", `creator-end:${current.id}:${current.revokedAt ?? current.endsAt}`);
      // Stripe's event-ordering stamp stays as it was.
      await this.store.saveSubscription({ ...subscription, status: "creator_ended", updatedAt: at });
      await this.store.markCreatorGrantEnded(current.id, at, reason);
      this.options.log({ level: "info", event: "creator_access_ended", tenantId, why: reason });
      return true;
    });
  }

  /**
   * Hourly: every claimed grant that ended or was removed, and isn't done yet, puts its shop on the paywall. With the
   * flag off and no grant ever claimed, nothing at all (one existence check); claimed grants still end on time.
   */
  async runOnce(): Promise<{ ended: number; failed: number }> {
    if (!this.options.enabled && !await this.store.hasClaimedCreatorGrants()) return { ended: 0, failed: 0 };
    const now = this.clock.now().toISOString();
    let ended = 0;
    let failed = 0;
    let after: string | null = null;
    for (;;) {
      const page: CreatorGrant[] = await this.store.listDueCreatorGrants(now, after, DUE_PAGE);
      for (const grant of page) {
        try {
          if (await this.end(grant)) ended += 1;
        } catch (error) {
          failed += 1;
          this.options.log({ level: "error", event: "creator_access_end_failed", tenantId: grant.claimedTenantId, error: error instanceof Error ? error.message.slice(0, 200) : "failed" });
        }
      }
      if (page.length < DUE_PAGE) break;
      after = page[page.length - 1]!.id;
    }
    return { ended, failed };
  }

  /**
   * Add (or renew) grants from a pasted block of emails. Nothing is claimed here: each creator claims theirs by
   * proving the email (Google, Microsoft, an email link or our confirmation link). A shop already on a grant (it proved
   * the email when it claimed it) gets the new end date and plan now.
   */
  async add(input: { text: string; plan: CreatorPlan; endsAt: string; note: string }): Promise<{ added: number; invalid: number }> {
    const { emails, invalid } = parseCreatorEmails(input.text);
    const at = this.clock.now().toISOString();
    for (const email of emails) {
      const fields = { id: randomUUID(), email, plan: input.plan, endsAt: input.endsAt, note: input.note.trim().slice(0, 200), at };
      const claimedBy = (await this.store.getCreatorGrantByEmail(email))?.claimedTenantId ?? null;
      if (claimedBy) {
        // A claimed grant changes under its shop's billing lock, which the expiry pass holds while it ends that shop:
        // a renewal and an expiry take turns, so an expiry never stamps a grant that was just renewed.
        await this.store.withLock(`billing:${claimedBy}`, async () => this.renew(await this.store.upsertCreatorGrant(fields)));
        continue;
      }
      const grant = await this.store.upsertCreatorGrant(fields);
      // Claimed between the read and the write: its shop gets the renewal under its lock.
      if (grant.claimedTenantId) await this.renew(grant);
    }
    this.options.log({ level: "info", event: "creator_access_added", added: emails.length, invalid });
    return { added: emails.length, invalid };
  }

  /** A shop still on creator access from this grant: the new end date and plan. An ended shop claims again at a proof. */
  private async renew(grant: CreatorGrant): Promise<void> {
    const tenantId = grant.claimedTenantId!;
    await this.store.withLock(`billing:${tenantId}`, async () => {
      const subscription = await this.store.getSubscription(tenantId);
      if (subscription?.status !== "creator") return;
      const plan = pickPlan(this.options.plans, grant.plan);
      await this.store.withLock(`config:${tenantId}`, async () => {
        const config = await this.store.getConfig(tenantId);
        if (!isOnPlan(config, plan)) await this.store.saveConfig(onPlan(config, plan));
      });
      await this.store.saveSubscription({ ...subscription, currentPeriodEnd: grant.endsAt, updatedAt: this.clock.now().toISOString() });
      this.options.log({ level: "info", event: "creator_access_renewed", tenantId, via: "admin", plan: plan.id, endsAt: grant.endsAt });
    });
  }

  /** This shop pays now (a successful charge): its grant is done, and the expiry pass never touches it. */
  async paid(tenantId: string): Promise<void> {
    const account = await this.store.getOwnerAccountByTenant(tenantId);
    const grant = account ? await this.store.getCreatorGrantByEmail(normalizeCreatorEmail(account.email)) : null;
    if (!grant || grant.claimedTenantId !== tenantId || grant.endedAt) return;
    await this.store.markCreatorGrantEnded(grant.id, this.clock.now().toISOString(), "converted_to_paid");
    this.options.log({ level: "info", event: "creator_access_grant_ended", tenantId, why: "converted_to_paid" });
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
