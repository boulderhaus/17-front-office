import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { BusinessConfig, OwnerAccount } from "../domain/models.js";
import type { Clock, Store } from "../ports.js";
import { hashOwnerPassword } from "../security/owner-auth.js";
import { removeAccountPushDevices } from "../adapters/native-push.js";

/** generation: the shop's invitation generation when it was made; reclaim() moves the shop to a new one. */
interface Invite { email: string; expiresAt: string; used: boolean; generation?: number }
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const GENERATION = { provider: "team", key: "invite_generation" } as const;
/** The Team page's list of invitations not yet accepted (the links themselves are stored by token hash only). */
const PENDING = { provider: "team", key: "pending_invites" } as const;
/** Invitations the owner cancelled, by email: every link made for that email up to then stops working. */
const CANCELLED = { provider: "team", key: "cancelled_invites" } as const;
/** How long an invitation link works. */
const INVITE_MS = 48 * 60 * 60_000;
/** An invitation not yet accepted, as the Team page lists it. */
export interface PendingInvite { email: string; expiresAt: string; emailedAt: string | null }
interface PendingEntry extends PendingInvite { generation: number }

/** Inviting needs an owner who proved the account email, so whoever typed someone else's at sign-up can't add a crew. */
export class EmailNotProvedError extends Error {
  constructor() {
    super("Confirm the account email before inviting teammates");
  }
}

export class TeamService {
  constructor(private readonly store: Store, private readonly clock: Clock) {}

  async invite(owner: OwnerAccount, email: string): Promise<string> {
    if (owner.role === "member") throw new Error("Only the shop owner can invite teammates");
    if (!owner.emailVerifiedAt) throw new EmailNotProvedError();
    const members = await this.store.listTeamAccounts(owner.tenantId);
    if (members.filter((member) => member.status !== "suspended").length >= 10) throw new Error("This shop already has 10 active accounts");
    if (await this.store.getOwnerAccountByEmail(email)) throw new Error("That email already has an account");
    const token = randomBytes(32).toString("base64url");
    const invitation: Invite = { email, expiresAt: new Date(this.clock.now().getTime() + INVITE_MS).toISOString(), used: false, generation: await this.generation(owner.tenantId) };
    await this.store.saveIntegrationSecret(owner.tenantId, "team_invite", digest(token), JSON.stringify(invitation));
    await this.store.withLock(`team:${owner.tenantId}`, async () => {
      // One row per email: a new link for the same person replaces the old row.
      const rows = (await this.pendingRows(owner.tenantId)).filter((row) => row.email !== email);
      rows.push({ email, expiresAt: invitation.expiresAt, emailedAt: null, generation: invitation.generation ?? 0 });
      await this.savePending(owner.tenantId, rows);
    });
    return token;
  }

  /** The invitation email went out (queued): the Team page says "Emailed" next to it. */
  async markEmailed(tenantId: string, email: string): Promise<void> {
    await this.store.withLock(`team:${tenantId}`, async () => {
      const at = this.clock.now().toISOString();
      await this.savePending(tenantId, (await this.pendingRows(tenantId)).map((row) => row.email === email ? { ...row, emailedAt: at } : row));
    });
  }

  /** Invitations still waiting: not accepted, not expired, and not cancelled by reclaim(). Newest first. */
  async pendingInvites(tenantId: string): Promise<PendingInvite[]> {
    const generation = await this.generation(tenantId);
    const now = this.clock.now().getTime();
    return (await this.pendingRows(tenantId))
      .filter((row) => row.generation === generation && Date.parse(row.expiresAt) > now)
      .sort((left, right) => right.expiresAt.localeCompare(left.expiresAt))
      .map(({ email, expiresAt, emailedAt }) => ({ email, expiresAt, emailedAt }));
  }

  /**
   * "Cancel" on a waiting invitation: it leaves the list, and every link already made for that email stops working
   * (links are stored by token hash only, so they are cut off by when they were made). A later invite to the same
   * email works again. True when there was one to cancel.
   */
  async cancelInvite(tenantId: string, email: string): Promise<boolean> {
    return this.store.withLock(`team:${tenantId}`, async () => {
      const rows = await this.pendingRows(tenantId);
      if (!rows.some((row) => row.email === email)) return false;
      await this.savePending(tenantId, rows.filter((row) => row.email !== email));
      const now = this.clock.now();
      const cancelled = await this.cancelledAt(tenantId);
      // Only what can still matter: a link dies by itself after INVITE_MS.
      for (const [key, at] of Object.entries(cancelled)) if (!(Date.parse(at) > now.getTime() - INVITE_MS)) delete cancelled[key];
      cancelled[email] = now.toISOString();
      await this.store.saveIntegrationSecret(tenantId, CANCELLED.provider, CANCELLED.key, JSON.stringify(cancelled));
      return true;
    });
  }

  private async cancelledAt(tenantId: string): Promise<Record<string, string>> {
    try {
      const value = JSON.parse(await this.store.getIntegrationSecret(tenantId, CANCELLED.provider, CANCELLED.key) ?? "{}") as unknown;
      return value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
    } catch {
      return {};
    }
  }

  private async pendingRows(tenantId: string): Promise<PendingEntry[]> {
    const text = await this.store.getIntegrationSecret(tenantId, PENDING.provider, PENDING.key);
    if (!text) return [];
    try {
      const rows = JSON.parse(text) as unknown;
      return Array.isArray(rows) ? rows.filter((row): row is PendingEntry => Boolean(row) && typeof row.email === "string" && typeof row.expiresAt === "string") : [];
    } catch {
      return [];
    }
  }

  /** Expired rows drop off; the list stays short (a shop has at most 10 people). */
  private async savePending(tenantId: string, rows: PendingEntry[]): Promise<void> {
    const now = this.clock.now().getTime();
    await this.store.saveIntegrationSecret(tenantId, PENDING.provider, PENDING.key, JSON.stringify(rows.filter((row) => Date.parse(row.expiresAt) > now).slice(-20)));
  }

  async invitation(tenantId: string, token: string): Promise<Invite | null> {
    if (!/^shop_[a-f0-9-]+$/.test(tenantId) || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const text = await this.store.getIntegrationSecret(tenantId, "team_invite", digest(token));
    if (!text) return null;
    const invitation = JSON.parse(text) as Invite;
    if (invitation.used || !(Date.parse(invitation.expiresAt) > this.clock.now().getTime())) return null;
    // Cancelled by the owner after this link was made: it no longer works.
    const cancelledAt = (await this.cancelledAt(tenantId))[invitation.email];
    if (cancelledAt && Date.parse(invitation.expiresAt) - INVITE_MS <= Date.parse(cancelledAt)) return null;
    return (invitation.generation ?? 0) === await this.generation(tenantId) ? invitation : null;
  }

  /**
   * The owner just proved the account email for the first time, so the person who signed up with it may have been
   * someone else: every teammate is removed (signed out, calendar grant dropped) and every open invitation link
   * stops working. Returns how many teammates were removed.
   */
  async reclaim(tenantId: string): Promise<number> {
    return this.store.withLock(`team:${tenantId}`, async () => {
      const now = this.clock.now().toISOString();
      let removed = 0;
      for (const member of await this.store.listTeamAccounts(tenantId)) {
        if (member.role !== "member" || member.status === "suspended") continue;
        await this.store.updateOwnerAccountStatus(member.id, "suspended", now);
        await this.store.revokeOwnerSessions(member.id, now);
        await this.store.deleteIntegrationSecret(tenantId, "google", `refresh_token:${member.id}`);
        await removeAccountPushDevices(this.store, tenantId, member.id);
        removed += 1;
      }
      await this.store.saveIntegrationSecret(tenantId, GENERATION.provider, GENERATION.key, String(await this.generation(tenantId) + 1));
      return removed;
    });
  }

  private async generation(tenantId: string): Promise<number> {
    const value = Number(await this.store.getIntegrationSecret(tenantId, GENERATION.provider, GENERATION.key));
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  }

  async accept(tenantId: string, token: string, name: string, password: string): Promise<OwnerAccount> {
    return this.store.withLock(`team:${tenantId}`, async () => {
      const invitation = await this.invitation(tenantId, token);
      if (!invitation) throw new Error("This invitation has expired or was already used");
      if ((await this.store.listTeamAccounts(tenantId)).filter((member) => member.status !== "suspended").length >= 10) throw new Error("This shop already has 10 active accounts");
      const now = this.clock.now().toISOString();
      const account: OwnerAccount = { id: randomUUID(), tenantId, email: invitation.email, displayName: name, passwordHash: await hashOwnerPassword(password), role: "member", status: "active", createdAt: now, updatedAt: now };
      // Fail closed: if account creation fails, the owner can issue a new link.
      // Never create an account and then fail to invalidate its bearer token.
      await this.store.saveIntegrationSecret(tenantId, "team_invite", digest(token), JSON.stringify({ ...invitation, used: true }));
      if (!await this.store.createTeamAccount(account)) throw new Error("That email already has an account");
      // Joined: no longer waiting (already inside the team lock).
      await this.savePending(tenantId, (await this.pendingRows(tenantId)).filter((row) => row.email !== invitation.email));
      return account;
    });
  }

  async availability(account: OwnerAccount, enabled: boolean, hours: BusinessConfig["bookableHours"]): Promise<void> {
    await this.store.withLock(`config:${account.tenantId}`, async () => {
      const config = await this.store.getConfig(account.tenantId);
      const owner = await this.store.getOwnerAccountByTenant(account.tenantId);
      const current = config.schedulingCalendars?.length ? config.schedulingCalendars : owner ? [{ accountId: owner.id, enabled: true, hours: config.bookableHours }] : [];
      const calendars = current.filter((calendar) => calendar.accountId !== account.id);
      calendars.push({ accountId: account.id, enabled, hours });
      await this.store.saveConfig({ ...config, schedulingCalendars: calendars });
    });
  }
}
