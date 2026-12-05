import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { pemFromEnv } from "../adapters/native-push.js";
import { PLATFORM_TENANT_ID, type Store } from "../ports.js";
import { appleAudience, APPLE_ISSUER } from "./app-sign-in.js";

/**
 * Sign in with Apple token revocation (App Review 5.1.1(v)): deleting an account made with Sign in with Apple must
 * revoke its Apple tokens. The iPhone app sends Apple's one-time authorization code with the identity token
 * (POST /auth/apple/app); once the identity token checks out, the code is traded at Apple for a refresh token, kept
 * encrypted (integration secrets) under the email Apple proved, one entry per Apple `sub`. Deleting the account
 * revokes each one at Apple, then forgets it.
 *
 * Optional and never in the way: with APPLE_TEAM_ID, APPLE_SIWA_KEY_ID and APPLE_SIWA_PRIVATE_KEY unset nothing is
 * traded or revoked; an older app build sends no code; a failed trade never blocks sign-in and a failed revoke never
 * blocks deletion (both are logged, never with a token or code). Apple calls time out after 5 s.
 *
 * Kept under the email, not the shop: an Apple sign-up has no account yet when the code is traded (the account is
 * made on the shop screen), and account emails never change.
 */

export const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/token";
export const APPLE_REVOKE_URL = "https://appleid.apple.com/auth/revoke";
/** Integration-secret provider for the refresh tokens (platform tenant, never swept by the hourly clean-up). */
export const APPLE_SIWA_PROVIDER = "apple-siwa-refresh";
const APPLE_TIMEOUT_MS = 5_000;
/** Apple allows up to six months; ours is used once, right away. */
const CLIENT_SECRET_TTL_S = 5 * 60;

export interface AppleSiwaConfig { teamId: string; keyId: string; privateKey: KeyObject; clientId: string }

export interface AppleSiwaEnv {
  APPLE_TEAM_ID?: string | undefined;
  APPLE_SIWA_KEY_ID?: string | undefined;
  APPLE_SIWA_PRIVATE_KEY?: string | undefined;
  OWNER_APP_APPLE_ID?: string | undefined;
}

/** The Sign in with Apple key from the environment, or null when any part is missing or the key isn't an EC key. */
export function appleSiwaConfigFrom(env: AppleSiwaEnv): AppleSiwaConfig | null {
  if (!env.APPLE_TEAM_ID || !env.APPLE_SIWA_KEY_ID || !env.APPLE_SIWA_PRIVATE_KEY) return null;
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(pemFromEnv(env.APPLE_SIWA_PRIVATE_KEY));
  } catch {
    return null;
  }
  if (privateKey.asymmetricKeyType !== "ec") return null;
  return { teamId: env.APPLE_TEAM_ID, keyId: env.APPLE_SIWA_KEY_ID, privateKey, clientId: appleAudience(env) };
}

/** A start-up problem to log (never the key itself), or null when the settings are all set and good, or all unset. */
export function appleSiwaConfigProblem(env: AppleSiwaEnv): string | null {
  const set = [env.APPLE_TEAM_ID, env.APPLE_SIWA_KEY_ID, env.APPLE_SIWA_PRIVATE_KEY].filter(Boolean).length;
  if (set === 0) return null;
  if (set < 3) return "Sign in with Apple revocation off: APPLE_TEAM_ID, APPLE_SIWA_KEY_ID and APPLE_SIWA_PRIVATE_KEY must all be set";
  return appleSiwaConfigFrom(env) ? null : "Sign in with Apple revocation off: APPLE_SIWA_PRIVATE_KEY is not a readable EC private key";
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** Apple's client secret: ES256, kid = key id; iss = team id, aud = Apple, sub = the bundle id; five minutes. */
export function appleClientSecret(config: AppleSiwaConfig, now: Date): string {
  const iat = Math.floor(now.getTime() / 1_000);
  const unsigned = `${b64({ alg: "ES256", kid: config.keyId })}.${b64({ iss: config.teamId, iat, exp: iat + CLIENT_SECRET_TTL_S, aud: APPLE_ISSUER, sub: config.clientId })}`;
  return `${unsigned}.${sign("sha256", Buffer.from(unsigned), { key: config.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

/** An Apple call that didn't work. The message names only the step and the HTTP status, never a token. */
export class AppleSiwaError extends Error {}

async function postForm(fetcher: typeof fetch, url: string, form: Record<string, string>, step: string): Promise<Response> {
  try {
    return await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(APPLE_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new AppleSiwaError(`Apple ${step} ${timedOut ? "timed out" : "unreachable"}`);
  }
}

/** Trades the app's authorization code for a refresh token. Throws AppleSiwaError (no token in it) when Apple won't. */
export async function exchangeAppleCode(options: { fetcher: typeof fetch; config: AppleSiwaConfig; code: string; now: Date }): Promise<string> {
  const { fetcher, config, code, now } = options;
  const reply = await postForm(fetcher, APPLE_TOKEN_URL, { client_id: config.clientId, client_secret: appleClientSecret(config, now), code, grant_type: "authorization_code" }, "token exchange");
  const payload = await reply.json().catch(() => ({})) as { refresh_token?: unknown };
  if (!reply.ok) throw new AppleSiwaError(`Apple token exchange HTTP ${reply.status}`);
  if (typeof payload.refresh_token !== "string" || !payload.refresh_token || payload.refresh_token.length > 4_000) throw new AppleSiwaError("Apple token exchange returned no refresh token");
  return payload.refresh_token;
}

/** Revokes a refresh token at Apple. Throws AppleSiwaError (no token in it) when Apple doesn't answer 200. */
export async function revokeAppleToken(options: { fetcher: typeof fetch; config: AppleSiwaConfig; refreshToken: string; now: Date }): Promise<void> {
  const { fetcher, config, refreshToken, now } = options;
  const reply = await postForm(fetcher, APPLE_REVOKE_URL, { client_id: config.clientId, client_secret: appleClientSecret(config, now), token: refreshToken, token_type_hint: "refresh_token" }, "revoke");
  await reply.body?.cancel().catch(() => undefined);
  if (!reply.ok) throw new AppleSiwaError(`Apple revoke HTTP ${reply.status}`);
}

const keyOf = (email: string): string => createHash("sha256").update(`apple-siwa:${email.trim().toLowerCase()}`).digest("hex");

type TokenRecord = Record<string, string>;

function parseRecord(saved: string | null): TokenRecord {
  if (!saved) return {};
  try {
    const parsed = JSON.parse(saved) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}

/** Keeps (or replaces) the refresh token for this Apple `sub`, under the email Apple proved. */
export async function saveAppleRefreshToken(store: Store, email: string, sub: string, refreshToken: string): Promise<void> {
  const key = keyOf(email);
  await store.withLock(`apple-siwa:${key}`, async () => {
    const record = parseRecord(await store.getIntegrationSecret(PLATFORM_TENANT_ID, APPLE_SIWA_PROVIDER, key));
    record[sub] = refreshToken;
    await store.saveIntegrationSecret(PLATFORM_TENANT_ID, APPLE_SIWA_PROVIDER, key, JSON.stringify(record));
  });
}

/** The refresh tokens kept for this email, one per Apple `sub`. */
export async function appleRefreshTokens(store: Store, email: string): Promise<{ sub: string; refreshToken: string }[]> {
  const record = parseRecord(await store.getIntegrationSecret(PLATFORM_TENANT_ID, APPLE_SIWA_PROVIDER, keyOf(email)));
  return Object.entries(record).map(([sub, refreshToken]) => ({ sub, refreshToken }));
}

/**
 * Account delete: revokes every Apple refresh token kept for these emails (when Apple is configured), then forgets
 * them all. Never throws: a revoke that fails is logged and the token is forgotten anyway, since the account it
 * belonged to is being deleted.
 */
export async function revokeAppleSignIns(options: {
  store: Store; fetcher: typeof fetch; config: AppleSiwaConfig | null; emails: readonly string[]; now: () => Date;
  log: (entry: Record<string, unknown>) => void; tenantId: string;
}): Promise<void> {
  const { store, fetcher, config, now, log, tenantId } = options;
  for (const email of new Set(options.emails.map((value) => value.trim().toLowerCase()))) {
    let tokens: { sub: string; refreshToken: string }[];
    try {
      tokens = await appleRefreshTokens(store, email);
    } catch (error) {
      log({ level: "error", event: "apple_siwa_revoke_failed", tenantId, step: "read", error: error instanceof AppleSiwaError ? error.message : "store read failed" });
      continue;
    }
    if (!tokens.length) continue;
    if (config) {
      for (const { refreshToken } of tokens) {
        try {
          await revokeAppleToken({ fetcher, config, refreshToken, now: now() });
          log({ level: "info", event: "apple_siwa_revoked", tenantId });
        } catch (error) {
          log({ level: "error", event: "apple_siwa_revoke_failed", tenantId, error: error instanceof AppleSiwaError ? error.message : "revoke failed" });
        }
      }
    }
    await store.deleteIntegrationSecret(PLATFORM_TENANT_ID, APPLE_SIWA_PROVIDER, keyOf(email)).catch(() =>
      log({ level: "error", event: "apple_siwa_forget_failed", tenantId }));
  }
}
