import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { pemFromEnv } from "../adapters/native-push.js";
import { PLATFORM_TENANT_ID, type Store } from "../ports.js";
import { appleAudience, APPLE_ISSUER } from "./app-sign-in.js";

/**
 * Sign in with Apple token revocation (App Review 5.1.1(v)): deleting an account made with Sign in with Apple must
 * revoke its Apple tokens. The iPhone app sends Apple's one-time authorization code with the identity token
 * (POST /auth/apple/app); once the identity token checks out, the code is traded at Apple for a refresh token, kept
 * encrypted (integration secrets) under the email Apple proved, one entry per Apple `sub`. Deleting the account
 * revokes each one at Apple, then forgets it; one Apple doesn't take waits on a pending list the hourly job retries.
 *
 * Optional and never in the way: with APPLE_TEAM_ID, APPLE_SIWA_KEY_ID and APPLE_SIWA_PRIVATE_KEY unset nothing is
 * traded or revoked; an older app build sends no code; a failed trade never blocks sign-in and a failed revoke never
 * blocks deletion (both are logged, never with a token or code; the revoke is retried hourly). Apple calls time out after 5 s.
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

/** The claims of a JWT, unverified: used only for an id_token that came straight from Apple's token endpoint over TLS. */
function jwtClaims(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as unknown;
    return claims && typeof claims === "object" && !Array.isArray(claims) ? claims as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Trades the app's authorization code for a refresh token. The code must belong to the person whose identity token
 * was just verified: the id_token Apple returns with it (straight from Apple over TLS) must name the same `sub`, for
 * this app, or nothing is kept, so a code for someone else can't be filed (and later revoked) under this account.
 * Throws AppleSiwaError (no token in it) when Apple won't, or the code is someone else's.
 */
export async function exchangeAppleCode(options: { fetcher: typeof fetch; config: AppleSiwaConfig; code: string; sub: string; now: Date }): Promise<string> {
  const { fetcher, config, code, now } = options;
  const reply = await postForm(fetcher, APPLE_TOKEN_URL, { client_id: config.clientId, client_secret: appleClientSecret(config, now), code, grant_type: "authorization_code" }, "token exchange");
  const payload = await reply.json().catch(() => ({})) as { refresh_token?: unknown; id_token?: unknown };
  if (!reply.ok) throw new AppleSiwaError(`Apple token exchange HTTP ${reply.status}`);
  const claims = jwtClaims(payload.id_token);
  const audience = claims?.aud;
  const forThisApp = audience === config.clientId || (Array.isArray(audience) && audience.length === 1 && audience[0] === config.clientId);
  if (!claims || claims.iss !== APPLE_ISSUER || !forThisApp || claims.sub !== options.sub) throw new AppleSiwaError("Apple token exchange identity mismatch");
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

/** Forgets these refresh tokens under this email (and the record, once empty). */
async function forgetAppleRefreshTokens(store: Store, email: string, handled: ReadonlySet<string>): Promise<void> {
  const key = keyOf(email);
  await store.withLock(`apple-siwa:${key}`, async () => {
    const record = parseRecord(await store.getIntegrationSecret(PLATFORM_TENANT_ID, APPLE_SIWA_PROVIDER, key));
    const left = Object.fromEntries(Object.entries(record).filter(([, token]) => !handled.has(token)));
    if (Object.keys(left).length) await store.saveIntegrationSecret(PLATFORM_TENANT_ID, APPLE_SIWA_PROVIDER, key, JSON.stringify(left));
    else await store.deleteIntegrationSecret(PLATFORM_TENANT_ID, APPLE_SIWA_PROVIDER, key);
  });
}

/** The refresh tokens kept for this email, one per Apple `sub`. */
export async function appleRefreshTokens(store: Store, email: string): Promise<{ sub: string; refreshToken: string }[]> {
  const record = parseRecord(await store.getIntegrationSecret(PLATFORM_TENANT_ID, APPLE_SIWA_PROVIDER, keyOf(email)));
  return Object.entries(record).map(([sub, refreshToken]) => ({ sub, refreshToken }));
}

/** Where revocations Apple didn't take wait for the hourly retry (platform tenant, encrypted like the rest). */
const PENDING_KEY = "pending-revocations";
/** The hourly retry gives a token this many tries (about three days), then logs it for the manual fallback. */
export const APPLE_REVOKE_MAX_TRIES = 72;
/** At most this many Apple calls per hourly run (each times out at 5 s), so a backlog can't hold up other jobs long. */
export const APPLE_REVOKE_BATCH = 20;

interface PendingRevocation { refreshToken: string; tries: number; since: string; tenantId: string }

function parsePending(saved: string | null): PendingRevocation[] {
  if (!saved) return [];
  try {
    const parsed = JSON.parse(saved) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is PendingRevocation =>
      Boolean(item) && typeof item.refreshToken === "string" && typeof item.tries === "number" && typeof item.since === "string" && typeof item.tenantId === "string") : [];
  } catch {
    return [];
  }
}

const readPending = async (store: Store): Promise<PendingRevocation[]> =>
  parsePending(await store.getIntegrationSecret(PLATFORM_TENANT_ID, APPLE_SIWA_PROVIDER, PENDING_KEY));

/** Revocations still waiting for Apple (tests and the hourly retry). */
export async function pendingAppleRevocations(store: Store): Promise<PendingRevocation[]> {
  return readPending(store);
}

/** Changes the pending list under its lock. The lock is never held across an Apple call. */
async function updatePending(store: Store, change: (pending: PendingRevocation[]) => PendingRevocation[]): Promise<void> {
  await store.withLock(`apple-siwa:${PENDING_KEY}`, async () => {
    const next = change(await readPending(store));
    if (next.length) await store.saveIntegrationSecret(PLATFORM_TENANT_ID, APPLE_SIWA_PROVIDER, PENDING_KEY, JSON.stringify(next));
    else await store.deleteIntegrationSecret(PLATFORM_TENANT_ID, APPLE_SIWA_PROVIDER, PENDING_KEY);
  });
}

const failure = (error: unknown): string => error instanceof AppleSiwaError ? error.message : "failed";

/**
 * Account delete: revokes every Apple refresh token kept for these emails (when Apple is configured), then forgets
 * them under the email. Never throws and never holds up the deletion: a revoke Apple doesn't take (or one that can't
 * be tried because the Apple settings are unset) moves to the pending list the hourly job retries. If that move
 * can't be saved, the tokens stay under the email rather than being lost.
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
    } catch {
      // Left in place (never lost unread); a later sign-in or delete under this email tries again.
      log({ level: "error", event: "apple_siwa_revoke_failed", tenantId, step: "read" });
      continue;
    }
    const unrevoked: string[] = [];
    for (const { refreshToken } of tokens) {
      if (!config) {
        unrevoked.push(refreshToken);
        continue;
      }
      try {
        await revokeAppleToken({ fetcher, config, refreshToken, now: now() });
        log({ level: "info", event: "apple_siwa_revoked", tenantId });
      } catch (error) {
        unrevoked.push(refreshToken);
        log({ level: "error", event: "apple_siwa_revoke_failed", tenantId, error: failure(error), retry: "hourly" });
      }
    }
    if (unrevoked.length) {
      const since = now().toISOString();
      const queue = () => updatePending(store, (pending) => {
        const known = new Set(pending.map((item) => item.refreshToken));
        return [...pending, ...unrevoked.filter((token) => !known.has(token)).map((refreshToken) => ({ refreshToken, tries: 1, since, tenantId }))];
      });
      // The list's lock is only ever held for a read and a write, so contention passes: three tries, a moment apart.
      let queued = false;
      for (let attempt = 0; attempt < 3 && !queued; attempt += 1) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        queued = await queue().then(() => true, () => false);
      }
      if (!queued) {
        // Kept under the email instead (nothing is lost); the error names the shop so support can retry it by hand.
        log({ level: "error", event: "apple_siwa_revoke_queue_failed", tenantId, tokens: unrevoked.length });
        continue;
      }
    }
    // Revoked or safely queued: forgotten under the email. Only these tokens, under the email's lock, so one saved by
    // a sign-in meanwhile stays.
    await forgetAppleRefreshTokens(store, email, new Set(tokens.map((token) => token.refreshToken))).catch(() =>
      log({ level: "error", event: "apple_siwa_forget_failed", tenantId }));
  }
}

/**
 * The hourly retry of revocations Apple didn't take at delete time: at most APPLE_REVOKE_BATCH, oldest first, with
 * the list's lock held only to read and to write back (never across an Apple call). Each token gets
 * APPLE_REVOKE_MAX_TRIES tries, then is dropped with an error log naming the shop, for the manual fallback (Apple
 * TN3194): the person removes Call Otto under Settings > Apple Account > Sign in with Apple, which /support explains.
 * Unconfigured, it waits and calls nothing.
 */
export async function retryPendingAppleRevocations(options: {
  store: Store; fetcher: typeof fetch; config: AppleSiwaConfig | null; now: () => Date; log: (entry: Record<string, unknown>) => void;
}): Promise<{ revoked: number; waiting: number; gaveUp: number }> {
  const { store, fetcher, config, now, log } = options;
  const batch = (await readPending(store)).slice(0, APPLE_REVOKE_BATCH);
  if (!config || !batch.length) return { revoked: 0, waiting: (await readPending(store)).length, gaveUp: 0 };
  const done = new Set<string>();
  const failed = new Set<string>();
  for (const item of batch) {
    try {
      await revokeAppleToken({ fetcher, config, refreshToken: item.refreshToken, now: now() });
      done.add(item.refreshToken);
    } catch (error) {
      failed.add(item.refreshToken);
      if (item.tries + 1 >= APPLE_REVOKE_MAX_TRIES) log({ level: "error", event: "apple_siwa_revoke_gave_up", tenantId: item.tenantId, since: item.since, error: failure(error) });
    }
  }
  let gaveUp = 0;
  let waiting = 0;
  await updatePending(store, (pending) => {
    const next: PendingRevocation[] = [];
    for (const item of pending) {
      if (done.has(item.refreshToken)) continue;
      if (failed.has(item.refreshToken)) {
        if (item.tries + 1 >= APPLE_REVOKE_MAX_TRIES) { gaveUp += 1; continue; }
        next.push({ ...item, tries: item.tries + 1 });
      } else next.push(item);
    }
    // Retried ones go to the back, so a stuck token never starves the rest.
    const retried = next.filter((item) => failed.has(item.refreshToken));
    const result = [...next.filter((item) => !failed.has(item.refreshToken)), ...retried];
    waiting = result.length;
    return result;
  });
  return { revoked: done.size, waiting, gaveUp };
}
