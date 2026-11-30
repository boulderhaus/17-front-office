import { CALL_LINK_TTL_MS, newCallLinkCode } from "../domain/call-links.js";
import type { Store } from "../ports.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The link in an owner text about a call. For an owner app shop it is a short /c/<code> link (no sign-in, this call
 * only, 7 days) to a page with a big Call button and a button to the full transcript in the app, because no phone
 * number ever goes in an owner text: the texting campaign is registered without embedded phone numbers.
 * A shop without an owner account (the demo) gets its admin page. A link that can't be stored never holds up an
 * alert: the text links the call in the app instead, behind sign-in.
 */
export async function ownerCallLink(store: Store, input: { publicBaseUrl: string; tenantId: string; callId: string; now: Date }): Promise<string> {
  const base = input.publicBaseUrl.replace(/\/+$/, "");
  const ownerApp = Boolean(await store.getOwnerAccountByTenant(input.tenantId));
  const inApp = `${base}${ownerApp ? "/app" : "/admin"}/calls/${encodeURIComponent(input.callId)}`;
  if (!ownerApp || !UUID.test(input.callId)) return inApp;
  try {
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
    // Fall through to the signed-in link below.
  }
  return inApp;
}
