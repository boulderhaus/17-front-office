import { createHash, randomBytes } from "node:crypto";
import { PLATFORM_TENANT_ID, type Store } from "../ports.js";

/**
 * The iPhone app's checkout and billing sheet (walk 12-02, Brock: pay the way his other apps do, an outside Stripe
 * page in a sheet and back into the app). The app never charges anything itself:
 *
 * 1. The signed-in app asks for a one-time handoff (POST /api/app/handoff) and gets a callotto.co address.
 * 2. It opens that address in its private sign-in sheet, which adds `state`, a random value made for that one
 *    opening (products/owner-mobile/ios/App/App/OttoShell.swift, SecureSheet).
 * 3. GET /handoff spends the token. For checkout it makes a Stripe Checkout Session whose success and cancel pages
 *    are /handoff/done carrying that `state`; for billing and add-ons it signs the sheet in (the sheet keeps nothing
 *    once closed) and opens the page.
 * 4. /handoff/done sends the sheet to callotto://checkout/done or callotto://billing/done with the same `state`;
 *    the app accepts only that, closes the sheet, and continues (setup) or refreshes (billing).
 *
 * A handoff is good once, for two minutes, for the account that asked for it.
 */
export const HANDOFF_TTL_MS = 2 * 60_000;
const PROVIDER = "app-handoff";

export type HandoffNext = "checkout" | "billing" | "chase" | "recordings";
export const HANDOFF_NEXTS: ReadonlySet<HandoffNext> = new Set(["checkout", "billing", "chase", "recordings"]);

/**
 * Where each signed-in handoff opens: that one page in sheet mode (walk 12-03: the sheet showed the whole owner app,
 * menu and all). Only a session made by GET /handoff carries the sheet (owner-auth.ts), so a browser that types one
 * of these addresses lands on the normal page (SHEET_FALLBACK_PAGES) with its navigation.
 */
export const HANDOFF_PAGES: Record<Exclude<HandoffNext, "checkout">, string> = {
  billing: "/app/sheet/billing",
  chase: "/app/sheet/chase",
  recordings: "/app/sheet/recordings",
};
export const SHEET_FALLBACK_PAGES: Record<Exclude<HandoffNext, "checkout">, string> = {
  billing: "/app/settings/plan",
  chase: "/app/settings/answering#chase",
  recordings: "/app/settings/business#call-recordings",
};
/** /app/sheet/billing and the like: the page it names, else null. */
export function sheetPageOf(pathname: string): Exclude<HandoffNext, "checkout"> | null {
  const page = /^\/app\/sheet\/(billing|chase|recordings)\/?$/.exec(pathname)?.[1];
  return page ? page as Exclude<HandoffNext, "checkout"> : null;
}

export interface HandoffRecord {
  accountId: string;
  tenantId: string;
  next: HandoffNext;
  /** Checkout only: the plan and add-on choice from the card step. */
  plan?: string | null;
  unlimited?: boolean | null;
  expiresAt: string;
}

const keyOf = (token: string): string => createHash("sha256").update(`handoff:${token}`).digest("hex");

export async function createHandoff(store: Store, input: Omit<HandoffRecord, "expiresAt"> & { now: Date }): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const record: HandoffRecord = {
    accountId: input.accountId, tenantId: input.tenantId, next: input.next,
    ...(input.next === "checkout" ? { plan: input.plan ?? null, unlimited: input.unlimited ?? null } : {}),
    expiresAt: new Date(input.now.getTime() + HANDOFF_TTL_MS).toISOString(),
  };
  await store.saveIntegrationSecret(PLATFORM_TENANT_ID, PROVIDER, keyOf(token), JSON.stringify(record));
  return token;
}

/** Spends a handoff: the record if it was good (never twice), else null. */
export async function spendHandoff(store: Store, token: string, now: Date): Promise<HandoffRecord | null> {
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) return null;
  const key = keyOf(token);
  return store.withLock(`handoff:${key}`, async () => {
    const saved = await store.getIntegrationSecret(PLATFORM_TENANT_ID, PROVIDER, key);
    if (!saved) return null;
    await store.deleteIntegrationSecret(PLATFORM_TENANT_ID, PROVIDER, key);
    let record: HandoffRecord;
    try { record = JSON.parse(saved) as HandoffRecord; } catch { return null; }
    if (!HANDOFF_NEXTS.has(record.next) || !(Date.parse(record.expiresAt) > now.getTime())) return null;
    return record;
  });
}

/** The app's state: 32 lowercase hex characters (16 random bytes). Anything else is refused. */
export function isHandoffState(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

export type HandoffKind = "checkout" | "billing";
export type HandoffStatus = "success" | "cancel" | "done";

/**
 * The link that closes the sheet and returns to the app: callotto://checkout/done or callotto://billing/done with
 * the app's own state, and (checkout) the Stripe session to confirm or an app page to go to next.
 */
export function handoffReturn(input: { kind: HandoffKind; status: HandoffStatus; state: string; sessionId?: string | null; to?: string | null }): string {
  const query = new URLSearchParams({ status: input.status, state: input.state });
  if (input.sessionId && /^cs_[A-Za-z0-9_]{1,200}$/.test(input.sessionId)) query.set("session_id", input.sessionId);
  if (input.to && /^\/app(?:[/?#][^\s]*)?$/.test(input.to)) query.set("to", input.to);
  return `callotto://${input.kind}/done?${query.toString()}`;
}

/** The /handoff/done address Stripe (or the app's pages) send the sheet to; {CHECKOUT_SESSION_ID} is Stripe's. */
export function handoffDoneUrl(base: string, kind: HandoffKind, status: HandoffStatus, state: string): string {
  const query = `kind=${kind}&status=${status}&state=${state}`;
  return `${base.replace(/\/$/, "")}/handoff/done?${query}${kind === "checkout" && status === "success" ? "&session_id={CHECKOUT_SESSION_ID}" : ""}`;
}

/**
 * Every page the sheet can show from /handoff and /handoff/done when something goes wrong: what happened and to close
 * it, with no link anywhere (walk 12-03: an error page's "Go to the home page" opened the website inside the sheet).
 */
export function renderHandoffPage(title: string, message: string): string {
  const escape = (text: string) => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Call Otto</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#faf8f1;color:#0b2545;font:500 17px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:24px;box-sizing:border-box}main{max-width:340px;text-align:center}h1{font-size:22px;margin:0 0 8px;text-wrap:balance}p{margin:0;text-wrap:pretty}</style>
</head><body><main><h1>${escape(title)}</h1><p>${escape(message)}</p></main></body></html>`;
}

/** A spent, expired or foreign handoff, or a return link that isn't one. */
export function renderHandoffExpired(): string {
  return renderHandoffPage("This link has expired", "Close this window and tap the button in the Call Otto app again.");
}

/**
 * Checkout couldn't start (Stripe refused, our server failed). It says nothing about a charge: an earlier checkout may
 * have been paid with its webhook still on the way, and this page can't know.
 */
export const HANDOFF_CHECKOUT_FAILED = { title: "Checkout couldn’t open", message: "Close this window and try again from the app." } as const;
/** Billing or an add-on page couldn't open. */
export const HANDOFF_BILLING_FAILED = { title: "This couldn’t open", message: "Nothing was changed. Close this window and try again from the app." } as const;
/** Too many openings from one place in an hour. */
export const HANDOFF_TOO_MANY = { title: "Too many tries", message: "Close this window, wait a few minutes, then try again from the app." } as const;
