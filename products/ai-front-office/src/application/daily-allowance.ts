import type { Clock, Store } from "../ports.js";

const DAY_MS = 24 * 60 * 60_000;

/**
 * A per-shop cap on something that reaches other people or costs money (invitation emails, opt-in texts), counted
 * in the database so a restart or a second replica never resets it: at most `max` in any 24 hours. True when this
 * one is allowed (and now counted); false when the shop has used today's allowance.
 */
export async function claimDailyAllowance(store: Store, clock: Clock, tenantId: string, what: string, max: number): Promise<boolean> {
  return store.withLock(`allowance:${tenantId}:${what}`, async () => {
    const now = clock.now().getTime();
    const saved = await store.getIntegrationSecret(tenantId, "allowance", what);
    let times: number[] = [];
    try {
      const parsed = saved ? JSON.parse(saved) as unknown : [];
      if (Array.isArray(parsed)) times = parsed.filter((at): at is number => typeof at === "number" && now - at < DAY_MS && at <= now);
    } catch { times = []; }
    if (times.length >= max) return false;
    await store.saveIntegrationSecret(tenantId, "allowance", what, JSON.stringify([...times, now]));
    return true;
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
