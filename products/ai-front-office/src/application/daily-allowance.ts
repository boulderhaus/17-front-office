import type { Clock, Store } from "../ports.js";

const DAY_MS = 24 * 60 * 60_000;

/**
 * A per-shop cap on something that reaches other people or costs money (invitation emails, opt-in texts), counted
 * in the database so a restart or a second replica never resets it: at most `max` in any 24 hours. True when this
 * one is allowed (and now counted); false when the shop has used today's allowance.
 */
export async function claimDailyAllowance(store: Store, clock: Clock, tenantId: string, what: string, max: number): Promise<boolean> {
  return await claimDailyAllowanceAt(store, clock, tenantId, what, max) !== null;
}

/** The same claim, returning the timestamp it was counted at (so exactly that claim can be returned), or null when capped. */
export async function claimDailyAllowanceAt(store: Store, clock: Clock, tenantId: string, what: string, max: number): Promise<number | null> {
  return store.withLock(`allowance:${tenantId}:${what}`, async () => {
    const now = clock.now().getTime();
    const saved = await store.getIntegrationSecret(tenantId, "allowance", what);
    let times: number[] = [];
    try {
      const parsed = saved ? JSON.parse(saved) as unknown : [];
      if (Array.isArray(parsed)) times = parsed.filter((at): at is number => typeof at === "number" && now - at < DAY_MS && at <= now);
    } catch { times = []; }
    if (times.length >= max) return null;
    await store.saveIntegrationSecret(tenantId, "allowance", what, JSON.stringify([...times, now]));
    return now;
  });
}

/**
 * Hands back one specific claim, the one counted at `at` (from claimDailyAllowanceAt). Another request's claim made
 * since is left alone, so an overlapping request never loses its own allowance to this one's rollback.
 * Two claims counted at the same millisecond are interchangeable (the count is what matters), and a claim is returned
 * at most once by its caller: calling this twice for one claim would take back a second request's equal stamp.
 */
export async function returnDailyAllowanceAt(store: Store, tenantId: string, what: string, at: number): Promise<void> {
  await store.withLock(`allowance:${tenantId}:${what}`, async () => {
    const saved = await store.getIntegrationSecret(tenantId, "allowance", what);
    try {
      const parsed = saved ? JSON.parse(saved) as unknown : [];
      if (!Array.isArray(parsed)) return;
      const index = parsed.indexOf(at);
      if (index < 0) return;
      await store.saveIntegrationSecret(tenantId, "allowance", what, JSON.stringify(parsed.filter((_, position) => position !== index)));
    } catch { /* an unreadable counter is rebuilt by the next claim */ }
  });
}

/**
 * Hands back the allowance just claimed, when the thing it was claimed for never happened (an invitation that was
 * refused before any email was queued). Only the newest claim is returned, and never more than was taken.
 */
export async function returnDailyAllowance(store: Store, tenantId: string, what: string): Promise<void> {
  await store.withLock(`allowance:${tenantId}:${what}`, async () => {
    const saved = await store.getIntegrationSecret(tenantId, "allowance", what);
    try {
      const parsed = saved ? JSON.parse(saved) as unknown : [];
      if (!Array.isArray(parsed) || parsed.length === 0) return;
      await store.saveIntegrationSecret(tenantId, "allowance", what, JSON.stringify(parsed.slice(0, -1)));
    } catch { /* an unreadable counter is rebuilt by the next claim */ }
  });
}
