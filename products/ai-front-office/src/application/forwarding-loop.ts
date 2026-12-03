import { everyCallLikelyOn, forwardsBackToOtto, mayForwardAll, parseTestedFor } from "../domain/forwarding.js";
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
 * The urgent owner call's own rule (review 12-03). It is held whenever every call MAY be forwarding (picked, last
 * tested, or left with its code maybe still on), unless a test after the last pass reached the owner's phone. Wider
 * than "Call me now" on purpose: nobody is watching a screen when an emergency call loops back into Otto and is
 * dropped, and with the iPhone switch as the first way an owner can turn every call on and never test. Settings shows
 * the same answer, so the switch never looks on while doing nothing. A failed lookup throws, so callers retry.
 */
export async function urgentCallLoops(store: Pick<Store, "getConfig" | "getIntegrationSecret">, clock: Clock, tenantId: string, phone: string | null | undefined): Promise<boolean> {
  if (!phone) return false;
  const [config, businessNumber, testedForJson, checkJson, confirmedAt] = await Promise.all([
    store.getConfig(tenantId),
    store.getIntegrationSecret(tenantId, "forwarding", "business_number"),
    store.getIntegrationSecret(tenantId, "forwarding", "tested_for"),
    store.getIntegrationSecret(tenantId, "forwarding", "check"),
    store.getIntegrationSecret(tenantId, "forwarding", "confirmed_at"),
  ]);
  if (!businessNumber || phone !== businessNumber) return false;
  const testedFor = parseTestedFor(testedForJson);
  let check: ForwardingCheckRecord | null = null;
  try { check = checkJson ? JSON.parse(checkJson) as ForwardingCheckRecord : null; } catch { check = null; }
  if (check && (typeof check.startedAt !== "string" || !check.startedAt)) check = null;
  const now = clock.now().toISOString();
  const latest = check ? { startedAt: check.startedAt, choice: check.choice ?? null, status: forwardingCheckStatus(check, confirmedAt, now) } : null;
  if (everyCallLikelyOn({ mode: config.operationMode, testedFor: currentTestedFor({ testedFor, check, confirmedAt }, now), latest })) return true;
  // A test after the last pass that reached the phone (it answered, rang first, was declined, or nothing got to
  // Otto) shows forward-all is not on: ring the owner. The walk 12-03 case: every call picked, the pasted code
  // blocked, the test answered by the iPhone.
  const disproved = latest !== null && !["idle", "calling", "passed", "forwards_all"].includes(latest.status) && (!testedFor?.at || latest.startedAt > testedFor.at);
  return mayForwardAll({ mode: config.operationMode, testedFor }) && !disproved;
}
