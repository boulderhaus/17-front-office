import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { formatBrandedEmailBody } from "../adapters/resend.js";
import { renderAdminSignInLinkConfirm, renderAdminSignInLinkSent, renderLogin } from "../admin/render.js";
import type { Environment } from "../config/environment.js";
import type { Clock, Store } from "../ports.js";
import { createAdminSignInLinkToken, hashAdminSignInLinkToken, SIGN_IN_LINK_OUTBOX_TENANT } from "../security/owner-auth.js";
import { adminCookie, HttpError, isCrossSiteFormPost, mintAdminSession, parseForm, readBody, readCookie, redirect, sendHtml, type RateLimiter } from "./security.js";

/**
 * Founder admin sign-in by emailed link, next to the ADMIN_TOKEN box (never instead of it, and the token is never
 * emailed). The same scheme as the owner's "Email me a sign-in link" (owner-sign-in.ts): a one-time link, stored
 * hashed, good for 15 minutes, opened to a page whose button does the signing in, and tied to the browser that
 * opened it. Differences: there is nothing to type (the link only ever goes to ADMIN_SIGN_IN_EMAIL), and using it
 * mints the admin session a token sign-in mints. Off (no button, no routes) unless ADMIN_SIGN_IN_EMAIL and RESEND_*
 * are set. Email only: text messages on this product carry carrier-approved wording and nothing else.
 */

const LINK_TTL_MS = 15 * 60_000;
const WINDOW_MS = 15 * 60_000;
/** Links one address may ask for in 15 minutes. */
const PER_IP_LIMIT = 3;
/** Links everyone together may ask for in 15 minutes: the most email the one inbox can be sent. */
const GLOBAL_LIMIT = 5;
/** Set when the emailed link is opened; the tap must come from that same browser. */
const LINK_COOKIE = "afo_admin_sign_in_link";
const LINK_PATH = "/admin/login/link";
const LINK_TOKEN = /^[A-Za-z0-9_-]{20,100}$/;

export interface AdminSignInDependencies {
  env: Environment;
  store: Store;
  clock: Clock;
  limiter: RateLimiter;
  log: (entry: Record<string, unknown>) => void;
}

export function createAdminSignIn(deps: AdminSignInDependencies) {
  const { env, store, clock, limiter, log } = deps;
  const key = env.SESSION_SIGNING_KEY!;
  const production = env.NODE_ENV === "production";
  const secure = production ? "; Secure" : "";
  const base = env.PUBLIC_BASE_URL.replace(/\/$/, "");
  const email = env.ADMIN_SIGN_IN_EMAIL ?? null;
  const enabled = Boolean(email && env.RESEND_API_KEY && env.RESEND_FROM_EMAIL);
  /** What the stored link is for. A link made for another address (the setting changed) no longer signs anyone in. */
  const subject = `admin-sign-in:${email}`;
  const sign = (value: string): string => createHmac("sha256", key).update(`admin-sign-in-link:${value}`).digest("base64url");
  const linkCookie = (value: string, maxAgeSeconds: number): string => `${LINK_COOKIE}=${value}; Path=${LINK_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
  const loginPage = (response: ServerResponse, status: number, error: string): void => sendHtml(response, status, renderLogin(error, { emailLink: enabled, about: "link" }));

  async function sendLink(): Promise<void> {
    const { token, tokenHash } = createAdminSignInLinkToken();
    const now = clock.now();
    await store.createSignInLink(tokenHash, subject, new Date(now.getTime() + LINK_TTL_MS).toISOString(), now.toISOString());
    const link = `${base}${LINK_PATH}?token=${encodeURIComponent(token)}`;
    await store.enqueueNotification({
      id: randomUUID(), tenantId: SIGN_IN_LINK_OUTBOX_TENANT, callId: null, channel: "email", destinationRef: `email:${email}`,
      body: formatBrandedEmailBody("sign_in", "Your Call Otto admin sign-in link", `Tap this link to sign in to Call Otto admin. It works once, for 15 minutes:\n\n${link}\n\nIf you didn't ask for this, ignore this email.`, { baseUrl: base, heading: "Sign in to Call Otto admin" }),
      priority: "high", state: "pending", attempts: 0, nextAttemptAt: now.toISOString(),
      idempotencyKey: `admin-sign-in-link:${tokenHash}`, providerReceipt: null, lastError: null, createdAt: now.toISOString(), sentAt: null,
    });
  }

  /** The button: one link to the one address. The answer is the same page whether or not a link went out. */
  async function requestLink(request: IncomingMessage, response: ServerResponse, ip: string): Promise<void> {
    if (isCrossSiteFormPost(request, env.PUBLIC_BASE_URL)) throw new HttpError(403, "Forbidden");
    if (!limiter.allow(`${ip}:admin-login-link`, PER_IP_LIMIT, WINDOW_MS)) throw new HttpError(429, "Too many sign-in attempts");
    await readBody(request, 4_000);
    // Past the limit for everyone together nothing more is sent, and the page says the same thing.
    if (limiter.allow("admin-login-link:all", GLOBAL_LIMIT, WINDOW_MS)) {
      try {
        await sendLink();
        log({ level: "info", event: "admin_sign_in_link_sent" });
      } catch (error) {
        log({ level: "error", event: "admin_sign_in_link_failed", error: error instanceof Error ? error.message.slice(0, 200) : "failed" });
      }
    } else {
      log({ level: "warn", event: "admin_sign_in_link_limited" });
    }
    return sendHtml(response, 200, renderAdminSignInLinkSent());
  }

  /** The tap on the confirm page: uses the link up and starts the same admin session as a token sign-in. */
  async function useLink(request: IncomingMessage, response: ServerResponse, ip: string): Promise<void> {
    if (isCrossSiteFormPost(request, env.PUBLIC_BASE_URL)) throw new HttpError(403, "Forbidden");
    if (!limiter.allow(`${ip}:admin-login-link-use`, 20, WINDOW_MS)) throw new HttpError(429, "Too many sign-in attempts");
    const token = parseForm(await readBody(request, 4_000)).get("token") ?? "";
    const expired = (): void => loginPage(response, 400, "That link expired or was already used. Send a new one.");
    if (!LINK_TOKEN.test(token)) return expired();
    // Only the browser that opened the link can use it. The link stays unused, so it can be opened again and tapped.
    if (!same(readCookie(request, LINK_COOKIE) ?? "", sign(token))) return loginPage(response, 400, "Open the link from your email again, then tap Sign me in.");
    const stored = await store.consumeSignInLink(hashAdminSignInLinkToken(token), clock.now().toISOString());
    if (stored !== subject) return expired();
    response.setHeader("set-cookie", [adminCookie(mintAdminSession(key), production), linkCookie("", 0)]);
    log({ level: "info", event: "admin_signed_in", method: "email_link" });
    return redirect(response, "/admin");
  }

  /** Handles the admin email-link routes; false for anything else, and for everything while this is off. */
  async function route(request: IncomingMessage, response: ServerResponse, url: URL, method: string, ip: string): Promise<boolean> {
    if (!enabled) return false;
    if (method === "POST" && url.pathname === "/admin/login/email") await requestLink(request, response, ip);
    else if (method === "GET" && url.pathname === LINK_PATH) {
      const token = url.searchParams.get("token") ?? "";
      if (LINK_TOKEN.test(token)) {
        // Opening the link only shows a button (mail scanners open links too); this cookie ties the tap to this browser.
        response.setHeader("set-cookie", linkCookie(sign(token), LINK_TTL_MS / 1_000));
        sendHtml(response, 200, renderAdminSignInLinkConfirm(token));
      } else loginPage(response, 400, "That link doesn’t work. Send a new one.");
    } else if (method === "POST" && url.pathname === LINK_PATH) await useLink(request, response, ip);
    else return false;
    return true;
  }

  return { enabled, route };
}

function same(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
