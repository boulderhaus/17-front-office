import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { StripeBillingClient } from "../adapters/stripe.js";
import { Chase, readChaseSettings, saveChaseSettings } from "../application/chase.js";
import { CREATOR_ADDON_NOTE, isCreatorStatus, isPaidStatus } from "../domain/billing.js";
import {
  CHASE_ATTEMPT_CHOICES, CHASE_BILLING_KEY, CHASE_REACH_ALLOWED, parseChaseBillingIntent, type ChaseBillingIntent, chasePriceLine, chaseScheduleLine, chaseSettingsFromInput, chaseStateLine,
  type ChaseAttempts, type ChaseItem, type ChaseMode, type ChaseReach,
} from "../domain/chase.js";
import type { CallRecord, OwnerAccount } from "../domain/models.js";
import type { PlanId } from "../domain/plans.js";
import type { Clock, Store } from "../ports.js";
import { HttpError, sendJson } from "./security.js";

/** Why the two text options are switched off on the card (the shop's texting campaign covers owner alerts only). */
export const CHASE_TEXT_NOTE = "Texting callers isn’t part of Call Otto’s approved texting yet, so Otto calls instead.";

/** Settings, the "Chase" card. Only while CHASE_ENABLED; older servers and the flag off leave it out. */
export interface ApiChase {
  /** The switch shows: a Chase price is set for this shop's plan, and its voice is on the lean setup. */
  available: boolean;
  on: boolean;
  reach: ChaseReach;
  /** How many times Otto tries (the owner's only timing choice), the choices, and when Otto tries, in plain words. */
  attempts: ChaseAttempts;
  attemptChoices: ChaseAttempts[];
  schedule: string;
  mode: ChaseMode;
  /** This plan's Chase price, or null when it has none (no switch). */
  priceCents: number | null;
  /** The price in plain words, or null. */
  priceLine: string | null;
  /** Which ways to reach a caller may be picked (only "call" today), and why the others can't. */
  reachAllowed: ChaseReach[];
  textNote: string;
}

/** A call's Chase entry on its card: the missed call's chase, or the chase call's link back. */
export interface ApiChaseEntry {
  state: ChaseItem["status"];
  line: string;
  reason: ChaseItem["reason"];
  outcome: ChaseItem["outcome"];
  attempts: number;
  maxAttempts: number;
  dueAt: string | null;
  /** The answered chase call's own record, to open it. */
  chaseCallId: string | null;
}

export interface ChaseContext {
  store: Store;
  clock: Clock;
  chase: Chase;
  stripe: StripeBillingClient | null;
  /** The plan this shop is on (Solo when unset). */
  planOf: (tenantId: string) => Promise<PlanId>;
  /** The Chase price for a plan in cents, or null when that plan has no Chase price. */
  priceCents: (plan: PlanId) => number | null;
  /** The shop's voice is on the lean setup (Chase calls run on the same assistant). */
  leanVoice: (tenantId: string) => boolean;
  log: (entry: Record<string, unknown>) => void;
}

/** The switch shows for this shop: a Chase price for its plan and the lean voice. */
export async function chaseOffered(context: ChaseContext, tenantId: string): Promise<boolean> {
  return context.priceCents(await context.planOf(tenantId)) !== null && context.leanVoice(tenantId);
}

/** Chase may call for this shop now: offered, and the shop is paying (or trialing). */
export async function chaseActive(context: ChaseContext, tenantId: string): Promise<boolean> {
  return await chaseOffered(context, tenantId) && isPaidStatus((await context.store.getSubscription(tenantId))?.status);
}

export async function chaseCard(context: ChaseContext, tenantId: string): Promise<ApiChase> {
  const [settings, plan] = await Promise.all([readChaseSettings(context.store, tenantId), context.planOf(tenantId)]);
  const priceCents = context.priceCents(plan);
  return {
    available: await chaseOffered(context, tenantId),
    on: settings.on, reach: settings.reach, attempts: settings.attempts, attemptChoices: [...CHASE_ATTEMPT_CHOICES], schedule: chaseScheduleLine(settings.attempts), mode: settings.mode,
    priceCents, priceLine: priceCents === null ? null : chasePriceLine(priceCents),
    reachAllowed: [...CHASE_REACH_ALLOWED], textNote: CHASE_TEXT_NOTE,
  };
}

export function apiChaseEntry(item: ChaseItem): ApiChaseEntry {
  return {
    state: item.status, line: chaseStateLine(item), reason: item.reason, outcome: item.outcome,
    attempts: item.attempts, maxAttempts: item.maxAttempts, dueAt: item.dueAt, chaseCallId: item.chaseCallId,
  };
}

/** What a call's card shows about Chase: its own chase, the missed call it calls back, and whether to offer the button. */
export async function chaseOnCall(context: ChaseContext, call: CallRecord): Promise<{ chase: ApiChaseEntry | null; chaseOf: string | null; canAskChase: boolean }> {
  const [item, parent] = await Promise.all([context.store.getChase(call.id), context.store.getChaseByChaseCall(call.id)]);
  return {
    chase: item && item.tenantId === call.tenantId ? apiChaseEntry(item) : null,
    chaseOf: parent && parent.tenantId === call.tenantId ? parent.callId : null,
    canAskChase: !item && await context.chase.canAsk(call),
  };
}

/**
 * /api/app/chase (POST: the Settings card) and /api/app/calls/:id/chase (POST: "Have Otto call them back"). True when
 * the request was one of these. Only routed while CHASE_ENABLED.
 */
export async function chaseApi(request: IncomingMessage, response: ServerResponse, url: URL, account: OwnerAccount, readJson: (limit: number) => Promise<unknown>, context: ChaseContext): Promise<boolean> {
  const method = request.method ?? "GET";
  const ask = /^\/api\/app\/calls\/([0-9a-f-]{36})\/chase$/i.exec(url.pathname);
  if (ask?.[1]) {
    if (method !== "POST") throw new HttpError(405, "Method not allowed");
    await readJson(1_000);
    const call = await context.store.getCall(ask[1]);
    if (!call || call.tenantId !== account.tenantId) throw new HttpError(404, "Call not found");
    if (!await chaseActive(context, account.tenantId) || !(await readChaseSettings(context.store, account.tenantId)).on) throw new HttpError(409, "Turn on Chase in Settings first.");
    const result = await context.chase.ownerAsked(account.tenantId, call.id);
    if (typeof result === "string") throw new HttpError(409, result);
    context.log({ level: "info", event: "chase_owner_asked", tenantId: account.tenantId, callId: call.id });
    return sendJson(response, 200, { chase: apiChaseEntry(result) }), true;
  }
  if (url.pathname !== "/api/app/chase") return false;
  if (account.role === "member") throw new HttpError(403, "Only the owner can change Chase");
  if (method !== "POST") throw new HttpError(405, "Method not allowed");
  const body = await readJson(1_000);
  const settings = chaseSettingsFromInput(body && typeof body === "object" ? body as Record<string, unknown> : {});
  if (typeof settings === "string") throw new HttpError(400, settings);
  const tenantId = account.tenantId;
  // Chase is a paid add-on: on, it goes on the Stripe subscription first, then Otto starts calling back. Off, Otto
  // stops first (and hangs up any call back in flight), then it comes off the bill. Changing only the options touches
  // no bill. Both "on" and "off" first settle an earlier add whose answer never came (see chaseBilling).
  await context.store.withLock(`billing:${tenantId}`, async () => {
    const previous = await readChaseSettings(context.store, tenantId);
    const subscription = await context.store.getSubscription(tenantId);
    const subscriptionId = subscription?.providerSubscriptionId ?? null;
    const plan = await context.planOf(tenantId);
    if (settings.on && !previous.on) {
      // Free creator access has no Stripe subscription to add it to: it isn't included (no Stripe call).
      if (isCreatorStatus(subscription?.status)) throw new HttpError(409, CREATOR_ADDON_NOTE);
      if (!await chaseOffered(context, tenantId) || !context.stripe) throw new HttpError(409, "Chase isn’t available on your plan yet.");
      if (!subscriptionId || !isPaidStatus(subscription?.status)) throw new HttpError(402, "Add your card in Plan and billing first, then turn this on.");
      await chaseBilling(context, tenantId, subscriptionId, plan, "on").catch((error: unknown) => {
        context.log({ level: "error", event: "chase_addon_failed", tenantId, error: error instanceof Error ? error.message.slice(0, 200) : "failed" });
        throw new HttpError(502, "That didn’t go through. Try again.");
      });
      await saveChaseSettings(context.store, tenantId, settings);
    } else if (!settings.on) {
      // Off stops Chase first: the setting, then any call back in flight or live is hung up. Then the bill is
      // reconciled on every "off", not only on the switch: a removal that failed before is finished by the next save.
      await saveIntent(context.store, tenantId, { want: "off", create: (await readIntent(context.store, tenantId))?.create ?? null });
      await saveChaseSettings(context.store, tenantId, settings);
      await context.chase.cancel({ tenantId }, "Chase is off").catch((error: unknown) => context.log({ level: "error", event: "chase_cancel_failed", tenantId, error: error instanceof Error ? error.message.slice(0, 200) : "failed" }));
      if (subscriptionId && context.stripe) {
        await chaseBilling(context, tenantId, subscriptionId, plan, "off").catch((error: unknown) => {
          context.log({ level: "error", event: "chase_addon_removal_failed", tenantId, error: error instanceof Error ? error.message.slice(0, 200) : "failed" });
          throw new HttpError(502, "Chase is off. Taking it off your bill didn’t go through. Try again.");
        });
      }
    } else {
      await saveChaseSettings(context.store, tenantId, settings);
    }
  });
  context.log({ level: "info", event: "chase_settings_saved", tenantId, on: settings.on, mode: settings.mode, attempts: settings.attempts });
  return sendJson(response, 200, { chase: await chaseCard(context, tenantId) }), true;
}

async function readIntent(store: ChaseContext["store"], tenantId: string): Promise<ChaseBillingIntent | null> {
  return parseChaseBillingIntent(await store.getIntegrationSecret(tenantId, "chase", CHASE_BILLING_KEY));
}

async function saveIntent(store: ChaseContext["store"], tenantId: string, intent: ChaseBillingIntent): Promise<void> {
  await store.saveIntegrationSecret(tenantId, "chase", CHASE_BILLING_KEY, JSON.stringify(intent));
}

/**
 * Bring the Stripe bill to the owner's last request ("on": exactly one Chase item; "off": none), under the shop's
 * billing lock. The request is saved first. An earlier add whose answer never came is settled before anything else
 * (replayed with its own key, so it happens exactly once; a replay while the first is still in flight throws, and the
 * add stays recorded for the next try). A new add is recorded (fresh key, price) before Stripe is asked. The record
 * is cleared only once Stripe has confirmed the final state. Throws when that can't be confirmed now.
 */
async function chaseBilling(context: ChaseContext, tenantId: string, subscriptionId: string, plan: PlanId, want: "on" | "off"): Promise<void> {
  const stripe = context.stripe!;
  const pending = (await readIntent(context.store, tenantId))?.create ?? null;
  await saveIntent(context.store, tenantId, { want, create: pending });
  if (pending) {
    await stripe.settleChaseCreate(subscriptionId, pending);
    await saveIntent(context.store, tenantId, { want, create: null });
  }
  if (want === "off") {
    await stripe.setChaseAddOn(subscriptionId, plan, false);
  } else {
    await stripe.setChaseAddOn(subscriptionId, plan, true, {
      idempotencyKey: `chase-on:${tenantId}:${randomUUID()}`,
      beforeCreate: (create) => saveIntent(context.store, tenantId, { want, create }),
    });
  }
  await saveIntent(context.store, tenantId, { want, create: null });
}

/**
 * Stripe's subscription webhook, after the plan sync. Stripe dropping the Chase item (the billing portal, a plan
 * without Chase) turns Chase off and hangs up any call back in flight. A Chase item while the owner's last request was
 * "off" (an add that landed late) is taken off again. And one that landed for an "on" that failed waiting on it turns
 * Chase on, as the owner last asked. A Chase item we never asked for (no billing record) is left alone.
 */
export async function syncChaseFromStripe(context: ChaseContext, tenantId: string, priceIds: string[], subscriptionId?: string | null): Promise<void> {
  const prices = context.stripe?.chasePrices() ?? [];
  if (prices.length === 0) return;
  const billed = prices.some((price) => priceIds.includes(price));
  const settings = await readChaseSettings(context.store, tenantId);
  const intent = await readIntent(context.store, tenantId);
  if (!billed) {
    if (!settings.on || intent?.create) return;
    await saveChaseSettings(context.store, tenantId, { ...settings, on: false });
    await context.chase.cancel({ tenantId }, "Chase is off").catch(() => undefined);
    context.log({ level: "info", event: "chase_off_from_stripe", tenantId });
    return;
  }
  if (!intent || !subscriptionId) return;
  await context.store.withLock(`billing:${tenantId}`, async () => {
    const current = await readIntent(context.store, tenantId);
    const now = await readChaseSettings(context.store, tenantId);
    if (current?.want === "off" && !now.on) {
      await chaseBilling(context, tenantId, subscriptionId, await context.planOf(tenantId), "off")
        .then(() => context.log({ level: "info", event: "chase_late_add_removed", tenantId }))
        .catch((error: unknown) => context.log({ level: "warn", event: "chase_late_add_unsettled", tenantId, error: error instanceof Error ? error.message.slice(0, 200) : "failed" }));
    } else if (current?.want === "on" && !now.on && await chaseActive(context, tenantId)) {
      await saveIntent(context.store, tenantId, { want: "on", create: null });
      await saveChaseSettings(context.store, tenantId, { ...now, on: true });
      context.log({ level: "info", event: "chase_on_from_stripe", tenantId });
    }
  });
}
