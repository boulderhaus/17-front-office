import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { recordingsCardShown, recordingsSwitchDisabled } from "../web/src/lib/recordings.js";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { StripeBillingClient } from "../src/adapters/stripe.js";
import { DataDeletionService } from "../src/application/data-deletion.js";
import { CallService } from "../src/application/call-service.js";
import { recordingLink, registerPotentialRecording } from "../src/application/call-recovery.js";
import { runRetentionCycle } from "../src/application/retention.js";
import { loadEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { CallRecord } from "../src/domain/models.js";
import { renderMarketing } from "../src/admin/marketing.js";
import { renderPrivacy } from "../src/admin/render.js";
import { createRequestHandler } from "../src/http/app.js";
import { mintOwnerSession, ownerSessionCookie } from "../src/security/owner-auth.js";
import { greetingWithNotice, RECORDINGS_DEFAULT_CENTS, recordingsPriceIds } from "../src/domain/recordings.js";
import { buildLeanAssistantPayload, leanVoiceSettings } from "../src/voice/lean-voice.js";
import { buildTelnyxAssistantUpdate, buildTelnyxGreeting } from "../src/voice/system-prompt.js";

// Synthetic ids and 555-01xx numbers only; no real Stripe or Telnyx call is made.
const now = new Date("2026-12-02T15:00:00.000Z");
const SESSION_KEY = "session-signing-key-abcdefghijklmnopqrstuvwxyz";

/** A fake Stripe: one subscription with the plan item and (optionally) the retired boost's item. */
function fakeStripe(options: { boost?: boolean } = {}) {
  const items: Array<{ id: string; price: { id: string }; metadata?: Record<string, string> }> = [{ id: "si_plan", price: { id: "price_solo_synthetic" } }, ...(options.boost ? [{ id: "si_boost", price: { id: "price_boost_synthetic" } }] : [])];
  const requests: Array<{ method: string; path: string; body: string; key: string | null }> = [];
  // "timeout-landed": the create times out but Stripe made the item; "timeout-later": it times out and the item lands
  // only later (landLater); null: answers at once.
  const control: { create: null | "timeout-landed" | "timeout-later"; pendingPrice: string | null; telnyxOk: boolean; telnyxPushes: number; onPush: (() => void) | null; moveFails: boolean } = { create: null, pendingPrice: null, telnyxOk: true, telnyxPushes: 0, onPush: null, moveFails: false };
  const bodiesByKey = new Map<string, string>();
  const byKey = new Map<string, string>();
  let made = 0;
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.telnyx.com/v2/ai/assistants/")) {
      if ((init?.method ?? "GET") === "POST") { control.telnyxPushes += 1; const hook = control.onPush; control.onPush = null; hook?.(); await new Promise((resolve) => setTimeout(resolve, 30)); }
      return control.telnyxOk ? Response.json({ data: { id: "assistant-synthetic" } }) : Response.json({ errors: [{ detail: "busy" }] }, { status: 503 });
    }
    if (!url.startsWith("https://api.stripe.com/v1/")) return new Response("{}", { status: 404 });
    const path = url.slice("https://api.stripe.com/v1/".length);
    const method = init?.method ?? "GET";
    const key = (init?.headers as Record<string, string> | undefined)?.["idempotency-key"] ?? null;
    requests.push({ method, path, body: String(init?.body ?? ""), key });
    if (key) {
      const seen = bodiesByKey.get(key);
      if (seen !== undefined && seen !== `${path}|${String(init?.body ?? "")}`) return Response.json({ error: { message: "Keys for idempotent requests can only be used with the same parameters" } }, { status: 400 });
      bodiesByKey.set(key, `${path}|${String(init?.body ?? "")}`);
    }
    if (method === "GET" && path.startsWith("subscriptions/sub_synthetic")) return Response.json({ id: "sub_synthetic", items: { data: items } });
    if (method === "POST" && path === "subscription_items") {
      const price = new URLSearchParams(String(init?.body)).get("price")!;
      // Stripe's idempotency: the same key never makes a second item.
      if (key && byKey.has(key)) return Response.json({ id: byKey.get(key) });
      const id = `si_recordings_${++made}`;
      if (key) byKey.set(key, id);
      if (control.create === "timeout-later") { control.pendingPrice = price; throw new Error("The operation was aborted due to timeout"); }
      items.push({ id, price: { id: price }, metadata: { otto_addon: new URLSearchParams(String(init?.body)).get("metadata[otto_addon]") ?? "" } });
      if (control.create === "timeout-landed") throw new Error("The operation was aborted due to timeout");
      return Response.json({ id });
    }
    if (method === "POST" && path.startsWith("subscription_items/")) {
      if (control.moveFails) return Response.json({ error: { message: "busy" } }, { status: 500 });
      const id = decodeURIComponent(path.slice("subscription_items/".length));
      const item = items.find((entry) => entry.id === id)!;
      item.price = { id: new URLSearchParams(String(init?.body)).get("price")! };
      return Response.json({ id });
    }
    if (method === "DELETE" && path.startsWith("subscription_items/")) {
      const id = decodeURIComponent(path.slice("subscription_items/".length));
      items.splice(items.findIndex((item) => item.id === id), 1);
      return Response.json({ id, deleted: true });
    }
    return Response.json({ error: { message: "unexpected" } }, { status: 400 });
  }) as typeof fetch;
  const landLater = () => { if (control.pendingPrice) items.push({ id: `si_recordings_late`, price: { id: control.pendingPrice } }); control.pendingPrice = null; };
  return { fetcher, items, requests, control, landLater };
}

function call(tenantId: string, daysAgo: number, recorded: boolean): CallRecord {
  const id = randomUUID();
  const at = new Date(now.getTime() - daysAgo * 86_400_000).toISOString();
  return {
    id, tenantId, providerCallId: `v3:${id}`, fromNumber: "+15555550142", fromNumberVerified: true, startedAt: at, endedAt: at, durationSeconds: 60,
    fields: { callerName: "Casey Example", companyName: null, callbackNumber: "+15555550142", address: null, serviceCategory: null, serviceCategoryConfidence: 0, problemDescription: "No heat", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9 },
    emergency: null, outcome: "pending_confirmation", transcript: "Caller: No heat.", recordingUrl: recorded ? `https://front-office.example/app/provider/telnyx/recordings/v3%3A${id}` : null,
    consentState: "unknown", billingDisposition: "billable", qualityFlags: [], createdAt: at, updatedAt: at,
  };
}
describe("call recordings add-on: Stripe", () => {
  it("adds and removes its own item, never touching the plan or the old boost", async () => {
    const stripe = fakeStripe({ boost: true });
    const client = new StripeBillingClient("sk_test_synthetic_key_0000", { base: "price_solo_synthetic", unlimited: { solo: "price_boost_synthetic" }, recordings: { solo: "price_recordings_synthetic" } }, stripe.fetcher);
    expect(await client.setRecordingsAddOn("sub_synthetic", true, "k1", "solo")).toEqual({ changed: true });
    expect(await client.setRecordingsAddOn("sub_synthetic", true, "k1", "solo")).toEqual({ changed: false });
    expect(stripe.items.map((item) => item.id)).toEqual(["si_plan", "si_boost", "si_recordings_1"]);
    // Marked as ours, so it is found at any price later.
    expect(stripe.items[2]!.metadata).toEqual({ otto_addon: "recordings" });
    const added = stripe.requests.find((request) => request.path === "subscription_items")!;
    expect(new URLSearchParams(added.body).get("price")).toBe("price_recordings_synthetic");
    expect(await client.setRecordingsAddOn("sub_synthetic", false, "k2", "solo")).toEqual({ changed: true });
    expect(await client.setRecordingsAddOn("sub_synthetic", false, "k2", "solo")).toEqual({ changed: false });
    expect(stripe.items.map((item) => item.id)).toEqual(["si_plan", "si_boost"]);
    // Nothing else was written: only the recordings item was added and removed.
    expect(stripe.requests.filter((request) => request.method !== "GET").map((request) => `${request.method} ${request.path}`)).toEqual(["POST subscription_items", "DELETE subscription_items/si_recordings_1"]);
    // Every write carries an idempotency key.
    expect(stripe.requests.filter((request) => request.method !== "GET").map((request) => request.key)).toEqual(["recordings-on:k1", "recordings-off:k2:si_recordings_1"]);
    // Not sold here: refuses rather than guessing a price.
    await expect(new StripeBillingClient("sk_test_synthetic_key_0000", { base: "price_solo_synthetic" }, stripe.fetcher).setRecordingsAddOn("sub_synthetic", true, "k1", "solo")).rejects.toThrow("not configured");
  });
});

describe("call recordings add-on: our items, at any price", () => {
  it("finds an item by its marker at a price no longer sold, never duplicates it, and Off removes it with no price configured", async () => {
    const stripe = fakeStripe({ boost: true });
    stripe.items.push({ id: "si_legacy", price: { id: "price_old_recordings" }, metadata: { otto_addon: "recordings" } });
    const sold = new StripeBillingClient("sk_test_synthetic_key_0000", { base: "price_solo_synthetic", unlimited: { solo: "price_boost_synthetic" }, recordings: { solo: "price_rs" } }, stripe.fetcher);
    expect(await sold.recordingsItems("sub_synthetic")).toEqual([{ id: "si_legacy", price: "price_old_recordings" }]);
    // On: the legacy item moves to today's price; no second item.
    await sold.setRecordingsAddOn("sub_synthetic", true, "op1", "solo");
    expect(stripe.items.filter((item) => item.id !== "si_plan" && item.id !== "si_boost").map((item) => [item.id, item.price.id])).toEqual([["si_legacy", "price_rs"]]);
    // Off with no recordings price configured at all: still removed.
    const unsold = new StripeBillingClient("sk_test_synthetic_key_0000", { base: "price_solo_synthetic", unlimited: { solo: "price_boost_synthetic" } }, stripe.fetcher);
    expect(await unsold.setRecordingsAddOn("sub_synthetic", false, "op2", "solo")).toEqual({ changed: true });
    expect(stripe.items.map((item) => item.id)).toEqual(["si_plan", "si_boost"]);
  });
});

describe("call recordings add-on: priced by plan tier", () => {
  it("maps each tier to its own price, Solo falling back to the single price, Pro following Solo", () => {
    expect(recordingsPriceIds({ STRIPE_PRICE_ID_RECORDINGS: "price_flat" })).toEqual({ solo: "price_flat", pro: "price_flat" });
    expect(recordingsPriceIds({ STRIPE_PRICE_ID_RECORDINGS: "price_flat", STRIPE_PRICE_ID_RECORDINGS_SOLO: "price_s", STRIPE_PRICE_ID_RECORDINGS_TEAM: "price_t", STRIPE_PRICE_ID_RECORDINGS_FLEET: "price_f" }))
      .toEqual({ solo: "price_s", pro: "price_s", team: "price_t", fleet: "price_f" });
    expect(recordingsPriceIds({})).toEqual({});
    expect(RECORDINGS_DEFAULT_CENTS).toEqual({ solo: 2_000, pro: 2_000, team: 4_000, fleet: 6_000 });
  });

  it("moves the item to the new tier's price, touching nothing else", async () => {
    const stripe = fakeStripe({ boost: true });
    const client = new StripeBillingClient("sk_test_synthetic_key_0000", { base: "price_solo_synthetic", recordings: { solo: "price_rs", team: "price_rt", fleet: "price_rf" } }, stripe.fetcher);
    await client.setRecordingsAddOn("sub_synthetic", true, "a", "solo");
    expect(await client.setRecordingsAddOn("sub_synthetic", true, "b", "team")).toEqual({ changed: true });
    expect(stripe.items.map((item) => [item.id, item.price.id])).toEqual([["si_plan", "price_solo_synthetic"], ["si_boost", "price_boost_synthetic"], ["si_recordings_1", "price_rt"]]);
    const moved = stripe.requests.find((request) => request.method === "POST" && request.path === "subscription_items/si_recordings_1")!;
    expect(moved.key).toBe("recordings-tier:b:si_recordings_1");
    // Off removes it at any tier.
    expect(await client.setRecordingsAddOn("sub_synthetic", false, "c", "fleet")).toEqual({ changed: true });
    expect(stripe.items.map((item) => item.id)).toEqual(["si_plan", "si_boost"]);
  });
});

describe("call recordings add-on: a plan change's one total", () => {
  it("previews and makes the plan change with the recordings item's move to the new tier, in one Stripe call", async () => {
    const items = [{ id: "si_plan", price: { id: "price_solo_synthetic" } }, { id: "si_boost", price: { id: "price_boost_solo" } }, { id: "si_rec", price: { id: "price_rs" } }];
    const posts: Array<{ path: string; body: URLSearchParams }> = [];
    const fetcher = (async (input: string | URL, init?: RequestInit) => {
      const path = String(input).slice("https://api.stripe.com/v1/".length);
      if ((init?.method ?? "GET") === "GET") return Response.json({ id: "sub_synthetic", items: { data: items } });
      const body = new URLSearchParams(String(init?.body));
      posts.push({ path, body });
      if (path === "invoices/create_preview") return Response.json({ lines: { data: [{ amount: 9_000, proration: true }, { amount: 2_000, proration: true }] }, starting_balance: 0 });
      return Response.json({ id: "sub_synthetic", items: { data: items } });
    }) as typeof fetch;
    const client = new StripeBillingClient("sk_test_synthetic_key_0000", { base: "price_solo_synthetic", team: "price_team_synthetic", unlimited: { solo: "price_boost_solo", team: "price_boost_team" }, recordings: { solo: "price_rs", team: "price_rt" } }, fetcher);
    const quote = await client.previewChange("sub_synthetic", "team", { unlimited: true, prorationDate: 1_796_223_600 });
    expect(quote.chargeCents).toBe(11_000);
    const changes = (body: URLSearchParams, prefix: string) => [0, 1, 2].map((index) => [body.get(`${prefix}[${index}][id]`), body.get(`${prefix}[${index}][price]`)]);
    expect(changes(posts[0]!.body, "subscription_details[items]")).toEqual([["si_plan", "price_team_synthetic"], ["si_boost", "price_boost_team"], ["si_rec", "price_rt"]]);
    await client.changePlan("sub_synthetic", "team", { unlimited: true, prorationDate: 1_796_223_600 });
    expect(posts[1]!.path).toBe("subscriptions/sub_synthetic");
    expect(changes(posts[1]!.body, "items")).toEqual([["si_plan", "price_team_synthetic"], ["si_boost", "price_boost_team"], ["si_rec", "price_rt"]]);
  });
});

describe("call recordings add-on: Settings", () => {
  let server: Server | null = null;
  afterEach(async () => { if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); server = null; });

  async function shop(options: { recordingsPrice?: boolean; subscribed?: boolean; telnyx?: boolean } = {}) {
    const stripe = fakeStripe({ boost: true });
    const clock = { ms: now.getTime(), now: () => new Date(clock.ms) };
    const env = loadEnvironment({
      NODE_ENV: "production", DEMO_MODE: "false", PUBLIC_BASE_URL: "https://front-office.example",
      ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", SESSION_SIGNING_KEY: SESSION_KEY,
      DATABASE_URL: "postgresql://synthetic", DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
      STRIPE_SECRET_KEY: "sk_test_synthetic_key_0000", STRIPE_WEBHOOK_SECRET: "whsec_synthetic_secret_0000", STRIPE_PRICE_ID_SOLO: "price_solo_synthetic",
      STRIPE_PRICE_ID_UNLIMITED_SOLO: "price_boost_synthetic",
      ...(options.recordingsPrice === false ? {} : { STRIPE_PRICE_ID_RECORDINGS: "price_recordings_synthetic", STRIPE_PRICE_ID_RECORDINGS_TEAM: "price_recordings_team_synthetic", STRIPE_PRICE_ID_RECORDINGS_FLEET: "price_recordings_fleet_synthetic" }),
      STRIPE_PRICE_ID_TEAM: "price_team_synthetic", STRIPE_PRICE_ID_FLEET: "price_fleet_synthetic",
      ...(options.telnyx ? { TELNYX_API_KEY: "KEY_synthetic" } : {}),
    });
    const store = new InMemoryStore();
    const tenantId = `shop_${randomUUID()}`;
    const account = { id: randomUUID(), tenantId, email: "owner@example.test", displayName: "Sam Owner", passwordHash: "synthetic", role: "owner" as const, status: "active" as const, createdAt: now.toISOString(), updatedAt: now.toISOString() };
    await store.createOwnerWorkspace({ account, config: { ...createDemoConfig(tenantId), unlimitedCalls: true }, ownerPhone: "+15555550100" });
    if (options.subscribed !== false) {
      await store.saveSubscription({ tenantId, providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", status: "active", currentPeriodEnd: "2026-12-30T00:00:00.000Z", providerEventCreatedAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString() });
    }
    if (options.telnyx) await store.saveProviderRoute({ provider: "telnyx", externalId: "assistant-synthetic", tenantId, createdAt: now.toISOString(), updatedAt: now.toISOString() });
    const handler = createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined, fetcher: stripe.fetcher });
    server = createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    const base = `http://127.0.0.1:${address.port}`;
    const cookie = ownerSessionCookie(mintOwnerSession(account, SESSION_KEY, now.getTime()), false).split(";")[0]!;
    const settings = async () => await (await fetch(`${base}/api/app/settings`, { headers: { cookie } })).json() as { csrf: string; recordings: { available: boolean; on: boolean; priceCents: number; keepDays: number } };
    const csrf = (await settings()).csrf;
    const toggle = (on: boolean) => fetch(`${base}/api/app/recordings`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ on }) });
    return { store, tenantId, stripe, settings, toggle, base, cookie, handler, clock };
  }

  it("is off by default; on adds the add-on then records; off stops recording then removes it; the boost is untouched", async () => {
    const { store, tenantId, stripe, settings, toggle } = await shop();
    expect((await settings()).recordings).toEqual({ available: true, on: false, priceCents: 2_000, keepDays: 90 });
    expect((await store.getConfig(tenantId)).callRecordings).toBe(false);
    expect(await (await toggle(true)).json()).toMatchObject({ recordings: { on: true } });
    expect((await store.getConfig(tenantId)).callRecordings).toBe(true);
    expect(stripe.items.map((item) => item.id)).toEqual(["si_plan", "si_boost", "si_recordings_1"]);
    // A settings save never changes it (it isn't in the form).
    expect((await store.getConfig(tenantId)).unlimitedCalls).toBe(true);
    expect(await (await toggle(false)).json()).toMatchObject({ recordings: { on: false } });
    expect((await store.getConfig(tenantId)).callRecordings).toBe(false);
    expect(stripe.items.map((item) => item.id)).toEqual(["si_plan", "si_boost"]);
    expect((await store.getConfig(tenantId)).unlimitedCalls).toBe(true);
  });

  it("bills at the shop's tier, shows that tier's price, and moves the item when the plan changes tier", async () => {
    const { store, tenantId, stripe, settings, toggle, clock } = await shop();
    expect((await settings()).recordings.priceCents).toBe(2_000);
    expect((await toggle(true)).status).toBe(200);
    expect(stripe.items.filter((item) => item.price.id.startsWith("price_recordings")).map((item) => item.price.id)).toEqual(["price_recordings_synthetic"]);
    // The plan moves to Team (a plan change or the billing portal): the next settle moves the item to Team's price.
    await store.saveConfig({ ...(await store.getConfig(tenantId)), planId: "team" });
    clock.ms += 2 * 60_000;
    const after = await settings();
    expect(after.recordings).toMatchObject({ on: true, priceCents: 4_000 });
    expect(stripe.items.filter((item) => item.price.id.startsWith("price_recordings")).map((item) => item.price.id)).toEqual(["price_recordings_team_synthetic"]);
    expect(stripe.items.filter((item) => item.price.id.startsWith("price_recordings"))).toHaveLength(1);
    // Back to Solo and to Team again: every move has its own idempotency key (never a replay of the first).
    for (const planId of ["solo", "team"] as const) {
      await store.saveConfig({ ...(await store.getConfig(tenantId)), planId });
      clock.ms += 2 * 60_000;
      await settings();
    }
    const moveKeys = stripe.requests.filter((request) => request.method === "POST" && request.path.startsWith("subscription_items/")).map((request) => request.key);
    expect(moveKeys).toHaveLength(3);
    expect(new Set(moveKeys).size).toBe(3);
    expect(stripe.items.filter((item) => item.price.id.startsWith("price_recordings")).map((item) => item.price.id)).toEqual(["price_recordings_team_synthetic"]);
    // Fleet shows $60 by default.
    await store.saveConfig({ ...(await store.getConfig(tenantId)), planId: "fleet" });
    clock.ms += 2 * 60_000;
    expect((await settings()).recordings.priceCents).toBe(6_000);
    expect(stripe.items.filter((item) => item.price.id.startsWith("price_recordings")).map((item) => item.price.id)).toEqual(["price_recordings_fleet_synthetic"]);
  });

  it("never reuses an unfinished operation's key for another target (an outside move to Fleet mid-retry)", async () => {
    const { store, tenantId, stripe, settings, toggle, clock } = await shop();
    expect((await toggle(true)).status).toBe(200);
    // Moving to Team fails both tries: that operation stays unfinished, keyed to Team's price.
    stripe.control.moveFails = true;
    await store.saveConfig({ ...(await store.getConfig(tenantId)), planId: "team" });
    clock.ms += 2 * 60_000;
    await settings();
    expect(stripe.items.find((item) => item.id.startsWith("si_recordings"))!.price.id).toBe("price_recordings_synthetic");
    // Then the plan moves to Fleet outside the app: a new operation, never Team's key with Fleet's price.
    stripe.control.moveFails = false;
    await store.saveConfig({ ...(await store.getConfig(tenantId)), planId: "fleet" });
    clock.ms += 2 * 60_000;
    await settings();
    expect(stripe.items.find((item) => item.id.startsWith("si_recordings"))!.price.id).toBe("price_recordings_fleet_synthetic");
    const moves = stripe.requests.filter((request) => request.method === "POST" && request.path.startsWith("subscription_items/"));
    const teamKeys = new Set(moves.filter((request) => request.body.includes("price_recordings_team_synthetic")).map((request) => request.key));
    const fleetKeys = moves.filter((request) => request.body.includes("price_recordings_fleet_synthetic")).map((request) => request.key);
    expect(fleetKeys.length).toBeGreaterThan(0);
    for (const key of fleetKeys) expect(teamKeys.has(key)).toBe(false);
  });

  it("never prices a plan change by estimate while recordings are on (the estimate can't include them)", async () => {
    const { store, tenantId, toggle, base, cookie } = await shop();
    const { csrf } = await (await fetch(`${base}/api/app/settings`, { headers: { cookie } })).json() as { csrf: string };
    const preview = () => fetch(`${base}/api/app/billing/preview`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ plan: "team", unlimited: false }) });
    // Stripe's preview fails (the fake answers 400). Recordings off: the plan-only estimate is shown, as before.
    await store.saveConfig({ ...(await store.getConfig(tenantId)), unlimitedCalls: false });
    const estimated = await preview();
    expect(estimated.status).toBe(200);
    expect(await estimated.json()).toMatchObject({ estimated: true });
    // Recordings on: no estimate, nothing to confirm or charge.
    expect((await toggle(true)).status).toBe(200);
    const refused = await preview();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: expect.stringContaining("Nothing was charged") });
  });

  it("allows Off on a tier with no recordings price, removing the item", async () => {
    const { store, tenantId, stripe, toggle } = await shop();
    expect((await toggle(true)).status).toBe(200);
    // The shop is now on a tier whose recordings price isn't configured here (or no longer is).
    await store.saveConfig({ ...(await store.getConfig(tenantId)), planId: "pro" });
    stripe.items.find((item) => item.id.startsWith("si_recordings"))!.price = { id: "price_unknown_tier" };
    expect((await toggle(false)).status).toBe(200);
    expect(stripe.items.filter((item) => item.id.startsWith("si_recordings"))).toHaveLength(0);
    expect((await store.getConfig(tenantId)).callRecordings).toBe(false);
  });

  it("never saves an older snapshot over a settings save made while the line was updating", async () => {
    const { store, tenantId, stripe, toggle, base, cookie } = await shop({ telnyx: true });
    const { csrf, values } = await (await fetch(`${base}/api/app/settings`, { headers: { cookie } })).json() as { csrf: string; values: Record<string, unknown> };
    let save: Promise<Response> | null = null;
    // While Otto pushes the recordings change to the line, the owner saves a new greeting in another tab.
    stripe.control.onPush = () => { save = fetch(`${base}/api/app/settings`, { method: "PUT", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ ...values, greeting: "Thanks for calling, this is the new greeting." }) }); };
    expect((await toggle(true)).status).toBe(200);
    expect((await save!)!.status).toBe(200);
    const config = await store.getConfig(tenantId);
    expect(config.greeting).toBe("Thanks for calling, this is the new greeting.");
    expect(config).toMatchObject({ callRecordings: true, callRecordingsSyncPending: false });
  });

  it("settles a timed-out add: one that went through counts; one that lands after Off is removed on the next load", async () => {
    const { store, tenantId, stripe, settings, toggle, clock } = await shop();
    // The create times out but Stripe made it: Stripe is read again, and it is on.
    stripe.control.create = "timeout-landed";
    expect((await toggle(true)).status).toBe(200);
    expect((await store.getConfig(tenantId)).callRecordings).toBe(true);
    expect(stripe.items.filter((item) => item.price.id === "price_recordings_synthetic")).toHaveLength(1);
    expect((await toggle(false)).status).toBe(200);
    // The create times out and the item only lands later: "not added", recording stays off.
    stripe.control.create = "timeout-later";
    const late = await toggle(true);
    expect(late.status).toBe(502);
    expect((await store.getConfig(tenantId)).callRecordings).toBe(false);
    stripe.landLater();
    expect(stripe.items.filter((item) => item.price.id === "price_recordings_synthetic")).toHaveLength(1);
    // The next settings load sees a billable item with recordings off and removes it.
    clock.ms += 2 * 60_000;
    await settings();
    expect(stripe.items.filter((item) => item.price.id === "price_recordings_synthetic")).toHaveLength(0);
    expect((await store.getConfig(tenantId)).callRecordings).toBe(false);
  });

  it("never reports Off as done while the phone line still records, and keeps saying so until it is", async () => {
    const { store, tenantId, stripe, toggle, settings, clock } = await shop({ telnyx: true });
    expect((await toggle(true)).status).toBe(200);
    expect(await store.getConfig(tenantId)).toMatchObject({ callRecordings: true, callRecordingsSyncPending: false });
    // The assistant update fails: not "saved", the greeting still discloses, and the change is pending.
    stripe.control.telnyxOk = false;
    const off = await toggle(false);
    expect(off.status).toBe(502);
    expect(await off.json()).toMatchObject({ error: expect.stringContaining("callers still hear that calls are recorded") });
    const pending = await store.getConfig(tenantId);
    expect(pending).toMatchObject({ callRecordings: false, callRecordingsSyncPending: true });
    expect(buildTelnyxGreeting(pending)).toContain(", calls are recorded");
    // Off on the bill all the same.
    expect(stripe.items.filter((item) => item.price.id === "price_recordings_synthetic")).toHaveLength(0);
    // A retry with the switch already off still pushes (nothing is skipped because the config "matches").
    const pushes = stripe.control.telnyxPushes;
    expect((await toggle(false)).status).toBe(502);
    expect(stripe.control.telnyxPushes).toBeGreaterThan(pushes);
    // No timer: the next settings load pushes it once the line answers; then the greeting is the shop's own again.
    stripe.control.telnyxOk = true;
    clock.ms += 2 * 60_000;
    await settings();
    const done = await store.getConfig(tenantId);
    expect(done).toMatchObject({ callRecordings: false, callRecordingsSyncPending: false });
    expect(buildTelnyxGreeting(done)).toBe(done.greeting.trim());
  });

  it("is not offered or sold while its price is unset, and needs a paying plan to turn on", async () => {
    const unpriced = await shop({ recordingsPrice: false });
    expect((await unpriced.settings()).recordings.available).toBe(false);
    expect((await unpriced.toggle(true)).status).toBe(409);
    expect(unpriced.stripe.requests).toHaveLength(0);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    const unpaid = await shop({ subscribed: false });
    const refused = await unpaid.toggle(true);
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({ error: "Add your card in Plan and billing first, then turn this on." });
    expect((await unpaid.store.getConfig(unpaid.tenantId)).callRecordings).toBe(false);
  });

  it("serves a recording only to the signed-in owner of that shop", async () => {
    const { base } = await shop();
    const anonymous = await fetch(`${base}/app/provider/telnyx/recordings/v3%3Asynthetic?stream=1`, { redirect: "manual" });
    expect(anonymous.status).not.toBe(200);
    expect(anonymous.headers.get("content-type") ?? "").not.toMatch(/^audio\//);
  });
});

describe("call recordings add-on: keeping and deleting", () => {


  it("deletes recordings after 90 days and keeps the call and its transcript; a failed delete waits a day", async () => {
    const store = new InMemoryStore();
    // A live shop (an owner account): its calls are kept for good, only the recordings expire.
    await store.createOwnerWorkspace({ account: { id: randomUUID(), tenantId: "shop", email: "owner@example.test", displayName: "Sam Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() }, config: createDemoConfig("shop"), ownerPhone: "+15555550100" });
    const old = call("shop", 91, true);
    const recent = call("shop", 89, true);
    const stuck = call("shop", 120, true);
    for (const item of [old, recent, stuck]) await store.saveCall(item);
    const deleted: string[] = [];
    const deletion = new DataDeletionService(store, { deleteForCall: async (providerCallId) => { if (providerCallId === stuck.providerCallId) throw new Error("provider busy"); deleted.push(providerCallId); } });
    const result = await runRetentionCycle(store, now, deletion);
    expect(result.purgedRecordings).toBe(1);
    expect(deleted).toEqual([old.providerCallId]);
    expect(await store.getCall(old.id)).toMatchObject({ recordingUrl: null, transcript: "Caller: No heat." });
    expect((await store.getCall(recent.id))!.recordingUrl).not.toBeNull();
    // The stuck one is retried after a day, not every hour.
    expect((await runRetentionCycle(store, new Date(now.getTime() + 60 * 60_000), deletion)).purgedRecordings).toBe(0);
    expect(deleted).toEqual([old.providerCallId]);
  });

  it("deletes a call's recording with the call", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig("shop"));
    const recorded = call("shop", 1, true);
    await store.saveCall(recorded);
    const deleted: string[] = [];
    await new DataDeletionService(store, { deleteForCall: async (id) => { deleted.push(id); } }).deleteCall("shop", recorded.id);
    expect(deleted).toEqual([recorded.providerCallId]);
    expect(await store.getCall(recorded.id)).toBeNull();
  });
});

describe("call recordings add-on: audio is tracked apart from its link", () => {
  function fakeRecordings() {
    const audio = new Set<string>();
    const control = { failDelete: 0, failLookup: false };
    const port = {
      deleteForCall: async (id: string) => { if (control.failDelete > 0) { control.failDelete -= 1; throw new Error("Telnyx busy"); } audio.delete(id); },
      getDownloadUrl: async (id: string) => { if (control.failLookup) throw new Error("lookup failed"); return audio.has(id) ? "https://recordings.example/synthetic.mp3" : null; },
    };
    return { audio, control, port };
  }
  async function shopWith(callRecordings: boolean) {
    const store = new InMemoryStore();
    await store.createOwnerWorkspace({ account: { id: randomUUID(), tenantId: "shop", email: "owner@example.test", displayName: "Sam Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() }, config: { ...createDemoConfig("shop"), callRecordings }, ownerPhone: "+15555550100" });
    return store;
  }

  it("recordings off: a failed delete and a recording that lands late are deleted on later passes, done only when none is left", async () => {
    const store = await shopWith(false);
    const recordings = fakeRecordings();
    const recorded = call("shop", 0, false);
    await store.saveCall(recorded);
    recordings.audio.add(recorded.providerCallId);
    recordings.control.failDelete = 1;
    expect(await recordingLink(store, recordings.port, "https://front-office.example", recorded, { now })).toBeNull();
    // The delete failed (swallowed at the call's end), but the call is tracked.
    expect(recordings.audio.has(recorded.providerCallId)).toBe(true);
    expect(await store.getCallRecordingTrack(recorded.id)).toMatchObject({ state: "open", keepUntil: null });
    const deletion = new DataDeletionService(store, recordings.port);
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
    expect(await deletion.processRecordingTracks(at(16))).toEqual({ done: 0, pending: 1, failed: 0 });
    expect(recordings.audio.has(recorded.providerCallId)).toBe(false);
    // Telnyx finishes a recording late: still open (under an hour), so it is found and deleted.
    recordings.audio.add(recorded.providerCallId);
    expect(await deletion.processRecordingTracks(at(32))).toEqual({ done: 0, pending: 1, failed: 0 });
    expect(recordings.audio.has(recorded.providerCallId)).toBe(false);
    // A failing lookup never counts as "none left".
    recordings.control.failLookup = true;
    expect(await deletion.processRecordingTracks(at(120))).toEqual({ done: 0, pending: 0, failed: 1 });
    recordings.control.failLookup = false;
    expect(await deletion.processRecordingTracks(at(24 * 60))).toEqual({ done: 1, pending: 0, failed: 0 });
    expect(await store.getCallRecordingTrack(recorded.id)).toMatchObject({ state: "done" });
  });

  it("recordings on: a call whose lookup failed is still deleted after 90 days, and its link cleared", async () => {
    const store = await shopWith(true);
    const recordings = fakeRecordings();
    const recorded = call("shop", 0, false);
    await store.saveCall(recorded);
    recordings.audio.add(recorded.providerCallId);
    recordings.control.failLookup = true;
    expect(await recordingLink(store, recordings.port, "https://front-office.example", recorded, { now })).toBeNull();
    recordings.control.failLookup = false;
    const keepUntil = new Date(Date.parse(recorded.startedAt) + 90 * 86_400_000);
    expect(await store.getCallRecordingTrack(recorded.id)).toMatchObject({ state: "open", keepUntil: keepUntil.toISOString() });
    const deletion = new DataDeletionService(store, recordings.port);
    expect(await deletion.processRecordingTracks(new Date(keepUntil.getTime() - 60_000))).toEqual({ done: 0, pending: 0, failed: 0 });
    expect(recordings.audio.has(recorded.providerCallId)).toBe(true);
    expect(await deletion.processRecordingTracks(keepUntil)).toEqual({ done: 1, pending: 0, failed: 0 });
    expect(recordings.audio.has(recorded.providerCallId)).toBe(false);
    // The call's own deletion deletes tracked audio even without a link.
    const other = call("shop", 0, false);
    await store.saveCall(other);
    recordings.audio.add(other.providerCallId);
    await recordingLink(store, recordings.port, "https://front-office.example", other, { now });
    await deletion.deleteCall("shop", other.id);
    expect(recordings.audio.has(other.providerCallId)).toBe(false);
  });
});

describe("call recordings add-on: a failed registration is recovered from the call", () => {
  it("marks a call as maybe recorded in the write that creates it, from the switch at that moment", async () => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig("shop"), callRecordings: true });
    const service = new CallService(store, new InMemoryCalendar(), { now: () => now }, "https://front-office.example");
    const recorded = await service.recordStarted({ eventId: "e1", tenantId: "shop", providerCallId: "v3:on", fromNumber: "+15555550142", startedAt: now.toISOString() });
    expect(recorded).toMatchObject({ recordingExpected: true, recordingRetention: "keep_90d" });
    // An Off change not yet confirmed by the assistant: it may still record, to be deleted at once.
    await store.saveConfig({ ...(await store.getConfig("shop")), callRecordings: false, callRecordingsSyncPending: true });
    const pending = await service.recordStarted({ eventId: "e3", tenantId: "shop", providerCallId: "v3:pending", fromNumber: "+15555550142", startedAt: now.toISOString() });
    expect(pending).toMatchObject({ recordingExpected: true, recordingRetention: "delete_now" });
    await store.saveConfig({ ...(await store.getConfig("shop")), callRecordings: false, callRecordingsSyncPending: false });
    const plain = await service.recordStarted({ eventId: "e2", tenantId: "shop", providerCallId: "v3:off", fromNumber: "+15555550142", startedAt: now.toISOString() });
    expect(plain.recordingExpected).toBeUndefined();
    // Never cleared or changed by a later save (finalizing rewrites the record).
    const { recordingRetention: _dropped, ...rest } = (await store.getCall(recorded.id))!;
    await store.saveCall({ ...rest, recordingExpected: false });
    expect(await store.getCall(recorded.id)).toMatchObject({ recordingExpected: true, recordingRetention: "keep_90d" });
  });

  it("registers calls recorded when they happened, even after the owner turned recordings off, and nothing else", async () => {
    const store = new InMemoryStore();
    await store.createOwnerWorkspace({ account: { id: randomUUID(), tenantId: "shop", email: "shop@example.test", displayName: "Sam Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() }, config: { ...createDemoConfig("shop"), callRecordings: false }, ownerPhone: "+15555550100" });
    // Recorded while the switch was on (registration failed then); the owner has since turned it off.
    const recorded = { ...call("shop", 0, false), recordingExpected: true };
    const never = call("shop", 0, false);
    const old = { ...call("shop", 10, false), recordingExpected: true };
    for (const item of [recorded, never, old]) await store.saveCall(item);
    const deletion = new DataDeletionService(store, { deleteForCall: async () => undefined, getDownloadUrl: async () => null });
    await runRetentionCycle(store, now, deletion);
    expect(await store.getCallRecordingTrack(recorded.id)).toMatchObject({ state: "open", keepUntil: new Date(Date.parse(recorded.startedAt) + 90 * 86_400_000).toISOString() });
    expect(await store.getCallRecordingTrack(never.id)).toBeNull();
    // Beyond the lookback, never touched.
    expect(await store.getCallRecordingTrack(old.id)).toBeNull();
  });

  it("recovers with the retention decided at call time: kept 90 days, or deleted at once while Off was pending", async () => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig("shop"), callRecordings: true });
    const kept = { ...call("shop", 0, false), recordingExpected: true, recordingRetention: "keep_90d" as const };
    const doomed = { ...call("shop", 0, false), recordingExpected: true, recordingRetention: "delete_now" as const };
    for (const item of [kept, doomed]) await store.saveCall(item);
    const deletion = new DataDeletionService(store, { deleteForCall: async () => undefined, getDownloadUrl: async () => null });
    expect(await deletion.recoverRecordingRegistrations(now)).toBe(2);
    expect(await store.getCallRecordingTrack(kept.id)).toMatchObject({ keepUntil: new Date(Date.parse(kept.startedAt) + 90 * 86_400_000).toISOString() });
    // Whatever today's switch says (on here): the call's own retention wins.
    expect(await store.getCallRecordingTrack(doomed.id)).toMatchObject({ state: "open", keepUntil: null });
  });

  it("deletes the provider audio of a call recorded when it happened, with no link or row, when the call or the shop is deleted", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig("shop"));
    const deleted: string[] = [];
    const deletion = new DataDeletionService(store, { deleteForCall: async (id) => { deleted.push(id); } });
    const one = { ...call("shop", 0, false), recordingExpected: true };
    const two = { ...call("shop", 0, false), recordingExpected: true };
    const never = call("shop", 0, false);
    for (const item of [one, two, never]) await store.saveCall(item);
    expect(await store.getCallRecordingTrack(one.id)).toBeNull();
    await deletion.deleteCall("shop", one.id);
    expect(deleted).toEqual([one.providerCallId]);
    await deletion.deleteWorkspace("shop");
    expect(deleted).toEqual([one.providerCallId, two.providerCallId]);
    expect(await store.getCall(two.id)).toBeNull();
  });

  it("is never starved by calls that don't qualify: a recorded call after 600 others is registered on the first pass", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig("shop"));
    for (let index = 0; index < 600; index += 1) await store.saveCall({ ...call("shop", 0, false), startedAt: new Date(now.getTime() - 2 * 86_400_000 + index * 1_000).toISOString() });
    const late = { ...call("shop", 0, false), recordingExpected: true };
    await store.saveCall(late);
    const deletion = new DataDeletionService(store, { deleteForCall: async () => undefined, getDownloadUrl: async () => null });
    expect(await deletion.recoverRecordingRegistrations(now, 500)).toBe(1);
    expect(await store.getCallRecordingTrack(late.id)).toMatchObject({ state: "open" });
  });
});

describe("call recordings add-on: round 8", () => {
  it("every registration path uses the call's own retention: delete_now stays delete_now after recordings are back on", async () => {
    const store = new InMemoryStore();
    await store.createOwnerWorkspace({ account: { id: randomUUID(), tenantId: "shop", email: "shop@example.test", displayName: "Sam Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() }, config: { ...createDemoConfig("shop"), callRecordings: true }, ownerPhone: "+15555550100" });
    // Started while an Off change was pending; its registration failed; recordings are on again by its end.
    const doomed = { ...call("shop", 0, false), recordingExpected: true, recordingRetention: "delete_now" as const };
    await store.saveCall(doomed);
    const audio = new Set([doomed.providerCallId]);
    const port = { deleteForCall: async (id: string) => { audio.delete(id); }, getDownloadUrl: async (id: string) => (audio.has(id) ? "https://recordings.example/synthetic.mp3" : null) };
    expect(await recordingLink(store, port, "https://front-office.example", doomed, { now })).toBeNull();
    expect(await store.getCallRecordingTrack(doomed.id)).toMatchObject({ keepUntil: null, state: "open" });
    expect(audio.has(doomed.providerCallId)).toBe(false);
    // The admission path too.
    const other = { ...call("shop", 0, false), recordingExpected: true, recordingRetention: "delete_now" as const };
    await store.saveCall(other);
    expect(await registerPotentialRecording(store, other, { callRecordings: true }, now)).toBe(true);
    expect(await store.getCallRecordingTrack(other.id)).toMatchObject({ keepUntil: null });
    // And keep_90d is kept even when the switch is off now (no link: recordings are off).
    const kept = { ...call("shop", 0, false), recordingExpected: true, recordingRetention: "keep_90d" as const };
    await store.saveCall(kept);
    await store.saveConfig({ ...(await store.getConfig("shop")), callRecordings: false });
    audio.add(kept.providerCallId);
    expect(await recordingLink(store, port, "https://front-office.example", kept, { now })).toBeNull();
    expect(audio.has(kept.providerCallId)).toBe(true);
    expect((await store.getCallRecordingTrack(kept.id))!.keepUntil).not.toBeNull();
  });

  it("a deleted call's late audio is still deleted: a job that outlives the call retries until none is left", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig("shop"));
    let ms = now.getTime();
    const clock = { now: () => new Date(ms) };
    const audio = new Set<string>();
    const port = { deleteForCall: async (id: string) => { audio.delete(id); }, getDownloadUrl: async (id: string) => (audio.has(id) ? "https://recordings.example/synthetic.mp3" : null) };
    const deletion = new DataDeletionService(store, port, clock);
    const recorded = { ...call("shop", 0, false), recordingExpected: true };
    await store.saveCall(recorded);
    await deletion.deleteCall("shop", recorded.id);
    expect(await store.getCall(recorded.id)).toBeNull();
    const at = (minutes: number) => { ms = now.getTime() + minutes * 60_000; return new Date(ms); };
    expect(await deletion.processRecordingDeletions(at(16))).toEqual({ deleted: 0, pending: 1, gaveUp: 0 });
    // Telnyx finishes the recording after the call was deleted.
    audio.add(recorded.providerCallId);
    expect(await deletion.processRecordingDeletions(at(32))).toEqual({ deleted: 0, pending: 1, gaveUp: 0 });
    expect(audio.has(recorded.providerCallId)).toBe(false);
    expect(await deletion.processRecordingDeletions(at(120))).toEqual({ deleted: 1, pending: 0, gaveUp: 0 });
    expect(store.recordingDeletions.get(recorded.id)).toMatchObject({ outcome: "deleted" });
    expect(await deletion.processRecordingDeletions(at(240))).toEqual({ deleted: 0, pending: 0, gaveUp: 0 });
  });

  it("never deletes on a guess: when the call or the shop can't be read, nothing is decided and recovery registers it later", async () => {
    const store = new InMemoryStore();
    await store.createOwnerWorkspace({ account: { id: randomUUID(), tenantId: "shop", email: "shop@example.test", displayName: "Sam Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() }, config: { ...createDemoConfig("shop"), callRecordings: false }, ownerPhone: "+15555550100" });
    const kept = { ...call("shop", 0, false), recordingExpected: true, recordingRetention: "keep_90d" as const };
    await store.saveCall(kept);
    const audio = new Set([kept.providerCallId]);
    const port = { deleteForCall: async (id: string) => { audio.delete(id); }, getDownloadUrl: async (id: string) => (audio.has(id) ? "https://recordings.example/synthetic.mp3" : null) };
    const read = store.getCallByProviderId.bind(store);
    store.getCallByProviderId = async () => { throw new Error("database blip"); };
    expect(await recordingLink(store, port, "https://front-office.example", kept, { now })).toBeNull();
    expect(audio.has(kept.providerCallId)).toBe(true);
    expect(await store.getCallRecordingTrack(kept.id)).toBeNull();
    store.getCallByProviderId = read;
    const config = store.getConfig.bind(store);
    store.getConfig = async () => { throw new Error("database blip"); };
    expect(await recordingLink(store, port, "https://front-office.example", kept, { now })).toBeNull();
    expect(audio.has(kept.providerCallId)).toBe(true);
    store.getConfig = config;
    // The next hourly pass registers it from its own retention: kept 90 days.
    await new DataDeletionService(store, port).recoverRecordingRegistrations(now);
    expect((await store.getCallRecordingTrack(kept.id))!.keepUntil).not.toBeNull();
    expect(audio.has(kept.providerCallId)).toBe(true);
  });

  it("removes finished deletion jobs a week after they finish, keeping open and recent ones", async () => {
    const store = new InMemoryStore();
    let ms = now.getTime();
    const deletion = new DataDeletionService(store, { deleteForCall: async () => undefined, getDownloadUrl: async () => null }, { now: () => new Date(ms) });
    const job = (id: string, doneAt: string | null) => ({ callId: id, tenantId: "shop", providerCallId: `v3:${id}`, endedAt: now.toISOString(), giveUpAt: new Date(now.getTime() + 48 * 3_600_000).toISOString(), nextAttemptAt: new Date(now.getTime() + 100 * 86_400_000).toISOString(), attempts: 1, lastError: null, outcome: doneAt ? "deleted" as const : null, doneAt, createdAt: now.toISOString() });
    await store.enqueueRecordingDeletion(job("old", new Date(now.getTime() - 8 * 86_400_000).toISOString()));
    await store.enqueueRecordingDeletion(job("recent", new Date(now.getTime() - 86_400_000).toISOString()));
    await store.enqueueRecordingDeletion(job("open", null));
    await deletion.processRecordingDeletions(new Date(ms));
    expect([...store.recordingDeletions.keys()].sort()).toEqual(["open", "recent"]);
    ms += 7 * 86_400_000;
    await deletion.processRecordingDeletions(new Date(ms));
    expect([...store.recordingDeletions.keys()]).toEqual(["open"]);
  });

  it("a deleted shop's calls get jobs that survive the shop, and a provider that never answers is given up after the window", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig("shop"));
    let ms = now.getTime();
    const clock = { now: () => new Date(ms) };
    let failing = false;
    const port = { deleteForCall: async () => { if (failing) throw new Error("Telnyx down"); }, getDownloadUrl: async () => null };
    const deletion = new DataDeletionService(store, port, clock);
    const recorded = { ...call("shop", 0, false), recordingExpected: true };
    const plain = call("shop", 0, false);
    for (const item of [recorded, plain]) await store.saveCall(item);
    await deletion.deleteWorkspace("shop");
    expect([...store.recordingDeletions.keys()]).toEqual([recorded.id]);
    failing = true;
    ms = now.getTime() + 60 * 60_000;
    expect(await deletion.processRecordingDeletions(new Date(ms))).toEqual({ deleted: 0, pending: 1, gaveUp: 0 });
    ms = now.getTime() + 49 * 60 * 60_000;
    expect(await deletion.processRecordingDeletions(new Date(ms))).toEqual({ deleted: 0, pending: 0, gaveUp: 1 });
    expect(store.recordingDeletions.get(recorded.id)).toMatchObject({ outcome: "gave_up", lastError: "Telnyx down" });
  });
});

describe("call recordings add-on: the card", () => {
  it("shows the switch while recording is on, even with no price for the tier, and lets it turn off only", () => {
    const sold = { available: true, on: false, priceCents: 2_000, keepDays: 90 };
    expect(recordingsCardShown(sold)).toBe(true);
    expect(recordingsCardShown({ ...sold, available: false })).toBe(false);
    expect(recordingsCardShown({ ...sold, available: false, on: true })).toBe(true);
    expect(recordingsCardShown(undefined)).toBe(false);
    expect(recordingsSwitchDisabled({ ...sold, available: false, on: true }, false)).toBe(false);
    expect(recordingsSwitchDisabled({ ...sold, available: false, on: false }, false)).toBe(true);
    expect(recordingsSwitchDisabled(sold, true)).toBe(true);
  });
});

describe("call recordings add-on: migration 025", () => {
  it("027 builds its index concurrently, as one statement the runner sends outside a transaction", () => {
    const sql = readFileSync(new URL("../migrations/027_calls_recording_expected_index.sql", import.meta.url), "utf8");
    const statements = sql.split("\n").filter((line) => line.trim() && !line.trim().startsWith("--")).join(" ");
    expect(statements).toMatch(/^CREATE INDEX CONCURRENTLY IF NOT EXISTS calls_recording_expected_started_idx ON calls\(started_at\) WHERE recording_expected$/);
    expect(statements).not.toMatch(/\bBEGIN\b|;/);
  });

  it("029 fails fast on locks, and its table outlives calls and shops (no foreign key)", () => {
    const sql = readFileSync(new URL("../migrations/029_recording_deletions.sql", import.meta.url), "utf8");
    expect(sql).toMatch(/BEGIN;\n[\s\S]*SET LOCAL lock_timeout = '5s';[\s\S]*CREATE TABLE IF NOT EXISTS recording_deletions/);
    expect(sql).not.toMatch(/REFERENCES/);
  });

  it("fails fast rather than queue behind a lock on calls", () => {
    const sql = readFileSync(new URL("../migrations/025_call_recordings.sql", import.meta.url), "utf8");
    expect(sql).toMatch(/BEGIN;\n[\s\S]*SET LOCAL lock_timeout = '5s';[\s\S]*CREATE TABLE IF NOT EXISTS call_recordings/);
  });
});

describe("call recordings add-on: site copy", () => {
  it("says recordings are an add-on, never included, and Privacy says when calls are recorded", () => {
    const home = renderMarketing(createDemoConfig(), []);
    expect(home).not.toMatch(/listen to the recording|Recording, transcript/);
    expect(home).toContain("Recordings are an add-on");
    expect(home).not.toMatch(/ — /);
    const privacy = renderPrivacy(createDemoConfig());
    expect(privacy).toContain("A call is recorded only if the business has turned on call recordings, a paid add-on");
    expect(privacy).not.toContain("recorded unless the business has chosen transcript-only");
  });
});

describe("call recordings add-on: the greeting says so, on every voice", () => {
  const on = { callRecordings: true, businessName: "Suncoast Plumbing" };
  it("puts \"calls are recorded\" right after the shop's name, and changes nothing when off", () => {
    expect(greetingWithNotice(on, "Thanks for calling Suncoast Plumbing, this is Otto. How can I help?")).toBe("Thanks for calling Suncoast Plumbing, calls are recorded, this is Otto. How can I help?");
    expect(greetingWithNotice(on, "Thanks for calling Suncoast Plumbing. How can I help?")).toBe("Thanks for calling Suncoast Plumbing, calls are recorded. How can I help?");
    expect(greetingWithNotice(on, "Suncoast Plumbing, Otto speaking. What's going on?")).toBe("Suncoast Plumbing, calls are recorded, Otto speaking. What's going on?");
    expect(greetingWithNotice(on, "Hi there, you reached Suncoast Plumbing")).toBe("Hi there, you reached Suncoast Plumbing, calls are recorded.");
    // A greeting that doesn't name the shop: the notice first.
    expect(greetingWithNotice(on, "Hey, how can we help?")).toBe("Calls are recorded. Hey, how can we help?");
    for (const text of ["Thanks for calling Suncoast Plumbing. How can I help?", " Hey there "]) expect(greetingWithNotice({ ...on, callRecordings: false }, text)).toBe(text);
  });

  it("the lean voice records and says so only with the switch on; off it is today's lean payload", () => {
    const lean = leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*" });
    const off = { ...createDemoConfig("shop"), businessName: "Suncoast Plumbing", greeting: "Thanks for calling Suncoast Plumbing. How can I help?" };
    const onConfig = { ...off, callRecordings: true };
    const recording = (payload: Record<string, unknown>) => (payload.telephony_settings as { recording_settings: { enabled: boolean } }).recording_settings.enabled;
    const greeting = (payload: Record<string, unknown>) => (payload.dynamic_variables as { opening_greeting: string }).opening_greeting;
    const offPayload = buildLeanAssistantPayload(off, "https://example.test", lean, null);
    const onPayload = buildLeanAssistantPayload(onConfig, "https://example.test", lean, null);
    expect(recording(offPayload)).toBe(false);
    expect(recording(onPayload)).toBe(true);
    expect(greeting(offPayload)).toBe("Thanks for calling Suncoast Plumbing. How can I help?");
    expect(greeting(onPayload)).toBe("Thanks for calling Suncoast Plumbing, calls are recorded. How can I help?");
    // The call-start greeting (opening_greeting, sent per call) is the same text the standard assistant gets.
    expect(buildTelnyxGreeting(onConfig)).toBe(greeting(onPayload));
    // Off, the lean payload carries exactly what it did before this add-on: the standard payload's greeting and recording.
    expect(greeting(offPayload)).toBe(greeting(buildTelnyxAssistantUpdate(off, "https://example.test")));
    // The prompt the lean voice works from is the same with recordings on or off.
    expect((onPayload.dynamic_variables as { otto_prompt: string }).otto_prompt).toBe((offPayload.dynamic_variables as { otto_prompt: string }).otto_prompt);
  });
});

describe("call recordings add-on: the price comes from Stripe", () => {
  it("shows the Stripe price's amount, cached, and the default only when Stripe can't say", async () => {
    let amount: number | null = 2_500;
    let reads = 0;
    const fetcher = (async (input: string | URL) => {
      reads += 1;
      if (!String(input).endsWith("/prices/price_recordings_synthetic")) return Response.json({}, { status: 404 });
      return amount === null ? Response.json({ error: { message: "down" } }, { status: 500 }) : Response.json({ id: "price_recordings_synthetic", unit_amount: amount, recurring: { interval: "month" } });
    }) as typeof fetch;
    const client = new StripeBillingClient("sk_test_synthetic_key_0000", { base: "price_solo_synthetic", recordings: { solo: "price_recordings_synthetic" } }, fetcher);
    expect(await client.recordingsPriceCents("solo", 0)).toBe(2_500);
    amount = 3_000;
    expect(await client.recordingsPriceCents("solo", 60_000)).toBe(2_500);
    expect(reads).toBe(1);
    expect(await client.recordingsPriceCents("solo", 11 * 60_000)).toBe(3_000);
    amount = null;
    expect(await new StripeBillingClient("sk_test_synthetic_key_0000", { base: "price_solo_synthetic", recordings: { solo: "price_recordings_synthetic" } }, fetcher).recordingsPriceCents("solo")).toBeNull();
    expect(await new StripeBillingClient("sk_test_synthetic_key_0000", { base: "price_solo_synthetic" }, fetcher).recordingsPriceCents("solo")).toBeNull();
  });
});
