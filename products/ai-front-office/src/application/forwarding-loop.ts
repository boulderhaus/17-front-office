import { everyCallLikelyOn, forwardsBackToOtto, parseTestedFor } from "../domain/forwarding.js";
import { currentTestedFor, forwardingCheckStatus, type ForwardingCheckRecord } from "../http/owner-api-model.js";
import type { Clock, Store } from "../ports.js";

/**
 * True when Otto ringing `phone` could come straight back to this shop's own Call Otto line: it's the business
 * number, and "every call" is picked or the last passed test was for every call (see mayForwardAll). Otto must never
 * warm-transfer a caller to it; texts still reach that phone, since SMS isn't forwarded.
 * A failed lookup throws, so callers retry instead of dialing blind.
 */
export async function dialsBackToOtto(store: Pick<Store, "getConfig" | "getIntegrationSecret">, tenantId: string, phone: string | null | undefined): Promise<boolean> {
  if (!phone) return false;
  const [config, businessNumber, testedFor] = await Promise.all([
    store.getConfig(tenantId),
    store.getIntegrationSecret(tenantId, "forwarding", "business_number"),
    store.getIntegrationSecret(tenantId, "forwarding", "tested_for"),
  ]);
  return forwardsBackToOtto({ mode: config.operationMode, businessNumber, phone, testedFor: parseTestedFor(testedFor) });
}

/**
 * True when a call from Otto to the owner at `phone` is known to come straight back to Otto: it's the business
 * number, and a real test says every call goes to Otto (everyCallLikelyOn, the rule "Call me now" uses). The urgent
 * owner call is held only then. A choice that was picked, or a code that was copied, holds nothing (iPhone walk
 * 12-03: iOS blocked the code, so the phone still rang like any phone). A failed lookup throws, so callers retry.
 */
export async function confirmedDialsBackToOtto(store: Pick<Store, "getConfig" | "getIntegrationSecret">, clock: Clock, tenantId: string, phone: string | null | undefined): Promise<boolean> {
  if (!phone) return false;
  const [config, businessNumber, testedForJson, checkJson, confirmedAt] = await Promise.all([
    store.getConfig(tenantId),
    store.getIntegrationSecret(tenantId, "forwarding", "business_number"),
    store.getIntegrationSecret(tenantId, "forwarding", "tested_for"),
    store.getIntegrationSecret(tenantId, "forwarding", "check"),
    store.getIntegrationSecret(tenantId, "forwarding", "confirmed_at"),
  ]);
  if (!businessNumber || phone !== businessNumber) return false;
  let check: ForwardingCheckRecord | null = null;
  try { check = checkJson ? JSON.parse(checkJson) as ForwardingCheckRecord : null; } catch { check = null; }
  if (check && (typeof check.startedAt !== "string" || !check.startedAt)) check = null;
  const now = clock.now().toISOString();
  const state = { testedFor: parseTestedFor(testedForJson), check, confirmedAt };
  const latest = check ? { startedAt: check.startedAt, choice: check.choice ?? null, status: forwardingCheckStatus(check, confirmedAt, now) } : null;
  return everyCallLikelyOn({ mode: config.operationMode, testedFor: currentTestedFor(state, now), latest });
}
