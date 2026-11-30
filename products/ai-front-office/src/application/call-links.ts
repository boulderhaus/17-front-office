import { CALL_LINK_REUSE_MS, CALL_LINK_TTL_MS, newCallLinkCode } from "../domain/call-links.js";
import type { Store } from "../ports.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The link in an owner text about a call: a short /c/<code> link (no sign-in, this call only, 7 days) to a page with
 * a big Call button and a button to the full transcript (in the owner app, or the admin portal for a shop without
 * one, like the demo), because no phone number ever goes in an owner text: the texting campaign is registered
 * without embedded phone numbers. A link that can't be stored never holds up an alert: the text links the app (or
 * the admin portal) instead, behind sign-in, and never with the call's id in it (a call id is a run of digits too).
 */
export async function ownerCallLink(store: Store, input: { publicBaseUrl: string; tenantId: string; callId: string; now: Date }): Promise<string> {
  const base = input.publicBaseUrl.replace(/\/+$/, "");
  const portal = `${base}${await store.getOwnerAccountByTenant(input.tenantId) ? "/app" : "/admin"}`;
  if (!UUID.test(input.callId)) return portal;
  try {
    // The call's own code, made within the last day (see CALL_LINK_REUSE_MS): one link per call, not one per text.
    const reuse = await store.getCallLinkForCall(input.tenantId, input.callId, new Date(input.now.getTime() + CALL_LINK_TTL_MS - CALL_LINK_REUSE_MS).toISOString()).catch(() => null);
    if (reuse) return `${base}/c/${reuse.code}`;
    // A taken code (one in about 10^17 per link) just draws another.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const code = newCallLinkCode();
      const saved = await store.saveCallLink({
        code, tenantId: input.tenantId, callId: input.callId,
        createdAt: input.now.toISOString(), expiresAt: new Date(input.now.getTime() + CALL_LINK_TTL_MS).toISOString(),
      });
      if (saved) return `${base}/c/${code}`;
    }
  } catch {
    // Fall through to the signed-in portal below.
  }
  return portal;
}
