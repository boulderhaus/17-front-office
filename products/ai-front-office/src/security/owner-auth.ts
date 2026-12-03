import { createHash, createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { OwnerAccount } from "../domain/models.js";

const scrypt = promisify(scryptCallback);
const PASSWORD_BYTES = 32;
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
/**
 * The Call Otto phone app: a session renewed while the owner keeps using it (at most once a day), lasting 30 days
 * from the last use, so a tap on a call alert weeks later still opens the call. The web keeps its fixed 7 days.
 */
export const OWNER_APP_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface OwnerSession {
  accountId: string;
  tenantId: string;
  csrf: string;
  expiresAt: number;
  /** Must equal the account's sessionVersion; older sessions are revoked. */
  sv?: number;
  /** When the owner actually signed in (ms); kept through app renewals. Older sessions derive it from expiresAt. */
  signedInAt?: number;
}

export type SheetPage = "billing" | "chase" | "recordings";
const SHEET_PAGES: ReadonlySet<string> = new Set(["billing", "chase", "recordings"]);

/**
 * The iPhone app's billing session (phase 3, walk 12-03 App Review read): made only by GET /handoff for Plan and
 * billing or one add-on, opened in Safari (or build 2's sheet). It is not an owner session: its own cookie
 * (BILLING_SESSION_COOKIE), its own signature, 30 minutes, never renewed, and a server-side record (by `sid`) that
 * Done deletes. The server lets it load its one page and the routes that page needs, nothing else (app.ts).
 */
export interface BillingSession {
  sid: string;
  accountId: string;
  tenantId: string;
  sv: number;
  csrf: string;
  expiresAt: number;
  page: SheetPage;
  /** The app's state for this opening: Done returns callotto://billing/done with it. */
  state: string;
  /** Opened in Safari (build 3): Done shows the "Open Call Otto" page. Else build 2's sheet: Done redirects. */
  via: "safari" | "sheet";
}
export const BILLING_SESSION_COOKIE = "afo_billing";
export const BILLING_SESSION_TTL_SECONDS = 30 * 60;

export function isSheetPage(value: unknown): value is SheetPage {
  return typeof value === "string" && SHEET_PAGES.has(value);
}

export function mintBillingSession(account: Pick<OwnerAccount, "id" | "tenantId" | "sessionVersion">, secret: string, now: number, opening: { page: SheetPage; state: string; via: "safari" | "sheet" }): { value: string; session: BillingSession } {
  const session: BillingSession = {
    sid: randomBytes(18).toString("base64url"), accountId: account.id, tenantId: account.tenantId, sv: account.sessionVersion ?? 0,
    csrf: randomBytes(18).toString("base64url"), expiresAt: now + BILLING_SESSION_TTL_SECONDS * 1_000,
    page: opening.page, state: opening.state, via: opening.via,
  };
  const payload = Buffer.from(JSON.stringify(session)).toString("base64url");
  return { value: `b1.${payload}.${signBilling(secret, payload)}`, session };
}

export function verifyBillingSession(value: string | undefined, secret: string, now = Date.now()): BillingSession | null {
  if (!value) return null;
  const [version, payload, signature] = value.split(".");
  if (version !== "b1" || !payload || !signature || !constantTimeEqual(signature, signBilling(secret, payload))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<BillingSession>;
    if (typeof parsed.sid !== "string" || typeof parsed.accountId !== "string" || typeof parsed.tenantId !== "string" || typeof parsed.csrf !== "string") return null;
    if (typeof parsed.sv !== "number" || typeof parsed.expiresAt !== "number" || parsed.expiresAt <= now) return null;
    if (!isSheetPage(parsed.page) || typeof parsed.state !== "string" || !/^[0-9a-f]{32}$/.test(parsed.state)) return null;
    if (parsed.via !== "safari" && parsed.via !== "sheet") return null;
    return parsed as BillingSession;
  } catch {
    return null;
  }
}

/** Where a live billing session is recorded (Done deletes it): a hash of its id, never the id itself. */
export function billingSessionKey(sid: string): string {
  return createHash("sha256").update(`billing-session:${sid}`).digest("hex");
}

export function billingSessionCookie(value: string, secure: boolean): string {
  return `${BILLING_SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${BILLING_SESSION_TTL_SECONDS}${secure ? "; Secure" : ""}`;
}

export function clearBillingSessionCookie(secure: boolean): string {
  return `${BILLING_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

export async function hashOwnerPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, PASSWORD_BYTES) as Buffer;
  return `scrypt-v1:${salt.toString("base64url")}:${derived.toString("base64url")}`;
}

/**
 * Stored instead of a hash for accounts made with Google, Microsoft or an email link. It is not a
 * scrypt-v1 value, so verifyOwnerPassword can never match it; "Forgot your password?" sets a real one.
 */
export const PASSWORDLESS_HASH = "passwordless-v1";

export function hasUsablePassword(encoded: string): boolean {
  return encoded.startsWith("scrypt-v1:");
}

/** Made without a password. Anything else (even an unreadable hash) keeps asking for the password. */
export function isPasswordless(encoded: string): boolean {
  return encoded === PASSWORDLESS_HASH;
}

export async function verifyOwnerPassword(password: string, encoded: string): Promise<boolean> {
  const [version, saltText, hashText] = encoded.split(":");
  if (version !== "scrypt-v1" || !saltText || !hashText) return false;
  try {
    const expected = Buffer.from(hashText, "base64url");
    const derived = await scrypt(password, Buffer.from(saltText, "base64url"), expected.length) as Buffer;
    return expected.length === derived.length && timingSafeEqual(expected, derived);
  } catch {
    return false;
  }
}

export function mintOwnerSession(account: Pick<OwnerAccount, "id" | "tenantId" | "sessionVersion">, secret: string, now = Date.now(), renew?: { ttlSeconds: number; signedInAt: number; csrf: string }): string {
  const payload = Buffer.from(JSON.stringify({
    accountId: account.id,
    tenantId: account.tenantId,
    sv: account.sessionVersion ?? 0,
    csrf: renew?.csrf ?? randomBytes(18).toString("base64url"),
    expiresAt: now + (renew?.ttlSeconds ?? SESSION_TTL_SECONDS) * 1_000,
    ...(renew ? { signedInAt: renew.signedInAt } : {}),
  })).toString("base64url");
  return `v1.${payload}.${sign(secret, payload)}`;
}

export function verifyOwnerSession(value: string | undefined, secret: string, now = Date.now()): OwnerSession | null {
  if (!value) return null;
  const [version, payload, signature] = value.split(".");
  if (version !== "v1" || !payload || !signature || !constantTimeEqual(signature, sign(secret, payload))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<OwnerSession> & { sheet?: unknown };
    if (typeof parsed.accountId !== "string" || typeof parsed.tenantId !== "string" || typeof parsed.csrf !== "string") return null;
    if (typeof parsed.expiresAt !== "number" || parsed.expiresAt <= now) return null;
    // The old billing-sheet sign-in (#192, two hours, on this same cookie) is never a session again, nor a full one.
    if ("sheet" in parsed) return null;
    return parsed as OwnerSession;
  } catch {
    return null;
  }
}

/** When this session was signed in (sessions last a fixed time, so it follows from the expiry). */
export function ownerSessionIssuedAt(session: Pick<OwnerSession, "expiresAt" | "signedInAt">): number {
  return typeof session.signedInAt === "number" ? session.signedInAt : session.expiresAt - SESSION_TTL_SECONDS * 1_000;
}

export function ownerSessionCookie(session: string, secure: boolean, maxAgeSeconds = SESSION_TTL_SECONDS): string {
  return `afo_owner=${encodeURIComponent(session)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

/**
 * The phone app's session, renewed: same account, same CSRF token, same sign-in time (so "signed in recently"
 * checks still need a real sign-in), 30 more days. Null when it was renewed within the last day.
 */
export function renewedAppSession(session: OwnerSession, account: Pick<OwnerAccount, "id" | "tenantId" | "sessionVersion">, secret: string, now: number): string | null {
  if (session.expiresAt - now > (OWNER_APP_SESSION_TTL_SECONDS - 24 * 60 * 60) * 1_000) return null;
  return mintOwnerSession(account, secret, now, { ttlSeconds: OWNER_APP_SESSION_TTL_SECONDS, signedInAt: ownerSessionIssuedAt(session), csrf: session.csrf });
}

export function clearOwnerSessionCookie(secure: boolean): string {
  return `afo_owner=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

export function verifyOwnerCsrf(session: OwnerSession, supplied: string | null): boolean {
  return supplied !== null && constantTimeEqual(session.csrf, supplied);
}

/** A different signing domain from the owner session's, so neither can ever pass as the other. */
function signBilling(secret: string, value: string): string {
  return createHmac("sha256", secret).update(`billing-session:${value}`).digest("base64url");
}

function sign(secret: string, value: string): string {
  return createHmac("sha256", secret).update(`owner-session:${value}`).digest("base64url");
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export function sessionMatchesAccount(session: OwnerSession, account: Pick<OwnerAccount, "sessionVersion">): boolean {
  return (session.sv ?? 0) === (account.sessionVersion ?? 0);
}

/** A reset token for the link, and the hash that is stored. Only the hash is persisted. */
export function createPasswordResetToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashPasswordResetToken(token) };
}

export function hashPasswordResetToken(token: string): string {
  return createHash("sha256").update(`password-reset:${token}`).digest("hex");
}

/** Outbox tenant for a sign-in link to an email that has no shop yet. Those emails are purged after a day. */
export const SIGN_IN_LINK_OUTBOX_TENANT = "owner-sign-in";

/** A single-use email sign-in link token, and the hash that is stored. Only the hash is persisted. */
export function createSignInLinkToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashSignInLinkToken(token) };
}

export function hashSignInLinkToken(token: string): string {
  return createHash("sha256").update(`owner-sign-in:${token}`).digest("hex");
}

/**
 * The founder admin's emailed sign-in link: the same single-use, hashed, expiring store as the owner link, under its
 * own hash. An owner link never opens /admin and an admin link never opens /app, even for the same email address.
 */
export function createAdminSignInLinkToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashAdminSignInLinkToken(token) };
}

export function hashAdminSignInLinkToken(token: string): string {
  return createHash("sha256").update(`admin-sign-in:${token}`).digest("hex");
}
