import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Environment } from "../config/environment.js";
import { PLATFORM_TENANT_ID, type Store } from "../ports.js";
import { isOwnerAppRequest } from "./app-links.js";

/**
 * "Continue with Google" and "Sign in with Apple" in the iPhone app (Brock 12-03, for build 4). App Review 4.8: an app
 * that offers Google sign-in must offer an equivalent that limits data to name and email and lets the user hide the
 * email, which is Sign in with Apple. Both end in the app's own session, through a one-time code:
 *
 * Google refuses to sign anyone in inside a web view, so the app (OttoShell.swift, AppSignIn) opens our usual Google
 * sign-in in ASWebAuthenticationSession: GET /auth/google/app with `state` (random, kept by the app) and `challenge`
 * (the SHA-256 of a verifier the app keeps). The Google redirect URI is the one Google already knows. When Google
 * vouches for the email, the callback makes a one-time code and returns to https://callotto.co/auth/app/return
 * ?state=...&code=..., a verified https address: ASWebAuthenticationSession hands it only to the app that holds
 * webcredentials:callotto.co (iOS 17.4+), never to another app (security review of #202: a custom scheme like
 * callotto:// can be claimed by any app, which could start the flow itself and catch the code). No code is ever put on
 * a custom scheme. The app checks the state and loads GET /auth/app/finish?code=...&verifier=... in its own web view,
 * which spends the code (once, within two minutes, only with the verifier, only from the app) and signs in exactly as
 * the web does.
 *
 * Sign in with Apple is native (ASAuthorizationAppleIDProvider): the app asks GET /auth/apple/nonce for a nonce,
 * passes its SHA-256 to Apple, and posts Apple's identity token here (POST /auth/apple/app) with the nonce and its
 * challenge. The nonce is signed and dated (no row is written for asking); the token is checked against Apple's keys
 * (signature, issuer, audience = the app's bundle id, expiry, nonce), and only then is the nonce recorded as used, so
 * a token can't be replayed. The answer is the same kind of one-time code. The hourly clean-up (retention.ts) deletes
 * used nonces and unused codes after an hour.
 *
 * Linking follows Google's rule: an email becomes the account only when its provider runs that mailbox today. For
 * Apple that is a "Hide My Email" relay address (Apple runs the relay) or Apple's own mail (iCloud). Any other
 * address gets the emailed sign-in link instead, as Google does for an address outside Gmail.
 */

/** The iPhone app (build 4 on) adds this after CallOttoApp/1.0 when it can do Google and Apple sign-in natively. */
export const APP_SIGN_IN_MARKER = "OttoSignIn/1";
/**
 * Where the app's Google window returns: a verified https path on our own origin, which ASWebAuthenticationSession
 * (callback .https, iOS 17.4+) delivers only to the app holding webcredentials:callotto.co. Never a custom scheme.
 * Not an app link (APP_LINK_PATHS): a browser that somehow lands here just gets a plain page.
 */
export const APP_SIGN_IN_RETURN_PATH = "/auth/app/return";
export const APP_SIGN_IN_CODE_TTL_MS = 2 * 60_000;
export const APPLE_NONCE_TTL_MS = 10 * 60_000;
/** The hourly clean-up deletes used nonces and unused codes older than this (both are dead long before). */
export const APP_SIGN_IN_SWEEP_AGE_MS = 60 * 60_000;
export const APPLE_ISSUER = "https://appleid.apple.com";
export const APPLE_JWKS_URL = "https://appleid.apple.com/auth/keys";
const DEFAULT_APP_BUNDLE_ID = "co.callotto.app";
/** Apple's own mail: Apple runs these mailboxes. */
const APPLE_MAIL_DOMAINS = new Set(["icloud.com", "me.com", "mac.com"]);
/** "Hide My Email" addresses (one per app and person; Apple forwards them). */
export const APPLE_RELAY_DOMAIN = "privaterelay.appleid.com";
const CODE_PROVIDER = "app-sign-in";
const NONCE_PROVIDER = "apple-sign-in-nonce";
/** The platform_secrets providers the hourly clean-up sweeps (retention.ts). */
export const APP_SIGN_IN_SWEPT_PROVIDERS = [CODE_PROVIDER, NONCE_PROVIDER] as const;

/** The app build that does Google and Apple natively. Older builds (and every browser) see the web's buttons. */
export function canSignInNatively(userAgent: string | undefined): boolean {
  return isOwnerAppRequest(userAgent) && /\bOttoSignIn\/1\b/.test(userAgent ?? "");
}

/**
 * iOS version from an iPhone or iPad user agent ("iPhone OS 17_4", "CPU OS 18_0"), at least major.minor. The app's
 * Google window needs iOS 17.4 (its https return), so Google is offered only there; build 4 requires 17.4 anyway.
 */
export function iosAtLeast(userAgent: string | undefined, major: number, minor: number): boolean {
  const found = /\b(?:iPhone OS|CPU OS) (\d+)_(\d+)/.exec(userAgent ?? "");
  if (!found) return false;
  const [have, sub] = [Number(found[1]), Number(found[2])];
  return have > major || (have === major && sub >= minor);
}

/** The app build that can do Google: native sign-in, on iOS 17.4 or newer. */
export function canUseGoogleInApp(userAgent: string | undefined): boolean {
  return canSignInNatively(userAgent) && iosAtLeast(userAgent, 17, 4);
}

/** The bundle id Apple puts in the token's audience: OWNER_APP_APPLE_ID (TEAMID.bundle) when set, else co.callotto.app. */
export function appleAudience(env: Pick<Environment, "OWNER_APP_APPLE_ID">): string {
  const id = env.OWNER_APP_APPLE_ID ?? "";
  const dot = id.indexOf(".");
  return dot > 0 && dot < id.length - 1 ? id.slice(dot + 1) : DEFAULT_APP_BUNDLE_ID;
}

/** The app's state: 32 lowercase hex characters (16 random bytes), as for Safari openings. */
export function isAppState(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

/** A PKCE-style challenge: base64url of a SHA-256 (43 characters). */
export function isChallenge(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export const challengeOf = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

/** What a code stands for: a proved email to sign in with, or an emailed link that went out instead. */
export type AppSignInOutcome =
  | { kind: "identity"; provider: "google" | "apple"; email: string; name: string | null; next: string | null; picks: string }
  | { kind: "link_sent"; provider: "google" | "apple"; email: string };

interface CodeRecord { outcome: AppSignInOutcome; challenge: string; expiresAt: string }

const keyOf = (prefix: string, value: string): string => createHash("sha256").update(`${prefix}:${value}`).digest("hex");

export async function createAppSignInCode(store: Store, outcome: AppSignInOutcome, challenge: string, now: Date): Promise<string> {
  const code = randomBytes(32).toString("base64url");
  const record: CodeRecord = { outcome, challenge, expiresAt: new Date(now.getTime() + APP_SIGN_IN_CODE_TTL_MS).toISOString() };
  await store.saveIntegrationSecret(PLATFORM_TENANT_ID, CODE_PROVIDER, keyOf("app-sign-in", code), JSON.stringify(record));
  return code;
}

/**
 * Spends a code: its outcome when it is good, unexpired and the verifier matches its challenge, else null. Looked up
 * once: a code is gone after the first try, right or wrong (a wrong verifier can't be retried against it).
 */
export async function spendAppSignInCode(store: Store, code: string, verifier: string, now: Date): Promise<AppSignInOutcome | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(code) || !/^[A-Za-z0-9_-]{43,128}$/.test(verifier)) return null;
  const key = keyOf("app-sign-in", code);
  return store.withLock(`app-sign-in:${key}`, async () => {
    const saved = await store.getIntegrationSecret(PLATFORM_TENANT_ID, CODE_PROVIDER, key);
    if (!saved) return null;
    await store.deleteIntegrationSecret(PLATFORM_TENANT_ID, CODE_PROVIDER, key);
    let record: CodeRecord;
    try { record = JSON.parse(saved) as CodeRecord; } catch { return null; }
    if (!(Date.parse(record.expiresAt) > now.getTime()) || !same(record.challenge, challengeOf(verifier))) return null;
    return record.outcome;
  });
}

/**
 * A nonce for one Sign in with Apple attempt: random, dated (ten minutes) and signed with a key kept for this alone
 * (`sign`), so asking for one writes nothing: "random.expiresAtMs.signature".
 */
export function createAppleNonce(sign: (value: string) => string, now: Date): string {
  const body = `${randomBytes(18).toString("base64url")}.${now.getTime() + APPLE_NONCE_TTL_MS}`;
  return `${body}.${sign(body)}`;
}

/** Ours (the signature checks out) and still fresh. Reads nothing; whether it was used is spendAppleNonce's job. */
export function appleNonceValid(sign: (value: string) => string, nonce: string, now: Date): boolean {
  const [random, expires, signature, extra] = nonce.split(".");
  if (!random || !expires || !signature || extra !== undefined) return false;
  if (!/^[A-Za-z0-9_-]{24}$/.test(random) || !/^\d{13}$/.test(expires) || Number(expires) <= now.getTime()) return false;
  return same(signature, sign(`${random}.${expires}`));
}

/**
 * Records a nonce as used: true the first time, false if it already was. Called only after Apple's token checked
 * out, so a row is written only for a real Apple sign-in. The hourly clean-up deletes these after an hour, long
 * after the nonce itself expired.
 */
export async function spendAppleNonce(store: Store, nonce: string, now: Date): Promise<boolean> {
  const key = keyOf("apple-nonce", nonce);
  return store.withLock(`apple-nonce:${key}`, async () => {
    if (await store.getIntegrationSecret(PLATFORM_TENANT_ID, NONCE_PROVIDER, key)) return false;
    await store.saveIntegrationSecret(PLATFORM_TENANT_ID, NONCE_PROVIDER, key, now.toISOString());
    return true;
  });
}

/** Apple's nonce claim is whatever the app put in the request: the SHA-256 (hex) of our nonce. */
export const appleNonceHash = (nonce: string): string => createHash("sha256").update(nonce).digest("hex");

/** Reasons a return can name; the sign-in page turns them into words (appSignInError). */
export type AppSignInErrorCode = "cancelled" | "expired" | "failed" | "unverified" | "no_email";

/** The app's Google window's return: always our own https origin (base), never a custom scheme. */
export function appSignInReturn(base: string, state: string, result: { code: string } | { error: AppSignInErrorCode }): string {
  const query = new URLSearchParams({ state, ..."code" in result ? { code: result.code } : { error: result.error } });
  return `${base.replace(/\/$/, "")}${APP_SIGN_IN_RETURN_PATH}?${query.toString()}`;
}

/** The words for /login?app_error=...&with=google|apple. Fixed lines only: nothing from the address is shown. */
export function appSignInError(code: string | null, provider: string | null, emailLink: boolean): string | null {
  const label = provider === "apple" ? "Sign in with Apple" : provider === "google" ? "Google sign-in" : null;
  if (!label) return null;
  const other = emailLink ? "Try again, or use your email and password or a sign-in link." : "Try again, or use your email and password.";
  switch (code) {
    case "expired": return `That sign-in expired. ${other}`;
    case "failed": return `${label} didn’t work. ${other}`;
    case "unverified": return `${provider === "apple" ? "Apple" : "Google"} hasn’t verified that email. ${other}`;
    case "no_email": return `${provider === "apple" ? "Apple" : "Google"} didn’t share your email. ${other}`;
    case "cancelled": return `${label} was cancelled. ${other}`;
    default: return null;
  }
}

/**
 * The email Apple's token names, and whether Apple runs that mailbox today (vouched): a Hide My Email relay or
 * iCloud mail. Throws the reason when Apple didn't share a verified email.
 */
export function appleIdentity(claims: Record<string, unknown>): { email: string; vouched: boolean } {
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppleTokenError("no_email");
  if (claims.email_verified !== true && claims.email_verified !== "true") throw new AppleTokenError("unverified");
  const domain = email.slice(email.lastIndexOf("@") + 1);
  const relay = claims.is_private_email === true || claims.is_private_email === "true";
  return { email, vouched: (relay && domain === APPLE_RELAY_DOMAIN) || APPLE_MAIL_DOMAINS.has(domain) };
}

export class AppleTokenError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** Checks the issuer, audience, expiry and nonce of Apple's identity token (the signature is checked by the caller). */
export function checkAppleClaims(claims: Record<string, unknown>, input: { audience: string; nonce: string; now: number; skewMs: number }): void {
  if (claims.iss !== APPLE_ISSUER) throw new AppleTokenError("issuer");
  const audience = claims.aud;
  if (!(audience === input.audience || (Array.isArray(audience) && audience.length === 1 && audience[0] === input.audience))) throw new AppleTokenError("audience");
  if (typeof claims.exp !== "number" || claims.exp * 1_000 + input.skewMs <= input.now) throw new AppleTokenError("expired");
  if (typeof claims.iat === "number" && claims.iat * 1_000 - input.skewMs > input.now) throw new AppleTokenError("not_yet_valid");
  if (typeof claims.sub !== "string" || !claims.sub) throw new AppleTokenError("subject");
  if (typeof claims.nonce !== "string" || !same(claims.nonce, appleNonceHash(input.nonce))) throw new AppleTokenError("nonce");
}

function same(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
