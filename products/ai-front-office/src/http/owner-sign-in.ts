import { createCipheriv, createDecipheriv, createHmac, createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { clientForNewConnections } from "../adapters/google-oauth-clients.js";
import { formatBrandedEmailBody } from "../adapters/resend.js";
import { renderOwnerLogin, renderSignInLinkConfirm, renderSignInLinkSent, type LoginPageOptions, type SignInProviders, type VerifiedSignupEmail } from "../admin/render.js";
import { redactError, withTimeout } from "../application/retry.js";
import { TeamService } from "../application/team-service.js";
import type { Environment } from "../config/environment.js";
import type { OwnerAccount } from "../domain/models.js";
import { normalizePlanId } from "../domain/plans.js";
import type { Clock, Store } from "../ports.js";
import { createSignInLinkToken, hashSignInLinkToken, isPasswordless, mintOwnerSession, ownerSessionCookie, PASSWORDLESS_HASH, SIGN_IN_LINK_OUTBOX_TENANT } from "../security/owner-auth.js";
import { isOwnerAppRequest } from "./app-links.js";
import { renderHandoffPage } from "./app-handoff.js";
import {
  APP_SIGN_IN_RETURN_PATH, APPLE_JWKS_URL, AppleTokenError, appleAudience, appleIdentity, appleNonceValid, appSignInError, appSignInReturn, canSignInNatively,
  canUseGoogleInApp, checkAppleClaims, createAppleNonce, createAppSignInCode, isAppState, isChallenge, spendAppleNonce, spendAppSignInCode,
  type AppSignInErrorCode, type AppSignInOutcome,
} from "./app-sign-in.js";
import { appleSiwaConfigFrom, exchangeAppleCode, saveAppleRefreshToken } from "./apple-siwa.js";
import { HttpError, isCrossSiteFormPost, parseForm, readBody, readCookie, redirect, sendHtml, sendJson, type RateLimiter } from "./security.js";

/**
 * Owner sign-in without a password: "Continue with Google", "Continue with Microsoft" and "Email me a sign-in link".
 * Each ends the same way: a verified email with an account gets the normal owner session; a new email goes to
 * sign-up with that email locked (a short-lived signed cookie) and no password to make up.
 */

/** Google only knows this redirect URI (the calendar-connect callback), so sign-in shares it; its own state routes it. */
export const GOOGLE_SIGN_IN_CALLBACK = "/app/integrations/google/callback";
export const MICROSOFT_SIGN_IN_CALLBACK = "/auth/microsoft/callback";
/** Personal Microsoft accounts: Microsoft verifies the address, unlike a work tenant's admin-set email. */
export const MICROSOFT_CONSUMER_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";
/** Google's own mail. Any other address on a plain Google account may have changed hands since Google checked it. */
const GOOGLE_MAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);
/** Microsoft's own mail, for personal Microsoft accounts. Others get the email link (the safe side). */
const MICROSOFT_MAIL_DOMAINS = new Set(["outlook.com", "hotmail.com", "live.com", "msn.com"]);
const STATE_PREFIX = "signin.";
const ATTEMPT_TTL_MS = 10 * 60_000;
const PENDING_TTL_MS = 30 * 60_000;
const LINK_TTL_MS = 15 * 60_000;
const CLOCK_SKEW_MS = 2 * 60_000;
const PENDING_COOKIE = "afo_pending_identity";
/** Set when the emailed link is opened; the tap must come from that same browser. */
const LINK_COOKIE = "afo_sign_in_link";
const LINK_TOKEN = /^[A-Za-z0-9_-]{20,100}$/;
const emailSchema = z.string().trim().toLowerCase().email().max(254);

export type IdentityProvider = "google" | "microsoft";
/** Apple signs in only in the iPhone app (app-sign-in.ts); its identity is otherwise handled like Google's. */
export interface VerifiedIdentity { provider: IdentityProvider | "apple" | "email"; email: string; name: string | null }
/**
 * Sign-up's first screen done, shop details next: a verified email (Google, Microsoft, email link) or an email and
 * password typed on sign-up (unverified, like any password sign-up; its hash rides encrypted in the same cookie).
 * No account or workspace exists until the shop screen is sent, so leaving halfway leaves nothing behind.
 */
export type PendingSignup = VerifiedIdentity | { provider: "password"; email: string; name: null; passwordHash: string };

interface ProviderConfig {
  name: IdentityProvider;
  label: string;
  cookie: string;
  cookiePath: string;
  callbackPath: string;
  authorizeUrl: string;
  tokenUrl: string;
  jwksUrl: string;
  client: { id: string; secret: string } | null;
}

export interface SignInDependencies {
  env: Environment;
  store: Store;
  clock: Clock;
  fetcher: typeof fetch;
  limiter: RateLimiter;
  log: (entry: Record<string, unknown>) => void;
  /**
   * Runs once an existing account is signed in by a proof of its email made right now (Google or Microsoft vouching
   * for it, or an emailed link used), before the session is made: free creator access is applied here. Never a
   * password sign-in. Never in the way of the sign-in: a failure is logged.
   */
  afterSignIn?: (account: OwnerAccount, method: VerifiedIdentity["provider"]) => Promise<void>;
}

class SignInError extends Error {
  constructor(readonly status: number, message: string, readonly reason: string) {
    super(message);
  }
}

/** A same-origin path inside the owner app, or null. Anything else (other hosts, //, backslashes) is dropped. */
export function safeNext(value: string | null | undefined): string | null {
  if (!value || value.length > 300 || !value.startsWith("/app") || value.includes("//") || /[\\\s\u0000-\u001f]/.test(value)) return null;
  const parsed = new URL(value, "https://next.invalid");
  if (parsed.origin !== "https://next.invalid" || !/^\/app(?:\/|$)/.test(parsed.pathname)) return null;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * Facebook, Instagram and TikTok open links in their own in-app browser, where Google refuses to sign anyone in
 * (disallowed_useragent) and never sends them back. The Google button is hidden there; the email link still works.
 */
export function isInAppBrowser(userAgent: string | undefined): boolean {
  return /\b(?:FBAN|FBAV|FB_IAB|Instagram|BytedanceWebview)\b|musical_ly|; wv\)/.test(userAgent ?? "") || isOwnerAppRequest(userAgent);
}

/**
 * The pricing page's picks on sign-up (the plan) as a query string, real plans only, so
 * "Continue with Google" on /signup?plan=team lands back on sign-up with Team still picked.
 */
export function signupPicks(params: URLSearchParams): string {
  const picks = new URLSearchParams();
  const plan = normalizePlanId(params.get("plan"));
  if (plan) picks.set("plan", plan);
  // ?trade= from an old homepage link is dropped: the shop name sets the trade now.
  return picks.toString();
}

/** A Google callback that belongs to sign-in (not calendar connect) carries a sign-in state. */
export function isSignInState(state: string | null): boolean {
  return state?.startsWith(STATE_PREFIX) === true;
}

export function createOwnerSignIn(deps: SignInDependencies) {
  const { env, store, clock, limiter, log } = deps;
  const key = env.SESSION_SIGNING_KEY!;
  const secure = env.NODE_ENV === "production" ? "; Secure" : "";
  const base = env.PUBLIC_BASE_URL.replace(/\/$/, "");
  const emailEnabled = Boolean(env.RESEND_API_KEY && env.RESEND_FROM_EMAIL);
  const google = clientForNewConnections(env);
  const providers: Record<IdentityProvider, ProviderConfig> = {
    google: {
      name: "google", label: "Google", cookie: "afo_google_signin", cookiePath: "/app/integrations/google", callbackPath: GOOGLE_SIGN_IN_CALLBACK,
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth", tokenUrl: "https://oauth2.googleapis.com/token", jwksUrl: "https://www.googleapis.com/oauth2/v3/certs",
      client: google ? { id: google.id, secret: google.secret } : null,
    },
    microsoft: {
      name: "microsoft", label: "Microsoft", cookie: "afo_microsoft_signin", cookiePath: "/auth/microsoft", callbackPath: MICROSOFT_SIGN_IN_CALLBACK,
      authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize", tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      jwksUrl: "https://login.microsoftonline.com/common/discovery/v2.0/keys",
      client: env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET ? { id: env.MICROSOFT_CLIENT_ID, secret: env.MICROSOFT_CLIENT_SECRET } : null,
    },
  };
  const jwks = new JwksCache(deps.fetcher);
  /** Sign in with Apple's key for trading the app's authorization code (apple-siwa.ts); null leaves sign-in as it was. */
  const appleSiwa = appleSiwaConfigFrom(env);
  const sign = (purpose: string, value: string): string => createHmac("sha256", key).update(`${purpose}:${value}`).digest("base64url");
  /** Apple nonces are signed with a key derived for them alone (security review of #202). */
  const appleNonceKey = createHmac("sha256", key).update("derive:apple-sign-in-nonce").digest();
  const signAppleNonce = (value: string): string => createHmac("sha256", appleNonceKey).update(value).digest("base64url");

  /** The buttons this browser can use: none for a provider without an app registration, no Google in an in-app browser. */
  const providersFor = (request: IncomingMessage): SignInProviders => {
    const agent = request.headers["user-agent"];
    // The iPhone app from build 4 (canSignInNatively) does Google in ASWebAuthenticationSession and Sign in with Apple
    // natively (app-sign-in.ts); App Review 4.8 wants Apple wherever Google is offered in the app. Older app builds
    // sign in with email only (Google refuses web views). Microsoft stays off in the app.
    const native = canSignInNatively(agent);
    return {
      // In the app, Google only on iOS 17.4+ (its window returns on a verified https address; app-sign-in.ts).
      google: Boolean(providers.google.client) && (native ? canUseGoogleInApp(agent) : !isInAppBrowser(agent)),
      microsoft: Boolean(providers.microsoft.client) && !isOwnerAppRequest(agent),
      ...(native ? { apple: true } : {}),
    };
  };
  const loginOptions = (request: IncomingMessage, extra: LoginPageOptions = {}): LoginPageOptions => ({ ...providersFor(request), emailLink: emailEnabled, ...extra });
  const loginPage = (request: IncomingMessage, response: ServerResponse, status: number, error: string, extra: LoginPageOptions = {}): void =>
    sendHtml(response, status, renderOwnerLogin(error, loginOptions(request, extra)));
  /** Only point at the email link when this server can send one. */
  const retryMessage = (label: string): string => `${label} sign-in didn’t work. ${emailEnabled ? "Try again, or use the email link." : "Try again."}`;
  const otherWayIn = emailEnabled ? "Use the email link instead." : "Try another way in.";
  const linkCookie = (value: string, maxAgeSeconds: number): string => `${LINK_COOKIE}=${value}; Path=/login/link; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;

  /** The app's half of an attempt started from the iPhone app (GET /auth/google/app): its state and challenge. */
  type AppAttempt = { state: string; challenge: string };

  function startAttempt(provider: ProviderConfig, next: string | null, picks: string, app: AppAttempt | null = null): { state: string; nonce: string; challenge: string; cookie: string } {
    // The sign-up picks ride in the signed state; sign-up re-checks them anyway. So does the app's state and challenge,
    // so the callback knows to hand the result back to the app (and to which opening) rather than to this browser.
    const payload = b64(JSON.stringify({ p: provider.name, r: randomBytes(18).toString("base64url"), x: clock.now().getTime() + ATTEMPT_TTL_MS, ...(picks ? { k: picks } : {}), ...(app ? { a: { s: app.state, c: app.challenge } } : {}) }));
    const state = `${STATE_PREFIX}${payload}.${sign(`owner-sign-in:${provider.name}`, payload)}`;
    const verifier = randomBytes(32).toString("base64url");
    const nonce = randomBytes(18).toString("base64url");
    const value = b64(JSON.stringify({ s: state, v: verifier, n: nonce, next }));
    return {
      state, nonce,
      challenge: createHash("sha256").update(verifier).digest("base64url"),
      cookie: `${provider.cookie}=${value}; Path=${provider.cookiePath}; HttpOnly; SameSite=Lax; Max-Age=${ATTEMPT_TTL_MS / 1_000}${secure}`,
    };
  }

  /** The verifier, nonce, landing page and sign-up picks of an attempt whose state and cookie both check out; null otherwise. */
  function readAttempt(provider: ProviderConfig, state: string | null, cookie: string | undefined): { verifier: string; nonce: string; next: string | null; picks: string; app: AppAttempt | null } | null {
    if (!state?.startsWith(STATE_PREFIX) || !cookie) return null;
    const [payload, signature, extra] = state.slice(STATE_PREFIX.length).split(".");
    if (!payload || !signature || extra !== undefined || !same(signature, sign(`owner-sign-in:${provider.name}`, payload))) return null;
    const stateData = parseJson(payload) as { p?: unknown; x?: unknown; k?: unknown; a?: { s?: unknown; c?: unknown } } | null;
    const cookieData = parseJson(cookie) as { s?: unknown; v?: unknown; n?: unknown; next?: unknown } | null;
    if (!stateData || stateData.p !== provider.name || typeof stateData.x !== "number" || stateData.x <= clock.now().getTime()) return null;
    if (!cookieData || typeof cookieData.s !== "string" || !same(cookieData.s, state) || typeof cookieData.v !== "string" || typeof cookieData.n !== "string") return null;
    return {
      verifier: cookieData.v, nonce: cookieData.n, next: safeNext(typeof cookieData.next === "string" ? cookieData.next : null),
      picks: typeof stateData.k === "string" ? signupPicks(new URLSearchParams(stateData.k)) : "",
      app: stateData.a && isAppState(stateData.a.s as string) && isChallenge(stateData.a.c as string) ? { state: stateData.a.s as string, challenge: stateData.a.c as string } : null,
    };
  }

  const clearAttempt = (provider: ProviderConfig): string => `${provider.cookie}=; Path=${provider.cookiePath}; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;

  /** The password hash in the pending cookie is encrypted (AES-256-GCM), not just signed: the browser never holds it readable. */
  const sealKey = createHash("sha256").update(`owner-pending-password:${key}`).digest();
  const seal = (value: string): string => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", sealKey, iv);
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64url")).join("~");
  };
  const unseal = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const [iv, tag, body, extra] = value.split("~");
    if (!iv || !tag || !body || extra !== undefined) return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", sealKey, Buffer.from(iv, "base64url"));
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
    } catch {
      return null;
    }
  };

  function pendingIdentityCookie(identity: PendingSignup): string {
    const payload = b64(JSON.stringify({ p: identity.provider, e: identity.email, n: identity.name, x: clock.now().getTime() + PENDING_TTL_MS, ...(identity.provider === "password" ? { h: seal(identity.passwordHash) } : {}) }));
    return `${PENDING_COOKIE}=${payload}.${sign("owner-pending-identity", payload)}; Path=/signup; HttpOnly; SameSite=Lax; Max-Age=${PENDING_TTL_MS / 1_000}${secure}`;
  }

  /** The sign-up waiting for its shop details in this browser (verified email, or email and password), if still fresh. */
  function pendingIdentity(request: IncomingMessage): PendingSignup | null {
    const [payload, signature, extra] = (readCookie(request, PENDING_COOKIE) ?? "").split(".");
    if (!payload || !signature || extra !== undefined || !same(signature, sign("owner-pending-identity", payload))) return null;
    const data = parseJson(payload) as { p?: unknown; e?: unknown; n?: unknown; x?: unknown; h?: unknown } | null;
    if (!data || (data.p !== "google" && data.p !== "microsoft" && data.p !== "apple" && data.p !== "email" && data.p !== "password") || typeof data.x !== "number" || data.x <= clock.now().getTime()) return null;
    const email = emailSchema.safeParse(data.e);
    if (!email.success) return null;
    if (data.p === "password") {
      const passwordHash = unseal(data.h);
      return passwordHash ? { provider: "password", email: email.data, name: null, passwordHash } : null;
    }
    return { provider: data.p, email: email.data, name: typeof data.n === "string" ? data.n : null };
  }

  /** Email and password typed on sign-up's first screen: hold them (no account yet) while the owner fills in the shop. */
  const startPasswordSignup = (email: string, passwordHash: string): string => pendingIdentityCookie({ provider: "password", email, name: null, passwordHash });

  const clearPendingIdentity = (): string => `${PENDING_COOKIE}=; Path=/signup; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;

  async function start(provider: ProviderConfig, request: IncomingMessage, response: ServerResponse, url: URL, app: AppAttempt | null = null): Promise<void> {
    if (!provider.client) return loginPage(request, response, 404, `${provider.label} sign-in isn’t available right now.`);
    const attempt = startAttempt(provider, safeNext(url.searchParams.get("next")), signupPicks(url.searchParams), app);
    const authorization = new URL(provider.authorizeUrl);
    authorization.search = new URLSearchParams({
      client_id: provider.client.id,
      redirect_uri: `${base}${provider.callbackPath}`,
      response_type: "code",
      ...(provider.name === "microsoft" ? { response_mode: "query" } : {}),
      scope: "openid email profile",
      prompt: "select_account",
      state: attempt.state,
      nonce: attempt.nonce,
      code_challenge: attempt.challenge,
      code_challenge_method: "S256",
    }).toString();
    response.setHeader("set-cookie", attempt.cookie);
    return redirect(response, authorization.toString());
  }

  async function callback(provider: ProviderConfig, request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const cookies = [clearAttempt(provider)];
    const fail = (status: number, message: string): void => {
      response.setHeader("set-cookie", cookies);
      loginPage(request, response, status, message);
    };
    if (!provider.client) return fail(404, `${provider.label} sign-in isn’t available right now.`);
    const attempt = readAttempt(provider, url.searchParams.get("state"), readCookie(request, provider.cookie));
    if (!attempt) return fail(400, "That sign-in expired. Try again.");
    // Started from the iPhone app: every ending goes back to the app (its sign-in window closes), never this browser.
    const toApp = (result: { code: string } | { error: AppSignInErrorCode }): void => {
      response.setHeader("set-cookie", cookies);
      redirect(response, appSignInReturn(base, attempt.app!.state, result));
    };
    if (url.searchParams.get("error")) return attempt.app ? toApp({ error: "cancelled" }) : fail(200, `${provider.label} sign-in was cancelled. Try again, or use another way in.`);
    const code = url.searchParams.get("code");
    if (!code) return attempt.app ? toApp({ error: "expired" }) : fail(400, "That sign-in expired. Try again.");
    try {
      const claims = await verifyIdToken(provider, provider.client, await exchangeCode(provider, provider.client, code, attempt.verifier), attempt.nonce);
      const { identity, vouched } = trustedIdentity(provider, claims);
      if (attempt.app) {
        const outcome = await appOutcome(provider.name as "google", identity, vouched, attempt.next, attempt.picks);
        if (!outcome) return toApp({ error: "failed" });
        log({ level: "info", event: "owner_app_sign_in_code", provider: provider.name, outcome: outcome.kind });
        return toApp({ code: await createAppSignInCode(store, outcome, attempt.app.challenge, clock.now()) });
      }
      if (!vouched) return await proveByEmail(request, response, provider, identity, attempt.next, cookies, attempt.picks);
      return await finish(request, response, identity, attempt.next, cookies, attempt.picks);
    } catch (error) {
      if (!(error instanceof SignInError)) throw error;
      log({ level: "warn", event: "owner_sign_in_rejected", provider: provider.name, reason: error.reason, ...(attempt.app ? { app: true } : {}) });
      return attempt.app ? toApp({ error: appErrorCode(error.reason) }) : fail(error.status, error.message);
    }
  }

  /**
   * What an app sign-in's code stands for: the proved identity, or (the provider can't vouch for the address) the
   * emailed sign-in link that went out instead, same limits as on the web. Null when no link can be sent.
   */
  async function appOutcome(provider: "google" | "apple", identity: VerifiedIdentity, vouched: boolean, next: string | null, picks: string): Promise<AppSignInOutcome | null> {
    if (vouched) return { kind: "identity", provider, email: identity.email, name: identity.name, next, picks };
    log({ level: "info", event: "owner_sign_in_email_check", provider, app: true });
    if (!emailEnabled) return null;
    await sendProofLink(identity.email, next, picks);
    return { kind: "link_sent", provider, email: identity.email };
  }

  /** The emailed link that proves an address a provider can't vouch for (the per-email limit applies). */
  async function sendProofLink(email: string, next: string | null, picks: string): Promise<void> {
    if (!limiter.allow(`owner-login-link-email:${email}`, 5, 60 * 60_000)) return;
    const account = await store.getOwnerAccountByEmail(email);
    if (account?.status !== "suspended") await sendLink(email, account, next, picks);
  }

  const appErrorCode = (reason: string): AppSignInErrorCode =>
    reason === "email_unverified" || reason === "unverified" ? "unverified" : reason === "no_email" ? "no_email" : reason === "expired" || reason === "nonce" || reason === "nonce_used" ? "expired" : "failed";

  /**
   * Sign in with Apple from the iPhone app: Apple's identity token, the one-time nonce it was made for (spent here, so
   * the same token can't be used twice) and the app's challenge. Answers { code } (the app finishes with
   * GET /auth/app/finish) or { error }.
   */
  async function appleApp(request: IncomingMessage, response: ServerResponse, ip: string): Promise<void> {
    response.setHeader("cache-control", "no-store");
    if (!limiter.allow(`${ip}:apple-sign-in`, 20, 15 * 60_000)) return sendJson(response, 429, { error: "failed" });
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(await readBody(request, 12_000)) as Record<string, unknown>;
    } catch {
      return sendJson(response, 400, { error: "failed" });
    }
    const token = typeof body.identityToken === "string" && body.identityToken.length <= 8_000 ? body.identityToken : null;
    const nonce = typeof body.nonce === "string" && body.nonce.length <= 200 ? body.nonce : null;
    const challenge = typeof body.challenge === "string" && isChallenge(body.challenge) ? body.challenge : null;
    if (!token || !nonce || !challenge) return sendJson(response, 400, { error: "failed" });
    // Ours and fresh first (no store read); used-once only after Apple's token checks out (no row for a bad token).
    if (!appleNonceValid(signAppleNonce, nonce, clock.now())) {
      log({ level: "warn", event: "owner_sign_in_rejected", provider: "apple", reason: "nonce_invalid", app: true });
      return sendJson(response, 400, { error: "expired" });
    }
    try {
      const claims = await verifyAppleToken(token, nonce);
      if (!await spendAppleNonce(store, nonce, clock.now())) throw new AppleTokenError("nonce_used");
      const { email, vouched } = appleIdentity(claims);
      const name = typeof body.name === "string" && body.name.trim().length >= 2 ? body.name.trim().slice(0, 120) : null;
      const query = new URLSearchParams(typeof body.query === "string" && body.query.length <= 400 ? body.query.replace(/^\?/, "") : "");
      const outcome = await appOutcome("apple", { provider: "apple", email, name }, vouched, safeNext(query.get("next")), signupPicks(query));
      if (!outcome) return sendJson(response, 403, { error: "failed" });
      await keepAppleRefreshToken(body.authorizationCode, email, claims.sub as string);
      log({ level: "info", event: "owner_app_sign_in_code", provider: "apple", outcome: outcome.kind, relay: email.endsWith("@privaterelay.appleid.com") });
      return sendJson(response, 200, { code: await createAppSignInCode(store, outcome, challenge, clock.now()) });
    } catch (error) {
      const reason = error instanceof AppleTokenError || error instanceof SignInError ? error.reason : null;
      if (!reason) throw error;
      log({ level: "warn", event: "owner_sign_in_rejected", provider: "apple", reason, app: true });
      return sendJson(response, reason === "jwks_unreachable" ? 502 : 400, { error: appErrorCode(reason) });
    }
  }

  /**
   * Trades the app's Apple authorization code (build 5 on; older builds send none) for a refresh token and keeps it, so
   * deleting the account can revoke Sign in with Apple (App Review 5.1.1(v)). Runs only after the identity token
   * checked out. Never in the way of sign-in: a failure is logged, without the code or any token.
   */
  async function keepAppleRefreshToken(code: unknown, email: string, sub: string): Promise<void> {
    if (!appleSiwa || typeof code !== "string" || !/^[\x21-\x7e]{1,2000}$/.test(code)) return;
    try {
      const refreshToken = await exchangeAppleCode({ fetcher: deps.fetcher, config: appleSiwa, code, sub, now: clock.now() });
      await saveAppleRefreshToken(store, email, sub, refreshToken);
    } catch (error) {
      log({ level: "warn", event: "apple_siwa_token_exchange_failed", error: redactError(error) });
    }
  }

  /** Signature (Apple's keys), then issuer, audience (the app's bundle id), expiry and nonce (app-sign-in.ts). */
  async function verifyAppleToken(token: string, nonce: string): Promise<Record<string, unknown>> {
    const [headerText, claimsText, signatureText, extra] = token.split(".");
    if (!headerText || !claimsText || !signatureText || extra !== undefined) throw new AppleTokenError("malformed");
    const header = parseJson(headerText) as { alg?: unknown; kid?: unknown } | null;
    const claims = parseJson(claimsText) as Record<string, unknown> | null;
    if (!header || !claims || header.alg !== "RS256" || typeof header.kid !== "string") throw new AppleTokenError("header");
    let publicKey: KeyObject | null;
    try {
      publicKey = await jwks.key(APPLE_JWKS_URL, header.kid);
    } catch {
      throw new AppleTokenError("jwks_unreachable");
    }
    if (!publicKey || !verify("sha256", Buffer.from(`${headerText}.${claimsText}`), publicKey, Buffer.from(signatureText, "base64url"))) throw new AppleTokenError("signature");
    checkAppleClaims(claims, { audience: appleAudience(env), nonce, now: clock.now().getTime(), skewMs: CLOCK_SKEW_MS });
    return claims;
  }

  /**
   * The app's own web view finishing an app sign-in: spends the code with the app's verifier (once, two minutes), then
   * signs in exactly as the web does (finish), or shows "Check your email" when a link went out instead. Only the app
   * opens this, so a code can't be used to sign someone's browser into another person's shop.
   */
  async function appFinish(request: IncomingMessage, response: ServerResponse, url: URL, ip: string): Promise<void> {
    response.setHeader("cache-control", "no-store");
    if (!isOwnerAppRequest(request.headers["user-agent"])) return loginPage(request, response, 400, "Finish signing in from the Call Otto app.");
    if (!limiter.allow(`${ip}:app-sign-in-finish`, 30, 15 * 60_000)) throw new HttpError(429, "Too many sign-in attempts");
    const outcome = await spendAppSignInCode(store, url.searchParams.get("code") ?? "", url.searchParams.get("verifier") ?? "", clock.now());
    if (!outcome) return loginPage(request, response, 400, "That sign-in expired. Try again.");
    const label = outcome.provider === "apple" ? "Apple" : "Google";
    if (outcome.kind === "link_sent") return sendHtml(response, 200, renderSignInLinkSent(outcome.email, `${label} can’t vouch for that address, so we emailed you a sign-in link.`));
    return finish(request, response, { provider: outcome.provider, email: outcome.email, name: outcome.name }, outcome.next, [], outcome.picks);
  }

  async function exchangeCode(provider: ProviderConfig, client: { id: string; secret: string }, code: string, verifier: string): Promise<string> {
    const body = new URLSearchParams({ client_id: client.id, client_secret: client.secret, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: `${base}${provider.callbackPath}` });
    if (provider.name === "microsoft") body.set("scope", "openid email profile");
    const retry = retryMessage(provider.label);
    let reply: Response;
    try {
      reply = await withTimeout(deps.fetcher(provider.tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body }), 5_000);
    } catch {
      throw new SignInError(502, retry, "token_unreachable");
    }
    const payload = await reply.json().catch(() => ({})) as { id_token?: unknown };
    if (!reply.ok || typeof payload.id_token !== "string") throw new SignInError(502, retry, `token_http_${reply.status}`);
    return payload.id_token;
  }

  /** Signature (provider JWKS), audience, expiry, nonce and issuer. The token came straight from the provider over TLS too. */
  async function verifyIdToken(provider: ProviderConfig, client: { id: string }, idToken: string, nonce: string): Promise<Record<string, unknown>> {
    const invalid = (reason: string): SignInError => new SignInError(400, "That sign-in didn’t check out. Try again.", reason);
    const [headerText, claimsText, signatureText, extra] = idToken.split(".");
    if (!headerText || !claimsText || !signatureText || extra !== undefined) throw invalid("malformed");
    const header = parseJson(headerText) as { alg?: unknown; kid?: unknown } | null;
    const claims = parseJson(claimsText) as Record<string, unknown> | null;
    if (!header || !claims || header.alg !== "RS256" || typeof header.kid !== "string") throw invalid("header");
    let publicKey: KeyObject | null;
    try {
      publicKey = await jwks.key(provider.jwksUrl, header.kid);
    } catch {
      throw new SignInError(502, retryMessage(provider.label), "jwks_unreachable");
    }
    if (!publicKey || !verify("sha256", Buffer.from(`${headerText}.${claimsText}`), publicKey, Buffer.from(signatureText, "base64url"))) throw invalid("signature");
    const now = clock.now().getTime();
    const audience = claims.aud;
    if (!(audience === client.id || (Array.isArray(audience) && audience.includes(client.id) && claims.azp === client.id))) throw invalid("audience");
    if (typeof claims.exp !== "number" || claims.exp * 1_000 + CLOCK_SKEW_MS <= now) throw new SignInError(400, "That sign-in expired. Try again.", "expired");
    if ((typeof claims.iat === "number" && claims.iat * 1_000 - CLOCK_SKEW_MS > now) || (typeof claims.nbf === "number" && claims.nbf * 1_000 - CLOCK_SKEW_MS > now)) throw invalid("not_yet_valid");
    if (typeof claims.nonce !== "string" || !same(claims.nonce, nonce)) throw new SignInError(400, "That sign-in expired. Try again.", "nonce");
    if (provider.name === "google") {
      if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") throw invalid("issuer");
    } else if (typeof claims.tid !== "string" || !/^[0-9a-f-]{36}$/.test(claims.tid) || claims.iss !== `https://login.microsoftonline.com/${claims.tid}/v2.0`) {
      throw invalid("issuer");
    }
    return claims;
  }

  /**
   * The email, and whether the provider runs that mailbox today (vouched). Only then does it stand for the account:
   * Google's email_verified is from when the Google account was made, so for an address outside Gmail or the
   * account's own Workspace domain (hd), whoever left that job can still sign in with it. A personal Microsoft
   * account is the same outside Microsoft's mail, and a work tenant's email is whatever its admin typed (nOAuth)
   * unless the tenant verified the domain (xms_edov). Anything not vouched for gets the email link instead.
   */
  function trustedIdentity(provider: ProviderConfig, claims: Record<string, unknown>): { identity: VerifiedIdentity; vouched: boolean } {
    if (provider.name === "google" && claims.email_verified !== true) {
      throw new SignInError(403, `Google hasn’t verified that email. ${otherWayIn}`, "email_unverified");
    }
    const email = emailSchema.safeParse(claims.email);
    if (!email.success) throw new SignInError(403, `${provider.label} didn’t share your email. ${otherWayIn}`, "no_email");
    const domain = email.data.slice(email.data.lastIndexOf("@") + 1);
    const vouched = provider.name === "google"
      ? GOOGLE_MAIL_DOMAINS.has(domain) || (typeof claims.hd === "string" && claims.hd.toLowerCase() === domain)
      : claims.tid === MICROSOFT_CONSUMER_TENANT ? MICROSOFT_MAIL_DOMAINS.has(domain) : [true, "true", 1, "1"].includes(claims.xms_edov as never);
    const name = typeof claims.name === "string" && claims.name.trim().length >= 2 ? claims.name.trim().slice(0, 120) : null;
    return { identity: { provider: provider.name, email: email.data, name }, vouched };
  }

  /**
   * The provider can't vouch for the address: the emailed link proves it, same limits as "Email me a sign-in link".
   * The link carries the sign-up picks, so a new address still lands on sign-up with its plan.
   */
  async function proveByEmail(request: IncomingMessage, response: ServerResponse, provider: ProviderConfig, identity: VerifiedIdentity, next: string | null, cookies: string[], picks: string): Promise<void> {
    response.setHeader("set-cookie", cookies);
    log({ level: "info", event: "owner_sign_in_email_check", provider: provider.name });
    if (!emailEnabled) return loginPage(request, response, 403, `${provider.label} can’t vouch for that address. Try another way in.`);
    await sendProofLink(identity.email, next, picks);
    return sendHtml(response, 200, renderSignInLinkSent(identity.email, `${provider.label} can’t vouch for that address, so we emailed you a sign-in link.`));
  }

  /** Same session as a password sign-in for an existing account; a new email goes to sign-up with it confirmed. */
  async function finish(request: IncomingMessage, response: ServerResponse, identity: VerifiedIdentity, next: string | null, cookies: string[], picks = ""): Promise<void> {
    let account = await store.getOwnerAccountByEmail(identity.email);
    if (account && account.status !== "suspended" && !account.emailVerifiedAt) {
      // The first proof that this person controls the email. Whoever signed up with it before (maybe someone else
      // using their email) loses the teammates and invitation links they made. First, so a failure here leaves the
      // email unproved and the next sign-in runs it again.
      if (account.role !== "member") {
        const removed = await new TeamService(store, clock).reclaim(account.tenantId);
        log({ level: "info", event: "owner_unproven_team_revoked", method: identity.provider, accountId: account.id, removed });
      }
      // A password typed at sign-up stops working and its sessions end. "Forgot your password?" sets a new one.
      const dropPassword = !isPasswordless(account.passwordHash);
      await store.markOwnerEmailVerified(account.id, clock.now().toISOString(), dropPassword ? PASSWORDLESS_HASH : null);
      if (dropPassword) log({ level: "info", event: "owner_unproven_password_dropped", method: identity.provider, accountId: account.id });
      account = await store.getOwnerAccountByEmail(identity.email);
    }
    if (account) {
      if (account.status === "suspended") {
        response.setHeader("set-cookie", cookies);
        return loginPage(request, response, 403, `This account is switched off.${env.SUPPORT_EMAIL ? ` Email ${env.SUPPORT_EMAIL} for help.` : ""}`);
      }
      if (deps.afterSignIn) {
        await deps.afterSignIn(account, identity.provider).catch((error: unknown) => log({ level: "error", event: "owner_after_sign_in_failed", method: identity.provider, accountId: account.id, error: error instanceof Error ? error.message.slice(0, 200) : "failed" }));
      }
      cookies.push(ownerSessionCookie(mintOwnerSession(account, key, clock.now().getTime()), env.NODE_ENV === "production"));
      response.setHeader("set-cookie", cookies);
      log({ level: "info", event: "owner_signed_in", method: identity.provider, accountId: account.id });
      return redirect(response, next ?? "/app");
    }
    cookies.push(pendingIdentityCookie(identity));
    response.setHeader("set-cookie", cookies);
    log({ level: "info", event: "owner_sign_up_identity_verified", method: identity.provider });
    return redirect(response, picks ? `/signup?${picks}` : "/signup");
  }

  async function requestLink(request: IncomingMessage, response: ServerResponse, ip: string): Promise<void> {
    if (!emailEnabled) throw new HttpError(404, "Not found");
    if (isCrossSiteFormPost(request, env.PUBLIC_BASE_URL)) throw new HttpError(403, "Forbidden");
    if (!limiter.allow(`${ip}:owner-login-link`, 10, 15 * 60_000)) throw new HttpError(429, "Too many sign-in attempts");
    const form = parseForm(await readBody(request, 4_000));
    const next = safeNext(form.get("next"));
    const typed = form.get("email") ?? "";
    const parsed = emailSchema.safeParse(typed);
    if (!parsed.success) return loginPage(request, response, 400, "Enter an email like you@yourshop.com.", { errorField: "link", next, email: typed.slice(0, 254) });
    const email = parsed.data;
    // Same answer either way; past the per-email limit nothing more is sent.
    if (limiter.allow(`owner-login-link-email:${email}`, 5, 60 * 60_000)) {
      const account = await store.getOwnerAccountByEmail(email);
      // A sign-up started from the pricing page keeps its plan through the link.
      if (account?.status !== "suspended") await sendLink(email, account, next, signupPicks(new URLSearchParams(form.get("picks") ?? "")));
    }
    return sendHtml(response, 200, renderSignInLinkSent(email));
  }

  async function sendLink(email: string, account: OwnerAccount | null, next: string | null, picks = ""): Promise<void> {
    const { token, tokenHash } = createSignInLinkToken();
    const now = clock.now();
    await store.createSignInLink(tokenHash, email, new Date(now.getTime() + LINK_TTL_MS).toISOString(), now.toISOString());
    // The page they asked from (say, deleting the shop) opens after the tap.
    const link = `${base}/login/link?token=${encodeURIComponent(token)}${next ? `&next=${encodeURIComponent(next)}` : ""}${picks ? `&${picks}` : ""}`;
    await store.enqueueNotification({
      id: randomUUID(), tenantId: account?.tenantId ?? SIGN_IN_LINK_OUTBOX_TENANT, callId: null, channel: "email", destinationRef: `email:${email}`,
      body: formatBrandedEmailBody("sign_in", "Your Call Otto sign-in link", `Tap this link to sign in to Call Otto. It works once, for 15 minutes:\n\n${link}\n\nIf you didn't ask for this, ignore this email.`, { baseUrl: base }),
      priority: "high", state: "pending", attempts: 0, nextAttemptAt: now.toISOString(),
      idempotencyKey: `sign-in-link:${tokenHash}`, providerReceipt: null, lastError: null, createdAt: now.toISOString(), sentAt: null,
    });
  }

  async function useLink(request: IncomingMessage, response: ServerResponse, ip: string): Promise<void> {
    if (isCrossSiteFormPost(request, env.PUBLIC_BASE_URL)) throw new HttpError(403, "Forbidden");
    if (!limiter.allow(`${ip}:owner-login-link-use`, 20, 15 * 60_000)) throw new HttpError(429, "Too many sign-in attempts");
    const form = parseForm(await readBody(request, 4_000));
    const token = form.get("token") ?? "";
    const expired = (): void => loginPage(request, response, 400, "That link expired or was already used. Send a new one.", { errorField: "linkToken" });
    if (!LINK_TOKEN.test(token)) return expired();
    // Only the browser that opened the link can use it, so another site can't post its own link here and sign
    // this browser into its shop. The link stays unused, so the owner can still open it again and tap.
    if (!same(readCookie(request, LINK_COOKIE) ?? "", sign("owner-sign-in-link", token))) {
      return loginPage(request, response, 400, "Open the link from your email again, then tap Sign me in.", { errorField: "linkToken" });
    }
    const email = await store.consumeSignInLink(hashSignInLinkToken(token), clock.now().toISOString());
    if (!email) return expired();
    return finish(request, response, { provider: "email", email, name: null }, safeNext(form.get("next")), [linkCookie("", 0)], signupPicks(new URLSearchParams(form.get("picks") ?? "")));
  }

  /** Handles /auth/* and the email-link routes; false for anything else. */
  async function route(request: IncomingMessage, response: ServerResponse, url: URL, method: string, ip: string): Promise<boolean> {
    const path = url.pathname;
    if (method === "GET" && (path === "/auth/google" || path === "/auth/microsoft")) await start(path === "/auth/google" ? providers.google : providers.microsoft, request, response, url);
    else if (method === "GET" && path === "/auth/google/app") {
      // Opened by the iPhone app's sign-in window (ASWebAuthenticationSession, Safari's own user agent).
      const state = url.searchParams.get("state");
      const challenge = url.searchParams.get("challenge");
      if (!isAppState(state) || !isChallenge(challenge)) loginPage(request, response, 400, "That sign-in expired. Try again.");
      else await start(providers.google, request, response, url, { state, challenge });
    } else if (method === "GET" && path === APP_SIGN_IN_RETURN_PATH) {
      // The app's Google window stops at this address before it loads; a browser that lands here gets this page only.
      response.setHeader("cache-control", "no-store");
      response.setHeader("referrer-policy", "no-referrer");
      sendHtml(response, 400, renderHandoffPage("Finish signing in from the Call Otto app.", "Open Call Otto on your iPhone and tap Continue with Google there."));
    } else if (method === "GET" && path === "/auth/apple/nonce") {
      // Signed and dated: asking writes nothing (security review of #202).
      response.setHeader("cache-control", "no-store");
      if (!limiter.allow(`${ip}:apple-nonce`, 30, 15 * 60_000)) sendJson(response, 429, { error: "failed" });
      else sendJson(response, 200, { nonce: createAppleNonce(signAppleNonce, clock.now()) });
    } else if (method === "POST" && path === "/auth/apple/app") await appleApp(request, response, ip);
    else if (method === "GET" && path === "/auth/app/finish") await appFinish(request, response, url, ip);
    else if (method === "GET" && path === "/auth/apple") loginPage(request, response, 404, "Sign in with Apple works in the Call Otto iPhone app.");
    else if (method === "GET" && path === MICROSOFT_SIGN_IN_CALLBACK) await callback(providers.microsoft, request, response, url);
    else if (method === "POST" && path === "/login/email") await requestLink(request, response, ip);
    else if (method === "GET" && path === "/login/link") {
      const token = url.searchParams.get("token") ?? "";
      if (LINK_TOKEN.test(token)) {
        // Opening the link only shows a button (mail scanners open links too); this cookie ties the tap to this browser.
        response.setHeader("set-cookie", linkCookie(sign("owner-sign-in-link", token), LINK_TTL_MS / 1_000));
        sendHtml(response, 200, renderSignInLinkConfirm(token, safeNext(url.searchParams.get("next")), signupPicks(url.searchParams)));
      } else loginPage(request, response, 400, "That link doesn’t work. Send a new one.", { errorField: "linkToken" });
    } else if (method === "POST" && path === "/login/link") await useLink(request, response, ip);
    else return false;
    return true;
  }

  return {
    route,
    /** The Google callback for a sign-in attempt (app.ts sends it here before the owner session check). */
    googleCallback: (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => callback(providers.google, request, response, url),
    loginOptions,
    /** /login?app_error=...&with=google|apple, from the app after its sign-in window: fixed words, or null. */
    appError: (url: URL): string | null => appSignInError(url.searchParams.get("app_error"), url.searchParams.get("with"), emailEnabled),
    pendingIdentity,
    startPasswordSignup,
    clearPendingIdentity,
    providersFor,
  };
}

/** Sign-up's view of a pending identity. */
export function verifiedSignupEmail(identity: PendingSignup | null): VerifiedSignupEmail | null {
  return identity ? { email: identity.email, provider: identity.provider } : null;
}

/** Provider signing keys by kid, refetched hourly or when a new kid shows up (at most once a minute). */
class JwksCache {
  readonly #byUrl = new Map<string, { keys: Map<string, KeyObject>; fetchedAt: number }>();

  constructor(private readonly fetcher: typeof fetch) {}

  async key(url: string, kid: string): Promise<KeyObject | null> {
    const cached = this.#byUrl.get(url);
    const age = cached ? Date.now() - cached.fetchedAt : Infinity;
    if (cached && (cached.keys.has(kid) ? age < 60 * 60_000 : age < 60_000)) return cached.keys.get(kid) ?? null;
    const reply = await withTimeout(this.fetcher(url, { headers: { accept: "application/json" } }), 5_000);
    if (!reply.ok) throw new Error(`JWKS HTTP ${reply.status}`);
    const body = await reply.json() as { keys?: unknown };
    const keys = new Map<string, KeyObject>();
    for (const jwk of Array.isArray(body.keys) ? body.keys as Array<Record<string, unknown>> : []) {
      if (jwk.kty !== "RSA" || typeof jwk.kid !== "string" || typeof jwk.n !== "string" || typeof jwk.e !== "string") continue;
      try {
        keys.set(jwk.kid, createPublicKey({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" }));
      } catch {
        // A key Node can't read is skipped; tokens signed with it fail closed.
      }
    }
    this.#byUrl.set(url, { keys, fetchedAt: Date.now() });
    return keys.get(kid) ?? null;
  }
}

function b64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function same(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
