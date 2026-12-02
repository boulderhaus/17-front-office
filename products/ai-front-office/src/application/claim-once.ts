import type { Clock, Store } from "../ports.js";

/**
 * Runs `run` once per call and key across requests and replicas (the shared tool ledger), and gives every caller the
 * same value: the first runs it and stores it, a concurrent one waits up to `waitMs` for that value, and a later one
 * reads it. A run that throws releases its claim, so a retry runs it again. A waiter that times out gets `fallback()`.
 */
export async function claimOnce<T>(store: Store, clock: Clock, input: { providerCallId: string; key: string; staleMs: number; waitMs: number; run: () => Promise<T>; fallback: () => Promise<T> }): Promise<T> {
  const now = clock.now();
  const claim = await store.claimToolResult(input.providerCallId, input.key, now.toISOString(), new Date(now.getTime() - input.staleMs).toISOString());
  if (claim.status === "done") return (claim.result as { value: T }).value;
  if (claim.status === "claimed") {
    let value: T;
    try {
      value = await input.run();
    } catch (error) {
      await store.releaseToolResult(input.providerCallId, input.key).catch(() => undefined);
      throw error;
    }
    await store.completeToolResult(input.providerCallId, input.key, { value }, clock.now().toISOString());
    return value;
  }
  const deadline = Date.now() + input.waitMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const entry = await store.getToolResult(input.providerCallId, input.key);
    if (entry?.status === "done") return (entry.result as { value: T }).value;
  }
  return input.fallback();
}
