import type { Store } from "../ports.js";

export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const REVOKE_TIMEOUT_MS = 5_000;

/** The refresh token inside a stored Google connection: the current JSON shape, or an older bare token. */
export function storedGoogleRefreshToken(saved: string): string | null {
  if (!saved.startsWith("{")) return saved || null;
  try {
    const parsed = JSON.parse(saved) as { refreshToken?: unknown };
    return typeof parsed.refreshToken === "string" && parsed.refreshToken ? parsed.refreshToken : null;
  } catch { return null; }
}

/**
 * Account delete: hands each Google Calendar grant of this shop (the owner's and every teammate's) back to Google, so
 * Call Otto no longer shows in their Google account's connected apps. Mirrors the Apple revoke: never throws and never
 * holds up the deletion. A failure is logged (never with a token) and the grant stays for the owner to remove in their
 * Google account. A grant Google already dropped (400) counts as done. Revoking needs only the token, no client secret.
 *
 * Only tokens stored for this shop are revoked. The platform's own GOOGLE_REFRESH_TOKEN (the default tenant's
 * fallback) belongs to the deployment, not to a customer, so it is never revoked here. Known limit: if the same Google
 * account was also connected to a second shop, Google may end that grant too; that shop shows "connect again".
 */
export async function revokeGoogleGrants(options: {
  store: Store; fetcher: typeof fetch; tenantId: string; accountIds: readonly string[];
  log: (entry: Record<string, unknown>) => void;
}): Promise<void> {
  const { store, fetcher, tenantId, log } = options;
  const keys = ["refresh_token", ...[...new Set(options.accountIds)].map((id) => `refresh_token:${id}`)];
  for (const key of keys) {
    try {
      const saved = await store.getIntegrationSecret(tenantId, "google", key);
      const token = saved ? storedGoogleRefreshToken(saved) : null;
      if (!token) continue;
      const reply = await fetcher(GOOGLE_REVOKE_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }),
        signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
      });
      if (!reply.ok) {
        // 400 invalid_token is Google saying the token is already gone (revoked or expired): nothing left to do.
        // Any other 400 is a real failure.
        const body = reply.status === 400 ? await reply.json().catch(() => null) as { error?: unknown } | null : null;
        if (body?.error !== "invalid_token") throw new Error(`Google revoke HTTP ${reply.status}`);
      }
      log({ level: "info", event: "google_revoked", tenantId });
    } catch (error) {
      log({ level: "error", event: "google_revoke_failed", tenantId, error: error instanceof Error && /^Google revoke HTTP \d+$/.test(error.message) ? error.message : "failed" });
    }
  }
}
